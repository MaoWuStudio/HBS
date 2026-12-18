// SPDX-License-Identifier: MPL-2.0

#![cfg(windows)]

//! Exact filesystem-object pins for one-shot managed sandbox policy overlays.
//!
//! These authorities never grant access and are never consulted for executable
//! discovery. The already-compiled sandbox policy remains the sole access
//! policy; this module only proves that every approved concrete overlay root
//! and read-only metadata carveout is still the same directory object.

use std::collections::BTreeSet;
use std::io::{Read, Seek, SeekFrom};
use std::mem::{size_of, zeroed, ManuallyDrop};
use std::os::windows::io::FromRawHandle;
use std::path::{Path, PathBuf};
use std::ptr::{null, null_mut};

use sha2::{Digest, Sha256};
use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, FileIdInfo, GetFileInformationByHandle, GetFileInformationByHandleEx,
    BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
    FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_READ, FILE_ID_INFO,
    FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
};

use super::contract::{
    SandboxPolicyRootAccess, SandboxPolicyRootAuthority, SandboxPolicyRootAuthorityScope,
    SandboxPolicyRootFilesystemIdentity, SandboxPolicyRootKind,
};
use super::hex_encode;
use super::windows_path::is_safe_windows_absolute_path;

pub const SANDBOX_POLICY_ROOT_AUTHORITY_INVALID_REASON: &str =
    "runtime_sandbox_policy_root_authority_invalid";
pub const SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_REASON: &str =
    "runtime_sandbox_policy_root_authority_changed";

#[derive(Clone, Copy, PartialEq, Eq)]
struct StrongFileIdentity {
    volume_serial_number: u64,
    file_id: [u8; 16],
    link_count: u32,
}

struct PinnedHandle(HANDLE);

impl Drop for PinnedHandle {
    fn drop(&mut self) {
        if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

struct PinnedDirectoryComponent {
    path: PathBuf,
    _handle: PinnedHandle,
    identity: StrongFileIdentity,
    kind: SandboxPolicyRootKind,
}

struct PinnedDirectoryAuthority {
    components: Vec<PinnedDirectoryComponent>,
}

/// Retains handles for the capture scope selected by the caller. Outer-Broker
/// capture binds the complete namespace chain; trusted Runner capture binds
/// only each final policy-root object. Windows may still let a Host actor rename
/// a directory while these handles are open, so the security contract is the
/// explicit `verify_unchanged` reopen at launch/commit boundaries, not Host-side
/// namespace immutability after `ResumeThread`. Runtime access by the child is
/// separately constrained by the compiled ACL policy.
pub struct PinnedSandboxPolicyRootAuthorities {
    roots: Vec<PinnedDirectoryAuthority>,
}

impl PinnedSandboxPolicyRootAuthorities {
    pub fn capture(authorities: &[SandboxPolicyRootAuthority]) -> Result<Self, &'static str> {
        Self::capture_with_scope(authorities, PolicyRootCaptureScope::FullNamespaceChain)
    }

    /// Captures the final authority objects from the dedicated sandbox account.
    ///
    /// The outer Broker has already captured every namespace component and
    /// retains those handles while it owns the root target. Repeating that
    /// ancestor walk in the alternate-account Runner would require granting that
    /// account access to private Host-profile ancestors which are not themselves
    /// policy roots. The Runner instead independently proves the expected final
    /// object and reopens it immediately before committing the suspended target.
    /// Neither capture promises that a Host actor cannot modify the workspace
    /// after the target resumes or after descendants are deliberately preserved.
    pub fn capture_for_runner(
        authorities: &[SandboxPolicyRootAuthority],
    ) -> Result<Self, &'static str> {
        Self::capture_with_scope(authorities, PolicyRootCaptureScope::FinalComponent)
    }

