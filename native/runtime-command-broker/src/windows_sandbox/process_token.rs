// SPDX-License-Identifier: MPL-2.0 AND Apache-2.0
// Modified by HBS. OpenAI Codex portions retain Apache-2.0, HBS changes use MPL-2.0.
// Upstream: codex-rs/windows-sandbox-rs/src/{token.rs,token_tests.rs}.
// HBS adapted the default DACL and AccessCheck regression to its token and evidence checks.
// See third_party/openai-codex/ for the revision, LICENSE and NOTICE.

#![cfg(windows)]

use std::ffi::c_void;
use std::mem::{size_of, zeroed};
use std::ptr::{null, null_mut};

use sha2::{Digest, Sha256};
use windows_sys::Win32::Foundation::{
    GetLastError, LocalFree, ERROR_SUCCESS, HANDLE, HLOCAL, LUID,
};
use windows_sys::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSidToSidW, SetEntriesInAclW, EXPLICIT_ACCESS_W,
    GRANT_ACCESS, TRUSTEE_IS_SID, TRUSTEE_IS_UNKNOWN, TRUSTEE_W,
};
use windows_sys::Win32::Security::{
    AclSizeInformation, AdjustTokenPrivileges, CopySid, CreateRestrictedToken, CreateWellKnownSid,
    GetAce, GetAclInformation, GetLengthSid, GetTokenInformation, IsTokenRestricted, IsValidAcl,
    IsValidSid, LookupPrivilegeValueW, SetTokenInformation, TokenDefaultDacl, TokenGroups,
    TokenPrivileges, TokenRestrictedSids, TokenUser, WinWorldSid, ACCESS_ALLOWED_ACE, ACE_HEADER,
    ACL_SIZE_INFORMATION, SECURITY_MAX_SID_SIZE, SE_PRIVILEGE_ENABLED, SID_AND_ATTRIBUTES,
    TOKEN_ADJUST_DEFAULT, TOKEN_ADJUST_PRIVILEGES, TOKEN_ADJUST_SESSIONID, TOKEN_ASSIGN_PRIMARY,
    TOKEN_DEFAULT_DACL, TOKEN_DUPLICATE, TOKEN_PRIVILEGES, TOKEN_QUERY, TOKEN_USER,
};
use windows_sys::Win32::Storage::FileSystem::READ_CONTROL;
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

use crate::windows_sandbox::hex_encode;

use super::{NativeSandboxError, OwnedHandle};

pub const RESTRICTED_TOKEN_FLAGS: u32 = 0x01 | 0x04 | 0x08;

const GENERIC_ALL: u32 = 0x1000_0000;
const ACCESS_ALLOWED_ACE_TYPE: u8 = 0;
const SE_GROUP_LOGON_ID: u32 = 0xC000_0000;

struct LocalSid(*mut c_void);

impl LocalSid {
    fn parse(value: &str) -> Result<Self, NativeSandboxError> {
        if !is_safe_sid_string(value) {
            return Err(NativeSandboxError::plain("runtime_sandbox_sid_invalid"));
        }
        let mut sid = null_mut();
        if unsafe { ConvertStringSidToSidW(to_wide(value).as_ptr(), &mut sid) } == 0
            || sid.is_null()
        {
            return Err(NativeSandboxError::last("runtime_sandbox_sid_invalid"));
        }
        Ok(Self(sid))
    }

    fn raw(&self) -> *mut c_void {
        self.0
    }
}

