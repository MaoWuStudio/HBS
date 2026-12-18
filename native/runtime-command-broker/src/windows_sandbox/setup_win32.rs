// SPDX-License-Identifier: MPL-2.0

#![cfg(windows)]

#[path = "setup_accounts.rs"]
mod accounts;
#[path = "setup_firewall.rs"]
mod firewall;
#[path = "setup_wfp.rs"]
mod wfp;

pub(super) use accounts::{
    inspect_adoptable_installation_id, inspect_owned_accounts, provision_accounts,
    resolve_account_sid, rotate_owned_account_passwords, sid_from_string, sid_to_string,
    validate_sid, verify_owned_objects_or_absent, AccountEvidence,
};

use std::ffi::{c_void, OsStr, OsString};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::mem::{size_of, zeroed};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::{Path, PathBuf};
use std::ptr::{null, null_mut};

use super::super::hex_encode;

use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, LocalFree, ERROR_ALREADY_EXISTS, ERROR_SUCCESS, HANDLE, HLOCAL,
    WAIT_ABANDONED, WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows_sys::Win32::Security::Authorization::{
    ConvertStringSecurityDescriptorToSecurityDescriptorW, GetNamedSecurityInfoW, SetEntriesInAclW,
    SetNamedSecurityInfoW, EXPLICIT_ACCESS_W, SDDL_REVISION_1, TRUSTEE_IS_SID, TRUSTEE_IS_UNKNOWN,
    TRUSTEE_W,
};
use windows_sys::Win32::Security::Cryptography::{
    BCryptGenRandom, CryptProtectData, CryptUnprotectData, BCRYPT_USE_SYSTEM_PREFERRED_RNG,
    CRYPTPROTECT_LOCAL_MACHINE, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
};
use windows_sys::Win32::Security::{
    AclSizeInformation, AddAce, EqualSid, GetAce, GetAclInformation, GetSecurityDescriptorControl,
    GetSecurityDescriptorDacl, GetTokenInformation, InitializeAcl, MapGenericMask, TokenElevation,
    ACL, ACL_SIZE_INFORMATION, DACL_SECURITY_INFORMATION, GENERIC_MAPPING,
    OWNER_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR,
    SECURITY_ATTRIBUTES, SE_DACL_PROTECTED, TOKEN_ELEVATION, TOKEN_QUERY,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateDirectoryW, GetFileAttributesW, MoveFileExW, DELETE, FILE_ALL_ACCESS, FILE_APPEND_DATA,
    FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, FILE_DELETE_CHILD,
    FILE_GENERIC_EXECUTE, FILE_GENERIC_READ, FILE_GENERIC_WRITE, FILE_WRITE_ATTRIBUTES,
    FILE_WRITE_DATA, FILE_WRITE_EA, INVALID_FILE_ATTRIBUTES, MOVEFILE_REPLACE_EXISTING,
    MOVEFILE_WRITE_THROUGH, READ_CONTROL, WRITE_DAC,
};
use windows_sys::Win32::System::Com::CoTaskMemFree;
use windows_sys::Win32::System::Threading::{
    CreateMutexW, GetCurrentProcess, OpenProcessToken, ReleaseMutex, WaitForSingleObject,
};
use windows_sys::Win32::UI::Shell::{FOLDERID_LocalAppData, SHGetKnownFolderPath, KF_FLAG_DEFAULT};

#[cfg(test)]
use super::AclPrincipal;
use super::{
    AclAccess, AclRequirement, OfflineFirewallConfig, RuntimeAclFailurePhase, SetupError,
    SetupErrorCode, SetupResult,
};

pub(super) fn ensure_offline_firewall(
    config: &OfflineFirewallConfig,
    offline_sid: &str,
    installation_id: &str,
) -> SetupResult<()> {
    firewall::ensure_offline_firewall(config, offline_sid, installation_id)
}

pub(super) fn current_owner_local_app_data() -> SetupResult<PathBuf> {
    let flags = u32::try_from(KF_FLAG_DEFAULT).map_err(|_| {
        SetupError::new(
            SetupErrorCode::AclValidationFailed,
            "LocalAppData known-folder flags are invalid",
        )
    })?;
    let mut path_ptr = null_mut::<u16>();
    let status =
        unsafe { SHGetKnownFolderPath(&FOLDERID_LocalAppData, flags, null_mut(), &mut path_ptr) };
    if status != 0 || path_ptr.is_null() {
        if !path_ptr.is_null() {
            unsafe { CoTaskMemFree(path_ptr.cast()) };
        }
        return Err(SetupError::new(
            SetupErrorCode::AclValidationFailed,
            format!("resolve LocalAppData known folder failed: {status}"),
        ));
    }
    let path = unsafe {
        let mut length = 0_usize;
        while *path_ptr.add(length) != 0 {
            length += 1;
        }
        let value = PathBuf::from(OsString::from_wide(std::slice::from_raw_parts(
            path_ptr, length,
        )));
        CoTaskMemFree(path_ptr.cast());
        value
    };
    Ok(path)
}

pub(super) fn verify_owned_firewall_rules_or_absent(installation_id: &str) -> SetupResult<()> {
    firewall::verify_owned_rules_or_absent(installation_id)
}

pub(super) fn verify_offline_firewall(
    config: &OfflineFirewallConfig,
    offline_sid: &str,
    installation_id: &str,
) -> SetupResult<()> {
    firewall::verify_offline_firewall(config, offline_sid, installation_id)
}

pub(super) fn install_wfp_filters(offline_sid: &str) -> Result<usize, String> {
    wfp::install_for_offline_sid(offline_sid)
}

const GRANT_ACCESS: i32 = 1;
const SET_ACCESS: i32 = 2;
const DENY_ACCESS: i32 = 3;
const SE_FILE_OBJECT: i32 = 1;
const ACCESS_ALLOWED_ACE_TYPE: u8 = 0;
const ACCESS_DENIED_ACE_TYPE: u8 = 1;
const OBJECT_INHERIT_ACE: u32 = 0x1;
const CONTAINER_INHERIT_ACE: u32 = 0x2;
const INHERIT_ONLY_ACE: u8 = 0x08;
const INHERITED_ACE: u8 = 0x10;
const FULL_CONTROL_MASK: u32 = FILE_ALL_ACCESS;
const GENERIC_ALL_MASK: u32 = 0x1000_0000;
const GENERIC_READ_MASK: u32 = 0x8000_0000;
const GENERIC_WRITE_MASK: u32 = 0x4000_0000;
#[cfg(test)]
const GENERIC_EXECUTE_MASK: u32 = 0x2000_0000;
const READ_MASK: u32 = FILE_GENERIC_READ | FILE_GENERIC_EXECUTE;
// Match current Codex: never grant FILE_DELETE_CHILD on a writable root. That
// parent-directory right can bypass a direct deny-write ACE on a protected child
// such as `.git` by deleting the child through its parent handle.
const WRITE_MASK: u32 = FILE_GENERIC_READ | FILE_GENERIC_WRITE | FILE_GENERIC_EXECUTE | DELETE;
const OWNER_ACL_CONTROL_MASK: u32 = READ_CONTROL | WRITE_DAC;
const OWNER_WORKSPACE_ACCESS_MASK: u32 = WRITE_MASK | OWNER_ACL_CONTROL_MASK;
const DENY_READ_MASK: u32 = FILE_GENERIC_READ | GENERIC_READ_MASK;
const DENY_WRITE_MASK: u32 =
    FILE_GENERIC_WRITE | FILE_DELETE_CHILD | 0x0001_0000 | GENERIC_WRITE_MASK;
const DENY_WRITE_OBJECT_MASK: u32 = DENY_WRITE_MASK & !GENERIC_WRITE_MASK;
const SETUP_MUTEX_TIMEOUT_MS: u32 = 120_000;
const MACHINE_SETUP_MUTEX_NAME: &str = "Global\\HBS.WindowsSandbox.Setup.Machine.v1";
const MACHINE_SETUP_MUTEX_SDDL: &str = "D:P(A;;GA;;;SY)(A;;GA;;;BA)";
const SHARED_ACL_MUTATION_MUTEX_NAME: &str = "Global\\HBS.WindowsSandbox.AclMutation.Shared.v1";
const ATOMIC_PRIVATE_TEMP_PREFIX: &str = ".hbs-setup-";
const ATOMIC_PRIVATE_TEMP_SUFFIX: &str = ".tmp";
const ATOMIC_PRIVATE_TEMP_HEX_CHARS: usize = 16;
const SYSTEM_SID: &str = "S-1-5-18";
const ADMINISTRATORS_SID: &str = "S-1-5-32-544";
// Match the current Codex setup helper's read subjects. Both HBS sandbox
// identities are ordinary local Users, so any one of these effective allow
// ACEs can already provide their normal-token read/execute gate.
const WELL_KNOWN_READ_SUBJECT_SIDS: &[&str] = &[
    "S-1-5-32-545", // BUILTIN\Users
    "S-1-5-11",     // Authenticated Users
    "S-1-1-0",      // Everyone
];
const EVERYONE_SID: &str = "S-1-1-0";
const EVERYONE_WRITE_PROBE_MASK: u32 =
    FILE_WRITE_DATA | FILE_APPEND_DATA | FILE_WRITE_EA | FILE_WRITE_ATTRIBUTES;
pub(super) struct SetupMutex {
    handle: HANDLE,
    owned: bool,
}

impl SetupMutex {
    pub(super) fn acquire(owner_sid: &str) -> SetupResult<Self> {
        let security = SecurityDescriptor::private_for_sid(owner_sid)?;
        Self::acquire_named(&security, &owner_setup_mutex_name(owner_sid), "per-user")
    }

    /// Uses one machine-wide name for every filesystem/kernel-object DACL
    /// read-modify-write. The DACL remains private to the active owner plus
    /// SYSTEM/Administrators: another standard Windows owner cannot race this
    /// owner and fails closed instead of gaining a shared denial-of-service
    /// primitive that every authenticated user could hold indefinitely. Windows
    /// MIC can also make a medium-integrity peer fail closed while an elevated
    /// peer owns the object; the mutex deliberately does not weaken its label.
    pub(super) fn acquire_shared_acl_mutation(owner_sid: &str) -> SetupResult<Self> {
        let security = SecurityDescriptor::private_for_sid(owner_sid)?;
        Self::acquire_named(
            &security,
            SHARED_ACL_MUTATION_MUTEX_NAME,
            "shared ACL mutation",
        )
    }

    /// Serializes elevated mutations of the machine-wide accounts, group and
    /// Firewall policy across all interactive HBS users. Ordinary readiness and
    /// credential reads intentionally keep using only the owner-scoped mutex.
    pub(super) fn acquire_machine_elevated() -> SetupResult<Self> {
        let security = SecurityDescriptor::machine_setup_elevated()?;
        Self::acquire_named(&security, MACHINE_SETUP_MUTEX_NAME, "machine-wide")
    }

    fn acquire_named(security: &SecurityDescriptor, name: &str, scope: &str) -> SetupResult<Self> {
        let attributes = security.attributes();
        let name = wide(name);
        let handle = unsafe { CreateMutexW(&attributes, 0, name.as_ptr()) };
        if handle.is_null() {
            return Err(last_error(
                SetupErrorCode::Win32Failed,
                format!("CreateMutexW for {scope} Windows sandbox setup"),
            ));
        }
        let wait = unsafe { WaitForSingleObject(handle, SETUP_MUTEX_TIMEOUT_MS) };
        if wait != WAIT_OBJECT_0 && wait != WAIT_ABANDONED {
            unsafe {
                CloseHandle(handle);
            }
            let code = if wait == WAIT_TIMEOUT {
                SetupErrorCode::SetupBusy
            } else {
                SetupErrorCode::Win32Failed
            };
            return Err(SetupError::new(
                code,
                format!("wait for {scope} Windows sandbox setup mutex failed: {wait}"),
            ));
        }
        Ok(Self {
            handle,
            owned: true,
        })
    }
}

fn owner_setup_mutex_name(owner_sid: &str) -> String {
    let safe_sid = owner_sid.replace('-', "_");
    format!("Global\\HBS.WindowsSandbox.Setup.v1.{safe_sid}")
}

impl Drop for SetupMutex {
    fn drop(&mut self) {
        unsafe {
            if self.owned {
                let _ = ReleaseMutex(self.handle);
            }
            if !self.handle.is_null() {
                CloseHandle(self.handle);
            }
        }
    }
}

pub(super) fn process_is_elevated() -> SetupResult<bool> {
    let mut token: HANDLE = null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return Err(last_error(
            SetupErrorCode::Win32Failed,
            "OpenProcessToken for setup elevation check",
        ));
    }
    let mut elevation = TOKEN_ELEVATION { TokenIsElevated: 0 };
    let mut returned = 0;
    let ok = unsafe {
        GetTokenInformation(
            token,
            TokenElevation,
            &mut elevation as *mut _ as *mut c_void,
            size_of::<TOKEN_ELEVATION>() as u32,
            &mut returned,
        )
    };
    unsafe {
        CloseHandle(token);
    }
    if ok == 0 || returned != size_of::<TOKEN_ELEVATION>() as u32 {
        return Err(last_error(
            SetupErrorCode::Win32Failed,
            "GetTokenInformation(TokenElevation)",
        ));
    }
    Ok(elevation.TokenIsElevated != 0)
}

pub(super) fn ensure_private_directory(path: &Path, owner_sid: &[u8]) -> SetupResult<()> {
    let parent = path.parent().ok_or_else(|| {
        SetupError::new(
            SetupErrorCode::ControlDirectoryUnsafe,
            format!("private directory has no parent: {}", path.display()),
        )
    })?;
    if !parent.exists() {
        fs::create_dir_all(parent).map_err(|error| {
            SetupError::new(
                SetupErrorCode::IoFailed,
                format!(
                    "create sandbox state parent {} failed: {error}",
                    parent.display()
                ),
            )
        })?;
    }
    let owner_sid_string = sid_to_string(owner_sid)?;
    let descriptor = SecurityDescriptor::private_for_sid(&owner_sid_string)?;
    let attributes = descriptor.attributes();
    let path_w = wide_path(path)?;
    let created = unsafe { CreateDirectoryW(path_w.as_ptr(), &attributes) };
    if created == 0 {
        let error = unsafe { GetLastError() };
        if error != ERROR_ALREADY_EXISTS {
            return Err(SetupError::new(
                SetupErrorCode::ControlDirectoryUnsafe,
                format!("CreateDirectoryW({}) failed: {error}", path.display()),
            ));
        }
    }
    reject_reparse_point(path, true)?;
    descriptor.apply_to_path(path)?;
    verify_private_directory(path, owner_sid)
}