    fn capture_with_scope(
        authorities: &[SandboxPolicyRootAuthority],
        scope: PolicyRootCaptureScope,
    ) -> Result<Self, &'static str> {
        validate_sandbox_policy_root_authorities(authorities)?;
        let mut roots = Vec::with_capacity(authorities.len());
        for authority in authorities {
            roots.push(PinnedDirectoryAuthority::capture(
                &authority.canonical_path,
                authority.access,
                authority.expected_kind,
                &authority.expected_identity,
                scope,
            )?);
        }
        let guards = Self { roots };
        guards.verify_unchanged()?;
        Ok(guards)
    }

    pub fn verify_unchanged(&self) -> Result<(), &'static str> {
        for root in &self.roots {
            root.verify_unchanged()?;
        }
        Ok(())
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum PolicyRootCaptureScope {
    FullNamespaceChain,
    FinalComponent,
}

impl PinnedDirectoryAuthority {
    fn capture(
        canonical_path: &str,
        access: SandboxPolicyRootAccess,
        expected_kind: SandboxPolicyRootKind,
        expected: &SandboxPolicyRootFilesystemIdentity,
        scope: PolicyRootCaptureScope,
    ) -> Result<Self, &'static str> {
        let mut paths = match scope {
            PolicyRootCaptureScope::FullNamespaceChain => Path::new(canonical_path)
                .ancestors()
                .map(Path::to_path_buf)
                .collect::<Vec<_>>(),
            PolicyRootCaptureScope::FinalComponent => vec![PathBuf::from(canonical_path)],
        };
        if scope == PolicyRootCaptureScope::FullNamespaceChain {
            paths.reverse();
        }
        if paths.is_empty() {
            return Err(SANDBOX_POLICY_ROOT_AUTHORITY_INVALID_REASON);
        }
        let mut components = Vec::with_capacity(paths.len());
        let path_count = paths.len();
        for (index, path) in paths.into_iter().enumerate() {
            let kind = if index + 1 == path_count {
                expected_kind
            } else {
                SandboxPolicyRootKind::Directory
            };
            let desired_access = component_capture_access(kind);
            let share_mode = if kind == SandboxPolicyRootKind::File
                && access != SandboxPolicyRootAccess::Write
            {
                FILE_SHARE_READ
            } else {
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE
            };
            let (handle, identity) = open_component(&path, desired_access, share_mode, kind)?;
            components.push(PinnedDirectoryComponent {
                path,
                _handle: handle,
                identity,
                kind,
            });
        }
        let guard = Self { components };
        let final_component = guard
            .components
            .last()
            .ok_or(SANDBOX_POLICY_ROOT_AUTHORITY_INVALID_REASON)?;
        verify_host_identity(
            final_component._handle.0,
            final_component.identity,
            final_component.kind,
            expected,
        )?;
        guard.verify_unchanged()?;
        Ok(guard)
    }

    fn verify_unchanged(&self) -> Result<(), &'static str> {
        for component in &self.components {
            let (_handle, observed) = open_component(
                &component.path,
                0,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                component.kind,
            )?;
            if observed != component.identity {
                return Err(SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_REASON);
            }
        }
        Ok(())
    }
}

fn component_capture_access(kind: SandboxPolicyRootKind) -> u32 {
    if kind == SandboxPolicyRootKind::File {
        // File authorities carry a bounded content hash, so their pin must keep
        // read access for the initial capture and every independent re-capture.
        FILE_GENERIC_READ
    } else {
        // A deny-read carveout is applied before the sandbox runner starts. A
        // zero-access directory handle still supports handle-based identity
        // queries without asking the post-ACL runner for denied read-attributes
        // access. The retained handle preserves the captured object identity;
        // launch-boundary namespace reopens detect replacement at the path.
        0
    }
}

pub fn validate_sandbox_policy_root_authorities(
    authorities: &[SandboxPolicyRootAuthority],
) -> Result<(), &'static str> {
    if authorities.is_empty() {
        return Err(SANDBOX_POLICY_ROOT_AUTHORITY_INVALID_REASON);
    }
    let mut paths = BTreeSet::new();
    let mut identities = BTreeSet::new();
    for authority in authorities {
        if !is_canonical_root_path(&authority.canonical_path)
            || !is_valid_authority_shape(authority)
            || !paths.insert(authority.canonical_path.to_ascii_lowercase())
            || !identities.insert((
                authority.expected_identity.volume_serial_number.clone(),
                authority.expected_identity.file_id.clone(),
            ))
        {
            return Err(SANDBOX_POLICY_ROOT_AUTHORITY_INVALID_REASON);
        }
    }
    Ok(())
}