impl Drop for LocalSid {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                LocalFree(self.0 as HLOCAL);
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RestrictedTokenEvidence {
    pub user_sid: String,
    pub flags: u32,
    pub restricting_sids_sha256: String,
}

pub struct RestrictedPrimaryToken {
    handle: OwnedHandle,
    pub evidence: RestrictedTokenEvidence,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum RestrictingIdentityMode {
    DedicatedAccountMarker,
    CurrentUser,
}

impl RestrictedPrimaryToken {
    pub fn raw(&self) -> HANDLE {
        self.handle.raw()
    }
}

pub fn create_restricted_primary_token(
    expected_user_sid: &str,
    filesystem_capability_sid_strings: &[String],
    additional_restricting_sid_strings: &[String],
) -> Result<RestrictedPrimaryToken, NativeSandboxError> {
    create_restricted_primary_token_with_mode(
        expected_user_sid,
        filesystem_capability_sid_strings,
        additional_restricting_sid_strings,
        RestrictingIdentityMode::DedicatedAccountMarker,
    )
}

/// Current Codex's unelevated backend does not add the signed-in user's SID as
/// an extra restricting capability. Doing so would let ordinary user-owned
/// write ACLs satisfy the WRITE_RESTRICTED half of the access check.
pub fn create_current_user_restricted_primary_token(
    expected_user_sid: &str,
    capability_sid_strings: &[String],
) -> Result<RestrictedPrimaryToken, NativeSandboxError> {
    create_restricted_primary_token_with_mode(
        expected_user_sid,
        capability_sid_strings,
        &[],
        RestrictingIdentityMode::CurrentUser,
    )
}

pub(super) fn create_restricted_primary_token_with_mode(
    expected_user_sid: &str,
    filesystem_capability_sid_strings: &[String],
    additional_restricting_sid_strings: &[String],
    identity_mode: RestrictingIdentityMode,
) -> Result<RestrictedPrimaryToken, NativeSandboxError> {
    let requested_sids = filesystem_capability_sid_strings
        .iter()
        .chain(additional_restricting_sid_strings.iter())
        .collect::<Vec<_>>();
    if filesystem_capability_sid_strings.is_empty()
        || requested_sids.iter().enumerate().any(|(index, sid)| {
            requested_sids[..index]
                .iter()
                .any(|prior| sid_strings_equal(prior, sid))
        })
    {
        return Err(NativeSandboxError::plain(
            "runtime_sandbox_capability_sids_invalid",
        ));
    }
    let desired = TOKEN_DUPLICATE
        | TOKEN_QUERY
        | TOKEN_ASSIGN_PRIMARY
        | TOKEN_ADJUST_DEFAULT
        | TOKEN_ADJUST_SESSIONID
        | TOKEN_ADJUST_PRIVILEGES;
    let mut base = null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), desired, &mut base) } == 0 {
        return Err(NativeSandboxError::last(
            "runtime_sandbox_base_token_open_failed",
        ));
    }
    let base = OwnedHandle::new(base, "runtime_sandbox_base_token_open_failed")?;
    let observed_user_sid = token_user_sid_string(base.raw())?;
    if !sid_strings_equal(&observed_user_sid, expected_user_sid) {
        return Err(NativeSandboxError::plain(
            "runtime_sandbox_runner_identity_mismatch",
        ));
    }

    let filesystem_capability_sids = filesystem_capability_sid_strings
        .iter()
        .map(|value| LocalSid::parse(value))
        .collect::<Result<Vec<_>, _>>()?;
    let additional_restricting_sids = additional_restricting_sid_strings
        .iter()
        .map(|value| LocalSid::parse(value))
        .collect::<Result<Vec<_>, _>>()?;
    let mut user_sid = token_user_sid_bytes(base.raw())?;
    let mut logon_sid = token_logon_sid_bytes(base.raw())?;
    let mut everyone_sid = world_sid_bytes()?;

    let logon_sid_string = sid_bytes_to_string(&mut logon_sid)?;
    let everyone_sid_string = sid_bytes_to_string(&mut everyone_sid)?;
    let restricting_sid_strings = expected_restricting_sid_strings(
        filesystem_capability_sid_strings,
        additional_restricting_sid_strings,
        &observed_user_sid,
        &logon_sid_string,
        &everyone_sid_string,
        identity_mode,
    );

    let mut entries = Vec::<SID_AND_ATTRIBUTES>::with_capacity(restricting_sid_strings.len());
    entries.extend(
        filesystem_capability_sids
            .iter()
            .map(|sid| SID_AND_ATTRIBUTES {
                Sid: sid.raw(),
                Attributes: 0,
            }),
    );
    if identity_mode == RestrictingIdentityMode::DedicatedAccountMarker {
        entries.push(SID_AND_ATTRIBUTES {
            Sid: user_sid.as_mut_ptr().cast(),
            Attributes: 0,
        });
    }
    entries.extend(
        additional_restricting_sids
            .iter()
            .map(|sid| SID_AND_ATTRIBUTES {
                Sid: sid.raw(),
                Attributes: 0,
            }),
    );
    entries.push(SID_AND_ATTRIBUTES {
        Sid: logon_sid.as_mut_ptr().cast(),
        Attributes: 0,
    });
    entries.push(SID_AND_ATTRIBUTES {
        Sid: everyone_sid.as_mut_ptr().cast(),
        Attributes: 0,
    });
    let entry_count = u32::try_from(entries.len())
        .map_err(|_| NativeSandboxError::plain("runtime_sandbox_capability_sids_invalid"))?;

    let mut restricted = null_mut();
    if unsafe {
        CreateRestrictedToken(
            base.raw(),
            RESTRICTED_TOKEN_FLAGS,
            0,
            null(),
            0,
            null(),
            entry_count,
            entries.as_mut_ptr(),
            &mut restricted,
        )
    } == 0
    {
        return Err(NativeSandboxError::last(
            "runtime_sandbox_restricted_token_create_failed",
        ));
    }
    let restricted =
        OwnedHandle::new(restricted, "runtime_sandbox_restricted_token_create_failed")?;
    set_token_default_dacl(restricted.raw(), logon_sid.as_mut_ptr().cast())?;
    verify_token_default_dacl(restricted.raw(), &logon_sid_string)?;
    enable_only_change_notify(restricted.raw())?;
    verify_restricted_token(
        restricted.raw(),
        &observed_user_sid,
        &restricting_sid_strings,
    )?;

    let mut canonical_sids = restricting_sid_strings
        .iter()
        .map(|value| value.to_ascii_uppercase())
        .collect::<Vec<_>>();
    canonical_sids.sort();
    let restricting_sids_sha256 = format!(
        "sha256:{}",
        hex_encode(&Sha256::digest(canonical_sids.join("\0").as_bytes()))
    );
    Ok(RestrictedPrimaryToken {
        handle: restricted,
        evidence: RestrictedTokenEvidence {
            user_sid: observed_user_sid,
            flags: RESTRICTED_TOKEN_FLAGS,
            restricting_sids_sha256,
        },
    })
}

fn set_token_default_dacl(token: HANDLE, logon_sid: *mut c_void) -> Result<(), NativeSandboxError> {
    let owner_rights = LocalSid::parse("S-1-3-4")?;
    // Shared filesystem capabilities and account ownership must not authorize
    // another logon's processes, threads or IPC. OWNER RIGHTS suppresses the
    // owner's implicit WRITE_DAC while the creating logon retains full access.
    let entries =
        [(logon_sid, GENERIC_ALL), (owner_rights.raw(), READ_CONTROL)].map(|(sid, access)| {
            EXPLICIT_ACCESS_W {
                grfAccessPermissions: access,
                grfAccessMode: GRANT_ACCESS,
                grfInheritance: 0,
                Trustee: TRUSTEE_W {
                    pMultipleTrustee: null_mut(),
                    MultipleTrusteeOperation: 0,
                    TrusteeForm: TRUSTEE_IS_SID,
                    TrusteeType: TRUSTEE_IS_UNKNOWN,
                    ptstrName: sid.cast(),
                },
            }
        });
    let entry_count = u32::try_from(entries.len())
        .map_err(|_| NativeSandboxError::plain("runtime_sandbox_default_dacl_failed"))?;
    let mut dacl = null_mut();
    let result = unsafe { SetEntriesInAclW(entry_count, entries.as_ptr(), null_mut(), &mut dacl) };
    if result != ERROR_SUCCESS {
        return Err(NativeSandboxError::code(
            "runtime_sandbox_default_dacl_failed",
            result,
        ));
    }
    let mut info = TOKEN_DEFAULT_DACL { DefaultDacl: dacl };
    let set = unsafe {
        SetTokenInformation(
            token,
            TokenDefaultDacl,
            &mut info as *mut _ as *mut c_void,
            size_of::<TOKEN_DEFAULT_DACL>() as u32,
        )
    };
    if !dacl.is_null() {
        unsafe {
            LocalFree(dacl as HLOCAL);
        }
    }
    if set == 0 {
        return Err(NativeSandboxError::last(
            "runtime_sandbox_default_dacl_failed",
        ));
    }
    Ok(())
}