pub(super) fn verify_private_directory(path: &Path, owner_sid: &[u8]) -> SetupResult<()> {
    reject_reparse_point(path, true)?;
    let system = sid_from_string(SYSTEM_SID)?;
    let administrators = sid_from_string(ADMINISTRATORS_SID)?;
    let expected = [&system[..], &administrators[..], owner_sid];
    let dacl = OwnedDacl::read(path)?;
    if !dacl.owner_matches_any(&expected)? || !dacl.dacl_is_protected()? {
        return Err(SetupError::new(
            SetupErrorCode::AclValidationFailed,
            format!(
                "private directory {} has an untrusted owner or inheritable DACL",
                path.display()
            ),
        ));
    }
    if dacl.ace_count()? != expected.len() as u32 {
        return Err(SetupError::new(
            SetupErrorCode::AclValidationFailed,
            format!(
                "private directory {} has unexpected ACE count",
                path.display()
            ),
        ));
    }
    for sid in expected {
        if !dacl.has_exact_allow(sid, FULL_CONTROL_MASK, true)? {
            return Err(SetupError::new(
                SetupErrorCode::AclValidationFailed,
                format!(
                    "private directory {} lacks the expected protected full-control ACE",
                    path.display()
                ),
            ));
        }
    }
    if dacl.has_inherited_or_unexpected_ace(&expected)? {
        return Err(SetupError::new(
            SetupErrorCode::AclValidationFailed,
            format!(
                "private directory {} has inherited or unexpected access",
                path.display()
            ),
        ));
    }
    Ok(())
}

/// Applies the Codex-style protected executable boundary to the fixed HBS bin,
/// its digest generation directory, and the runner itself. Only the owning
/// desktop user, Administrators and SYSTEM retain full control; the dedicated
/// sandbox group receives read/execute and no writable or inherited grant.
pub(super) fn ensure_protected_runner_boundary(
    bin_root: &Path,
    runner_path: &Path,
    owner_sid: &[u8],
    sandbox_group_sid: &[u8],
) -> SetupResult<()> {
    let version_root = runner_path.parent().ok_or_else(|| {
        SetupError::new(
            SetupErrorCode::InvalidRequest,
            "protected sandbox runner has no version directory",
        )
    })?;
    let version_parent = version_root.parent().ok_or_else(|| {
        SetupError::new(
            SetupErrorCode::InvalidRequest,
            "protected sandbox runner version has no bin directory",
        )
    })?;
    if version_parent != bin_root {
        return Err(SetupError::new(
            SetupErrorCode::InvalidRequest,
            "protected sandbox runner version is outside its bin directory",
        ));
    }
    reject_reparse_point(bin_root, true)?;
    reject_reparse_point(version_root, true)?;
    reject_reparse_point(runner_path, false)?;
    let system = sid_from_string(SYSTEM_SID)?;
    let administrators = sid_from_string(ADMINISTRATORS_SID)?;
    let entries = [
        (&system[..], FULL_CONTROL_MASK),
        (&administrators[..], FULL_CONTROL_MASK),
        (owner_sid, FULL_CONTROL_MASK),
        (sandbox_group_sid, READ_MASK),
    ];
    apply_exact_allow_dacl(bin_root, owner_sid, &entries, true)?;
    apply_exact_allow_dacl(version_root, owner_sid, &entries, true)?;
    apply_exact_allow_dacl(runner_path, owner_sid, &entries, false)?;
    verify_protected_runner_boundary(bin_root, runner_path, owner_sid, sandbox_group_sid)
}

pub(super) fn verify_protected_runner_boundary(
    bin_root: &Path,
    runner_path: &Path,
    owner_sid: &[u8],
    sandbox_group_sid: &[u8],
) -> SetupResult<()> {
    let version_root = runner_path.parent().ok_or_else(|| {
        SetupError::new(
            SetupErrorCode::InvalidRequest,
            "protected sandbox runner has no version directory",
        )
    })?;
    if version_root.parent() != Some(bin_root) {
        return Err(SetupError::new(
            SetupErrorCode::InvalidRequest,
            "protected sandbox runner version is outside its bin directory",
        ));
    }
    reject_reparse_point(bin_root, true)?;
    reject_reparse_point(version_root, true)?;
    reject_reparse_point(runner_path, false)?;
    let system = sid_from_string(SYSTEM_SID)?;
    let administrators = sid_from_string(ADMINISTRATORS_SID)?;
    let entries = [
        (&system[..], FULL_CONTROL_MASK),
        (&administrators[..], FULL_CONTROL_MASK),
        (owner_sid, FULL_CONTROL_MASK),
        (sandbox_group_sid, READ_MASK),
    ];
    verify_exact_allow_dacl(bin_root, owner_sid, &entries, true)?;
    verify_exact_allow_dacl(version_root, owner_sid, &entries, true)?;
    verify_exact_allow_dacl(runner_path, owner_sid, &entries, false)
}

fn apply_exact_allow_dacl(
    path: &Path,
    owner_sid: &[u8],
    entries: &[(&[u8], u32)],
    inherit_to_children: bool,
) -> SetupResult<()> {
    verify_path_owner(path, owner_sid)?;
    for (sid, _) in entries {
        validate_sid(sid)?;
    }
    let inheritance = if inherit_to_children {
        OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE
    } else {
        0
    };
    let explicit = entries
        .iter()
        .map(|(sid, mask)| EXPLICIT_ACCESS_W {
            grfAccessPermissions: *mask,
            grfAccessMode: SET_ACCESS,
            grfInheritance: inheritance,
            Trustee: TRUSTEE_W {
                pMultipleTrustee: null_mut(),
                MultipleTrusteeOperation: 0,
                TrusteeForm: TRUSTEE_IS_SID,
                TrusteeType: TRUSTEE_IS_UNKNOWN,
                ptstrName: sid.as_ptr() as *mut u16,
            },
        })
        .collect::<Vec<_>>();
    let mut dacl = null_mut();
    let status = unsafe {
        SetEntriesInAclW(
            explicit.len() as u32,
            explicit.as_ptr(),
            null_mut(),
            &mut dacl,
        )
    };
    if status != ERROR_SUCCESS || dacl.is_null() {
        if !dacl.is_null() {
            unsafe { LocalFree(dacl as HLOCAL) };
        }
        return Err(SetupError::new(
            SetupErrorCode::AclProvisionFailed,
            format!(
                "build protected runner DACL for {} failed: {status}",
                path.display()
            ),
        ));
    }
    let path_w = wide_path(path)?;
    let apply_status = unsafe {
        SetNamedSecurityInfoW(
            path_w.as_ptr() as *mut u16,
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            null_mut(),
            null_mut(),
            dacl,
            null_mut(),
        )
    };
    unsafe { LocalFree(dacl as HLOCAL) };
    if apply_status != ERROR_SUCCESS {
        return Err(SetupError::new(
            SetupErrorCode::AclProvisionFailed,
            format!(
                "apply protected runner DACL to {} failed: {apply_status}",
                path.display()
            ),
        ));
    }
    verify_exact_allow_dacl(path, owner_sid, entries, inherit_to_children)
}

fn verify_exact_allow_dacl(
    path: &Path,
    owner_sid: &[u8],
    entries: &[(&[u8], u32)],
    inherit_to_children: bool,
) -> SetupResult<()> {
    let dacl = OwnedDacl::read(path)?;
    if !protected_path_owner_is_trusted(&dacl, owner_sid)? || !dacl.dacl_is_protected()? {
        return Err(SetupError::new(
            SetupErrorCode::AclValidationFailed,
            format!(
                "protected runner path {} has an untrusted owner or an inheritable DACL",
                path.display()
            ),
        ));
    }
    if dacl.ace_count()? != entries.len() as u32 {
        return Err(SetupError::new(
            SetupErrorCode::AclValidationFailed,
            format!(
                "protected runner path {} has unexpected ACE count",
                path.display()
            ),
        ));
    }
    for (sid, mask) in entries {
        if !dacl.has_strict_explicit_allow(sid, *mask, inherit_to_children)? {
            return Err(SetupError::new(
                SetupErrorCode::AclValidationFailed,
                format!(
                    "protected runner path {} lacks an exact required ACE",
                    path.display()
                ),
            ));
        }
    }
    let expected = entries.iter().map(|(sid, _)| *sid).collect::<Vec<_>>();
    if dacl.has_inherited_or_unexpected_ace(&expected)? {
        return Err(SetupError::new(
            SetupErrorCode::AclValidationFailed,
            format!(
                "protected runner path {} has inherited or unexpected access",
                path.display()
            ),
        ));
    }
    Ok(())
}

fn verify_path_owner(path: &Path, owner_sid: &[u8]) -> SetupResult<()> {
    let security = OwnedDacl::read(path)?;
    if !protected_path_owner_is_trusted(&security, owner_sid)? {
        return Err(SetupError::new(
            SetupErrorCode::AclValidationFailed,
            format!(
                "protected runner path {} is not owned by a trusted HBS principal",
                path.display()
            ),
        ));
    }
    Ok(())
}

fn protected_path_owner_is_trusted(security: &OwnedDacl, owner_sid: &[u8]) -> SetupResult<bool> {
    // HBS never writes ownership: `private_for_sid` emits a DACL-only SDDL and
    // `apply_exact_allow_dacl` passes DACL_SECURITY_INFORMATION alone, so the owner
    // is whatever the creating token defaulted to, and elevated setup can stamp
    // Administrators or SYSTEM there. Demanding exact equality is unsatisfiable and
    // unrecoverable in that case, because `apply_exact_allow_dacl` verifies the
    // owner before it writes, so setup can never converge and every command fails
    // readiness. Do not narrow this back to an exact match, and do not add
    // OWNER_SECURITY_INFORMATION to earn one: all three principals already hold
    // exact full-control ACEs, so this bounded trusted set concedes nothing the
    // DACL has not already granted, matching `verify_private_directory`.
    let system = sid_from_string(SYSTEM_SID)?;
    let administrators = sid_from_string(ADMINISTRATORS_SID)?;
    security.owner_matches_any(&[&system[..], &administrators[..], owner_sid])
}

pub(super) fn verify_safe_directory_shape(path: &Path) -> SetupResult<()> {
    reject_reparse_point(path, true)
}

pub(super) fn directory_is_empty(path: &Path) -> SetupResult<bool> {
    for entry in fs::read_dir(path).map_err(|error| {
        SetupError::new(
            SetupErrorCode::IoFailed,
            format!("read Windows sandbox state directory failed: {error}"),
        )
    })? {
        entry.map_err(|error| {
            SetupError::new(
                SetupErrorCode::IoFailed,
                format!("read Windows sandbox state entry failed: {error}"),
            )
        })?;
        return Ok(false);
    }
    Ok(true)
}

/// Recognizes a marker-write crash residue without trusting its filename alone.
/// The parent directory must already have the exact HBS private DACL, and every
/// entry must be a regular, non-reparse file with the atomic writer's exact name.
pub(super) fn private_directory_contains_only_atomic_write_temps(
    path: &Path,
    owner_sid: &[u8],
) -> SetupResult<bool> {
    verify_private_directory(path, owner_sid)?;
    let entries = atomic_write_temp_paths(path)?;
    Ok(!entries.is_empty())
}

pub(super) fn remove_private_atomic_write_temps(path: &Path, owner_sid: &[u8]) -> SetupResult<()> {
    verify_private_directory(path, owner_sid)?;
    let entries = atomic_write_temp_paths(path)?;
    if entries.is_empty() {
        return Err(SetupError::new(
            SetupErrorCode::ControlDirectoryUnsafe,
            "private state recovery found no HBS atomic-write residue",
        ));
    }
    for entry in entries {
        reject_reparse_point(&entry, false)?;
        fs::remove_file(&entry).map_err(|error| {
            SetupError::new(
                SetupErrorCode::IoFailed,
                format!(
                    "remove interrupted HBS setup write {} failed: {error}",
                    entry.display()
                ),
            )
        })?;
    }
    if !directory_is_empty(path)? {
        return Err(SetupError::new(
            SetupErrorCode::ControlDirectoryUnsafe,
            "Windows sandbox state directory changed during interrupted-write recovery",
        ));
    }
    Ok(())
}

/// Removes hard-crash residue from a directory whose HBS marker/path authority
/// and exact private DACL have already been proven. Unlike marker-less adoption,
/// canonical and unrelated entries may coexist; only the atomic writer's exact
/// private namespace is eligible for deletion.
pub(super) fn remove_owned_private_atomic_write_residue(
    path: &Path,
    owner_sid: &[u8],
) -> SetupResult<()> {
    verify_private_directory(path, owner_sid)?;
    let entries = owned_atomic_write_temp_paths(path)?;
    for entry in entries {
        fs::remove_file(&entry).map_err(|error| {
            SetupError::new(
                SetupErrorCode::IoFailed,
                format!(
                    "remove interrupted HBS private-state write {} failed: {error}",
                    entry.display()
                ),
            )
        })?;
    }
    verify_private_directory(path, owner_sid)
}

fn owned_atomic_write_temp_paths(path: &Path) -> SetupResult<Vec<std::path::PathBuf>> {
    let mut paths = Vec::new();
    for entry in fs::read_dir(path).map_err(|error| {
        SetupError::new(
            SetupErrorCode::IoFailed,
            format!("read owned Windows sandbox state directory failed: {error}"),
        )
    })? {
        let entry = entry.map_err(|error| {
            SetupError::new(
                SetupErrorCode::IoFailed,
                format!("read owned Windows sandbox state entry failed: {error}"),
            )
        })?;
        if !is_atomic_private_temp_name(&entry.file_name()) {
            continue;
        }
        let entry_path = entry.path();
        reject_reparse_point(&entry_path, false)?;
        let file_type = entry.file_type().map_err(|error| {
            SetupError::new(
                SetupErrorCode::IoFailed,
                format!(
                    "inspect interrupted HBS private-state write {} failed: {error}",
                    entry_path.display()
                ),
            )
        })?;
        if !file_type.is_file() {
            return Err(SetupError::new(
                SetupErrorCode::ControlDirectoryUnsafe,
                format!(
                    "interrupted HBS private-state write is not a regular file: {}",
                    entry_path.display()
                ),
            ));
        }
        paths.push(entry_path);
    }
    Ok(paths)
}

fn atomic_write_temp_paths(path: &Path) -> SetupResult<Vec<std::path::PathBuf>> {
    let mut paths = Vec::new();
    for entry in fs::read_dir(path).map_err(|error| {
        SetupError::new(
            SetupErrorCode::IoFailed,
            format!("read Windows sandbox state directory failed: {error}"),
        )
    })? {
        let entry = entry.map_err(|error| {
            SetupError::new(
                SetupErrorCode::IoFailed,
                format!("read Windows sandbox state entry failed: {error}"),
            )
        })?;
        if !is_atomic_private_temp_name(&entry.file_name()) {
            return Ok(Vec::new());
        }
        let entry_path = entry.path();
        reject_reparse_point(&entry_path, false)?;
        let file_type = entry.file_type().map_err(|error| {
            SetupError::new(
                SetupErrorCode::IoFailed,
                format!(
                    "inspect interrupted HBS setup write {} failed: {error}",
                    entry_path.display()
                ),
            )
        })?;
        if !file_type.is_file() {
            return Ok(Vec::new());
        }
        paths.push(entry_path);
    }
    Ok(paths)
}