fn is_valid_authority_shape(authority: &SandboxPolicyRootAuthority) -> bool {
    if !is_valid_host_identity(&authority.expected_identity) {
        return false;
    }
    if authority.authority_scope == SandboxPolicyRootAuthorityScope::AdditionalPermissions
        && authority.access == SandboxPolicyRootAccess::DenyCarveout
    {
        return false;
    }
    if authority.access == SandboxPolicyRootAccess::Namespace
        && (authority.authority_scope != SandboxPolicyRootAuthorityScope::AdditionalPermissions
            || !matches!(
                authority.expected_kind,
                SandboxPolicyRootKind::Directory | SandboxPolicyRootKind::ReparsePoint
            ))
    {
        return false;
    }
    match authority.expected_kind {
        SandboxPolicyRootKind::Directory
        | SandboxPolicyRootKind::FileIdentity
        | SandboxPolicyRootKind::ReparsePoint => {
            if matches!(
                authority.expected_kind,
                SandboxPolicyRootKind::FileIdentity | SandboxPolicyRootKind::ReparsePoint
            ) && authority.authority_scope
                != SandboxPolicyRootAuthorityScope::AdditionalPermissions
            {
                return false;
            }
            authority.expected_identity.sha256.is_none()
                && authority.expected_identity.byte_length.is_none()
        }
        SandboxPolicyRootKind::File => {
            let access_allowed = matches!(
                authority.access,
                SandboxPolicyRootAccess::ReadOnlyCarveout | SandboxPolicyRootAccess::DenyCarveout
            ) || (authority.authority_scope
                == SandboxPolicyRootAuthorityScope::TurnSnapshot
                && authority.access == SandboxPolicyRootAccess::Read);
            access_allowed
                && authority
                    .expected_identity
                    .sha256
                    .as_deref()
                    .is_some_and(is_lower_sha256)
                && authority.expected_identity.byte_length.is_some()
        }
    }
}

fn is_lower_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}

fn is_canonical_root_path(value: &str) -> bool {
    if !is_safe_windows_absolute_path(value) || value.contains('/') {
        return false;
    }
    let component_tail = value.strip_prefix(r"\\").unwrap_or(value);
    !component_tail.contains(r"\\")
}

fn is_valid_host_identity(identity: &SandboxPolicyRootFilesystemIdentity) -> bool {
    identity.volume_serial_number.len() == 16
        && identity
            .volume_serial_number
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
        && identity.volume_serial_number != "0000000000000000"
        && identity.file_id.len() == 32
        && identity
            .file_id
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
        && identity.file_id != "00000000000000000000000000000000"
        && identity.link_count > 0
}

fn open_component(
    path: &Path,
    desired_access: u32,
    share_mode: u32,
    expected_kind: SandboxPolicyRootKind,
) -> Result<(PinnedHandle, StrongFileIdentity), &'static str> {
    let wide = to_wide_null(&path.to_string_lossy());
    let handle = PinnedHandle(unsafe {
        CreateFileW(
            wide.as_ptr(),
            desired_access,
            share_mode,
            null(),
            OPEN_EXISTING,
            FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS,
            null_mut(),
        )
    });
    if handle.0.is_null() || handle.0 == INVALID_HANDLE_VALUE {
        return Err(SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_REASON);
    }
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { zeroed() };
    if unsafe { GetFileInformationByHandle(handle.0, &mut info) } == 0 {
        return Err(SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_REASON);
    }
    if !component_shape_matches(info.dwFileAttributes, info.nNumberOfLinks, expected_kind) {
        return Err(SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_REASON);
    }
    let mut file_id: FILE_ID_INFO = unsafe { zeroed() };
    if unsafe {
        GetFileInformationByHandleEx(
            handle.0,
            FileIdInfo,
            (&mut file_id as *mut FILE_ID_INFO).cast(),
            size_of::<FILE_ID_INFO>() as u32,
        )
    } == 0
        || file_id.VolumeSerialNumber == 0
        || file_id.FileId.Identifier.iter().all(|byte| *byte == 0)
    {
        return Err(SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_REASON);
    }
    Ok((
        handle,
        StrongFileIdentity {
            volume_serial_number: file_id.VolumeSerialNumber,
            file_id: file_id.FileId.Identifier,
            link_count: info.nNumberOfLinks,
        },
    ))
}