fn verify_token_default_dacl(token: HANDLE, logon_sid: &str) -> Result<(), NativeSandboxError> {
    let mut expected = [
        (logon_sid.to_string(), GENERIC_ALL),
        ("S-1-3-4".to_string(), READ_CONTROL),
    ];
    expected.sort_by_key(|(sid, _)| sid.to_ascii_uppercase());

    let mut observed = token_default_dacl_entries(token)?;
    observed.sort_by_key(|(sid, _)| sid.to_ascii_uppercase());
    if observed.len() != expected.len()
        || observed.iter().zip(expected.iter()).any(
            |((left_sid, left_mask), (right_sid, right_mask))| {
                !sid_strings_equal(left_sid, right_sid) || left_mask != right_mask
            },
        )
    {
        return Err(NativeSandboxError::plain(
            "runtime_sandbox_restricted_token_unconfirmed",
        ));
    }
    Ok(())
}

fn token_default_dacl_entries(token: HANDLE) -> Result<Vec<(String, u32)>, NativeSandboxError> {
    let buffer = token_information(token, TokenDefaultDacl)?;
    if buffer.len() < size_of::<TOKEN_DEFAULT_DACL>() {
        return Err(NativeSandboxError::plain(
            "runtime_sandbox_restricted_token_unconfirmed",
        ));
    }
    let info = unsafe { std::ptr::read_unaligned(buffer.as_ptr().cast::<TOKEN_DEFAULT_DACL>()) };
    if info.DefaultDacl.is_null() || unsafe { IsValidAcl(info.DefaultDacl) } == 0 {
        return Err(NativeSandboxError::plain(
            "runtime_sandbox_restricted_token_unconfirmed",
        ));
    }
    let mut acl_info: ACL_SIZE_INFORMATION = unsafe { zeroed() };
    if unsafe {
        GetAclInformation(
            info.DefaultDacl,
            &mut acl_info as *mut _ as *mut c_void,
            size_of::<ACL_SIZE_INFORMATION>() as u32,
            AclSizeInformation,
        )
    } == 0
    {
        return Err(NativeSandboxError::last(
            "runtime_sandbox_restricted_token_unconfirmed",
        ));
    }
    let mut result = Vec::with_capacity(acl_info.AceCount as usize);
    for index in 0..acl_info.AceCount {
        let mut ace = null_mut();
        if unsafe { GetAce(info.DefaultDacl, index, &mut ace) } == 0 || ace.is_null() {
            return Err(NativeSandboxError::last(
                "runtime_sandbox_restricted_token_unconfirmed",
            ));
        }
        let header = unsafe { &*ace.cast::<ACE_HEADER>() };
        let ace_size = usize::from(header.AceSize);
        let sid_offset = size_of::<ACE_HEADER>() + size_of::<u32>();
        let minimum_sid_size = 8_usize;
        if header.AceType != ACCESS_ALLOWED_ACE_TYPE
            || header.AceFlags != 0
            || ace_size < sid_offset + minimum_sid_size
        {
            return Err(NativeSandboxError::plain(
                "runtime_sandbox_restricted_token_unconfirmed",
            ));
        }
        let entry = unsafe { &*ace.cast::<ACCESS_ALLOWED_ACE>() };
        let sid = &entry.SidStart as *const u32 as *mut c_void;
        let sub_authority_count = unsafe { *sid.cast::<u8>().add(1) } as usize;
        let sid_size = minimum_sid_size.saturating_add(sub_authority_count.saturating_mul(4));
        if sid_offset.saturating_add(sid_size) != ace_size
            || unsafe { IsValidSid(sid) } == 0
            || unsafe { GetLengthSid(sid) } as usize != sid_size
        {
            return Err(NativeSandboxError::plain(
                "runtime_sandbox_restricted_token_unconfirmed",
            ));
        }
        result.push((sid_ptr_to_string(sid)?, entry.Mask));
    }
    Ok(result)
}

fn enable_only_change_notify(token: HANDLE) -> Result<(), NativeSandboxError> {
    let mut luid: LUID = unsafe { zeroed() };
    if unsafe {
        LookupPrivilegeValueW(
            null(),
            to_wide("SeChangeNotifyPrivilege").as_ptr(),
            &mut luid,
        )
    } == 0
    {
        return Err(NativeSandboxError::last(
            "runtime_sandbox_privilege_lookup_failed",
        ));
    }
    let mut privileges: TOKEN_PRIVILEGES = unsafe { zeroed() };
    privileges.PrivilegeCount = 1;
    privileges.Privileges[0].Luid = luid;
    privileges.Privileges[0].Attributes = SE_PRIVILEGE_ENABLED;
    if unsafe { AdjustTokenPrivileges(token, 0, &privileges, 0, null_mut(), null_mut()) } == 0 {
        return Err(NativeSandboxError::last(
            "runtime_sandbox_privilege_adjust_failed",
        ));
    }
    let error = unsafe { GetLastError() };
    if error != ERROR_SUCCESS {
        return Err(NativeSandboxError::code(
            "runtime_sandbox_privilege_adjust_failed",
            error,
        ));
    }
    verify_only_privilege_enabled(token, luid)
}