fn is_atomic_private_temp_name(name: &OsStr) -> bool {
    let Some(name) = name.to_str() else {
        return false;
    };
    let Some(hex) = name
        .strip_prefix(ATOMIC_PRIVATE_TEMP_PREFIX)
        .and_then(|value| value.strip_suffix(ATOMIC_PRIVATE_TEMP_SUFFIX))
    else {
        return false;
    };
    hex.len() == ATOMIC_PRIVATE_TEMP_HEX_CHARS
        && hex
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

struct SecurityDescriptor {
    pointer: PSECURITY_DESCRIPTOR,
}

impl SecurityDescriptor {
    fn private_for_sid(owner_sid: &str) -> SetupResult<Self> {
        let sddl = wide(&format!(
            "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;{owner_sid})"
        ));
        let mut pointer = null_mut();
        if unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                SDDL_REVISION_1,
                &mut pointer,
                null_mut(),
            )
        } == 0
        {
            return Err(last_error(
                SetupErrorCode::AclProvisionFailed,
                "ConvertStringSecurityDescriptorToSecurityDescriptorW",
            ));
        }
        Ok(Self { pointer })
    }

    fn machine_setup_elevated() -> SetupResult<Self> {
        // The shared mutex is available to fully elevated Administrators and
        // SYSTEM only. It must never become a prerequisite for unelevated
        // per-user credential reads.
        let sddl = wide(MACHINE_SETUP_MUTEX_SDDL);
        let mut pointer = null_mut();
        if unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                SDDL_REVISION_1,
                &mut pointer,
                null_mut(),
            )
        } == 0
        {
            return Err(last_error(
                SetupErrorCode::AclProvisionFailed,
                "ConvertStringSecurityDescriptorToSecurityDescriptorW for machine setup mutex",
            ));
        }
        Ok(Self { pointer })
    }

    fn attributes(&self) -> SECURITY_ATTRIBUTES {
        SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: self.pointer,
            bInheritHandle: 0,
        }
    }

    fn apply_to_path(&self, path: &Path) -> SetupResult<()> {
        let mut present = 0;
        let mut defaulted = 0;
        let mut dacl = null_mut();
        if unsafe {
            GetSecurityDescriptorDacl(self.pointer, &mut present, &mut dacl, &mut defaulted)
        } == 0
            || present == 0
            || dacl.is_null()
        {
            return Err(last_error(
                SetupErrorCode::AclProvisionFailed,
                "GetSecurityDescriptorDacl",
            ));
        }
        let path_w = wide_path(path)?;
        let status = unsafe {
            SetNamedSecurityInfoW(
                path_w.as_ptr() as *mut u16,
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                null_mut(),
                null_mut(),
                dacl,
                null_mut(),
            )
        };
        if status != ERROR_SUCCESS {
            return Err(SetupError::new(
                SetupErrorCode::AclProvisionFailed,
                format!("SetNamedSecurityInfoW({}) failed: {status}", path.display()),
            ));
        }
        Ok(())
    }
}

impl Drop for SecurityDescriptor {
    fn drop(&mut self) {
        unsafe {
            if !self.pointer.is_null() {
                LocalFree(self.pointer as HLOCAL);
            }
        }
    }
}

pub(super) fn ensure_acl_requirement(requirement: &AclRequirement, sid: &[u8]) -> SetupResult<()> {
    ensure_acl_requirement_impl(requirement, sid, true)
}

pub(super) fn ensure_runtime_acl_requirement(
    requirement: &AclRequirement,
    sid: &[u8],
    accept_well_known_read: bool,
) -> SetupResult<()> {
    validate_sid(sid)?;
    reject_reparse_point(&requirement.path, false)?;
    if accept_well_known_read && requirement.access == AclAccess::AllowRead {
        let current = OwnedDacl::read_nullable(&requirement.path)?;
        if !current.dacl.is_null()
            && well_known_read_execute_allows_dacl(&current)?
            && !current.has_effective_deny_any(sid, READ_MASK)?
        {
            return Ok(());
        }
    }
    ensure_acl_requirement_impl(requirement, sid, true)
}

/// Keep newly created sandbox files usable and manageable by the real user. This grant is
/// only for the Host SID on validated elevated writable roots; it is never part
/// of the capability/sandbox-account write mask and does not change ownership.
pub(super) fn ensure_runtime_owner_workspace_access(
    path: &Path,
    owner_sid: &[u8],
) -> SetupResult<()> {
    validate_sid(owner_sid)?;
    reject_reparse_point(path, false)?;
    let is_directory = file_attributes(path)? & FILE_ATTRIBUTE_DIRECTORY != 0;
    let inheritance = if is_directory {
        OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE
    } else {
        0
    };
    let current = OwnedDacl::read_nullable(path)?;
    if current.dacl.is_null() {
        materialize_null_dacl(path, inheritance)?;
        drop(current);
        return ensure_runtime_owner_workspace_access(path, owner_sid);
    }
    if current.has_effective_deny_any(owner_sid, OWNER_WORKSPACE_ACCESS_MASK)? {
        return Err(SetupError::new(
            SetupErrorCode::AclValidationFailed,
            "the real user's workspace access is explicitly denied",
        ));
    }
    if current.has_effective_entry(owner_sid, OWNER_WORKSPACE_ACCESS_MASK, false, is_directory)? {
        return Ok(());
    }
    apply_acl_entry(
        path,
        owner_sid,
        GRANT_ACCESS,
        OWNER_WORKSPACE_ACCESS_MASK,
        inheritance,
        &current,
    )?;
    let readback = OwnedDacl::read(path)?;
    if !readback.has_effective_entry(owner_sid, OWNER_WORKSPACE_ACCESS_MASK, false, is_directory)? {
        return Err(SetupError::new(
            SetupErrorCode::AclValidationFailed,
            "real-user workspace-access grant did not survive read-back",
        )
        .with_runtime_acl_phase(RuntimeAclFailurePhase::Verification));
    }
    Ok(())
}

fn ensure_acl_requirement_impl(
    requirement: &AclRequirement,
    sid: &[u8],
    reject_reparse: bool,
) -> SetupResult<()> {
    if reject_reparse {
        reject_reparse_point(&requirement.path, false)?;
    }
    validate_sid(sid)?;
    if verify_acl_requirement_impl(requirement, sid, reject_reparse).is_ok() {
        return Ok(());
    }

    let current = OwnedDacl::read_nullable(&requirement.path)
        .map_err(|error| error.with_runtime_acl_phase(RuntimeAclFailurePhase::Inspection))?;
    let (mode, mask) = access_mode_and_mask(requirement.access);
    let attributes = file_attributes(&requirement.path)
        .map_err(|error| error.with_runtime_acl_phase(RuntimeAclFailurePhase::Inspection))?;
    let inheritance = if attributes & FILE_ATTRIBUTE_DIRECTORY != 0 {
        OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE
    } else {
        0
    };
    if current.dacl.is_null() {
        materialize_null_dacl(&requirement.path, inheritance)?;
        drop(current);
        return ensure_acl_requirement_impl(requirement, sid, reject_reparse);
    }
    apply_acl_entry(&requirement.path, sid, mode, mask, inheritance, &current)?;
    verify_acl_requirement_impl(requirement, sid, reject_reparse)
        .map_err(|error| error.with_runtime_acl_phase(RuntimeAclFailurePhase::Verification))
}

fn apply_acl_entry(
    path: &Path,
    sid: &[u8],
    mode: i32,
    mask: u32,
    inheritance: u32,
    current: &OwnedDacl,
) -> SetupResult<()> {
    let explicit = EXPLICIT_ACCESS_W {
        grfAccessPermissions: mask,
        grfAccessMode: mode,
        grfInheritance: inheritance,
        Trustee: TRUSTEE_W {
            pMultipleTrustee: null_mut(),
            MultipleTrusteeOperation: 0,
            TrusteeForm: TRUSTEE_IS_SID,
            TrusteeType: TRUSTEE_IS_UNKNOWN,
            ptstrName: sid.as_ptr() as *mut u16,
        },
    };
    let mut new_dacl = null_mut();
    let status = unsafe { SetEntriesInAclW(1, &explicit, current.dacl, &mut new_dacl) };
    if status != ERROR_SUCCESS {
        return Err(SetupError::new(
            SetupErrorCode::AclProvisionFailed,
            format!(
                "SetEntriesInAclW({}, 0x{mask:08x}) failed: {status}",
                path.display()
            ),
        )
        .with_runtime_acl_diagnostic(RuntimeAclFailurePhase::Composition, status));
    }
    if new_dacl.is_null() {
        return Err(SetupError::new(
            SetupErrorCode::AclProvisionFailed,
            "SetEntriesInAclW returned a null DACL",
        )
        .with_runtime_acl_phase(RuntimeAclFailurePhase::Composition));
    }
    let path_w = wide_path(path)?;
    let apply_status = unsafe {
        SetNamedSecurityInfoW(
            path_w.as_ptr() as *mut u16,
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            null_mut(),
            null_mut(),
            new_dacl,
            null_mut(),
        )
    };
    unsafe {
        LocalFree(new_dacl as HLOCAL);
    }
    if apply_status != ERROR_SUCCESS {
        // Unlike the historical Codex helper, a failed deny/allow write is never reported as Ok.
        return Err(SetupError::new(
            SetupErrorCode::AclProvisionFailed,
            format!(
                "SetNamedSecurityInfoW({}, 0x{mask:08x}) failed: {apply_status}",
                path.display()
            ),
        )
        .with_runtime_acl_diagnostic(RuntimeAclFailurePhase::Application, apply_status));
    }
    Ok(())
}

fn materialize_null_dacl(path: &Path, inheritance: u32) -> SetupResult<()> {
    let everyone_sid = accounts::sid_from_string(EVERYONE_SID)?;
    let everyone_full_access = EXPLICIT_ACCESS_W {
        // A NULL DACL means unrestricted access. Materialize that semantic as
        // an explicit Everyone allow before adding a narrower capability deny.
        grfAccessPermissions: FILE_ALL_ACCESS,
        grfAccessMode: SET_ACCESS,
        grfInheritance: inheritance,
        Trustee: TRUSTEE_W {
            pMultipleTrustee: null_mut(),
            MultipleTrusteeOperation: 0,
            TrusteeForm: TRUSTEE_IS_SID,
            TrusteeType: TRUSTEE_IS_UNKNOWN,
            ptstrName: everyone_sid.as_ptr() as *mut u16,
        },
    };
    let mut new_dacl = null_mut();
    let status = unsafe { SetEntriesInAclW(1, &everyone_full_access, null_mut(), &mut new_dacl) };
    if status != ERROR_SUCCESS || new_dacl.is_null() {
        return Err(SetupError::new(
            SetupErrorCode::AclProvisionFailed,
            format!(
                "materialize NULL DACL at {} failed: {status}",
                path.display()
            ),
        )
        .with_runtime_acl_diagnostic(RuntimeAclFailurePhase::Composition, status));
    }
    let path_w = wide_path(path)?;
    let apply_status = unsafe {
        SetNamedSecurityInfoW(
            path_w.as_ptr() as *mut u16,
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            null_mut(),
            null_mut(),
            new_dacl,
            null_mut(),
        )
    };
    unsafe { LocalFree(new_dacl as HLOCAL) };
    if apply_status != ERROR_SUCCESS {
        return Err(SetupError::new(
            SetupErrorCode::AclProvisionFailed,
            format!(
                "apply materialized DACL at {} failed: {apply_status}",
                path.display()
            ),
        )
        .with_runtime_acl_diagnostic(RuntimeAclFailurePhase::Application, apply_status));
    }
    let dacl = OwnedDacl::read(path)
        .map_err(|error| error.with_runtime_acl_phase(RuntimeAclFailurePhase::Verification))?;
    if !dacl.has_exact_allow(&everyone_sid, FILE_ALL_ACCESS, inheritance != 0)? {
        return Err(SetupError::new(
            SetupErrorCode::AclValidationFailed,
            format!(
                "materialized DACL at {} lost Everyone access",
                path.display()
            ),
        )
        .with_runtime_acl_phase(RuntimeAclFailurePhase::Verification));
    }
    Ok(())
}

/// Returns whether the target grants read/execute to a well-known group that
/// contains both dedicated HBS sandbox accounts.
fn well_known_read_execute_allows_dacl(dacl: &OwnedDacl) -> SetupResult<bool> {
    let subjects = WELL_KNOWN_READ_SUBJECT_SIDS
        .iter()
        .map(|value| accounts::sid_from_string(value))
        .collect::<SetupResult<Vec<_>>>()?;
    dacl.has_effective_allow_for_any(&subjects, READ_MASK)
}

pub(super) fn path_has_everyone_write_allow(path: &Path) -> SetupResult<bool> {
    let everyone = accounts::sid_from_string(EVERYONE_SID)?;
    let dacl = OwnedDacl::read_nullable(path)?;
    Ok(if dacl.dacl.is_null() {
        true
    } else {
        dacl.has_effective_allow_any(&everyone, EVERYONE_WRITE_PROBE_MASK)?
    })
}

pub(super) fn verify_acl_requirement(requirement: &AclRequirement, sid: &[u8]) -> SetupResult<()> {
    verify_acl_requirement_impl(requirement, sid, true)
}

fn verify_acl_requirement_impl(
    requirement: &AclRequirement,
    sid: &[u8],
    reject_reparse: bool,
) -> SetupResult<()> {
    if reject_reparse {
        reject_reparse_point(&requirement.path, false)?;
    }
    let dacl = OwnedDacl::read(&requirement.path)?;
    let read_back_matches = acl_requirement_matches(
        &dacl,
        requirement.access,
        sid,
        file_attributes(&requirement.path)? & FILE_ATTRIBUTE_DIRECTORY != 0,
    )?;
    if !read_back_matches {
        return Err(SetupError::new(
            SetupErrorCode::AclValidationFailed,
            format!(
                "ACL read-back failed for {} ({:?})",
                requirement.path.display(),
                requirement.access
            ),
        ));
    }
    Ok(())
}

fn acl_requirement_matches(
    dacl: &OwnedDacl,
    access: AclAccess,
    sid: &[u8],
    is_directory: bool,
) -> SetupResult<bool> {
    let (_, mask) = access_mode_and_mask(access);
    let deny = matches!(access, AclAccess::DenyRead | AclAccess::DenyWrite);
    match access {
        AclAccess::AllowRead => Ok(dacl.has_effective_entry(sid, mask, false, is_directory)?
            && !dacl.has_effective_deny_any(sid, mask)?),
        AclAccess::AllowWrite => dacl.has_safe_effective_allow_write(sid, mask, is_directory),
        AclAccess::DenyRead | AclAccess::DenyWrite => {
            dacl.has_effective_entry(sid, mask, deny, is_directory)
        }
    }
}