fn component_shape_matches(
    attributes: u32,
    link_count: u32,
    expected_kind: SandboxPolicyRootKind,
) -> bool {
    let is_directory = attributes & FILE_ATTRIBUTE_DIRECTORY != 0;
    let is_reparse_point = attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0;
    let shape_matches = match expected_kind {
        SandboxPolicyRootKind::Directory => is_directory && !is_reparse_point,
        SandboxPolicyRootKind::File => !is_directory && !is_reparse_point,
        SandboxPolicyRootKind::FileIdentity => !is_directory && !is_reparse_point,
        SandboxPolicyRootKind::ReparsePoint => is_reparse_point,
    };
    shape_matches && link_count > 0
}

fn verify_host_identity(
    handle: HANDLE,
    strong: StrongFileIdentity,
    expected_kind: SandboxPolicyRootKind,
    expected: &SandboxPolicyRootFilesystemIdentity,
) -> Result<(), &'static str> {
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { zeroed() };
    if unsafe { GetFileInformationByHandle(handle, &mut info) } == 0
        || info.dwVolumeSerialNumber == 0
        || info.nNumberOfLinks == 0
    {
        return Err(SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_REASON);
    }
    let legacy_index = ((info.nFileIndexHigh as u64) << 32) | info.nFileIndexLow as u64;
    if legacy_index == 0
        || strong.volume_serial_number as u32 != info.dwVolumeSerialNumber
        || strong.file_id[..8] != legacy_index.to_le_bytes()
        || strong.file_id[8..].iter().any(|byte| *byte != 0)
        || strong.link_count != info.nNumberOfLinks
        || expected.volume_serial_number != format!("{:016x}", info.dwVolumeSerialNumber as u64)
        || expected.file_id != format!("{legacy_index:032x}")
        || expected.link_count != info.nNumberOfLinks
    {
        return Err(SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_REASON);
    }
    if expected_kind == SandboxPolicyRootKind::File {
        let expected_length = expected
            .byte_length
            .ok_or(SANDBOX_POLICY_ROOT_AUTHORITY_INVALID_REASON)?;
        let expected_sha256 = expected
            .sha256
            .as_deref()
            .ok_or(SANDBOX_POLICY_ROOT_AUTHORITY_INVALID_REASON)?;
        let (observed_sha256, observed_length) = file_content_fact(handle)?;
        if observed_length != expected_length || observed_sha256 != expected_sha256 {
            return Err(SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_REASON);
        }
    }
    Ok(())
}

fn file_content_fact(handle: HANDLE) -> Result<(String, u64), &'static str> {
    let mut file = ManuallyDrop::new(unsafe { std::fs::File::from_raw_handle(handle) });
    file.seek(SeekFrom::Start(0))
        .map_err(|_| SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_REASON)?;
    let mut hash = Sha256::new();
    let mut total = 0_u64;
    let mut buffer = [0_u8; 8 * 1024];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|_| SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_REASON)?;
        if read == 0 {
            break;
        }
        total = total
            .checked_add(read as u64)
            .ok_or(SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_REASON)?;
        hash.update(&buffer[..read]);
    }
    Ok((hex_encode(&hash.finalize()), total))
}