fn verify_only_change_notify_enabled(token: HANDLE) -> Result<(), NativeSandboxError> {
    let mut luid: LUID = unsafe { zeroed() };
    if unsafe {
        LookupPrivilegeValueW(
            null(),
            to_wide("SeChangeNotifyPrivilege").as_ptr(),
            &mut luid,
        )
    } == 0
    {
        return Err(NativeSandboxError::last(
            "runtime_sandbox_privilege_lookup_failed",
        ));
    }
    verify_only_privilege_enabled(token, luid)
}

fn verify_only_privilege_enabled(token: HANDLE, allowed: LUID) -> Result<(), NativeSandboxError> {
    let buffer = token_information(token, TokenPrivileges)?;
    if buffer.len() < size_of::<u32>() {
        return Err(NativeSandboxError::plain(
            "runtime_sandbox_privilege_verification_failed",
        ));
    }
    let count = unsafe { std::ptr::read_unaligned(buffer.as_ptr().cast::<u32>()) } as usize;
    let first = unsafe { buffer.as_ptr().add(size_of::<u32>()) };
    let stride = size_of::<windows_sys::Win32::Security::LUID_AND_ATTRIBUTES>();
    for index in 0..count {
        let entry = unsafe {
            std::ptr::read_unaligned(
                first
                    .add(index.saturating_mul(stride))
                    .cast::<windows_sys::Win32::Security::LUID_AND_ATTRIBUTES>(),
            )
        };
        if entry.Attributes & SE_PRIVILEGE_ENABLED != 0
            && (entry.Luid.LowPart != allowed.LowPart || entry.Luid.HighPart != allowed.HighPart)
        {
            return Err(NativeSandboxError::plain(
                "runtime_sandbox_privilege_verification_failed",
            ));
        }
    }
    Ok(())
}

fn verify_restricted_token(
    token: HANDLE,
    expected_user_sid: &str,
    required_sids: &[String],
) -> Result<(), NativeSandboxError> {
    if unsafe { IsTokenRestricted(token) } == 0
        || !sid_strings_equal(&token_user_sid_string(token)?, expected_user_sid)
    {
        return Err(NativeSandboxError::plain(
            "runtime_sandbox_restricted_token_unconfirmed",
        ));
    }
    let observed = token_group_sid_strings(token, TokenRestrictedSids)?;
    if required_sids.iter().any(|required| {
        !observed
            .iter()
            .any(|value| sid_strings_equal(value, required))
    }) {
        return Err(NativeSandboxError::plain(
            "runtime_sandbox_restricted_token_unconfirmed",
        ));
    }
    Ok(())
}

/// Re-derives the security evidence from the suspended target token in the
/// outer broker. Runner-reported JSON is never sufficient on its own.
pub fn inspect_restricted_process_token(
    process: HANDLE,
    expected_user_sid: &str,
    required_filesystem_capability_sids: &[String],
    required_additional_restricting_sids: &[String],
) -> Result<RestrictedTokenEvidence, NativeSandboxError> {
    inspect_restricted_process_token_with_mode(
        process,
        expected_user_sid,
        required_filesystem_capability_sids,
        required_additional_restricting_sids,
        RestrictingIdentityMode::DedicatedAccountMarker,
    )
}

pub fn inspect_current_user_restricted_process_token(
    process: HANDLE,
    expected_user_sid: &str,
    required_capability_sids: &[String],
) -> Result<RestrictedTokenEvidence, NativeSandboxError> {
    inspect_restricted_process_token_with_mode(
        process,
        expected_user_sid,
        required_capability_sids,
        &[],
        RestrictingIdentityMode::CurrentUser,
    )
}

fn inspect_restricted_process_token_with_mode(
    process: HANDLE,
    expected_user_sid: &str,
    required_filesystem_capability_sids: &[String],
    required_additional_restricting_sids: &[String],
    identity_mode: RestrictingIdentityMode,
) -> Result<RestrictedTokenEvidence, NativeSandboxError> {
    let mut token = null_mut();
    if unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut token) } == 0 {
        return Err(NativeSandboxError::last(
            "runtime_sandbox_target_token_unconfirmed",
        ));
    }
    let token = OwnedHandle::new(token, "runtime_sandbox_target_token_unconfirmed")?;
    let observed_user_sid = token_user_sid_string(token.raw())?;
    let logon_sid = sid_bytes_to_string(&mut token_logon_sid_bytes(token.raw())?)?;
    let mut everyone_sid = vec![0_u8; SECURITY_MAX_SID_SIZE as usize];
    let mut everyone_sid_size = everyone_sid.len() as u32;
    if unsafe {
        CreateWellKnownSid(
            WinWorldSid,
            null_mut(),
            everyone_sid.as_mut_ptr().cast(),
            &mut everyone_sid_size,
        )
    } == 0
    {
        return Err(NativeSandboxError::last("runtime_sandbox_world_sid_failed"));
    }
    everyone_sid.truncate(everyone_sid_size as usize);
    let everyone_sid = sid_bytes_to_string(&mut everyone_sid)?;

    let required = expected_restricting_sid_strings(
        required_filesystem_capability_sids,
        required_additional_restricting_sids,
        &observed_user_sid,
        &logon_sid,
        &everyone_sid,
        identity_mode,
    );
    verify_restricted_token(token.raw(), expected_user_sid, &required)?;
    verify_token_default_dacl(token.raw(), &logon_sid)?;
    verify_only_change_notify_enabled(token.raw())?;

    let mut observed = token_group_sid_strings(token.raw(), TokenRestrictedSids)?;
    observed.sort_by_key(|value| value.to_ascii_uppercase());
    observed.dedup_by(|left, right| sid_strings_equal(left, right));
    let mut expected = required;
    expected.sort_by_key(|value| value.to_ascii_uppercase());
    expected.dedup_by(|left, right| sid_strings_equal(left, right));
    if observed.len() != expected.len()
        || observed
            .iter()
            .zip(expected.iter())
            .any(|(left, right)| !sid_strings_equal(left, right))
    {
        return Err(NativeSandboxError::plain(
            "runtime_sandbox_restricted_token_unconfirmed",
        ));
    }
    let canonical_sids = observed
        .iter()
        .map(|value| value.to_ascii_uppercase())
        .collect::<Vec<_>>();
    let restricting_sids_sha256 = format!(
        "sha256:{}",
        hex_encode(&Sha256::digest(canonical_sids.join("\0").as_bytes()))
    );
    Ok(RestrictedTokenEvidence {
        user_sid: observed_user_sid,
        flags: RESTRICTED_TOKEN_FLAGS,
        restricting_sids_sha256,
    })
}