/// Removes explicit basic allow/deny ACEs for exactly one HBS-owned SID while
/// preserving inherited ACEs for that SID and every ACE for other principals.
/// Runtime reconciliation immediately reapplies the current plan for this SID
/// after stale deny-read paths are repaired.
pub(super) fn revoke_runtime_acl_entries_for_sid(path: &Path, sid: &[u8]) -> SetupResult<()> {
    validate_sid(sid)?;
    if !path.try_exists().map_err(|error| {
        SetupError::new(
            SetupErrorCode::AclProvisionFailed,
            format!(
                "inspect stale runtime ACL path {} failed: {error}",
                path.display()
            ),
        )
    })? {
        return Ok(());
    }
    let current = OwnedDacl::read_nullable(path)?;
    if current.dacl.is_null() || !current.has_explicit_basic_access_ace_for_sid(sid)? {
        return Ok(());
    }
    // REVOKE_ACCESS removes allow ACEs only; it cannot clear the explicit deny
    // ACEs used by stale deny-read state. Rebuild the existing ACL byte-for-byte
    // except for this SID's explicit basic access ACEs. Inherited and specialized
    // ACEs remain untouched.
    let mut rebuilt = current.copy_without_explicit_basic_access_aces_for_sid(sid)?;
    let new_dacl = rebuilt.as_mut_ptr().cast::<ACL>();
    let path_w = wide_path(path)?;
    let apply_status = unsafe {
        SetNamedSecurityInfoW(
            path_w.as_ptr() as *mut u16,
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            null_mut(),
            null_mut(),
            new_dacl,
            null_mut(),
        )
    };
    if apply_status != ERROR_SUCCESS {
        return Err(SetupError::new(
            SetupErrorCode::AclProvisionFailed,
            format!(
                "apply stale runtime ACL revocation at {} failed: {apply_status}",
                path.display()
            ),
        )
        .with_runtime_acl_diagnostic(RuntimeAclFailurePhase::Application, apply_status));
    }
    let readback = OwnedDacl::read_nullable(path)?;
    if !readback.dacl.is_null() && readback.has_explicit_basic_access_ace_for_sid(sid)? {
        return Err(SetupError::new(
            SetupErrorCode::AclValidationFailed,
            format!(
                "stale runtime ACL revocation read-back failed for {}",
                path.display()
            ),
        )
        .with_runtime_acl_phase(RuntimeAclFailurePhase::Verification));
    }
    Ok(())
}