fn to_wide_null(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::super::contract::{
        SandboxPolicyRootAccess, SandboxPolicyRootAuthorityScope, SandboxPolicyRootKind,
    };
    use super::*;

    fn authority(path: &str, file_id: &str) -> SandboxPolicyRootAuthority {
        SandboxPolicyRootAuthority {
            canonical_path: path.to_string(),
            access: SandboxPolicyRootAccess::Write,
            authority_scope: SandboxPolicyRootAuthorityScope::AdditionalPermissions,
            expected_kind: SandboxPolicyRootKind::Directory,
            expected_identity: SandboxPolicyRootFilesystemIdentity {
                volume_serial_number: "0000000000000001".to_string(),
                file_id: file_id.to_string(),
                link_count: 1,
                sha256: None,
                byte_length: None,
            },
        }
    }

    fn temporary_test_root(label: &str) -> PathBuf {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock")
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "hbs-sandbox-root-authority-{label}-{}-{nonce}",
            std::process::id()
        ));
        fs::create_dir(&root).expect("create test root");
        root
    }

    fn observed_identity(
        path: &Path,
        kind: SandboxPolicyRootKind,
    ) -> SandboxPolicyRootFilesystemIdentity {
        let desired_access = component_capture_access(kind);
        let (handle, _) = open_component(
            path,
            desired_access,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            kind,
        )
        .expect("capture observed identity");
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { zeroed() };
        assert_ne!(
            unsafe { GetFileInformationByHandle(handle.0, &mut info) },
            0
        );
        let legacy_index = ((info.nFileIndexHigh as u64) << 32) | info.nFileIndexLow as u64;
        let (sha256, byte_length) = if kind == SandboxPolicyRootKind::File {
            let (digest, length) = file_content_fact(handle.0).expect("hash file");
            (Some(digest), Some(length))
        } else {
            (None, None)
        };
        SandboxPolicyRootFilesystemIdentity {
            volume_serial_number: format!("{:016x}", info.dwVolumeSerialNumber as u64),
            file_id: format!("{legacy_index:032x}"),
            link_count: info.nNumberOfLinks,
            sha256,
            byte_length,
        }
    }

    fn captured_authority(
        path: &Path,
        access: SandboxPolicyRootAccess,
        kind: SandboxPolicyRootKind,
    ) -> SandboxPolicyRootAuthority {
        SandboxPolicyRootAuthority {
            canonical_path: path.to_string_lossy().to_string(),
            access,
            authority_scope: SandboxPolicyRootAuthorityScope::TurnSnapshot,
            expected_kind: kind,
            expected_identity: observed_identity(path, kind),
        }
    }

    #[test]
    fn directory_pins_request_no_read_access_but_files_remain_hash_readable() {
        assert_eq!(
            component_capture_access(SandboxPolicyRootKind::Directory),
            0
        );
        assert_eq!(
            component_capture_access(SandboxPolicyRootKind::File),
            FILE_GENERIC_READ
        );

        let root = temporary_test_root("zero-access");
        let (handle, _) = open_component(
            &root,
            component_capture_access(SandboxPolicyRootKind::Directory),
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            SandboxPolicyRootKind::Directory,
        )
        .expect("capture directory identity with a zero-access pin");
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { zeroed() };
        assert_ne!(
            unsafe { GetFileInformationByHandle(handle.0, &mut info) },
            0,
            "zero-access directory handle remains sufficient for identity checks"
        );
        drop(handle);
        fs::remove_dir_all(&root).expect("remove test root");
    }

    #[test]
    fn final_component_shape_rejects_reparse_points() {
        assert!(!component_shape_matches(
            FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT,
            1,
            SandboxPolicyRootKind::Directory,
        ));
        assert!(!component_shape_matches(
            FILE_ATTRIBUTE_REPARSE_POINT,
            1,
            SandboxPolicyRootKind::File,
        ));
        assert!(component_shape_matches(
            FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT,
            1,
            SandboxPolicyRootKind::ReparsePoint,
        ));
    }

    #[test]
    fn strict_contract_rejects_empty_oversized_alias_and_duplicate_identity_sets() {
        assert_eq!(
            validate_sandbox_policy_root_authorities(&[]),
            Err(SANDBOX_POLICY_ROOT_AUTHORITY_INVALID_REASON)
        );
        let one = authority(r"D:\outside", "00000000000000000000000000000001");
        assert!(validate_sandbox_policy_root_authorities(&[one.clone()]).is_ok());
        let mut turn_read = one.clone();
        turn_read.authority_scope = SandboxPolicyRootAuthorityScope::TurnSnapshot;
        turn_read.access = SandboxPolicyRootAccess::Read;
        assert!(validate_sandbox_policy_root_authorities(&[turn_read.clone()]).is_ok());
        turn_read.access = SandboxPolicyRootAccess::Write;
        assert!(validate_sandbox_policy_root_authorities(&[turn_read]).is_ok());
        let mut additional_deny = one.clone();
        additional_deny.access = SandboxPolicyRootAccess::DenyCarveout;
        assert_eq!(
            validate_sandbox_policy_root_authorities(&[additional_deny]),
            Err(SANDBOX_POLICY_ROOT_AUTHORITY_INVALID_REASON)
        );
        let mut namespace = one.clone();
        namespace.access = SandboxPolicyRootAccess::Namespace;
        namespace.expected_kind = SandboxPolicyRootKind::ReparsePoint;
        assert!(validate_sandbox_policy_root_authorities(&[namespace.clone()]).is_ok());
        namespace.authority_scope = SandboxPolicyRootAuthorityScope::TurnSnapshot;
        assert!(validate_sandbox_policy_root_authorities(&[namespace]).is_err());

        let mut file_identity = one.clone();
        file_identity.expected_kind = SandboxPolicyRootKind::FileIdentity;
        assert!(validate_sandbox_policy_root_authorities(&[file_identity]).is_ok());

        let mut aliased = one.clone();
        aliased.canonical_path = r"D:/outside".to_string();
        assert!(validate_sandbox_policy_root_authorities(&[aliased]).is_err());
        let duplicate_path = authority(r"d:\OUTSIDE", "00000000000000000000000000000002");
        assert!(validate_sandbox_policy_root_authorities(&[one.clone(), duplicate_path]).is_err());
        let duplicate_identity = authority(r"D:\other", "00000000000000000000000000000001");
        assert!(
            validate_sandbox_policy_root_authorities(&[one.clone(), duplicate_identity]).is_err()
        );

        let many = (1..=300)
            .map(|index| authority(&format!(r"D:\outside-{index}"), &format!("{index:032x}")))
            .collect::<Vec<_>>();
        assert!(validate_sandbox_policy_root_authorities(&many).is_ok());
    }

    #[test]
    fn pins_and_revalidates_turn_metadata_directory_and_gitfile() {
        let root = temporary_test_root("pin");
        let metadata = root.join(".agents");
        let gitfile = root.join(".git");
        fs::create_dir(&metadata).expect("create metadata");
        fs::write(&gitfile, b"gitdir: worktree-gitdir\n").expect("write gitfile");
        let authorities = vec![
            captured_authority(
                &metadata,
                SandboxPolicyRootAccess::ReadOnlyCarveout,
                SandboxPolicyRootKind::Directory,
            ),
            captured_authority(
                &gitfile,
                SandboxPolicyRootAccess::ReadOnlyCarveout,
                SandboxPolicyRootKind::File,
            ),
        ];
        let turn_read_file = captured_authority(
            &gitfile,
            SandboxPolicyRootAccess::Read,
            SandboxPolicyRootKind::File,
        );
        assert!(validate_sandbox_policy_root_authorities(&[turn_read_file]).is_ok());
        let mut turn_write_file = captured_authority(
            &gitfile,
            SandboxPolicyRootAccess::Read,
            SandboxPolicyRootKind::File,
        );
        turn_write_file.access = SandboxPolicyRootAccess::Write;
        assert_eq!(
            validate_sandbox_policy_root_authorities(&[turn_write_file]),
            Err(SANDBOX_POLICY_ROOT_AUTHORITY_INVALID_REASON)
        );

        let guards = PinnedSandboxPolicyRootAuthorities::capture(&authorities)
            .expect("capture exact Turn metadata");
        assert!(
            guards
                .roots
                .iter()
                .all(|authority| authority.components.len() > 1),
            "outer Broker capture must retain the complete namespace chain"
        );
        guards.verify_unchanged().expect("metadata remains exact");
        let displaced = root.join(".agents-displaced");
        fs::rename(&metadata, &displaced).expect("trusted Host displaces metadata namespace");
        assert_eq!(
            guards.verify_unchanged(),
            Err(SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_REASON)
        );
        drop(guards);

        fs::remove_dir_all(&root).expect("remove test root");
    }

    #[test]
    fn captures_files_above_the_historical_64_kib_content_cap() {
        let root = temporary_test_root("large-file");
        let gitfile = root.join(".git");
        fs::write(&gitfile, vec![b'x'; 64 * 1024 + 1]).expect("write large gitfile");
        let authority = captured_authority(
            &gitfile,
            SandboxPolicyRootAccess::ReadOnlyCarveout,
            SandboxPolicyRootKind::File,
        );
        assert_eq!(authority.expected_identity.byte_length, Some(64 * 1024 + 1));
        assert!(validate_sandbox_policy_root_authorities(std::slice::from_ref(&authority)).is_ok());

        let guards = PinnedSandboxPolicyRootAuthorities::capture(std::slice::from_ref(&authority))
            .expect("capture file above historical content cap");
        guards
            .verify_unchanged()
            .expect("large file identity remains exact");
        drop(guards);
        fs::remove_dir_all(&root).expect("remove test root");
    }

    #[test]
    fn runner_capture_pins_only_final_root_but_rejects_use_time_identity_drift() {
        let root = temporary_test_root("runner-final");
        let approved = root.join("approved");
        let displaced = root.join("approved-displaced");
        fs::create_dir(&approved).expect("create approved root");
        let authority = captured_authority(
            &approved,
            SandboxPolicyRootAccess::Write,
            SandboxPolicyRootKind::Directory,
        );

        let guards = PinnedSandboxPolicyRootAuthorities::capture_for_runner(std::slice::from_ref(
            &authority,
        ))
        .expect("runner captures exact final authority root");
        assert_eq!(guards.roots.len(), 1);
        assert_eq!(guards.roots[0].components.len(), 1);
        assert_eq!(guards.roots[0].components[0].path, approved);
        guards
            .verify_unchanged()
            .expect("runner final root remains exact");

        fs::rename(&approved, &displaced).expect("trusted Host displaces final root");
        assert_eq!(
            guards.verify_unchanged(),
            Err(SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_REASON)
        );
        drop(guards);
        fs::remove_dir_all(&root).expect("remove test root");
    }

    #[test]
    fn outer_launch_revalidation_rejects_ancestor_namespace_drift() {
        let root = temporary_test_root("outer-ancestor-drift");
        let parent = root.join("parent");
        let displaced = root.join("parent-displaced");
        let approved = parent.join("approved");
        fs::create_dir_all(&approved).expect("create nested approved root");
        let authority = captured_authority(
            &approved,
            SandboxPolicyRootAccess::Write,
            SandboxPolicyRootKind::Directory,
        );
        let guards = PinnedSandboxPolicyRootAuthorities::capture(std::slice::from_ref(&authority))
            .expect("outer Broker captures the full namespace chain");
        assert!(
            guards.roots[0]
                .components
                .iter()
                .any(|component| component.path == parent),
            "outer capture must retain the policy root's ancestor"
        );

        match fs::rename(&parent, &displaced) {
            Ok(()) => assert_eq!(
                guards.verify_unchanged(),
                Err(SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_REASON),
                "outer launch revalidation must reject ancestor namespace drift"
            ),
            Err(error) if matches!(error.raw_os_error(), Some(5 | 32)) => guards
                .verify_unchanged()
                .expect("a kernel-blocked ancestor replacement leaves the chain exact"),
            Err(error) => panic!("unexpected ancestor replacement failure: {error}"),
        }
        drop(guards);
        fs::remove_dir_all(&root).expect("remove test root");
    }

    #[test]
    fn runner_commit_revalidation_rejects_final_root_junction_replacement() {
        let root = temporary_test_root("runner-junction-commit");
        let approved = root.join("approved");
        let displaced = root.join("approved-displaced");
        let outside = root.join("outside");
        fs::create_dir(&approved).expect("create approved root");
        fs::create_dir(&outside).expect("create junction target");
        let authority = captured_authority(
            &approved,
            SandboxPolicyRootAccess::Write,
            SandboxPolicyRootKind::Directory,
        );
        let mut guards = Some(
            PinnedSandboxPolicyRootAuthorities::capture_for_runner(std::slice::from_ref(
                &authority,
            ))
            .expect("runner captures exact final authority root"),
        );

        // Windows can allow a Host actor to rename an open directory, while
        // some filesystems/filters reject the operation with access/sharing
        // denial. Both outcomes are safe: either the kernel blocks replacement,
        // or the Runner's final reopen rejects it before committing the target.
        let replacement_observed = match fs::rename(&approved, &displaced) {
            Ok(()) => true,
            Err(error) if matches!(error.raw_os_error(), Some(5 | 32)) => {
                guards
                    .as_ref()
                    .expect("runner guard remains live")
                    .verify_unchanged()
                    .expect("a kernel-blocked final-root replacement leaves identity exact");
                false
            }
            Err(error) => panic!("unexpected final-root replacement failure: {error}"),
        };
        if !replacement_observed {
            drop(guards.take());
            fs::rename(&approved, &displaced)
                .expect("replace final root after releasing the kernel handle");
        }
        let junction_created = std::process::Command::new("cmd.exe")
            .args(["/d", "/c", "mklink", "/J"])
            .arg(&approved)
            .arg(&outside)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .expect("run mklink for the Windows reparse regression");
        assert!(junction_created.success(), "create final-root junction");

        if replacement_observed {
            assert_eq!(
                guards
                    .as_ref()
                    .expect("runner guard remains live")
                    .verify_unchanged(),
                Err(SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_REASON),
                "pre-commit revalidation must reject the replacement"
            );
        }
        drop(guards);
        assert_eq!(
            PinnedSandboxPolicyRootAuthorities::capture_for_runner(std::slice::from_ref(
                &authority,
            ))
            .err(),
            Some(SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_REASON),
            "an already-present final-root reparse point must fail capture"
        );

        fs::remove_dir_all(&root).expect("remove test root");
    }

    #[test]
    fn rejects_missing_or_content_changed_file_authority_before_process_creation() {
        let root = temporary_test_root("changed");
        let gitfile = root.join(".git");
        fs::write(&gitfile, b"gitdir: first\n").expect("write gitfile");
        let authority = captured_authority(
            &gitfile,
            SandboxPolicyRootAccess::ReadOnlyCarveout,
            SandboxPolicyRootKind::File,
        );
        fs::write(&gitfile, b"gitdir: second\n").expect("replace gitfile content");
        assert_eq!(
            PinnedSandboxPolicyRootAuthorities::capture(&[authority]).err(),
            Some(SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_REASON)
        );
        let runner_file_authority = captured_authority(
            &gitfile,
            SandboxPolicyRootAccess::Read,
            SandboxPolicyRootKind::File,
        );
        fs::write(&gitfile, b"gitdir: third\n").expect("change runner file authority content");
        assert_eq!(
            PinnedSandboxPolicyRootAuthorities::capture_for_runner(&[runner_file_authority]).err(),
            Some(SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_REASON)
        );

        let mut missing = captured_authority(
            &root,
            SandboxPolicyRootAccess::DenyCarveout,
            SandboxPolicyRootKind::Directory,
        );
        missing.canonical_path = root.join("missing").to_string_lossy().to_string();
        assert_eq!(
            PinnedSandboxPolicyRootAuthorities::capture(&[missing]).err(),
            Some(SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_REASON)
        );
        let mut runner_missing = captured_authority(
            &root,
            SandboxPolicyRootAccess::Write,
            SandboxPolicyRootKind::Directory,
        );
        runner_missing.canonical_path = root.join("runner-missing").to_string_lossy().to_string();
        assert_eq!(
            PinnedSandboxPolicyRootAuthorities::capture_for_runner(&[runner_missing]).err(),
            Some(SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_REASON)
        );
        fs::remove_dir_all(&root).expect("remove test root");
    }
}