fn expected_restricting_sid_strings(
    filesystem_capability_sids: &[String],
    additional_restricting_sids: &[String],
    user_sid: &str,
    logon_sid: &str,
    everyone_sid: &str,
    identity_mode: RestrictingIdentityMode,
) -> Vec<String> {
    let mut required = filesystem_capability_sids.to_vec();
    if identity_mode == RestrictingIdentityMode::DedicatedAccountMarker {
        required.push(user_sid.to_string());
    }
    required.extend(additional_restricting_sids.iter().cloned());
    required.push(logon_sid.to_string());
    required.push(everyone_sid.to_string());
    required
}

fn token_group_sid_strings(token: HANDLE, class: i32) -> Result<Vec<String>, NativeSandboxError> {
    let buffer = token_information(token, class)?;
    if buffer.len() < size_of::<u32>() {
        return Err(NativeSandboxError::plain(
            "runtime_sandbox_token_query_failed",
        ));
    }
    let count = unsafe { std::ptr::read_unaligned(buffer.as_ptr().cast::<u32>()) } as usize;
    let after_count = unsafe { buffer.as_ptr().add(size_of::<u32>()) } as usize;
    let align = std::mem::align_of::<SID_AND_ATTRIBUTES>();
    let groups = ((after_count + align - 1) & !(align - 1)) as *const SID_AND_ATTRIBUTES;
    let mut values = Vec::with_capacity(count);
    for index in 0..count {
        let entry = unsafe { std::ptr::read_unaligned(groups.add(index)) };
        values.push(sid_ptr_to_string(entry.Sid)?);
    }
    Ok(values)
}

fn token_user_sid_bytes(token: HANDLE) -> Result<Vec<u8>, NativeSandboxError> {
    let buffer = token_information(token, TokenUser)?;
    if buffer.len() < size_of::<TOKEN_USER>() {
        return Err(NativeSandboxError::plain(
            "runtime_sandbox_token_user_invalid",
        ));
    }
    let user = unsafe { std::ptr::read_unaligned(buffer.as_ptr().cast::<TOKEN_USER>()) };
    copy_sid_bytes(user.User.Sid)
}

pub fn token_user_sid_string(token: HANDLE) -> Result<String, NativeSandboxError> {
    let mut bytes = token_user_sid_bytes(token)?;
    sid_bytes_to_string(&mut bytes)
}

pub fn current_process_user_sid() -> Result<String, NativeSandboxError> {
    let mut token = null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return Err(NativeSandboxError::last(
            "runtime_sandbox_base_token_open_failed",
        ));
    }
    let token = OwnedHandle::new(token, "runtime_sandbox_base_token_open_failed")?;
    token_user_sid_string(token.raw())
}

pub(super) fn token_logon_sid_bytes(token: HANDLE) -> Result<Vec<u8>, NativeSandboxError> {
    let buffer = token_information(token, TokenGroups)?;
    if buffer.len() < size_of::<u32>() {
        return Err(NativeSandboxError::plain(
            "runtime_sandbox_logon_sid_missing",
        ));
    }
    let count = unsafe { std::ptr::read_unaligned(buffer.as_ptr().cast::<u32>()) } as usize;
    let after_count = unsafe { buffer.as_ptr().add(size_of::<u32>()) } as usize;
    let align = std::mem::align_of::<SID_AND_ATTRIBUTES>();
    let groups = ((after_count + align - 1) & !(align - 1)) as *const SID_AND_ATTRIBUTES;
    for index in 0..count {
        let entry = unsafe { std::ptr::read_unaligned(groups.add(index)) };
        if entry.Attributes & SE_GROUP_LOGON_ID == SE_GROUP_LOGON_ID {
            return copy_sid_bytes(entry.Sid);
        }
    }
    Err(NativeSandboxError::plain(
        "runtime_sandbox_logon_sid_missing",
    ))
}

fn world_sid_bytes() -> Result<Vec<u8>, NativeSandboxError> {
    let mut size = 0_u32;
    unsafe {
        CreateWellKnownSid(WinWorldSid, null_mut(), null_mut(), &mut size);
    }
    if size == 0 {
        return Err(NativeSandboxError::last("runtime_sandbox_world_sid_failed"));
    }
    let mut bytes = vec![0_u8; size as usize];
    if unsafe {
        CreateWellKnownSid(
            WinWorldSid,
            null_mut(),
            bytes.as_mut_ptr().cast(),
            &mut size,
        )
    } == 0
    {
        return Err(NativeSandboxError::last("runtime_sandbox_world_sid_failed"));
    }
    Ok(bytes)
}