/// Replaces every explicit access-control entry for one exact SID with the
/// read/execute grant used by the Codex sandbox runner boundary. `SET_ACCESS`
/// is intentional here: unlike `REVOKE_ACCESS`, it discards both historical
/// allow and deny access-control information for this trustee. That is needed
/// to repair the legacy HBS runner `DenyWrite` ACE whose generic mask also
/// denied READ_CONTROL and SYNCHRONIZE.
pub(super) fn replace_acl_entries_for_sid_with_read_execute(
    path: &Path,
    sid: &[u8],
) -> SetupResult<()> {
    validate_sid(sid)?;
    let current = OwnedDacl::read(path)?;
    let attributes = file_attributes(path)?;
    let inheritance = if attributes & FILE_ATTRIBUTE_DIRECTORY != 0 {
        OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE
    } else {
        0
    };
    let explicit = EXPLICIT_ACCESS_W {
        grfAccessPermissions: READ_MASK,
        grfAccessMode: SET_ACCESS,
        grfInheritance: inheritance,
        Trustee: TRUSTEE_W {
            pMultipleTrustee: null_mut(),
            MultipleTrusteeOperation: 0,
            TrusteeForm: TRUSTEE_IS_SID,
            TrusteeType: TRUSTEE_IS_UNKNOWN,
            ptstrName: sid.as_ptr() as *mut u16,
        },
    };
    let mut new_dacl = null_mut();
    let status = unsafe { SetEntriesInAclW(1, &explicit, current.dacl, &mut new_dacl) };
    if status != ERROR_SUCCESS || new_dacl.is_null() {
        if !new_dacl.is_null() {
            unsafe { LocalFree(new_dacl as HLOCAL) };
        }
        return Err(SetupError::new(
            SetupErrorCode::AclProvisionFailed,
            format!(
                "replace runner ACL entries at {} failed: {status}",
                path.display()
            ),
        ));
    }
    let path_w = wide_path(path)?;
    let apply_status = unsafe {
        SetNamedSecurityInfoW(
            path_w.as_ptr() as *mut u16,
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            null_mut(),
            null_mut(),
            new_dacl,
            null_mut(),
        )
    };
    unsafe { LocalFree(new_dacl as HLOCAL) };
    if apply_status != ERROR_SUCCESS {
        return Err(SetupError::new(
            SetupErrorCode::AclProvisionFailed,
            format!(
                "apply runner ACL replacement at {} failed: {apply_status}",
                path.display()
            ),
        ));
    }
    let readback = OwnedDacl::read(path)?;
    let require_inheritance = attributes & FILE_ATTRIBUTE_DIRECTORY != 0;
    if !readback.has_effective_entry(sid, READ_MASK, false, require_inheritance)?
        || readback.has_effective_deny_any(sid, READ_MASK)?
    {
        return Err(SetupError::new(
            SetupErrorCode::AclValidationFailed,
            format!(
                "runner ACL replacement at {} did not converge to read/execute",
                path.display()
            ),
        ));
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LegacyBaseAclPathState {
    LegacyDenyWrite,
    NeedsReadExecuteReplacement,
    ReadExecuteOnly,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct SidAceRecord {
    ace_type: u8,
    ace_flags: u8,
    mask: u32,
}

/// Migrates only the two authenticated legacy bundle paths. Both paths are
/// classified before the first mutation, and each may already be in the final
/// RX state after an interrupted earlier attempt. `SET_ACCESS` remains scoped
/// to the HBS sandbox-group SID, preserving every other principal and avoiding
/// the deny-ACE ambiguity of `REVOKE_ACCESS`.
pub(super) fn migrate_legacy_base_acl_entries(
    bundle_root: &Path,
    runner_path: &Path,
    sandbox_group_sid: &[u8],
) -> SetupResult<()> {
    reject_reparse_point(bundle_root, true)?;
    reject_reparse_point(runner_path, false)?;
    let root_state = classify_legacy_base_acl_path(bundle_root, sandbox_group_sid)?;
    let runner_state = classify_legacy_base_acl_path(runner_path, sandbox_group_sid)?;

    if root_state != LegacyBaseAclPathState::ReadExecuteOnly {
        replace_acl_entries_for_sid_with_read_execute(bundle_root, sandbox_group_sid)?;
    }
    if runner_state != LegacyBaseAclPathState::ReadExecuteOnly {
        replace_acl_entries_for_sid_with_read_execute(runner_path, sandbox_group_sid)?;
    }
    verify_read_execute_only_for_sid(bundle_root, sandbox_group_sid)?;
    verify_read_execute_only_for_sid(runner_path, sandbox_group_sid)
}

fn classify_legacy_base_acl_path(
    path: &Path,
    sandbox_group_sid: &[u8],
) -> SetupResult<LegacyBaseAclPathState> {
    let dacl = OwnedDacl::read(path)?;
    let is_directory = file_attributes(path)? & FILE_ATTRIBUTE_DIRECTORY != 0;
    let actual = dacl.basic_aces_for_sid(sandbox_group_sid)?;
    if exact_sid_aces(&actual, &legacy_sid_aces(is_directory)) {
        return Ok(LegacyBaseAclPathState::LegacyDenyWrite);
    }
    if exact_sid_aces(&actual, &migrated_sid_aces(is_directory)) {
        return Ok(LegacyBaseAclPathState::ReadExecuteOnly);
    }
    // Crash-safe midpoint: replacing the root propagates its new inheritable RX
    // ACE to the child before the runner receives its own explicit RX ACE.
    if !is_directory && exact_sid_aces(&actual, &inherited_rx_sid_aces()) {
        return Ok(LegacyBaseAclPathState::NeedsReadExecuteReplacement);
    }
    Err(SetupError::new(
        SetupErrorCode::AclValidationFailed,
        format!(
            "legacy HBS base ACL at {} is not an exact supported old, interrupted, or migrated HBS-group ACE set",
            path.display()
        ),
    ))
}

fn verify_read_execute_only_for_sid(path: &Path, sandbox_group_sid: &[u8]) -> SetupResult<()> {
    let dacl = OwnedDacl::read(path)?;
    let is_directory = file_attributes(path)? & FILE_ATTRIBUTE_DIRECTORY != 0;
    let actual = dacl.basic_aces_for_sid(sandbox_group_sid)?;
    if !exact_sid_aces(&actual, &migrated_sid_aces(is_directory)) {
        return Err(SetupError::new(
            SetupErrorCode::AclValidationFailed,
            format!(
                "legacy HBS base ACL migration at {} did not converge to its exact HBS-group RX ACE set",
                path.display()
            ),
        ));
    }
    Ok(())
}

fn exact_sid_aces(actual: &[SidAceRecord], expected: &[SidAceRecord]) -> bool {
    let mut actual = actual.to_vec();
    let mut expected = expected.to_vec();
    actual.sort();
    expected.sort();
    actual == expected
}

fn legacy_sid_aces(is_directory: bool) -> Vec<SidAceRecord> {
    if is_directory {
        vec![
            sid_ace(ACCESS_ALLOWED_ACE_TYPE, inheritance_flags(), READ_MASK),
            sid_ace(ACCESS_DENIED_ACE_TYPE, 0, DENY_WRITE_OBJECT_MASK),
            sid_ace(
                ACCESS_DENIED_ACE_TYPE,
                inheritance_flags() | INHERIT_ONLY_ACE,
                DENY_WRITE_MASK,
            ),
        ]
    } else {
        vec![
            sid_ace(ACCESS_ALLOWED_ACE_TYPE, INHERITED_ACE, READ_MASK),
            sid_ace(
                ACCESS_DENIED_ACE_TYPE,
                INHERITED_ACE,
                DENY_WRITE_OBJECT_MASK,
            ),
        ]
    }
}

fn inherited_rx_sid_aces() -> Vec<SidAceRecord> {
    vec![sid_ace(ACCESS_ALLOWED_ACE_TYPE, INHERITED_ACE, READ_MASK)]
}

fn migrated_sid_aces(is_directory: bool) -> Vec<SidAceRecord> {
    if is_directory {
        vec![sid_ace(
            ACCESS_ALLOWED_ACE_TYPE,
            inheritance_flags(),
            READ_MASK,
        )]
    } else {
        vec![
            sid_ace(ACCESS_ALLOWED_ACE_TYPE, 0, READ_MASK),
            sid_ace(ACCESS_ALLOWED_ACE_TYPE, INHERITED_ACE, READ_MASK),
        ]
    }
}

const fn inheritance_flags() -> u8 {
    (OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE) as u8
}

const fn sid_ace(ace_type: u8, ace_flags: u8, mask: u32) -> SidAceRecord {
    SidAceRecord {
        ace_type,
        ace_flags,
        mask,
    }
}

fn access_mode_and_mask(access: AclAccess) -> (i32, u32) {
    match access {
        AclAccess::AllowRead => (SET_ACCESS, READ_MASK),
        AclAccess::AllowWrite => (SET_ACCESS, WRITE_MASK),
        AclAccess::DenyRead => (DENY_ACCESS, DENY_READ_MASK),
        AclAccess::DenyWrite => (DENY_ACCESS, DENY_WRITE_MASK),
    }
}

struct OwnedDacl {
    dacl: *mut ACL,
    owner: *mut c_void,
    descriptor: *mut c_void,
}

impl OwnedDacl {
    fn read(path: &Path) -> SetupResult<Self> {
        let dacl = Self::read_nullable(path)?;
        if dacl.dacl.is_null() {
            return Err(SetupError::new(
                SetupErrorCode::AclValidationFailed,
                format!("{} has a NULL DACL", path.display()),
            ));
        }
        Ok(dacl)
    }

    fn read_nullable(path: &Path) -> SetupResult<Self> {
        let path_w = wide_path(path)?;
        let mut dacl = null_mut();
        let mut owner = null_mut();
        let mut descriptor = null_mut();
        let status = unsafe {
            GetNamedSecurityInfoW(
                path_w.as_ptr(),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION | OWNER_SECURITY_INFORMATION,
                &mut owner,
                null_mut(),
                &mut dacl,
                null_mut(),
                &mut descriptor,
            )
        };
        if status != ERROR_SUCCESS || descriptor.is_null() {
            return Err(SetupError::new(
                SetupErrorCode::AclValidationFailed,
                format!("GetNamedSecurityInfoW({}) failed: {status}", path.display()),
            )
            .with_runtime_acl_diagnostic(RuntimeAclFailurePhase::Inspection, status));
        }
        if owner.is_null() {
            unsafe { LocalFree(descriptor as HLOCAL) };
            return Err(SetupError::new(
                SetupErrorCode::AclValidationFailed,
                format!("{} has no owner SID", path.display()),
            )
            .with_runtime_acl_phase(RuntimeAclFailurePhase::Inspection));
        }
        Ok(Self {
            dacl,
            owner,
            descriptor,
        })
    }

    fn owner_matches(&self, expected_owner: &[u8]) -> SetupResult<bool> {
        validate_sid(expected_owner)?;
        Ok(unsafe { EqualSid(self.owner, expected_owner.as_ptr() as *mut c_void) } != 0)
    }

    fn owner_matches_any(&self, expected_owners: &[&[u8]]) -> SetupResult<bool> {
        for owner in expected_owners {
            if self.owner_matches(owner)? {
                return Ok(true);
            }
        }
        Ok(false)
    }

    fn dacl_is_protected(&self) -> SetupResult<bool> {
        let mut control = 0_u16;
        let mut revision = 0_u32;
        if unsafe { GetSecurityDescriptorControl(self.descriptor, &mut control, &mut revision) }
            == 0
        {
            return Err(last_error(
                SetupErrorCode::AclValidationFailed,
                "GetSecurityDescriptorControl",
            ));
        }
        Ok(control & SE_DACL_PROTECTED != 0)
    }

    fn basic_aces_for_sid(&self, sid: &[u8]) -> SetupResult<Vec<SidAceRecord>> {
        validate_sid(sid)?;
        let mut records = Vec::new();
        for index in 0..self.ace_count()? {
            let mut ace = null_mut();
            if unsafe { GetAce(self.dacl, index, &mut ace) } == 0 || ace.is_null() {
                return Err(last_error(SetupErrorCode::AclValidationFailed, "GetAce"));
            }
            let header = unsafe { &*(ace as *const AceHeader) };
            if !matches!(
                header.ace_type,
                ACCESS_ALLOWED_ACE_TYPE | ACCESS_DENIED_ACE_TYPE
            ) {
                // Legacy migration is intentionally limited to the ordinary
                // allow/deny ACL shape emitted by the old HBS setup. Object,
                // callback, compound, or other specialized ACEs have
                // type-specific SID layouts and semantics; ignoring one could
                // hide extra HBS-group authority from exact readback. Reject
                // the whole path before any mutation instead. Ordinary basic
                // ACEs for every unrelated principal remain untouched by the
                // SID-scoped SET_ACCESS replacement.
                return Err(SetupError::new(
                    SetupErrorCode::AclValidationFailed,
                    "legacy HBS base ACL contains an unsupported ACE type",
                ));
            }
            let entry = unsafe { &*(ace as *const BasicAce) };
            let entry_sid = &entry.sid_start as *const u32 as *mut c_void;
            if unsafe { EqualSid(entry_sid, sid.as_ptr() as *mut c_void) } != 0 {
                records.push(SidAceRecord {
                    ace_type: header.ace_type,
                    ace_flags: header.ace_flags,
                    mask: entry.mask,
                });
            }
        }
        Ok(records)
    }

    fn copy_without_explicit_basic_access_aces_for_sid(&self, sid: &[u8]) -> SetupResult<Vec<u32>> {
        validate_sid(sid)?;
        let info = self.size_information()?;
        let byte_capacity = (info.AclBytesInUse as usize).max(size_of::<ACL>());
        let word_size = size_of::<u32>();
        let word_count = byte_capacity.saturating_add(word_size - 1) / word_size;
        let mut rebuilt = vec![0_u32; word_count];
        let rebuilt_bytes =
            u32::try_from(rebuilt.len().saturating_mul(word_size)).map_err(|_| {
                SetupError::new(
                    SetupErrorCode::AclProvisionFailed,
                    "stale runtime ACL size exceeds the supported Windows ACL range",
                )
            })?;
        let revision = u32::from(unsafe { (*self.dacl).AclRevision });
        let rebuilt_dacl = rebuilt.as_mut_ptr().cast::<ACL>();
        if unsafe { InitializeAcl(rebuilt_dacl, rebuilt_bytes, revision) } == 0 {
            return Err(last_error(
                SetupErrorCode::AclProvisionFailed,
                "InitializeAcl for stale runtime ACL repair",
            ));
        }

        let mut removed = false;
        for index in 0..info.AceCount {
            let mut ace = null_mut();
            if unsafe { GetAce(self.dacl, index, &mut ace) } == 0 || ace.is_null() {
                return Err(last_error(SetupErrorCode::AclValidationFailed, "GetAce"));
            }
            let header = unsafe { &*(ace as *const AceHeader) };
            let remove = matches!(
                header.ace_type,
                ACCESS_ALLOWED_ACE_TYPE | ACCESS_DENIED_ACE_TYPE
            ) && header.ace_flags & INHERITED_ACE == 0
                && unsafe {
                    let entry = &*(ace as *const BasicAce);
                    let entry_sid = &entry.sid_start as *const u32 as *mut c_void;
                    EqualSid(entry_sid, sid.as_ptr() as *mut c_void) != 0
                };
            if remove {
                removed = true;
                continue;
            }
            if unsafe {
                AddAce(
                    rebuilt_dacl,
                    revision,
                    u32::MAX,
                    ace,
                    u32::from(header.ace_size),
                )
            } == 0
            {
                return Err(last_error(
                    SetupErrorCode::AclProvisionFailed,
                    "AddAce for stale runtime ACL repair",
                ));
            }
        }
        if !removed {
            return Err(SetupError::new(
                SetupErrorCode::AclValidationFailed,
                "stale runtime ACL repair found no explicit HBS SID ACE",
            ));
        }
        Ok(rebuilt)
    }

    fn has_explicit_basic_access_ace_for_sid(&self, sid: &[u8]) -> SetupResult<bool> {
        validate_sid(sid)?;
        for index in 0..self.ace_count()? {
            let mut ace = null_mut();
            if unsafe { GetAce(self.dacl, index, &mut ace) } == 0 || ace.is_null() {
                return Err(last_error(SetupErrorCode::AclValidationFailed, "GetAce"));
            }
            let header = unsafe { &*(ace as *const AceHeader) };
            if !matches!(
                header.ace_type,
                ACCESS_ALLOWED_ACE_TYPE | ACCESS_DENIED_ACE_TYPE
            ) || header.ace_flags & INHERITED_ACE != 0
            {
                continue;
            }
            let entry = unsafe { &*(ace as *const BasicAce) };
            let entry_sid = &entry.sid_start as *const u32 as *mut c_void;
            if unsafe { EqualSid(entry_sid, sid.as_ptr() as *mut c_void) } != 0 {
                return Ok(true);
            }
        }
        Ok(false)
    }

    fn ace_count(&self) -> SetupResult<u32> {
        Ok(self.size_information()?.AceCount)
    }

    fn size_information(&self) -> SetupResult<ACL_SIZE_INFORMATION> {
        let mut info: ACL_SIZE_INFORMATION = unsafe { zeroed() };
        if unsafe {
            GetAclInformation(
                self.dacl,
                &mut info as *mut _ as *mut c_void,
                size_of::<ACL_SIZE_INFORMATION>() as u32,
                AclSizeInformation,
            )
        } == 0
        {
            return Err(last_error(
                SetupErrorCode::AclValidationFailed,
                "GetAclInformation",
            ));
        }
        Ok(info)
    }

    fn has_exact_allow(
        &self,
        sid: &[u8],
        mask: u32,
        require_inheritance: bool,
    ) -> SetupResult<bool> {
        self.find_ace(sid, mask, false, require_inheritance, true)
    }

    fn has_strict_explicit_allow(
        &self,
        sid: &[u8],
        mask: u32,
        inherit_to_children: bool,
    ) -> SetupResult<bool> {
        validate_sid(sid)?;
        let expected_flags = if inherit_to_children {
            (OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE) as u8
        } else {
            0
        };
        for index in 0..self.ace_count()? {
            let mut ace = null_mut();
            if unsafe { GetAce(self.dacl, index, &mut ace) } == 0 || ace.is_null() {
                return Err(last_error(SetupErrorCode::AclValidationFailed, "GetAce"));
            }
            let header = unsafe { &*(ace as *const AceHeader) };
            if header.ace_type != ACCESS_ALLOWED_ACE_TYPE || header.ace_flags != expected_flags {
                continue;
            }
            let entry = unsafe { &*(ace as *const BasicAce) };
            let entry_sid = &entry.sid_start as *const u32 as *mut c_void;
            if unsafe { EqualSid(entry_sid, sid.as_ptr() as *mut c_void) } != 0
                && entry.mask == mask
            {
                return Ok(true);
            }
        }
        Ok(false)
    }

    fn has_effective_entry(
        &self,
        sid: &[u8],
        mask: u32,
        deny: bool,
        require_explicit_directory_inheritance: bool,
    ) -> SetupResult<bool> {
        validate_sid(sid)?;
        let count = self.ace_count()?;
        let expected_type = if deny {
            ACCESS_DENIED_ACE_TYPE
        } else {
            ACCESS_ALLOWED_ACE_TYPE
        };
        let mut applies_to_object = false;
        let mut propagates_to_children = false;
        for index in 0..count {
            let mut ace = null_mut();
            if unsafe { GetAce(self.dacl, index, &mut ace) } == 0 || ace.is_null() {
                return Err(last_error(SetupErrorCode::AclValidationFailed, "GetAce"));
            }
            let header = unsafe { &*(ace as *const AceHeader) };
            if header.ace_type != expected_type
                || (require_explicit_directory_inheritance && header.ace_flags & INHERITED_ACE != 0)
            {
                continue;
            }
            let entry = unsafe { &*(ace as *const BasicAce) };
            let entry_sid = &entry.sid_start as *const u32 as *mut c_void;
            if unsafe { EqualSid(entry_sid, sid.as_ptr() as *mut c_void) } == 0
                || !access_mask_grants_mapped_required(entry.mask, mask)
            {
                continue;
            }
            if header.ace_flags & INHERIT_ONLY_ACE == 0 {
                applies_to_object = true;
            }
            if header.ace_flags as u32 & (OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE)
                == OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE
            {
                propagates_to_children = true;
            }
        }
        Ok(
            applies_to_object
                && (!require_explicit_directory_inheritance || propagates_to_children),
        )
    }

    fn has_safe_effective_allow_write(
        &self,
        sid: &[u8],
        required: u32,
        require_explicit_directory_inheritance: bool,
    ) -> SetupResult<bool> {
        validate_sid(sid)?;
        let count = self.ace_count()?;
        let mut required_found = false;
        for index in 0..count {
            let mut ace = null_mut();
            if unsafe { GetAce(self.dacl, index, &mut ace) } == 0 || ace.is_null() {
                return Err(last_error(SetupErrorCode::AclValidationFailed, "GetAce"));
            }
            let header = unsafe { &*(ace as *const AceHeader) };
            if header.ace_type != ACCESS_ALLOWED_ACE_TYPE
                || !ace_flags_satisfy_requirement(
                    header.ace_flags,
                    require_explicit_directory_inheritance,
                )
            {
                continue;
            }
            let entry = unsafe { &*(ace as *const BasicAce) };
            let entry_sid = &entry.sid_start as *const u32 as *mut c_void;
            if unsafe { EqualSid(entry_sid, sid.as_ptr() as *mut c_void) } == 0 {
                continue;
            }
            if entry.mask & FILE_DELETE_CHILD != 0 {
                return Ok(false);
            }
            required_found |= entry.mask & required == required;
        }
        Ok(required_found)
    }

    fn has_effective_allow_for_any(
        &self,
        subjects: &[Vec<u8>],
        required: u32,
    ) -> SetupResult<bool> {
        for subject in subjects {
            validate_sid(subject)?;
        }
        let count = self.ace_count()?;
        for index in 0..count {
            let mut ace = null_mut();
            if unsafe { GetAce(self.dacl, index, &mut ace) } == 0 || ace.is_null() {
                return Err(last_error(SetupErrorCode::AclValidationFailed, "GetAce"));
            }
            let header = unsafe { &*(ace as *const AceHeader) };
            if !is_effective_allow_ace(header.ace_type, header.ace_flags) {
                continue;
            }
            let entry = unsafe { &*(ace as *const BasicAce) };
            let entry_sid = &entry.sid_start as *const u32 as *mut c_void;
            let subject_matches = subjects.iter().any(
                |subject| unsafe { EqualSid(entry_sid, subject.as_ptr() as *mut c_void) } != 0,
            );
            if subject_matches && access_mask_grants_required(entry.mask, required) {
                return Ok(true);
            }
        }
        Ok(false)
    }

    fn has_effective_allow_any(&self, subject: &[u8], desired: u32) -> SetupResult<bool> {
        validate_sid(subject)?;
        let count = self.ace_count()?;
        for index in 0..count {
            let mut ace = null_mut();
            if unsafe { GetAce(self.dacl, index, &mut ace) } == 0 || ace.is_null() {
                return Err(last_error(SetupErrorCode::AclValidationFailed, "GetAce"));
            }
            let header = unsafe { &*(ace as *const AceHeader) };
            if !is_effective_allow_ace(header.ace_type, header.ace_flags) {
                continue;
            }
            let entry = unsafe { &*(ace as *const BasicAce) };
            let entry_sid = &entry.sid_start as *const u32 as *mut c_void;
            if unsafe { EqualSid(entry_sid, subject.as_ptr() as *mut c_void) } != 0
                && access_mask_grants_any(entry.mask, desired)
            {
                return Ok(true);
            }
        }
        Ok(false)
    }

    fn has_effective_deny_any(&self, subject: &[u8], desired: u32) -> SetupResult<bool> {
        validate_sid(subject)?;
        let count = self.ace_count()?;
        for index in 0..count {
            let mut ace = null_mut();
            if unsafe { GetAce(self.dacl, index, &mut ace) } == 0 || ace.is_null() {
                return Err(last_error(SetupErrorCode::AclValidationFailed, "GetAce"));
            }
            let header = unsafe { &*(ace as *const AceHeader) };
            if header.ace_type != ACCESS_DENIED_ACE_TYPE || header.ace_flags & INHERIT_ONLY_ACE != 0
            {
                continue;
            }
            let entry = unsafe { &*(ace as *const BasicAce) };
            let entry_sid = &entry.sid_start as *const u32 as *mut c_void;
            if unsafe { EqualSid(entry_sid, subject.as_ptr() as *mut c_void) } != 0
                && access_mask_grants_any(entry.mask, desired)
            {
                return Ok(true);
            }
        }
        Ok(false)
    }

    fn find_ace(
        &self,
        sid: &[u8],
        mask: u32,
        deny: bool,
        require_inheritance: bool,
        exact_mask: bool,
    ) -> SetupResult<bool> {
        validate_sid(sid)?;
        let count = self.ace_count()?;
        for index in 0..count {
            let mut ace = null_mut();
            if unsafe { GetAce(self.dacl, index, &mut ace) } == 0 || ace.is_null() {
                return Err(last_error(SetupErrorCode::AclValidationFailed, "GetAce"));
            }
            let header = unsafe { &*(ace as *const AceHeader) };
            let expected_type = if deny {
                ACCESS_DENIED_ACE_TYPE
            } else {
                ACCESS_ALLOWED_ACE_TYPE
            };
            if header.ace_type != expected_type
                || !ace_flags_satisfy_requirement(header.ace_flags, require_inheritance)
            {
                continue;
            }
            let entry = unsafe { &*(ace as *const BasicAce) };
            let entry_sid = &entry.sid_start as *const u32 as *mut c_void;
            if unsafe { EqualSid(entry_sid, sid.as_ptr() as *mut c_void) } == 0 {
                continue;
            }
            let mask_matches = if exact_mask {
                entry.mask & mask == mask
                    || (mask == FULL_CONTROL_MASK && entry.mask & GENERIC_ALL_MASK != 0)
            } else {
                entry.mask & mask == mask
            };
            let inheritance_matches = !require_inheritance
                || header.ace_flags as u32 & (OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE)
                    == OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE;
            if mask_matches && inheritance_matches {
                return Ok(true);
            }
        }
        Ok(false)
    }

    fn has_inherited_or_unexpected_ace(&self, expected: &[&[u8]]) -> SetupResult<bool> {
        let count = self.ace_count()?;
        for index in 0..count {
            let mut ace = null_mut();
            if unsafe { GetAce(self.dacl, index, &mut ace) } == 0 || ace.is_null() {
                return Err(last_error(SetupErrorCode::AclValidationFailed, "GetAce"));
            }
            let header = unsafe { &*(ace as *const AceHeader) };
            if header.ace_type != ACCESS_ALLOWED_ACE_TYPE
                || header.ace_flags & INHERITED_ACE != 0
                || header.ace_flags & INHERIT_ONLY_ACE != 0
            {
                return Ok(true);
            }
            let entry = unsafe { &*(ace as *const BasicAce) };
            let entry_sid = &entry.sid_start as *const u32 as *mut c_void;
            if !expected
                .iter()
                .any(|sid| unsafe { EqualSid(entry_sid, sid.as_ptr() as *mut c_void) } != 0)
            {
                return Ok(true);
            }
        }
        Ok(false)
    }
}

fn is_effective_allow_ace(ace_type: u8, ace_flags: u8) -> bool {
    ace_type == ACCESS_ALLOWED_ACE_TYPE && ace_flags & INHERIT_ONLY_ACE == 0
}

fn access_mask_grants_required(mut access_mask: u32, required_mask: u32) -> bool {
    let mapping = GENERIC_MAPPING {
        GenericRead: FILE_GENERIC_READ,
        GenericWrite: FILE_GENERIC_WRITE,
        GenericExecute: FILE_GENERIC_EXECUTE,
        GenericAll: FILE_ALL_ACCESS,
    };
    unsafe {
        MapGenericMask(&mut access_mask, &mapping);
    }
    access_mask & required_mask == required_mask
}

fn access_mask_grants_mapped_required(mut access_mask: u32, mut required_mask: u32) -> bool {
    let mapping = GENERIC_MAPPING {
        GenericRead: FILE_GENERIC_READ,
        GenericWrite: FILE_GENERIC_WRITE,
        GenericExecute: FILE_GENERIC_EXECUTE,
        GenericAll: FILE_ALL_ACCESS,
    };
    unsafe {
        MapGenericMask(&mut access_mask, &mapping);
        MapGenericMask(&mut required_mask, &mapping);
    }
    access_mask & required_mask == required_mask
}

fn access_mask_grants_any(mut access_mask: u32, desired_mask: u32) -> bool {
    let mapping = GENERIC_MAPPING {
        GenericRead: FILE_GENERIC_READ,
        GenericWrite: FILE_GENERIC_WRITE,
        GenericExecute: FILE_GENERIC_EXECUTE,
        GenericAll: FILE_ALL_ACCESS,
    };
    unsafe {
        MapGenericMask(&mut access_mask, &mapping);
    }
    access_mask & desired_mask != 0
}

impl Drop for OwnedDacl {
    fn drop(&mut self) {
        unsafe {
            if !self.descriptor.is_null() {
                LocalFree(self.descriptor as HLOCAL);
            }
        }
    }
}

#[repr(C)]
struct AceHeader {
    ace_type: u8,
    ace_flags: u8,
    ace_size: u16,
}

#[repr(C)]
struct BasicAce {
    header: AceHeader,
    mask: u32,
    sid_start: u32,
}

fn ace_flags_satisfy_requirement(flags: u8, require_explicit_directory_inheritance: bool) -> bool {
    if flags & INHERIT_ONLY_ACE != 0 {
        return false;
    }
    !require_explicit_directory_inheritance
        || (flags & INHERITED_ACE == 0
            && flags as u32 & (OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE)
                == OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE)
}

#[cfg(test)]
mod acl_mask_tests {
    use super::*;

    #[test]
    fn writable_root_allow_mask_never_grants_delete_child() {
        assert_eq!(WRITE_MASK & FILE_DELETE_CHILD, 0);
        assert_ne!(WRITE_MASK & DELETE, 0);
        assert_ne!(DENY_WRITE_MASK & FILE_DELETE_CHILD, 0);
    }

    #[test]
    fn directory_acl_readback_requires_explicit_object_and_container_inheritance() {
        assert!(!ace_flags_satisfy_requirement(0, true));
        assert!(!ace_flags_satisfy_requirement(
            OBJECT_INHERIT_ACE as u8,
            true
        ));
        assert!(!ace_flags_satisfy_requirement(
            (OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE) as u8 | INHERITED_ACE,
            true,
        ));
        assert!(!ace_flags_satisfy_requirement(
            (OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE) as u8 | INHERIT_ONLY_ACE,
            true,
        ));
        assert!(ace_flags_satisfy_requirement(
            (OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE) as u8,
            true,
        ));
        assert!(ace_flags_satisfy_requirement(0, false));
    }

    #[test]
    fn well_known_read_probe_matches_codex_subjects() {
        assert_eq!(
            WELL_KNOWN_READ_SUBJECT_SIDS,
            ["S-1-5-32-545", "S-1-5-11", "S-1-1-0"]
        );
    }

    #[test]
    fn effective_well_known_allow_requires_read_and_execute() {
        assert!(is_effective_allow_ace(ACCESS_ALLOWED_ACE_TYPE, 0));
        assert!(is_effective_allow_ace(
            ACCESS_ALLOWED_ACE_TYPE,
            INHERITED_ACE
        ));
        assert!(!is_effective_allow_ace(ACCESS_DENIED_ACE_TYPE, 0));
        assert!(!is_effective_allow_ace(
            ACCESS_ALLOWED_ACE_TYPE,
            INHERIT_ONLY_ACE
        ));
        assert!(access_mask_grants_required(
            FILE_GENERIC_READ | FILE_GENERIC_EXECUTE,
            READ_MASK,
        ));
        assert!(access_mask_grants_required(
            GENERIC_READ_MASK | GENERIC_EXECUTE_MASK,
            READ_MASK,
        ));
        assert!(!access_mask_grants_required(FILE_GENERIC_READ, READ_MASK,));
    }

    #[test]
    fn everyone_write_probe_matches_any_codex_write_bit() {
        assert!(access_mask_grants_any(
            FILE_WRITE_ATTRIBUTES,
            EVERYONE_WRITE_PROBE_MASK,
        ));
        assert!(access_mask_grants_any(
            0x4000_0000,
            EVERYONE_WRITE_PROBE_MASK,
        ));
        assert!(!access_mask_grants_any(
            FILE_GENERIC_READ,
            EVERYONE_WRITE_PROBE_MASK,
        ));
    }
}

pub(super) fn protect_machine(data: &[u8], entropy: &[u8]) -> SetupResult<Vec<u8>> {
    crypt_protect(data, entropy)
}

pub(super) fn unprotect_machine(data: &[u8], entropy: &[u8]) -> SetupResult<Vec<u8>> {
    crypt_unprotect(data, entropy)
}

fn crypt_protect(data: &[u8], entropy: &[u8]) -> SetupResult<Vec<u8>> {
    let mut input = blob(data);
    let mut entropy_blob = blob(entropy);
    let mut output = empty_blob();
    let ok = unsafe {
        CryptProtectData(
            &mut input,
            null(),
            &mut entropy_blob,
            null_mut(),
            null_mut(),
            CRYPTPROTECT_UI_FORBIDDEN | CRYPTPROTECT_LOCAL_MACHINE,
            &mut output,
        )
    };
    copy_and_free_crypt_output(ok, output, "CryptProtectData")
}

fn crypt_unprotect(data: &[u8], entropy: &[u8]) -> SetupResult<Vec<u8>> {
    let mut input = blob(data);
    let mut entropy_blob = blob(entropy);
    let mut output = empty_blob();
    let ok = unsafe {
        CryptUnprotectData(
            &mut input,
            null_mut(),
            &mut entropy_blob,
            null_mut(),
            null_mut(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };
    copy_and_free_crypt_output(ok, output, "CryptUnprotectData")
}

fn blob(data: &[u8]) -> CRYPT_INTEGER_BLOB {
    CRYPT_INTEGER_BLOB {
        cbData: data.len().min(u32::MAX as usize) as u32,
        pbData: data.as_ptr() as *mut u8,
    }
}

fn empty_blob() -> CRYPT_INTEGER_BLOB {
    CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: null_mut(),
    }
}

fn copy_and_free_crypt_output(
    ok: i32,
    output: CRYPT_INTEGER_BLOB,
    operation: &str,
) -> SetupResult<Vec<u8>> {
    if ok == 0 || output.pbData.is_null() || output.cbData == 0 {
        unsafe {
            if !output.pbData.is_null() {
                LocalFree(output.pbData as HLOCAL);
            }
        }
        return Err(last_error(
            SetupErrorCode::SecretProtectionFailed,
            operation,
        ));
    }
    let result =
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() };
    unsafe {
        LocalFree(output.pbData as HLOCAL);
    }
    Ok(result)
}

pub(super) fn random_hex(bytes: usize) -> SetupResult<String> {
    let mut value = vec![0u8; bytes];
    fill_random(&mut value)?;
    Ok(hex_encode(&value))
}

pub(super) fn random_password() -> SetupResult<String> {
    const ALPHABET: &[u8] =
        b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!@#$%^&*()-_=+";
    let mut random = [0u8; 32];
    fill_random(&mut random)?;
    let mut password = String::with_capacity(36);
    password.push_str("Aa7!");
    for byte in random {
        password.push(ALPHABET[byte as usize % ALPHABET.len()] as char);
    }
    Ok(password)
}

fn fill_random(buffer: &mut [u8]) -> SetupResult<()> {
    if buffer.len() > u32::MAX as usize
        || unsafe {
            BCryptGenRandom(
                null_mut(),
                buffer.as_mut_ptr(),
                buffer.len() as u32,
                BCRYPT_USE_SYSTEM_PREFERRED_RNG,
            )
        } != 0
    {
        return Err(SetupError::new(
            SetupErrorCode::Win32Failed,
            "BCryptGenRandom failed",
        ));
    }
    Ok(())
}

pub(super) fn hex_decode(value: &str) -> SetupResult<Vec<u8>> {
    if value.is_empty() || value.len() % 2 != 0 || value.len() > 256 * 1024 {
        return Err(SetupError::new(
            SetupErrorCode::SecretStateInvalid,
            "invalid DPAPI hex payload length",
        ));
    }
    let mut result = Vec::with_capacity(value.len() / 2);
    for pair in value.as_bytes().chunks_exact(2) {
        let high = hex_digit(pair[0])?;
        let low = hex_digit(pair[1])?;
        result.push((high << 4) | low);
    }
    Ok(result)
}

fn hex_digit(value: u8) -> SetupResult<u8> {
    match value {
        b'0'..=b'9' => Ok(value - b'0'),
        b'a'..=b'f' => Ok(value - b'a' + 10),
        b'A'..=b'F' => Ok(value - b'A' + 10),
        _ => Err(SetupError::new(
            SetupErrorCode::SecretStateInvalid,
            "invalid DPAPI hex payload",
        )),
    }
}

pub(super) fn atomic_write_private_file(path: &Path, bytes: &[u8]) -> SetupResult<()> {
    if path.try_exists().map_err(|error| {
        SetupError::new(
            SetupErrorCode::IoFailed,
            format!(
                "inspect private state file {} failed: {error}",
                path.display()
            ),
        )
    })? {
        reject_reparse_point(path, false)?;
    }
    let parent = path.parent().ok_or_else(|| {
        SetupError::new(
            SetupErrorCode::IoFailed,
            format!("state file has no parent: {}", path.display()),
        )
    })?;
    let temporary = parent.join(format!(
        "{ATOMIC_PRIVATE_TEMP_PREFIX}{}{ATOMIC_PRIVATE_TEMP_SUFFIX}",
        random_hex(8)?
    ));
    let write_result = (|| -> SetupResult<()> {
        let mut file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&temporary)
            .map_err(|error| {
                SetupError::new(
                    SetupErrorCode::IoFailed,
                    format!("create private state temp file failed: {error}"),
                )
            })?;
        file.write_all(bytes).map_err(|error| {
            SetupError::new(
                SetupErrorCode::IoFailed,
                format!("write private state temp file failed: {error}"),
            )
        })?;
        file.sync_all().map_err(|error| {
            SetupError::new(
                SetupErrorCode::IoFailed,
                format!("flush private state temp file failed: {error}"),
            )
        })?;
        drop(file);
        let from = wide_path(&temporary)?;
        let to = wide_path(path)?;
        if unsafe {
            MoveFileExW(
                from.as_ptr(),
                to.as_ptr(),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        } == 0
        {
            return Err(last_error(
                SetupErrorCode::IoFailed,
                format!("atomically replace private state file {}", path.display()),
            ));
        }
        Ok(())
    })();
    if write_result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    write_result
}

pub(super) fn read_private_file(path: &Path, max_bytes: u64) -> SetupResult<Vec<u8>> {
    reject_reparse_point(path, false)?;
    let metadata = fs::metadata(path).map_err(|error| {
        SetupError::new(
            SetupErrorCode::IoFailed,
            format!(
                "read private state metadata {} failed: {error}",
                path.display()
            ),
        )
    })?;
    if !metadata.is_file() || metadata.len() == 0 || metadata.len() > max_bytes {
        return Err(SetupError::new(
            SetupErrorCode::SecretStateInvalid,
            format!("private state file {} has an invalid size", path.display()),
        ));
    }
    fs::read(path).map_err(|error| {
        SetupError::new(
            SetupErrorCode::IoFailed,
            format!("read private state file {} failed: {error}", path.display()),
        )
    })
}

fn reject_reparse_point(path: &Path, require_directory: bool) -> SetupResult<()> {
    let attributes = file_attributes(path)?;
    if attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
        || (require_directory && attributes & FILE_ATTRIBUTE_DIRECTORY == 0)
    {
        return Err(SetupError::new(
            SetupErrorCode::ControlDirectoryUnsafe,
            format!("unsafe reparse point or file type at {}", path.display()),
        ));
    }
    Ok(())
}

fn file_attributes(path: &Path) -> SetupResult<u32> {
    let path_w = wide_path(path)?;
    let attributes = unsafe { GetFileAttributesW(path_w.as_ptr()) };
    if attributes == INVALID_FILE_ATTRIBUTES {
        return Err(last_error(
            SetupErrorCode::ControlDirectoryUnsafe,
            format!("GetFileAttributesW({})", path.display()),
        ));
    }
    Ok(attributes)
}

fn wide(value: &str) -> Vec<u16> {
    OsStr::new(value).encode_wide().chain(Some(0)).collect()
}

fn wide_path(path: &Path) -> SetupResult<Vec<u16>> {
    if path.as_os_str().encode_wide().any(|unit| unit == 0) {
        return Err(SetupError::new(
            SetupErrorCode::InvalidRequest,
            format!("Windows path contains NUL: {}", path.display()),
        ));
    }
    Ok(path.as_os_str().encode_wide().chain(Some(0)).collect())
}

fn last_error(code: SetupErrorCode, operation: impl fmt::Display) -> SetupError {
    SetupError::new(
        code,
        format!("{operation} failed: {}", unsafe { GetLastError() }),
    )
}

use std::fmt;

#[cfg(test)]
mod tests {
    use super::*;

    struct TestDirectory(std::path::PathBuf);

    impl Drop for TestDirectory {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn hex_codec_is_strict_and_round_trips() {
        let bytes = [0, 1, 15, 16, 127, 255];
        let encoded = hex_encode(&bytes);
        assert_eq!(encoded, "00010f107fff");
        assert_eq!(hex_decode(&encoded).expect("decode"), bytes);
        assert!(hex_decode("xyz").is_err());
    }

    #[test]
    fn machine_owner_and_shared_acl_mutex_names_have_distinct_scopes() {
        let alice = owner_setup_mutex_name("S-1-5-21-1-2-3-1001");
        let bob = owner_setup_mutex_name("S-1-5-21-1-2-3-1002");
        assert_ne!(alice, bob);
        assert_ne!(alice, MACHINE_SETUP_MUTEX_NAME);
        assert_ne!(bob, MACHINE_SETUP_MUTEX_NAME);
        assert_ne!(alice, SHARED_ACL_MUTATION_MUTEX_NAME);
        assert_ne!(bob, SHARED_ACL_MUTATION_MUTEX_NAME);
        assert_ne!(MACHINE_SETUP_MUTEX_NAME, SHARED_ACL_MUTATION_MUTEX_NAME);
        assert_eq!(
            MACHINE_SETUP_MUTEX_NAME,
            "Global\\HBS.WindowsSandbox.Setup.Machine.v1"
        );
        assert_eq!(
            SHARED_ACL_MUTATION_MUTEX_NAME,
            "Global\\HBS.WindowsSandbox.AclMutation.Shared.v1"
        );
        assert_eq!(MACHINE_SETUP_MUTEX_SDDL, "D:P(A;;GA;;;SY)(A;;GA;;;BA)");
        let _security = SecurityDescriptor::machine_setup_elevated()
            .expect("machine setup mutex security descriptor");
    }

    #[test]
    fn interrupted_atomic_write_name_is_exact_and_does_not_match_nearby_entries() {
        assert!(is_atomic_private_temp_name(OsStr::new(
            ".hbs-setup-0123456789abcdef.tmp"
        )));
        assert!(!is_atomic_private_temp_name(OsStr::new(
            ".hbs-setup-0123456789abcde.tmp"
        )));
        assert!(!is_atomic_private_temp_name(OsStr::new(
            ".hbs-setup-0123456789abcdeF.tmp"
        )));
        assert!(!is_atomic_private_temp_name(OsStr::new(
            ".hbs-setup-0123456789abcdef.tmp.json"
        )));
        assert!(!is_atomic_private_temp_name(OsStr::new("setup-state.json")));
    }

    #[test]
    fn interrupted_atomic_write_scan_is_all_or_nothing() {
        let root = std::env::temp_dir().join(format!(
            "hbs-setup-temp-policy-{}",
            random_hex(8).expect("random test directory")
        ));
        fs::create_dir(&root).expect("create test directory");
        let _cleanup = TestDirectory(root.clone());
        let interrupted = root.join(".hbs-setup-0123456789abcdef.tmp");
        fs::write(&interrupted, b"partial marker").expect("write interrupted temp");

        assert_eq!(
            atomic_write_temp_paths(&root).expect("scan exact temp"),
            vec![interrupted.clone()]
        );

        let unrelated = root.join("unrelated.txt");
        fs::write(&unrelated, b"not setup state").expect("write unrelated entry");
        assert!(atomic_write_temp_paths(&root)
            .expect("scan mixed directory")
            .is_empty());
        assert!(
            interrupted.exists(),
            "classification must never delete entries"
        );

        fs::remove_file(unrelated).expect("remove unrelated entry");
        fs::remove_file(interrupted).expect("remove interrupted temp");
        fs::create_dir(root.join(".hbs-setup-fedcba9876543210.tmp"))
            .expect("create deceptive directory");
        assert!(atomic_write_temp_paths(&root)
            .expect("scan deceptive directory")
            .is_empty());
    }

    #[test]
    fn owned_private_atomic_write_cleanup_preserves_canonical_and_nearby_entries() {
        let root = std::env::temp_dir().join(format!(
            "hbs-owned-setup-temp-policy-{}",
            random_hex(8).expect("random test directory")
        ));
        let _cleanup = TestDirectory(root.clone());
        let owner_sid = crate::windows_sandbox::process::current_process_user_sid()
            .expect("current process SID");
        let owner_sid = sid_from_string(&owner_sid).expect("current process SID bytes");
        ensure_private_directory(&root, &owner_sid).expect("create private test directory");

        let canonical = root.join("setup-state.json");
        let nearby = root.join(".hbs-setup-0123456789abcdef.tmp.json");
        let interrupted = root.join(".hbs-setup-fedcba9876543210.tmp");
        fs::write(&canonical, b"canonical").expect("write canonical state");
        fs::write(&nearby, b"nearby").expect("write nearby state");
        fs::write(&interrupted, b"partial").expect("write interrupted state");

        remove_owned_private_atomic_write_residue(&root, &owner_sid)
            .expect("remove exact interrupted state");

        assert!(canonical.exists());
        assert!(nearby.exists());
        assert!(!interrupted.exists());
    }

    #[test]
    fn private_directory_readback_requires_trusted_owner_and_protected_dacl() {
        let root = std::env::temp_dir().join(format!(
            "hbs-private-owner-readback-{}",
            random_hex(8).expect("random test directory")
        ));
        let _cleanup = TestDirectory(root.clone());
        let owner_sid = crate::windows_sandbox::process::current_process_user_sid()
            .expect("current process SID");
        let owner_sid = sid_from_string(&owner_sid).expect("current process SID bytes");
        ensure_private_directory(&root, &owner_sid).expect("create private directory");

        verify_private_directory(&root, &owner_sid)
            .expect("current owner and protected DACL pass readback");
        let security = OwnedDacl::read(&root).expect("read private security descriptor");
        assert!(security.dacl_is_protected().expect("read DACL protection"));

        let unrelated_owner =
            sid_from_string("S-1-5-21-101-202-303-610").expect("synthetic unrelated owner");
        assert_eq!(
            verify_private_directory(&root, &unrelated_owner)
                .expect_err("unknown owner relative to the marker authority must fail")
                .code,
            SetupErrorCode::AclValidationFailed
        );
    }

    #[test]
    fn owned_private_atomic_write_cleanup_rejects_deceptive_exact_entry_before_deleting() {
        let root = std::env::temp_dir().join(format!(
            "hbs-owned-setup-temp-shape-{}",
            random_hex(8).expect("random test directory")
        ));
        let _cleanup = TestDirectory(root.clone());
        let owner_sid = crate::windows_sandbox::process::current_process_user_sid()
            .expect("current process SID");
        let owner_sid = sid_from_string(&owner_sid).expect("current process SID bytes");
        ensure_private_directory(&root, &owner_sid).expect("create private test directory");

        let interrupted = root.join(".hbs-setup-0123456789abcdef.tmp");
        let deceptive = root.join(".hbs-setup-fedcba9876543210.tmp");
        fs::write(&interrupted, b"partial").expect("write interrupted state");
        fs::create_dir(&deceptive).expect("create deceptive exact-name directory");

        let error = remove_owned_private_atomic_write_residue(&root, &owner_sid)
            .expect_err("deceptive exact-name entry must fail closed");
        assert_eq!(error.code, SetupErrorCode::ControlDirectoryUnsafe);
        assert!(interrupted.exists(), "classification must precede deletion");
        assert!(deceptive.exists());
    }

    #[test]
    fn null_dacl_is_world_writable_and_can_receive_a_capability_deny() {
        let root = std::env::temp_dir().join(format!(
            "hbs-null-dacl-policy-{}",
            random_hex(8).expect("random test directory")
        ));
        fs::create_dir(&root).expect("create test directory");
        let _cleanup = TestDirectory(root.clone());
        let root_wide = wide_path(&root).expect("wide test path");
        let status = unsafe {
            SetNamedSecurityInfoW(
                root_wide.as_ptr() as *mut u16,
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                null_mut(),
                null_mut(),
                null_mut(),
                null_mut(),
            )
        };
        assert_eq!(status, ERROR_SUCCESS, "set NULL DACL");
        assert!(path_has_everyone_write_allow(&root).expect("probe NULL DACL"));

        let capability_sid = "S-1-5-21-101-202-303-404";
        let requirement = AclRequirement {
            path: root.clone(),
            principal: AclPrincipal::Sid(capability_sid.to_string()),
            access: AclAccess::DenyWrite,
        };
        let sid = accounts::sid_from_string(capability_sid).expect("capability SID");
        ensure_runtime_acl_requirement(&requirement, &sid, false).expect("materialize safe DACL");
        verify_acl_requirement(&requirement, &sid).expect("verify capability deny");
        assert!(path_has_everyone_write_allow(&root).expect("probe preserved Everyone allow"));
    }

    #[test]
    fn stale_runtime_acl_revoke_preserves_inherited_sandbox_group_read() {
        let root = std::env::temp_dir().join(format!(
            "hbs-runtime-acl-stale-inherited-read-{}",
            random_hex(8).expect("random test directory")
        ));
        fs::create_dir(&root).expect("create test directory");
        let _cleanup = TestDirectory(root.clone());
        let sandbox_sid =
            accounts::sid_from_string("S-1-5-21-101-202-303-611").expect("synthetic sandbox SID");
        ensure_acl_requirement(
            &AclRequirement {
                path: root.clone(),
                principal: AclPrincipal::SandboxGroup,
                access: AclAccess::AllowRead,
            },
            &sandbox_sid,
        )
        .expect("establish inheritable sandbox-group read");

        let stale_path = root.join("stale-deny-read");
        fs::create_dir(&stale_path).expect("create stale deny-read directory");
        let inherited = OwnedDacl::read(&stale_path).expect("read inherited child DACL");
        assert!(!inherited
            .has_explicit_basic_access_ace_for_sid(&sandbox_sid)
            .expect("child initially has no explicit sandbox-group ACE"));
        assert!(inherited
            .basic_aces_for_sid(&sandbox_sid)
            .expect("read inherited sandbox-group ACEs")
            .iter()
            .any(|entry| {
                entry.ace_type == ACCESS_ALLOWED_ACE_TYPE
                    && entry.ace_flags & INHERITED_ACE != 0
                    && entry.mask & READ_MASK == READ_MASK
            }));
        drop(inherited);

        ensure_acl_requirement(
            &AclRequirement {
                path: stale_path.clone(),
                principal: AclPrincipal::SandboxGroup,
                access: AclAccess::DenyRead,
            },
            &sandbox_sid,
        )
        .expect("apply stale explicit deny-read");
        assert!(OwnedDacl::read(&stale_path)
            .expect("read stale explicit deny")
            .has_explicit_basic_access_ace_for_sid(&sandbox_sid)
            .expect("stale deny is explicit"));

        revoke_runtime_acl_entries_for_sid(&stale_path, &sandbox_sid)
            .expect("revoke only the stale explicit ACEs");
        let repaired = OwnedDacl::read(&stale_path).expect("read repaired child DACL");
        assert!(!repaired
            .has_explicit_basic_access_ace_for_sid(&sandbox_sid)
            .expect("explicit stale ACEs were removed"));
        assert!(repaired
            .basic_aces_for_sid(&sandbox_sid)
            .expect("read preserved inherited sandbox-group ACEs")
            .iter()
            .any(|entry| {
                entry.ace_type == ACCESS_ALLOWED_ACE_TYPE
                    && entry.ace_flags & INHERITED_ACE != 0
                    && entry.mask & READ_MASK == READ_MASK
            }));
    }

    #[test]
    fn well_known_read_fast_path_does_not_add_an_ace() {
        let windows_root = PathBuf::from(
            std::env::var_os("WINDIR").expect("Windows directory environment variable"),
        );
        let sid =
            accounts::sid_from_string("S-1-5-21-101-202-303-612").expect("synthetic sandbox SID");
        let before = OwnedDacl::read(&windows_root).expect("read Windows root DACL");
        assert!(well_known_read_execute_allows_dacl(&before)
            .expect("Windows root has a well-known RX grant"));
        assert!(!before
            .has_explicit_basic_access_ace_for_sid(&sid)
            .expect("synthetic SID is absent before fast path"));
        drop(before);

        ensure_runtime_acl_requirement(
            &AclRequirement {
                path: windows_root.clone(),
                principal: AclPrincipal::SandboxGroup,
                access: AclAccess::AllowRead,
            },
            &sid,
            true,
        )
        .expect("well-known RX must not require WRITE_DAC");
        assert!(!OwnedDacl::read(&windows_root)
            .expect("read Windows root DACL after fast path")
            .has_explicit_basic_access_ace_for_sid(&sid)
            .expect("fast path must not add a synthetic ACE"));
    }

    fn test_directory_acl(path: &Path, sddl: &str) {
        let sddl = wide(sddl);
        let mut pointer = null_mut();
        assert_ne!(
            unsafe {
                ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    sddl.as_ptr(),
                    SDDL_REVISION_1,
                    &mut pointer,
                    null_mut(),
                )
            },
            0,
        );
        SecurityDescriptor { pointer }
            .apply_to_path(path)
            .expect("apply fixture DACL");
    }

    fn open_for_acl_update(path: &Path) -> std::io::Result<std::fs::File> {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_BACKUP_SEMANTICS;
        OpenOptions::new()
            .access_mode(OWNER_ACL_CONTROL_MASK)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(path)
    }

    struct TestDaclRestore {
        handle: std::fs::File,
        original: OwnedDacl,
    }

    impl Drop for TestDaclRestore {
        fn drop(&mut self) {
            use std::os::windows::io::AsRawHandle;
            use windows_sys::Win32::Security::Authorization::SetSecurityInfo;

            // This test-owned handle was opened before removing WRITE_DAC.
            // Restore only its captured temp object, including on assertion failure.
            let result = unsafe {
                SetSecurityInfo(
                    self.handle.as_raw_handle(),
                    SE_FILE_OBJECT,
                    DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                    null_mut(),
                    null_mut(),
                    self.original.dacl,
                    null_mut(),
                )
            };
            assert_eq!(result, ERROR_SUCCESS, "restore self-owned test DACL");
        }
    }

    #[test]
    fn runtime_owner_access_preserves_private_workspace_files_and_reports_legacy_child_repair() {
        let root = std::env::temp_dir().join(format!(
            "hbs-runtime-owner-acl-{}",
            random_hex(8).expect("random test directory")
        ));
        fs::create_dir(&root).expect("create workspace");
        let _cleanup = TestDirectory(root.clone());
        let owner = crate::windows_sandbox::process::current_process_user_sid()
            .expect("current process SID");
        let owner_sid = sid_from_string(&owner).expect("owner SID bytes");
        let capability = "S-1-5-21-101-202-303-618";
        let capability_sid = sid_from_string(capability).expect("synthetic capability SID");
        let existing = root.join(".git");
        fs::create_dir(&existing).expect("create existing sandbox-style child");
        let legacy_restore = TestDaclRestore {
            handle: open_for_acl_update(&existing).expect("retain test cleanup authority"),
            original: OwnedDacl::read(&existing).expect("capture original child DACL"),
        };

        // OWNER RIGHTS removes the creator's implicit WRITE_DAC on children,
        // reproducing a different creator without provisioning another account.
        // The Host can manage the root, but that explicit ACE is not inherited.
        // No Users/Authenticated Users grant may hide missing Host data access.
        test_directory_acl(
            &root,
            &format!(
                "D:P(A;;FA;;;{owner})(A;OICI;RC;;;OW)(A;OICI;0x{WRITE_MASK:08x};;;{capability})"
            ),
        );
        assert_eq!(
            fs::read_dir(&existing)
                .expect_err("old child also lacks Host data access")
                .raw_os_error(),
            Some(5),
        );
        assert_eq!(
            open_for_acl_update(&existing)
                .expect_err("old child lacks WRITE_DAC")
                .raw_os_error(),
            Some(5),
        );
        let deny = AclRequirement {
            path: existing.clone(),
            principal: AclPrincipal::Sid(capability.to_string()),
            access: AclAccess::DenyWrite,
        };
        assert!(ensure_runtime_acl_requirement(&deny, &capability_sid, false).is_err());

        ensure_runtime_owner_workspace_access(&root, &owner_sid)
            .expect("preserve Host workspace access");
        // Windows does not propagate into an old child without WRITE_DAC.
        // Retain the error; an existing child needs a separate scoped repair.
        assert_eq!(
            open_for_acl_update(&existing)
                .expect_err("legacy child still needs repair")
                .raw_os_error(),
            Some(5),
        );
        let legacy_error = ensure_runtime_owner_workspace_access(&existing, &owner_sid)
            .expect_err("legacy child requires ACL repair");
        assert_eq!(
            legacy_error
                .runtime_acl_diagnostic()
                .unwrap()
                .windows_error_code,
            Some(5)
        );
        drop(legacy_restore);
        fs::remove_dir(&existing).expect("remove restored legacy fixture");
        let new_child = root.join("new-repository");
        fs::create_dir(&new_child).expect("create child after preparation");
        let new_file = new_child.join("HEAD");
        fs::write(&new_file, b"ref: refs/heads/main").expect("write new child file");
        assert_eq!(
            fs::read(&new_file).expect("read model-created file"),
            b"ref: refs/heads/main"
        );
        fs::write(&new_file, b"ref: refs/heads/edited").expect("edit model-created file");
        let renamed = new_child.join("renamed");
        fs::rename(&new_file, &renamed).expect("rename model-created file");
        assert_eq!(
            fs::read(&renamed).expect("read edited file"),
            b"ref: refs/heads/edited"
        );
        fs::remove_file(&renamed).expect("delete model-created file");
        fs::write(&new_file, b"ref: refs/heads/main")
            .expect("recreate file for protected-child checks");
        for path in [&new_child, &new_file] {
            drop(open_for_acl_update(path).expect("new descendants inherit Host ACL control"));
        }
        let child_dacl = OwnedDacl::read(&new_child).expect("new child DACL");
        assert!(child_dacl
            .has_effective_entry(&owner_sid, OWNER_WORKSPACE_ACCESS_MASK, false, false)
            .expect("Host data and ACL access are inherited"));
        assert!(!child_dacl
            .has_effective_allow_any(&owner_sid, FILE_DELETE_CHILD)
            .expect("the new Host ACE does not grant parent delete-child"));
        let deny = AclRequirement {
            path: new_child.clone(),
            ..deny
        };
        ensure_runtime_acl_requirement(&deny, &capability_sid, false)
            .expect("next command can apply the protected .git deny");
        verify_acl_requirement(&deny, &capability_sid).expect("protected child remains denied");
        fs::write(&new_file, b"ref: refs/heads/user-edited")
            .expect("Host can edit while sandbox is denied");
        assert_eq!(
            fs::read(&new_file).expect("Host can read while sandbox is denied"),
            b"ref: refs/heads/user-edited"
        );
        fs::remove_file(&new_file).expect("Host can delete while sandbox is denied");
        let before = OwnedDacl::read(&root)
            .expect("read root DACL")
            .ace_count()
            .unwrap();
        ensure_runtime_owner_workspace_access(&root, &owner_sid)
            .expect("idempotent owner preparation");
        let root_dacl = OwnedDacl::read(&root).expect("read root after second preparation");
        assert_eq!(root_dacl.ace_count().unwrap(), before);
        assert!(!root_dacl
            .has_effective_allow_any(&capability_sid, WRITE_DAC | FILE_DELETE_CHILD)
            .unwrap());
        assert!(root_dacl
            .has_effective_entry(&owner_sid, FULL_CONTROL_MASK, false, false)
            .unwrap());
        verify_acl_requirement(&deny, &capability_sid)
            .expect("owner refresh retains capability deny");
    }

    #[test]
    fn runtime_owner_access_does_not_override_an_owner_deny() {
        for denied_access in [WRITE_DAC, FILE_WRITE_DATA] {
            let root = std::env::temp_dir().join(format!(
                "hbs-runtime-owner-acl-deny-{}",
                random_hex(8).expect("random test directory")
            ));
            fs::create_dir(&root).expect("create workspace");
            let _cleanup = TestDirectory(root.clone());
            let owner = crate::windows_sandbox::process::current_process_user_sid()
                .expect("current process SID");
            let owner_sid = sid_from_string(&owner).expect("owner SID bytes");
            test_directory_acl(
            &root,
            &format!("D:P(D;OICI;0x{denied_access:08x};;;{owner})(A;OICI;0x{WRITE_MASK:08x};;;AU)(A;OICI;RC;;;OW)"),
        );
            let before = OwnedDacl::read(&root)
                .unwrap()
                .basic_aces_for_sid(&owner_sid)
                .unwrap();
            assert_eq!(
                ensure_runtime_owner_workspace_access(&root, &owner_sid)
                    .expect_err("must preserve explicit deny")
                    .code,
                SetupErrorCode::AclValidationFailed,
            );
            assert_eq!(
                OwnedDacl::read(&root)
                    .unwrap()
                    .basic_aces_for_sid(&owner_sid)
                    .unwrap(),
                before
            );
        }
    }

    #[test]
    fn well_known_read_does_not_hide_a_conflicting_sandbox_deny() {
        let root = std::env::temp_dir().join(format!(
            "hbs-runtime-acl-well-known-deny-{}",
            random_hex(8).expect("random test directory")
        ));
        fs::create_dir(&root).expect("create test directory");
        let _cleanup = TestDirectory(root.clone());
        let users_sid = accounts::sid_from_string("S-1-5-32-545").expect("Users SID");
        let sandbox_sid =
            accounts::sid_from_string("S-1-5-21-101-202-303-613").expect("synthetic sandbox SID");
        ensure_acl_requirement(
            &AclRequirement {
                path: root.clone(),
                principal: AclPrincipal::SandboxGroup,
                access: AclAccess::AllowRead,
            },
            &users_sid,
        )
        .expect("establish well-known RX fixture");
        ensure_acl_requirement(
            &AclRequirement {
                path: root.clone(),
                principal: AclPrincipal::SandboxGroup,
                access: AclAccess::DenyRead,
            },
            &sandbox_sid,
        )
        .expect("establish conflicting sandbox deny fixture");

        let requirement = AclRequirement {
            path: root.clone(),
            principal: AclPrincipal::SandboxGroup,
            access: AclAccess::AllowRead,
        };
        ensure_runtime_acl_requirement(&requirement, &sandbox_sid, true)
            .expect("conflicting deny must be replaced, not hidden by Users RX");
        verify_acl_requirement(&requirement, &sandbox_sid)
            .expect("sandbox SID receives read/execute after replacement");
        assert!(!OwnedDacl::read(&root)
            .expect("read repaired DACL")
            .has_effective_deny_any(&sandbox_sid, READ_MASK)
            .expect("conflicting deny is absent"));
    }

    #[test]
    fn runner_acl_replacement_removes_legacy_deny_and_preserves_read_execute() {
        let root = std::env::temp_dir().join(format!(
            "hbs-runner-acl-migration-{}",
            random_hex(8).expect("random test directory")
        ));
        fs::create_dir(&root).expect("create test directory");
        let _cleanup = TestDirectory(root.clone());
        let runner = root.join("hbs-runtime-command-runner.exe");
        fs::write(&runner, b"test runner").expect("write test runner");
        let sandbox_sid =
            accounts::sid_from_string("S-1-5-21-101-202-303-505").expect("synthetic sandbox SID");

        ensure_acl_requirement(
            &AclRequirement {
                path: runner.clone(),
                principal: AclPrincipal::SandboxGroup,
                access: AclAccess::AllowRead,
            },
            &sandbox_sid,
        )
        .expect("grant legacy runner read/execute");
        ensure_acl_requirement(
            &AclRequirement {
                path: runner.clone(),
                principal: AclPrincipal::SandboxGroup,
                access: AclAccess::DenyWrite,
            },
            &sandbox_sid,
        )
        .expect("grant legacy runner deny-write");
        assert!(OwnedDacl::read(&runner)
            .expect("read legacy runner DACL")
            .has_effective_deny_any(&sandbox_sid, READ_MASK)
            .expect("inspect legacy deny overlap"));
        let legacy_allow = AclRequirement {
            path: runner.clone(),
            principal: AclPrincipal::SandboxGroup,
            access: AclAccess::AllowRead,
        };
        assert_eq!(
            verify_acl_requirement(&legacy_allow, &sandbox_sid)
                .expect_err("conflicting deny must invalidate runner read/execute")
                .code,
            SetupErrorCode::AclValidationFailed
        );

        replace_acl_entries_for_sid_with_read_execute(&runner, &sandbox_sid)
            .expect("replace legacy runner ACL entries");

        let migrated = OwnedDacl::read(&runner).expect("read migrated runner DACL");
        assert!(migrated
            .has_effective_entry(&sandbox_sid, READ_MASK, false, false)
            .expect("inspect migrated runner allow"));
        assert!(!migrated
            .has_effective_deny_any(&sandbox_sid, READ_MASK)
            .expect("inspect migrated runner deny"));
    }

    #[test]
    fn protected_runner_boundary_reads_back_owner_protected_dacl_and_conflicting_deny() {
        let root = std::env::temp_dir().join(format!(
            "hbs-protected-runner-boundary-{}",
            random_hex(8).expect("random test directory")
        ));
        let bin_root = root.join("windows-sandbox-bin");
        let version_root = bin_root.join("a".repeat(64));
        fs::create_dir_all(&version_root).expect("create protected runner roots");
        let _cleanup = TestDirectory(root.clone());
        let runner = version_root.join("hbs-runtime-command-runner.exe");
        fs::write(&runner, b"test runner").expect("write protected runner");
        let owner_sid = crate::windows_sandbox::process::current_process_user_sid()
            .expect("current process SID");
        let owner_sid = sid_from_string(&owner_sid).expect("current process SID bytes");
        let sandbox_sid =
            sid_from_string("S-1-5-21-101-202-303-606").expect("synthetic sandbox SID");

        ensure_protected_runner_boundary(&bin_root, &runner, &owner_sid, &sandbox_sid)
            .expect("apply exact protected runner boundary");
        verify_protected_runner_boundary(&bin_root, &runner, &owner_sid, &sandbox_sid)
            .expect("read back exact protected runner boundary");
        let system = sid_from_string(SYSTEM_SID).expect("SYSTEM SID");
        let administrators = sid_from_string(ADMINISTRATORS_SID).expect("Administrators SID");
        for path in [&bin_root, &version_root, &runner] {
            let security = OwnedDacl::read(path).expect("read protected security descriptor");
            assert!(security
                .owner_matches_any(&[&system[..], &administrators[..], &owner_sid[..]])
                .expect("compare trusted owner"));
            assert!(security.dacl_is_protected().expect("read DACL control"));
        }
        let wrong_owner =
            sid_from_string("S-1-5-21-101-202-303-607").expect("synthetic wrong owner SID");
        assert_eq!(
            verify_protected_runner_boundary(&bin_root, &runner, &wrong_owner, &sandbox_sid)
                .expect_err("owner mismatch must fail closed")
                .code,
            SetupErrorCode::AclValidationFailed
        );

        ensure_acl_requirement(
            &AclRequirement {
                path: runner.clone(),
                principal: AclPrincipal::SandboxGroup,
                access: AclAccess::DenyWrite,
            },
            &sandbox_sid,
        )
        .expect("inject conflicting group deny for readback test");
        assert_eq!(
            verify_protected_runner_boundary(&bin_root, &runner, &owner_sid, &sandbox_sid)
                .expect_err("conflicting deny must fail deep readiness")
                .code,
            SetupErrorCode::AclValidationFailed
        );
    }

    #[test]
    fn legacy_base_acl_migration_is_sid_scoped_and_idempotent() {
        let root = std::env::temp_dir().join(format!(
            "hbs-legacy-base-acl-migration-{}",
            random_hex(8).expect("random test directory")
        ));
        fs::create_dir(&root).expect("create legacy bundle root");
        let _cleanup = TestDirectory(root.clone());
        let runner = root.join("hbs-runtime-command-runner.exe");
        fs::write(&runner, b"legacy runner").expect("write legacy runner");
        let sandbox_sid =
            sid_from_string("S-1-5-21-101-202-303-608").expect("synthetic sandbox SID");
        let unrelated_sid =
            sid_from_string("S-1-5-21-101-202-303-609").expect("synthetic unrelated SID");

        ensure_acl_requirement(
            &AclRequirement {
                path: root.clone(),
                principal: AclPrincipal::SandboxGroup,
                access: AclAccess::AllowRead,
            },
            &sandbox_sid,
        )
        .expect("apply legacy root read");
        ensure_acl_requirement(
            &AclRequirement {
                path: root.clone(),
                principal: AclPrincipal::SandboxGroup,
                access: AclAccess::DenyWrite,
            },
            &sandbox_sid,
        )
        .expect("apply legacy root deny-write");
        let unrelated = AclRequirement {
            path: runner.clone(),
            principal: AclPrincipal::Sid("S-1-5-21-101-202-303-609".to_string()),
            access: AclAccess::AllowRead,
        };
        ensure_acl_requirement(&unrelated, &unrelated_sid).expect("apply unrelated runner access");

        migrate_legacy_base_acl_entries(&root, &runner, &sandbox_sid)
            .expect("migrate exact legacy base ACLs");
        migrate_legacy_base_acl_entries(&root, &runner, &sandbox_sid)
            .expect("repeat interrupted-safe migration");

        verify_read_execute_only_for_sid(&root, &sandbox_sid).expect("root converged to RX");
        verify_read_execute_only_for_sid(&runner, &sandbox_sid).expect("runner converged to RX");
        verify_acl_requirement(&unrelated, &unrelated_sid)
            .expect("migration preserves unrelated principal access");
    }

    #[test]
    fn legacy_base_acl_classification_rejects_extra_hbs_group_access() {
        let exact_rx = migrated_sid_aces(true);
        for extra_right in [0x0004_0000, 0x0008_0000, 0x0100_0000] {
            let mut widened = exact_rx.clone();
            widened[0].mask |= extra_right;
            assert!(
                !exact_sid_aces(&widened, &exact_rx),
                "WRITE_DAC, WRITE_OWNER, and ACCESS_SYSTEM_SECURITY must each invalidate RX"
            );
        }

        let root = std::env::temp_dir().join(format!(
            "hbs-legacy-base-acl-extra-{}",
            random_hex(8).expect("random test directory")
        ));
        fs::create_dir(&root).expect("create legacy bundle root");
        let _cleanup = TestDirectory(root.clone());
        let sandbox_sid =
            sid_from_string("S-1-5-21-101-202-303-611").expect("synthetic sandbox SID");
        for access in [
            AclAccess::AllowRead,
            AclAccess::DenyWrite,
            AclAccess::DenyRead,
        ] {
            ensure_acl_requirement(
                &AclRequirement {
                    path: root.clone(),
                    principal: AclPrincipal::SandboxGroup,
                    access,
                },
                &sandbox_sid,
            )
            .expect("apply synthetic legacy-plus-extra group access");
        }

        assert_eq!(
            classify_legacy_base_acl_path(&root, &sandbox_sid)
                .expect_err("an ACL superset must not authorize legacy migration")
                .code,
            SetupErrorCode::AclValidationFailed
        );
    }

    #[test]
    fn legacy_base_acl_classification_rejects_specialized_aces_before_mutation() {
        let root = std::env::temp_dir().join(format!(
            "hbs-legacy-base-acl-object-{}",
            random_hex(8).expect("random test directory")
        ));
        fs::create_dir(&root).expect("create legacy bundle root");
        let _cleanup = TestDirectory(root.clone());
        let sandbox_sid = "S-1-5-21-101-202-303-612";
        let sandbox_sid_bytes = sid_from_string(sandbox_sid).expect("synthetic sandbox SID");
        let owner_sid = crate::windows_sandbox::process::current_process_user_sid()
            .expect("current process SID");
        let sddl = wide(&format!(
            "D:P(A;OICI;FA;;;{owner_sid})(A;OICI;0x{READ_MASK:08x};;;{sandbox_sid})(D;;0x{DENY_WRITE_OBJECT_MASK:08x};;;{sandbox_sid})(D;OICIIO;0x{DENY_WRITE_MASK:08x};;;{sandbox_sid})(OA;OICI;0x00040000;;;{sandbox_sid})"
        ));
        let mut pointer = null_mut();
        assert_ne!(
            unsafe {
                ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    sddl.as_ptr(),
                    SDDL_REVISION_1,
                    &mut pointer,
                    null_mut(),
                )
            },
            0,
            "build legacy ACL with object ACE"
        );
        let descriptor = SecurityDescriptor { pointer };
        descriptor
            .apply_to_path(&root)
            .expect("apply legacy ACL with object ACE");

        assert_eq!(
            classify_legacy_base_acl_path(&root, &sandbox_sid_bytes)
                .expect_err("specialized ACEs must fail closed before migration")
                .code,
            SetupErrorCode::AclValidationFailed
        );
    }
}