fn token_information(token: HANDLE, class: i32) -> Result<Vec<u8>, NativeSandboxError> {
    let mut needed = 0_u32;
    unsafe {
        GetTokenInformation(token, class, null_mut(), 0, &mut needed);
    }
    if needed == 0 {
        return Err(NativeSandboxError::last(
            "runtime_sandbox_token_query_failed",
        ));
    }
    let mut buffer = vec![0_u8; needed as usize];
    if unsafe {
        GetTokenInformation(
            token,
            class,
            buffer.as_mut_ptr().cast(),
            needed,
            &mut needed,
        )
    } == 0
    {
        return Err(NativeSandboxError::last(
            "runtime_sandbox_token_query_failed",
        ));
    }
    Ok(buffer)
}

fn copy_sid_bytes(sid: *mut c_void) -> Result<Vec<u8>, NativeSandboxError> {
    let length = unsafe { GetLengthSid(sid) };
    if length == 0 {
        return Err(NativeSandboxError::last("runtime_sandbox_sid_copy_failed"));
    }
    let mut bytes = vec![0_u8; length as usize];
    if unsafe { CopySid(length, bytes.as_mut_ptr().cast(), sid) } == 0 {
        return Err(NativeSandboxError::last("runtime_sandbox_sid_copy_failed"));
    }
    Ok(bytes)
}

fn sid_bytes_to_string(bytes: &mut [u8]) -> Result<String, NativeSandboxError> {
    sid_ptr_to_string(bytes.as_mut_ptr().cast())
}

fn sid_ptr_to_string(sid: *mut c_void) -> Result<String, NativeSandboxError> {
    let mut wide = null_mut();
    if unsafe { ConvertSidToStringSidW(sid, &mut wide) } == 0 || wide.is_null() {
        return Err(NativeSandboxError::last(
            "runtime_sandbox_sid_string_failed",
        ));
    }
    let mut length = 0_usize;
    while unsafe { *wide.add(length) } != 0 {
        length += 1;
        if length > 256 {
            unsafe {
                LocalFree(wide as HLOCAL);
            }
            return Err(NativeSandboxError::plain(
                "runtime_sandbox_sid_string_failed",
            ));
        }
    }
    let value = String::from_utf16(unsafe { std::slice::from_raw_parts(wide, length) })
        .map_err(|_| NativeSandboxError::plain("runtime_sandbox_sid_string_failed"));
    unsafe {
        LocalFree(wide as HLOCAL);
    }
    value
}

fn is_safe_sid_string(value: &str) -> bool {
    value.len() >= 7
        && value.len() <= 184
        && value.starts_with("S-1-")
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || byte == b'-' || byte == b'S')
}

pub(super) fn sid_strings_equal(left: &str, right: &str) -> bool {
    left.eq_ignore_ascii_case(right)
}

fn to_wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn set_test_token_default_dacl_shape(
        token: HANDLE,
        grants: &[(&LocalSid, u32)],
        inheritance: u32,
    ) {
        let entries = grants
            .iter()
            .map(|(sid, access_mask)| EXPLICIT_ACCESS_W {
                grfAccessPermissions: *access_mask,
                grfAccessMode: GRANT_ACCESS,
                grfInheritance: inheritance,
                Trustee: TRUSTEE_W {
                    pMultipleTrustee: null_mut(),
                    MultipleTrusteeOperation: 0,
                    TrusteeForm: TRUSTEE_IS_SID,
                    TrusteeType: TRUSTEE_IS_UNKNOWN,
                    ptstrName: sid.raw().cast(),
                },
            })
            .collect::<Vec<_>>();
        let mut dacl = null_mut();
        assert_eq!(
            unsafe {
                SetEntriesInAclW(
                    entries.len() as u32,
                    entries.as_ptr(),
                    null_mut(),
                    &mut dacl,
                )
            },
            ERROR_SUCCESS,
        );
        let mut info = TOKEN_DEFAULT_DACL { DefaultDacl: dacl };
        let set = unsafe {
            SetTokenInformation(
                token,
                TokenDefaultDacl,
                &mut info as *mut _ as *mut c_void,
                size_of::<TOKEN_DEFAULT_DACL>() as u32,
            )
        };
        if !dacl.is_null() {
            unsafe {
                LocalFree(dacl as HLOCAL);
            }
        }
        assert_ne!(set, 0);
    }

    #[test]
    fn restricted_token_uses_codex_security_flags() {
        assert_eq!(RESTRICTED_TOKEN_FLAGS, 0x0d);
    }

    #[test]
    fn current_user_token_does_not_treat_user_identity_as_capability() {
        let capabilities = vec!["S-1-5-21-1-2-3-4".to_string()];
        let current_user = expected_restricting_sid_strings(
            &capabilities,
            &[],
            "S-1-5-21-10-20-30-40",
            "S-1-5-5-100-200",
            "S-1-1-0",
            RestrictingIdentityMode::CurrentUser,
        );
        assert_eq!(
            current_user,
            vec!["S-1-5-21-1-2-3-4", "S-1-5-5-100-200", "S-1-1-0"]
        );
        let dedicated = expected_restricting_sid_strings(
            &capabilities,
            &[],
            "S-1-5-21-10-20-30-40",
            "S-1-5-5-100-200",
            "S-1-1-0",
            RestrictingIdentityMode::DedicatedAccountMarker,
        );
        assert!(dedicated.contains(&"S-1-5-21-10-20-30-40".to_string()));
    }

    #[test]
    fn current_user_restricted_token_has_exact_sids_and_privileges() {
        let current_user = current_process_user_sid().expect("current process user SID");
        let capabilities = vec![
            "S-1-5-21-1-2-3-4".to_string(),
            "S-1-5-21-5-6-7-8".to_string(),
        ];
        let token = create_current_user_restricted_primary_token(&current_user, &capabilities)
            .expect("ephemeral current-user restricted token");

        assert_ne!(unsafe { IsTokenRestricted(token.raw()) }, 0);
        assert!(sid_strings_equal(
            &token_user_sid_string(token.raw()).expect("restricted token user SID"),
            &current_user,
        ));

        let logon_sid = sid_bytes_to_string(
            &mut token_logon_sid_bytes(token.raw()).expect("restricted token logon SID"),
        )
        .expect("logon SID string");
        let everyone_sid = sid_bytes_to_string(&mut world_sid_bytes().expect("Everyone SID bytes"))
            .expect("Everyone SID string");
        let mut expected = expected_restricting_sid_strings(
            &capabilities,
            &[],
            &current_user,
            &logon_sid,
            &everyone_sid,
            RestrictingIdentityMode::CurrentUser,
        )
        .into_iter()
        .map(|value| value.to_ascii_uppercase())
        .collect::<Vec<_>>();
        expected.sort();
        expected.dedup();

        let mut observed = token_group_sid_strings(token.raw(), TokenRestrictedSids)
            .expect("restricted token SID set")
            .into_iter()
            .map(|value| value.to_ascii_uppercase())
            .collect::<Vec<_>>();
        observed.sort();
        observed.dedup();
        assert_eq!(observed, expected);
        assert!(!observed.contains(&current_user.to_ascii_uppercase()));

        let privileges =
            token_information(token.raw(), TokenPrivileges).expect("restricted token privileges");
        assert!(privileges.len() >= size_of::<u32>());
        let privilege_count =
            unsafe { std::ptr::read_unaligned(privileges.as_ptr().cast::<u32>()) } as usize;
        let first = unsafe { privileges.as_ptr().add(size_of::<u32>()) };
        let stride = size_of::<windows_sys::Win32::Security::LUID_AND_ATTRIBUTES>();
        let mut enabled = Vec::new();
        for index in 0..privilege_count {
            let entry = unsafe {
                std::ptr::read_unaligned(
                    first
                        .add(index.saturating_mul(stride))
                        .cast::<windows_sys::Win32::Security::LUID_AND_ATTRIBUTES>(),
                )
            };
            if entry.Attributes & SE_PRIVILEGE_ENABLED != 0 {
                enabled.push((entry.Luid.LowPart, entry.Luid.HighPart));
            }
        }
        let mut change_notify: LUID = unsafe { zeroed() };
        assert_ne!(
            unsafe {
                LookupPrivilegeValueW(
                    null(),
                    to_wide("SeChangeNotifyPrivilege").as_ptr(),
                    &mut change_notify,
                )
            },
            0,
        );
        assert_eq!(
            enabled,
            vec![(change_notify.LowPart, change_notify.HighPart)]
        );

        assert_eq!(token.evidence.user_sid, current_user);
        assert_eq!(token.evidence.flags, RESTRICTED_TOKEN_FLAGS);
        assert_eq!(
            token.evidence.restricting_sids_sha256,
            format!(
                "sha256:{}",
                hex_encode(&Sha256::digest(observed.join("\0").as_bytes()))
            )
        );
    }

    #[test]
    fn default_objects_deny_other_logons_even_with_the_same_owner() {
        use windows_sys::Win32::Security::{
            AccessCheck, DuplicateToken, InitializeSecurityDescriptor, MapGenericMask,
            SecurityImpersonation, SetSecurityDescriptorDacl, SetSecurityDescriptorGroup,
            SetSecurityDescriptorOwner, GENERIC_MAPPING, SECURITY_DESCRIPTOR,
        };
        use windows_sys::Win32::Storage::FileSystem::{READ_CONTROL, WRITE_DAC};
        use windows_sys::Win32::System::Threading::{
            PROCESS_ALL_ACCESS, PROCESS_CREATE_THREAD, PROCESS_QUERY_INFORMATION,
            PROCESS_TERMINATE, PROCESS_VM_OPERATION, PROCESS_VM_READ, PROCESS_VM_WRITE,
        };

        // Ephemeral tokens and an in-memory descriptor: no account, file ACL or
        // persistent host state is changed by this AccessCheck regression.
        unsafe {
            let mut base = null_mut();
            assert_ne!(
                OpenProcessToken(
                    GetCurrentProcess(),
                    TOKEN_QUERY | TOKEN_DUPLICATE,
                    &mut base
                ),
                0,
                "open base token: {}",
                GetLastError(),
            );
            let base = OwnedHandle::new(base, "test_base_token").unwrap();
            let mut owner = token_user_sid_bytes(base.raw()).unwrap();
            let mut logon = token_logon_sid_bytes(base.raw()).unwrap();
            let mut everyone = world_sid_bytes().unwrap();
            let capability_sid = "S-1-5-21-10-20-30-40";
            let capability = LocalSid::parse(capability_sid).unwrap();
            let disabled = SID_AND_ATTRIBUTES {
                Sid: logon.as_mut_ptr().cast(),
                Attributes: 0,
            };
            // Simulate another logon that shares the user and filesystem
            // capability but cannot use the creating logon's SID.
            let restricting = [
                capability.raw(),
                owner.as_mut_ptr().cast(),
                everyone.as_mut_ptr().cast(),
            ]
            .map(|sid| SID_AND_ATTRIBUTES {
                Sid: sid,
                Attributes: 0,
            });
            let mut other = null_mut();
            assert_ne!(
                CreateRestrictedToken(
                    base.raw(),
                    RESTRICTED_TOKEN_FLAGS,
                    1,
                    &disabled,
                    0,
                    null(),
                    restricting.len() as u32,
                    restricting.as_ptr(),
                    &mut other,
                ),
                0,
                "create other logon token: {}",
                GetLastError(),
            );
            let other = OwnedHandle::new(other, "test_other_logon_token").unwrap();
            for mode in [
                RestrictingIdentityMode::DedicatedAccountMarker,
                RestrictingIdentityMode::CurrentUser,
            ] {
                let victim = create_restricted_primary_token_with_mode(
                    &sid_bytes_to_string(&mut owner).unwrap(),
                    &[capability_sid.to_string()],
                    &[],
                    mode,
                )
                .unwrap();
                let buffer = token_information(victim.raw(), TokenDefaultDacl).unwrap();
                let dacl = std::ptr::read_unaligned(buffer.as_ptr().cast::<TOKEN_DEFAULT_DACL>())
                    .DefaultDacl;
                let mapping = GENERIC_MAPPING {
                    GenericRead: READ_CONTROL | PROCESS_VM_READ | PROCESS_QUERY_INFORMATION,
                    GenericWrite: READ_CONTROL | PROCESS_VM_WRITE | PROCESS_VM_OPERATION,
                    GenericExecute: READ_CONTROL,
                    GenericAll: PROCESS_ALL_ACCESS,
                };
                // Object creation maps generic ACE rights before AccessCheck.
                for index in 0..u32::from((*dacl).AceCount) {
                    let mut ace = null_mut();
                    assert_ne!(GetAce(dacl, index, &mut ace), 0);
                    MapGenericMask(&mut (*ace.cast::<ACCESS_ALLOWED_ACE>()).Mask, &mapping);
                }
                let mut descriptor: SECURITY_DESCRIPTOR = zeroed();
                let sd = std::ptr::addr_of_mut!(descriptor).cast();
                assert_ne!(InitializeSecurityDescriptor(sd, 1), 0);
                assert_ne!(
                    SetSecurityDescriptorOwner(sd, owner.as_mut_ptr().cast(), 0),
                    0
                );
                assert_ne!(
                    SetSecurityDescriptorGroup(sd, owner.as_mut_ptr().cast(), 0),
                    0
                );
                assert_ne!(SetSecurityDescriptorDacl(sd, 1, dacl, 0), 0);

                for (token, same_logon) in [(victim.raw(), true), (other.raw(), false)] {
                    let mut impersonation = null_mut();
                    assert_ne!(
                        DuplicateToken(token, SecurityImpersonation, &mut impersonation),
                        0
                    );
                    let impersonation =
                        OwnedHandle::new(impersonation, "test_impersonation_token").unwrap();
                    for access in [
                        PROCESS_VM_READ,
                        PROCESS_VM_WRITE,
                        PROCESS_VM_OPERATION,
                        PROCESS_CREATE_THREAD,
                        PROCESS_TERMINATE,
                        PROCESS_QUERY_INFORMATION,
                        WRITE_DAC,
                    ] {
                        let mut privileges = [0_u64; 128];
                        let mut privilege_bytes = std::mem::size_of_val(&privileges) as u32;
                        let mut granted = 0;
                        let mut allowed = 0;
                        assert_ne!(
                            AccessCheck(
                                sd,
                                impersonation.raw(),
                                access,
                                &mapping,
                                privileges.as_mut_ptr().cast(),
                                &mut privilege_bytes,
                                &mut granted,
                                &mut allowed,
                            ),
                            0,
                            "AccessCheck failed: {}",
                            GetLastError(),
                        );
                        assert_eq!(allowed != 0, same_logon, "{mode:?} access {access:#x}");
                    }
                }
            }
        }
    }

    #[test]
    fn shared_capabilities_do_not_grant_default_object_access() {
        let current_user = current_process_user_sid().expect("current process user SID");
        let filesystem_capabilities = vec!["S-1-5-21-1-2-3-4101".to_string()];
        let route_identities = vec!["S-1-5-21-1-2-3-4201".to_string()];
        let token = create_restricted_primary_token(
            &current_user,
            &filesystem_capabilities,
            &route_identities,
        )
        .expect("ephemeral dedicated-account-shape restricted token");

        let restricted_sids =
            token_group_sid_strings(token.raw(), TokenRestrictedSids).expect("restricted SID set");
        assert!(restricted_sids
            .iter()
            .any(|value| { sid_strings_equal(value, &filesystem_capabilities[0]) }));
        assert!(restricted_sids
            .iter()
            .any(|value| sid_strings_equal(value, &route_identities[0])));

        let logon_sid = sid_bytes_to_string(
            &mut token_logon_sid_bytes(token.raw()).expect("restricted token logon SID"),
        )
        .expect("logon SID string");
        verify_token_default_dacl(token.raw(), &logon_sid).expect("logon-scoped default DACL");
        let logon = LocalSid::parse(&logon_sid).unwrap();
        let owner_rights = LocalSid::parse("S-1-3-4").unwrap();
        let valid = [(&logon, GENERIC_ALL), (&owner_rights, READ_CONTROL)];
        for sid in [
            "S-1-1-0",
            &current_user,
            &filesystem_capabilities[0],
            &route_identities[0],
        ] {
            let shared = LocalSid::parse(sid).unwrap();
            set_test_token_default_dacl_shape(
                token.raw(),
                &[valid[0], valid[1], (&shared, GENERIC_ALL)],
                0,
            );
            assert!(
                verify_token_default_dacl(token.raw(), &logon_sid).is_err(),
                "shared SID {sid}"
            );
        }
        for grants in [
            vec![valid[0]],
            vec![(&logon, READ_CONTROL), valid[1]],
            vec![valid[0], (&owner_rights, GENERIC_ALL)],
        ] {
            set_test_token_default_dacl_shape(token.raw(), &grants, 0);
            assert!(verify_token_default_dacl(token.raw(), &logon_sid).is_err());
        }
        set_test_token_default_dacl_shape(token.raw(), &valid, 1);
        assert!(verify_token_default_dacl(token.raw(), &logon_sid).is_err());
    }
}
