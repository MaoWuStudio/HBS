// SPDX-License-Identifier: MPL-2.0

use std::path::{Component, Path, PathBuf};

use globset::GlobBuilder;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::contract::{
    SandboxPolicyRootAccess, SandboxPolicyRootAuthority, SandboxPolicyRootAuthorityScope,
};
use super::hex_encode;
use super::windows_path::is_safe_windows_absolute_path;

const PROJECT_ROOTS_GLOB_PREFIX: &str = "codex-project-roots://";
const JAVASCRIPT_MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PolicyError {
    pub reason_code: &'static str,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NativeSandboxPlan {
    pub mode: SandboxMode,
    pub network: NetworkPolicy,
    pub policy_sha256: String,
    pub profile_kind: ProfileKind,
    pub workspace_roots: Vec<PathBuf>,
    pub temporary_write_roots: Vec<PathBuf>,
    pub(super) file_system: NativeFileSystemPolicy,
}

impl NativeSandboxPlan {
    pub fn resolve_for_cwd(&self, cwd: &Path) -> Result<ResolvedSandboxPolicy, PolicyError> {
        super::policy_enforcement::resolve_for_cwd(self, cwd)
    }

    /// Root identities are evidence only. Additional-permission authorities
    /// must bind to one exact concrete policy entry. Frozen Turn roots bind to
    /// the already-resolved effective read/write semantics for this cwd. This
    /// check never adds or broadens filesystem access.
    pub fn binds_sandbox_policy_root_authorities(
        &self,
        authorities: &[SandboxPolicyRootAuthority],
        cwd: &Path,
    ) -> bool {
        let Ok(resolved) = self.resolve_for_cwd(cwd) else {
            return false;
        };
        authorities.iter().all(|authority| {
            if authority.authority_scope == SandboxPolicyRootAuthorityScope::AdditionalPermissions
                && authority.access == SandboxPolicyRootAccess::DenyCarveout
            {
                return false;
            }
            if authority.access == SandboxPolicyRootAccess::Namespace {
                if authority.authority_scope
                    != SandboxPolicyRootAuthorityScope::AdditionalPermissions
                {
                    return false;
                }
                let namespace = windows_path_key(&authority.canonical_path);
                let namespace_prefix = format!("{namespace}\\");
                return self.file_system.entries.iter().any(|entry| {
                    matches!(
                        &entry.path,
                        FileSystemPath::Path { path }
                            if windows_path_key(path) == namespace
                                || windows_path_key(path).starts_with(&namespace_prefix)
                    )
                });
            }
            if authority.authority_scope == SandboxPolicyRootAuthorityScope::AdditionalPermissions
                || matches!(
                    authority.access,
                    SandboxPolicyRootAccess::ReadOnlyCarveout
                        | SandboxPolicyRootAccess::DenyCarveout
                )
            {
                return self.binds_exact_policy_entry(authority);
            }
            let authority_path = Path::new(&authority.canonical_path);
            let exact_writable = resolved.writable_roots.iter().any(|root| {
                windows_path_key(&root.root.to_string_lossy())
                    == windows_path_key(&authority.canonical_path)
            });
            let exact_denied = resolved.deny_read_paths.iter().any(|root| {
                windows_path_key(&root.to_string_lossy())
                    == windows_path_key(&authority.canonical_path)
            });
            match authority.access {
                SandboxPolicyRootAccess::Read => {
                    !exact_writable
                        && !exact_denied
                        && ((resolved.has_root_read_access
                            && same_windows_volume_root(authority_path, cwd))
                            || resolved.readable_roots.iter().any(|root| {
                                windows_path_key(&root.to_string_lossy())
                                    == windows_path_key(&authority.canonical_path)
                            }))
                }
                SandboxPolicyRootAccess::Write => exact_writable,
                SandboxPolicyRootAccess::ReadOnlyCarveout
                | SandboxPolicyRootAccess::DenyCarveout
                | SandboxPolicyRootAccess::Namespace => false,
            }
        })
    }

    fn binds_exact_policy_entry(&self, authority: &SandboxPolicyRootAuthority) -> bool {
        let expected_access = match authority.access {
            SandboxPolicyRootAccess::Read | SandboxPolicyRootAccess::ReadOnlyCarveout => {
                FileSystemAccess::Read
            }
            SandboxPolicyRootAccess::Write => FileSystemAccess::Write,
            SandboxPolicyRootAccess::DenyCarveout => FileSystemAccess::Deny,
            SandboxPolicyRootAccess::Namespace => return false,
        };
        self.file_system
            .entries
            .iter()
            .filter(|entry| {
                (entry.missing_path_behavior.is_none()
                    || (authority.access == SandboxPolicyRootAccess::ReadOnlyCarveout
                        && entry.missing_path_behavior == Some(MissingPathBehavior::Skip)))
                    && entry.access == expected_access
                    && matches!(
                        &entry.path,
                        FileSystemPath::Path { path }
                            if windows_path_key(path)
                                == windows_path_key(&authority.canonical_path)
                    )
            })
            .count()
            == 1
    }
}

fn windows_path_key(value: &str) -> String {
    value.replace('/', "\\").to_ascii_lowercase()
}

fn same_windows_volume_root(left: &Path, right: &Path) -> bool {
    match (left.ancestors().last(), right.ancestors().last()) {
        (Some(left), Some(right)) => {
            windows_path_key(&left.to_string_lossy()) == windows_path_key(&right.to_string_lossy())
        }
        _ => false,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct NativeFileSystemPolicy {
    pub entries: Vec<FileSystemEntry>,
    pub glob_scan_max_depth: Option<u64>,
}

impl NativeFileSystemPolicy {
    pub(super) fn has_full_disk_write_access(&self) -> bool {
        self.entries.iter().any(|entry| {
            entry.access.can_write()
                && matches!(
                    &entry.path,
                    FileSystemPath::Special {
                        value: SpecialPath::Root,
                    }
                )
        }) && !self.has_write_narrowing_entries()
    }

    fn has_write_narrowing_entries(&self) -> bool {
        self.entries.iter().any(|entry| {
            if entry.access.can_write() {
                return false;
            }

            match &entry.path {
                FileSystemPath::Path { .. } => !self.has_same_target_write_override(entry),
                FileSystemPath::GlobPattern { .. } => true,
                FileSystemPath::Special { value } => match value {
                    SpecialPath::Root => entry.access == FileSystemAccess::Deny,
                    // `:slash_tmp` has no Windows meaning, while these special
                    // tokens never resolve to a concrete narrowing root here.
                    SpecialPath::SlashTmp | SpecialPath::Minimal | SpecialPath::Unknown { .. } => {
                        false
                    }
                    _ => !self.has_same_target_write_override(entry),
                },
            }
        })
    }

    fn has_same_target_write_override(&self, entry: &FileSystemEntry) -> bool {
        self.entries.iter().any(|candidate| {
            candidate.access.can_write()
                && candidate.access > entry.access
                && file_system_paths_share_target(&candidate.path, &entry.path)
        })
    }
}

fn file_system_paths_share_target(left: &FileSystemPath, right: &FileSystemPath) -> bool {
    match (left, right) {
        (FileSystemPath::Path { path: left }, FileSystemPath::Path { path: right }) => {
            windows_path_key(left) == windows_path_key(right)
        }
        (
            FileSystemPath::GlobPattern { pattern: left },
            FileSystemPath::GlobPattern { pattern: right },
        ) => left == right,
        (FileSystemPath::Special { value: left }, FileSystemPath::Special { value: right }) => {
            left == right
        }
        (
            FileSystemPath::Path { path },
            FileSystemPath::Special {
                value: SpecialPath::Root,
            },
        )
        | (
            FileSystemPath::Special {
                value: SpecialPath::Root,
            },
            FileSystemPath::Path { path },
        ) => Path::new(path).parent().is_none(),
        _ => false,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedSandboxPolicy {
    /// Whether the policy grants a readable filesystem-volume root before
    /// narrower deny entries are applied.
    pub has_root_read_access: bool,
    /// Declaration-level diagnostic only. Backend support decisions use the
    /// resolved concrete deny targets after Codex's skip/glob projection.
    pub has_declared_read_restrictions: bool,
    pub minimal_read_requested: bool,
    pub include_platform_read_roots: bool,
    pub readable_roots: Vec<PathBuf>,
    pub writable_roots: Vec<WritableRoot>,
    pub deny_read_paths: Vec<PathBuf>,
    pub deny_write_paths: Vec<PathBuf>,
    /// Effective deny targets derived exclusively from entries whose
    /// `missing_path_behavior` is `skip`. These targets may receive ACLs while
    /// they exist, but the Host must never materialize them after they disappear.
    pub existing_only_deny_paths: Vec<PathBuf>,
    pub deny_glob_patterns: Vec<String>,
    pub glob_scan_max_depth: Option<u64>,
}

impl ResolvedSandboxPolicy {
    pub fn all_write_roots(&self) -> Vec<PathBuf> {
        self.writable_roots
            .iter()
            .map(|root| root.root.clone())
            .collect()
    }

    pub(super) fn deny_target_is_existing_only(&self, candidate: &Path) -> bool {
        let candidate = path_key(candidate);
        self.existing_only_deny_paths
            .iter()
            .any(|path| path_key(path) == candidate)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WritableRoot {
    pub root: PathBuf,
    pub read_only_subpaths: Vec<PathBuf>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ProfileKind {
    BuiltIn,
    PermissionProfile,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SandboxMode {
    ReadOnly,
    WorkspaceWrite,
    DangerFullAccess,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NetworkPolicy {
    Restricted,
    Enabled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase", deny_unknown_fields)]
pub enum PermissionProfile {
    Managed {
        file_system: ManagedFileSystemPermissions,
        network: NetworkPolicy,
    },
    Disabled,
    External {
        network: NetworkPolicy,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase", deny_unknown_fields)]
pub enum ManagedFileSystemPermissions {
    Restricted {
        entries: Vec<FileSystemEntry>,
        #[serde(skip_serializing_if = "Option::is_none")]
        glob_scan_max_depth: Option<u64>,
    },
    Unrestricted,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FileSystemEntry {
    pub path: FileSystemPath,
    pub access: FileSystemAccess,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub missing_path_behavior: Option<MissingPathBehavior>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FileSystemAccess {
    Read,
    Write,
    Deny,
}

impl FileSystemAccess {
    pub(super) fn can_read(self) -> bool {
        matches!(self, Self::Read | Self::Write)
    }

    pub(super) fn can_write(self) -> bool {
        matches!(self, Self::Write)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MissingPathBehavior {
    Skip,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum FileSystemPath {
    Path { path: String },
    GlobPattern { pattern: String },
    Special { value: SpecialPath },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum SpecialPath {
    Root,
    Minimal,
    ProjectRoots {
        #[serde(skip_serializing_if = "Option::is_none")]
        subpath: Option<String>,
    },
    Tmpdir,
    SlashTmp,
    Unknown {
        path: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        subpath: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WindowsResolvedPermissions {
    pub file_system: RestrictedFileSystem,
    pub network: NetworkPolicy,
    pub workspace_roots: Vec<String>,
    pub temporary_write_roots: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase", deny_unknown_fields)]
pub enum RestrictedFileSystem {
    Restricted {
        entries: Vec<FileSystemEntry>,
        #[serde(skip_serializing_if = "Option::is_none")]
        glob_scan_max_depth: Option<u64>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CompatibilityFilesystem {
    pub authority: CompatibilityAuthority,
    pub projection: CompatibilityProjection,
    #[serde(rename = "readAccess")]
    pub read_access: CompatibilityReadAccess,
    #[serde(rename = "writeAccess")]
    pub write_access: CompatibilityWriteAccess,
    #[serde(rename = "writableRoots")]
    pub writable_roots: Vec<WritableRootWire>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CompatibilityAuthority {
    DerivedPreflightOnly,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CompatibilityProjection {
    BuiltInExact,
    PermissionProfileFailClosed,
    PermissionProfileFullAccess,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CompatibilityReadAccess {
    Full,
    Profile,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CompatibilityWriteAccess {
    None,
    Roots,
    Full,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WritableRootWire {
    pub root: String,
    #[serde(rename = "readOnlySubpaths")]
    pub read_only_subpaths: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CompatibilityNetwork {
    pub access: NetworkPolicy,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommandSandboxPolicyPayload {
    pub schema_version: u32,
    pub source: String,
    pub profile_kind: ProfileKind,
    pub mode: SandboxMode,
    pub permission_profile: PermissionProfile,
    pub windows: Option<WindowsResolvedPermissions>,
    pub filesystem: CompatibilityFilesystem,
    pub network: CompatibilityNetwork,
}

pub fn decode_and_validate_policy(
    policy_json: &str,
    expected_sha256: &str,
) -> Result<NativeSandboxPlan, PolicyError> {
    if policy_json.is_empty() || !is_sha256(expected_sha256) {
        return Err(error("runtime_sandbox_policy_invalid"));
    }
    let actual = format!(
        "sha256:{}",
        hex_encode(&Sha256::digest(policy_json.as_bytes()))
    );
    if actual != expected_sha256 {
        return Err(error("runtime_sandbox_policy_hash_mismatch"));
    }
    let payload: CommandSandboxPolicyPayload =
        serde_json::from_str(policy_json).map_err(|_| error("runtime_sandbox_policy_invalid"))?;
    let canonical =
        serde_json::to_string(&payload).map_err(|_| error("runtime_sandbox_policy_invalid"))?;
    if canonical != policy_json {
        return Err(error("runtime_sandbox_policy_not_canonical"));
    }
    validate_payload(payload, expected_sha256.to_string())
}

fn validate_payload(
    payload: CommandSandboxPolicyPayload,
    policy_sha256: String,
) -> Result<NativeSandboxPlan, PolicyError> {
    if payload.schema_version != 3
        || payload.source != "codex_compatible_command_sandbox_policy"
        || payload.mode == SandboxMode::DangerFullAccess
    {
        return Err(error("runtime_sandbox_policy_invalid"));
    }
    let PermissionProfile::Managed {
        file_system,
        network,
    } = &payload.permission_profile
    else {
        return Err(error("runtime_sandbox_managed_policy_required"));
    };
    let ManagedFileSystemPermissions::Restricted {
        entries,
        glob_scan_max_depth,
    } = file_system
    else {
        return Err(error("runtime_sandbox_restricted_filesystem_required"));
    };
    if glob_scan_max_depth.is_some_and(|depth| {
        depth == 0 || depth > JAVASCRIPT_MAX_SAFE_INTEGER || usize::try_from(depth).is_err()
    }) || payload.network.access != *network
    {
        return Err(error("runtime_sandbox_policy_invalid"));
    }
    validate_entries(entries)?;

    let windows = payload
        .windows
        .as_ref()
        .ok_or_else(|| error("runtime_sandbox_windows_policy_required"))?;
    if windows.network != *network {
        return Err(error("runtime_sandbox_policy_invalid"));
    }
    let RestrictedFileSystem::Restricted {
        entries: windows_entries,
        glob_scan_max_depth: windows_depth,
    } = &windows.file_system;
    if windows_depth != glob_scan_max_depth {
        return Err(error("runtime_sandbox_windows_projection_mismatch"));
    }
    validate_entries(windows_entries)?;
    let workspace_roots = validate_canonical_paths(&windows.workspace_roots)?;
    let temporary_write_roots = validate_canonical_paths(&windows.temporary_write_roots)?;
    let resolved_entries = materialize_project_roots(entries, &workspace_roots)?;
    if &resolved_entries != windows_entries {
        return Err(error("runtime_sandbox_windows_projection_mismatch"));
    }
    let has_writable_tmpdir = entries.iter().any(|entry| {
        entry.access.can_write()
            && matches!(
                entry.path,
                FileSystemPath::Special {
                    value: SpecialPath::Tmpdir
                }
            )
    });
    if !has_writable_tmpdir && !temporary_write_roots.is_empty() {
        return Err(error("runtime_sandbox_windows_projection_mismatch"));
    }
    let expected_mode =
        if windows_has_effective_write_roots(windows_entries, &temporary_write_roots) {
            SandboxMode::WorkspaceWrite
        } else {
            SandboxMode::ReadOnly
        };
    if payload.mode != expected_mode {
        return Err(error("runtime_sandbox_policy_invalid"));
    }

    Ok(NativeSandboxPlan {
        mode: payload.mode,
        network: *network,
        policy_sha256,
        profile_kind: payload.profile_kind,
        workspace_roots,
        temporary_write_roots,
        file_system: NativeFileSystemPolicy {
            entries: windows_entries.clone(),
            glob_scan_max_depth: *windows_depth,
        },
    })
}

fn validate_entries(entries: &[FileSystemEntry]) -> Result<(), PolicyError> {
    for entry in entries {
        match &entry.path {
            FileSystemPath::Path { path } => {
                validate_canonical_path(path)?;
            }
            FileSystemPath::GlobPattern { pattern } => {
                if entry.access != FileSystemAccess::Deny
                    || pattern.is_empty()
                    || pattern.len() > 32_767
                    || pattern.contains('\0')
                {
                    return Err(error("runtime_sandbox_policy_invalid"));
                }
                if let Some(subpath) = pattern.strip_prefix(PROJECT_ROOTS_GLOB_PREFIX) {
                    validate_descendant_subpath(subpath)?;
                } else {
                    validate_glob_pattern(pattern)?;
                }
            }
            FileSystemPath::Special { value } => validate_special_path(value)?,
        }
    }
    Ok(())
}

fn windows_has_effective_write_roots(
    entries: &[FileSystemEntry],
    temporary_write_roots: &[PathBuf],
) -> bool {
    let concrete_write = entries.iter().any(|candidate| {
        let FileSystemPath::Path { path } = &candidate.path else {
            return false;
        };
        candidate.access.can_write()
            && !entries.iter().any(|override_entry| {
                override_entry.access == FileSystemAccess::Deny
                    && matches!(
                        &override_entry.path,
                        FileSystemPath::Path { path: override_path }
                            if path_key(Path::new(override_path)) == path_key(Path::new(path))
                    )
            })
    });
    if concrete_write {
        return true;
    }
    if entries.iter().any(|candidate| {
        candidate.access.can_write()
            && matches!(
                candidate.path,
                FileSystemPath::Special {
                    value: SpecialPath::Root
                }
            )
    }) {
        return true;
    }
    !temporary_write_roots.is_empty()
        && entries.iter().any(|candidate| {
            candidate.access.can_write()
                && matches!(
                    candidate.path,
                    FileSystemPath::Special {
                        value: SpecialPath::Tmpdir
                    }
                )
        })
}

fn validate_glob_pattern(pattern: &str) -> Result<(), PolicyError> {
    GlobBuilder::new(pattern)
        .literal_separator(true)
        .allow_unclosed_class(true)
        .build()
        .map(|_| ())
        .map_err(|_| error("runtime_sandbox_policy_glob_invalid"))
}

fn validate_special_path(value: &SpecialPath) -> Result<(), PolicyError> {
    let optional_subpath = match value {
        SpecialPath::ProjectRoots { subpath } | SpecialPath::Unknown { subpath, .. } => {
            subpath.as_deref()
        }
        _ => None,
    };
    if let Some(subpath) = optional_subpath {
        validate_descendant_subpath(subpath)?;
    }
    if let SpecialPath::Unknown { path, .. } = value {
        if path.is_empty() || path.contains('\0') {
            return Err(error("runtime_sandbox_policy_invalid"));
        }
    }
    Ok(())
}

fn validate_descendant_subpath(value: &str) -> Result<(), PolicyError> {
    if value.is_empty()
        || value.len() > 32_767
        || value.contains('\0')
        || value.starts_with(['/', '\\'])
        || value.contains(':')
        || value.starts_with(r"\\?\")
        || value.starts_with(r"\\.\")
        || value.starts_with(r"\??\")
        || Path::new(value).is_absolute()
        || value
            .split(['/', '\\'])
            .any(|component| component.is_empty() || matches!(component, "." | ".."))
    {
        return Err(error("runtime_sandbox_policy_path_invalid"));
    }
    Ok(())
}

fn materialize_project_roots(
    entries: &[FileSystemEntry],
    workspace_roots: &[PathBuf],
) -> Result<Vec<FileSystemEntry>, PolicyError> {
    let mut output = Vec::new();
    for entry in entries {
        match &entry.path {
            FileSystemPath::Special {
                value: SpecialPath::ProjectRoots { subpath },
            } => {
                for root in workspace_roots {
                    let root = validate_canonical_path(&root.to_string_lossy())?;
                    let path = match subpath {
                        Some(value) => {
                            validate_descendant_subpath(value)?;
                            root.join(value.replace('/', r"\"))
                        }
                        None => root.clone(),
                    };
                    let path = validate_canonical_path(&path.to_string_lossy())?;
                    if subpath.is_some() && !path_is_strictly_inside(&root, &path) {
                        return Err(error("runtime_sandbox_policy_path_invalid"));
                    }
                    output.push(FileSystemEntry {
                        path: FileSystemPath::Path {
                            path: path.to_string_lossy().to_string(),
                        },
                        access: entry.access,
                        missing_path_behavior: entry.missing_path_behavior,
                    });
                }
            }
            FileSystemPath::GlobPattern { pattern }
                if pattern.starts_with(PROJECT_ROOTS_GLOB_PREFIX) =>
            {
                let subpath = &pattern[PROJECT_ROOTS_GLOB_PREFIX.len()..];
                validate_descendant_subpath(subpath)?;
                for root in workspace_roots {
                    let root = validate_canonical_path(&root.to_string_lossy())?;
                    let pattern_path = root.join(subpath.replace('/', r"\"));
                    if !path_is_strictly_inside(&root, &pattern_path) {
                        return Err(error("runtime_sandbox_policy_path_invalid"));
                    }
                    let pattern = pattern_path.to_string_lossy().to_string();
                    validate_glob_pattern(&pattern)?;
                    output.push(FileSystemEntry {
                        path: FileSystemPath::GlobPattern { pattern },
                        access: entry.access,
                        missing_path_behavior: entry.missing_path_behavior,
                    });
                }
            }
            _ => output.push(entry.clone()),
        }
    }
    Ok(output)
}

fn path_is_strictly_inside(root: &Path, candidate: &Path) -> bool {
    let root = path_key(root);
    let candidate = path_key(candidate);
    candidate != root && candidate.starts_with(&format!("{}\\", root.trim_end_matches('\\')))
}

pub(super) fn validate_canonical_paths(values: &[String]) -> Result<Vec<PathBuf>, PolicyError> {
    let paths = values
        .iter()
        .map(|value| validate_canonical_path(value))
        .collect::<Result<Vec<_>, _>>()?;
    let mut seen = std::collections::BTreeSet::new();
    if paths.iter().any(|path| !seen.insert(path_key(path))) {
        return Err(error("runtime_sandbox_policy_path_duplicate"));
    }
    Ok(paths)
}

pub(super) fn validate_canonical_path(value: &str) -> Result<PathBuf, PolicyError> {
    if value.contains('/') || !is_safe_windows_absolute_path(value) {
        return Err(error("runtime_sandbox_policy_path_invalid"));
    }
    let path = PathBuf::from(value);
    if !path.is_absolute()
        || path
            .components()
            .any(|component| matches!(component, Component::CurDir | Component::ParentDir))
    {
        return Err(error("runtime_sandbox_policy_path_invalid"));
    }
    Ok(path)
}

pub(super) fn path_key(path: &Path) -> String {
    path.to_string_lossy()
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_ascii_lowercase()
}

fn is_sha256(value: &str) -> bool {
    value.len() == 71
        && value.starts_with("sha256:")
        && value[7..]
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}

pub(super) fn error(reason_code: &'static str) -> PolicyError {
    PolicyError { reason_code }
}

#[cfg(test)]
mod tests {
    use super::super::contract::{
        SandboxPolicyRootAuthorityScope, SandboxPolicyRootFilesystemIdentity, SandboxPolicyRootKind,
    };
    use super::*;

    fn root_authority(
        path: &str,
        access: SandboxPolicyRootAccess,
        file_id: &str,
    ) -> SandboxPolicyRootAuthority {
        SandboxPolicyRootAuthority {
            canonical_path: path.to_string(),
            access,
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

    fn turn_root_authority(
        path: &str,
        access: SandboxPolicyRootAccess,
        file_id: &str,
    ) -> SandboxPolicyRootAuthority {
        let mut authority = root_authority(path, access, file_id);
        authority.authority_scope = SandboxPolicyRootAuthorityScope::TurnSnapshot;
        authority
    }

    fn managed_payload() -> CommandSandboxPolicyPayload {
        let source_entries = vec![
            FileSystemEntry {
                path: FileSystemPath::Special {
                    value: SpecialPath::Root,
                },
                access: FileSystemAccess::Read,
                missing_path_behavior: None,
            },
            FileSystemEntry {
                path: FileSystemPath::Special {
                    value: SpecialPath::ProjectRoots { subpath: None },
                },
                access: FileSystemAccess::Write,
                missing_path_behavior: None,
            },
        ];
        let windows_entries = vec![
            source_entries[0].clone(),
            FileSystemEntry {
                path: FileSystemPath::Path {
                    path: r"C:\workspace".to_string(),
                },
                access: FileSystemAccess::Write,
                missing_path_behavior: None,
            },
        ];
        CommandSandboxPolicyPayload {
            schema_version: 3,
            source: "codex_compatible_command_sandbox_policy".to_string(),
            profile_kind: ProfileKind::PermissionProfile,
            mode: SandboxMode::WorkspaceWrite,
            permission_profile: PermissionProfile::Managed {
                file_system: ManagedFileSystemPermissions::Restricted {
                    entries: source_entries,
                    glob_scan_max_depth: None,
                },
                network: NetworkPolicy::Restricted,
            },
            windows: Some(WindowsResolvedPermissions {
                file_system: RestrictedFileSystem::Restricted {
                    entries: windows_entries,
                    glob_scan_max_depth: None,
                },
                network: NetworkPolicy::Restricted,
                workspace_roots: vec![r"C:\workspace".to_string()],
                temporary_write_roots: Vec::new(),
            }),
            // The compatibility facade is intentionally inconsistent with the
            // authoritative profile. Schema 3 parses it for shape only.
            filesystem: CompatibilityFilesystem {
                authority: CompatibilityAuthority::DerivedPreflightOnly,
                projection: CompatibilityProjection::PermissionProfileFailClosed,
                read_access: CompatibilityReadAccess::Profile,
                write_access: CompatibilityWriteAccess::None,
                writable_roots: Vec::new(),
            },
            network: CompatibilityNetwork {
                access: NetworkPolicy::Restricted,
            },
        }
    }

    #[test]
    fn rejects_device_ads_and_parent_paths() {
        for value in [
            r"\\?\C:\workspace",
            r"\\.\pipe\name",
            r"C:\workspace\file:stream",
            r"C:\workspace\..\outside",
            r"relative",
        ] {
            assert!(validate_canonical_path(value).is_err(), "accepted {value}");
        }
        assert!(validate_canonical_path(r"C:\workspace").is_ok());
        assert!(validate_canonical_path(r"\\server\share\workspace").is_ok());
    }

    #[test]
    fn project_root_materialization_preserves_order_and_expands_globs() {
        let entries = vec![
            FileSystemEntry {
                path: FileSystemPath::Special {
                    value: SpecialPath::ProjectRoots { subpath: None },
                },
                access: FileSystemAccess::Write,
                missing_path_behavior: None,
            },
            FileSystemEntry {
                path: FileSystemPath::GlobPattern {
                    pattern: format!("{PROJECT_ROOTS_GLOB_PREFIX}**/*.env"),
                },
                access: FileSystemAccess::Deny,
                missing_path_behavior: None,
            },
        ];
        let roots = vec![PathBuf::from(r"C:\first"), PathBuf::from(r"D:\second")];
        let resolved = materialize_project_roots(&entries, &roots).expect("resolve");
        assert_eq!(resolved.len(), 4);
        assert!(matches!(
            &resolved[0].path,
            FileSystemPath::Path { path } if path == r"C:\first"
        ));
        assert!(matches!(
            &resolved[2].path,
            FileSystemPath::GlobPattern { pattern } if pattern == r"C:\first\**\*.env"
        ));
    }

    #[test]
    fn project_root_descendants_reject_all_windows_escape_shapes() {
        for value in [
            "",
            ".",
            "..",
            "./child",
            r".\child",
            "child/.",
            r"child\..\outside",
            "/root-relative",
            r"\root-relative",
            r"\\server\share",
            r"\\?\C:\device",
            r"\\.\pipe\device",
            r"\??\C:\device",
            r"C:\absolute",
            r"C:drive-relative",
            r"child\file:stream",
            "child\0suffix",
        ] {
            assert!(
                validate_descendant_subpath(value).is_err(),
                "accepted descendant {value:?}"
            );
        }
        assert!(validate_descendant_subpath("src/lib").is_ok());
        assert!(validate_descendant_subpath(r"src\lib").is_ok());
        assert!(validate_descendant_subpath("**/*.env").is_ok());
    }

    #[test]
    fn special_and_project_glob_descendants_share_the_strict_validator() {
        let special = SpecialPath::ProjectRoots {
            subpath: Some(r"..\outside".to_string()),
        };
        assert_eq!(
            validate_special_path(&special).unwrap_err().reason_code,
            "runtime_sandbox_policy_path_invalid"
        );

        let unknown = SpecialPath::Unknown {
            path: "future-special".to_string(),
            subpath: Some(r"C:drive-relative".to_string()),
        };
        assert_eq!(
            validate_special_path(&unknown).unwrap_err().reason_code,
            "runtime_sandbox_policy_path_invalid"
        );

        for suffix in ["", r"..\**\*.env", r"C:relative\*.env", r"\root\*.env"] {
            let glob_entry = FileSystemEntry {
                path: FileSystemPath::GlobPattern {
                    pattern: format!(r"{PROJECT_ROOTS_GLOB_PREFIX}{suffix}"),
                },
                access: FileSystemAccess::Deny,
                missing_path_behavior: None,
            };
            assert_eq!(
                validate_entries(&[glob_entry.clone()])
                    .unwrap_err()
                    .reason_code,
                "runtime_sandbox_policy_path_invalid"
            );
            assert_eq!(
                materialize_project_roots(&[glob_entry], &[PathBuf::from(r"C:\workspace")])
                    .unwrap_err()
                    .reason_code,
                "runtime_sandbox_policy_path_invalid"
            );
        }
    }

    #[test]
    fn project_root_materialization_is_strictly_contained() {
        let entries = vec![FileSystemEntry {
            path: FileSystemPath::Special {
                value: SpecialPath::ProjectRoots {
                    subpath: Some(r"src\lib".to_string()),
                },
            },
            access: FileSystemAccess::Read,
            missing_path_behavior: None,
        }];
        let resolved = materialize_project_roots(&entries, &[PathBuf::from(r"C:\workspace")])
            .expect("contained descendant");
        assert!(matches!(
            &resolved[0].path,
            FileSystemPath::Path { path } if path == r"C:\workspace\src\lib"
        ));
    }

    #[test]
    fn root_tuples_preserve_caller_order_and_reject_case_insensitive_duplicates() {
        let roots = validate_canonical_paths(&[r"D:\second".to_string(), r"C:\first".to_string()])
            .expect("non-sorted caller order is valid");
        assert_eq!(
            roots,
            vec![PathBuf::from(r"D:\second"), PathBuf::from(r"C:\first")]
        );
        assert_eq!(
            validate_canonical_paths(&[r"C:\Workspace".to_string(), r"c:\workspace\".to_string(),])
                .unwrap_err()
                .reason_code,
            "runtime_sandbox_policy_path_duplicate"
        );
    }

    #[test]
    fn invalid_deny_glob_is_rejected() {
        assert_eq!(
            validate_glob_pattern(r"C:\workspace\[z-a]")
                .expect_err("invalid range")
                .reason_code,
            "runtime_sandbox_policy_glob_invalid"
        );
    }

    #[test]
    fn schema_three_uses_profile_and_windows_projection_as_authority() {
        let payload = managed_payload();
        let json = serde_json::to_string(&payload).expect("serialize");
        let sha256 = format!("sha256:{}", hex_encode(&Sha256::digest(json.as_bytes())));
        let plan = decode_and_validate_policy(&json, &sha256).expect("valid schema three");
        assert_eq!(plan.network, NetworkPolicy::Restricted);
        assert_eq!(plan.workspace_roots, vec![PathBuf::from(r"C:\workspace")]);
        assert_eq!(
            plan.resolve_for_cwd(Path::new(r"C:\workspace"))
                .unwrap()
                .writable_roots
                .len(),
            1
        );
    }

    #[test]
    fn schema_three_policy_has_no_historical_512_kib_cap() {
        let mut payload = managed_payload();
        let extra_entries = (0..6_000)
            .map(|index| FileSystemEntry {
                path: FileSystemPath::Path {
                    path: format!(r"C:\policy-roots\{index:05}\{}", "x".repeat(48)),
                },
                access: FileSystemAccess::Read,
                missing_path_behavior: None,
            })
            .collect::<Vec<_>>();
        let PermissionProfile::Managed { file_system, .. } = &mut payload.permission_profile else {
            unreachable!();
        };
        let ManagedFileSystemPermissions::Restricted { entries, .. } = file_system else {
            unreachable!();
        };
        entries.extend(extra_entries.iter().cloned());
        let Some(WindowsResolvedPermissions {
            file_system: RestrictedFileSystem::Restricted { entries, .. },
            ..
        }) = &mut payload.windows
        else {
            unreachable!();
        };
        entries.extend(extra_entries);

        let json = serde_json::to_string(&payload).expect("serialize large policy");
        assert!(json.len() > 512 * 1024);
        let sha256 = format!("sha256:{}", hex_encode(&Sha256::digest(json.as_bytes())));
        decode_and_validate_policy(&json, &sha256)
            .expect("validity and outer framing, not 512 KiB, bound policy input");
    }

    #[test]
    fn overlay_root_authorities_bind_only_exact_concrete_policy_entries() {
        let payload = managed_payload();
        let json = serde_json::to_string(&payload).expect("serialize");
        let sha256 = format!("sha256:{}", hex_encode(&Sha256::digest(json.as_bytes())));
        let mut plan = decode_and_validate_policy(&json, &sha256).expect("valid policy");
        plan.file_system.entries.push(FileSystemEntry {
            path: FileSystemPath::Path {
                path: r"C:\workspace\.git".to_string(),
            },
            access: FileSystemAccess::Read,
            missing_path_behavior: None,
        });
        let authorities = vec![
            root_authority(
                r"C:\workspace",
                SandboxPolicyRootAccess::Write,
                "00000000000000000000000000000001",
            ),
            root_authority(
                r"C:\workspace\.git",
                SandboxPolicyRootAccess::ReadOnlyCarveout,
                "00000000000000000000000000000002",
            ),
        ];
        assert!(
            plan.binds_sandbox_policy_root_authorities(&authorities, Path::new(r"C:\workspace"))
        );

        let mut wrong_access = authorities.clone();
        wrong_access[1].access = SandboxPolicyRootAccess::Write;
        assert!(
            !plan.binds_sandbox_policy_root_authorities(&wrong_access, Path::new(r"C:\workspace"))
        );

        let mut duplicate_policy_entry = plan.clone();
        duplicate_policy_entry.file_system.entries.push(
            plan.file_system
                .entries
                .last()
                .expect("metadata entry")
                .clone(),
        );
        assert!(!duplicate_policy_entry
            .binds_sandbox_policy_root_authorities(&authorities, Path::new(r"C:\workspace")));

        let mut skip_missing = plan;
        skip_missing
            .file_system
            .entries
            .last_mut()
            .expect("metadata entry")
            .missing_path_behavior = Some(MissingPathBehavior::Skip);
        // The authority pin proves this `skip` entry exists and remains the same
        // object. A granting `Read` authority must still bind only a non-skip entry.
        assert!(skip_missing
            .binds_sandbox_policy_root_authorities(&authorities, Path::new(r"C:\workspace")));
        let mut granting_read = authorities.clone();
        granting_read[1].access = SandboxPolicyRootAccess::Read;
        assert!(!skip_missing
            .binds_sandbox_policy_root_authorities(&granting_read, Path::new(r"C:\workspace")));

        let mut deny_plan = skip_missing;
        deny_plan.file_system.entries.push(FileSystemEntry {
            path: FileSystemPath::Path {
                path: r"C:\workspace\.config".to_string(),
            },
            access: FileSystemAccess::Deny,
            missing_path_behavior: None,
        });
        let mut deny = root_authority(
            r"C:\workspace\.config",
            SandboxPolicyRootAccess::DenyCarveout,
            "00000000000000000000000000000003",
        );
        deny.authority_scope = SandboxPolicyRootAuthorityScope::TurnSnapshot;
        assert!(
            deny_plan.binds_sandbox_policy_root_authorities(&[deny], Path::new(r"C:\workspace"))
        );
    }

    #[test]
    fn additional_namespace_authority_binds_without_granting_access() {
        let payload = managed_payload();
        let json = serde_json::to_string(&payload).expect("serialize");
        let sha256 = format!("sha256:{}", hex_encode(&Sha256::digest(json.as_bytes())));
        let plan = decode_and_validate_policy(&json, &sha256).expect("valid policy");
        let mut namespace = root_authority(
            r"C:\workspace",
            SandboxPolicyRootAccess::Namespace,
            "0000000000000000000000000000000a",
        );
        namespace.expected_kind = SandboxPolicyRootKind::ReparsePoint;
        assert!(
            plan.binds_sandbox_policy_root_authorities(&[namespace], Path::new(r"C:\workspace"),)
        );
    }

    #[test]
    fn turn_snapshot_roots_bind_only_resolved_read_write_semantics() {
        let payload = managed_payload();
        let json = serde_json::to_string(&payload).expect("serialize");
        let sha256 = format!("sha256:{}", hex_encode(&Sha256::digest(json.as_bytes())));
        let mut plan = decode_and_validate_policy(&json, &sha256).expect("valid policy");
        plan.file_system.entries.push(FileSystemEntry {
            path: FileSystemPath::Path {
                path: r"C:\explicit-read".to_string(),
            },
            access: FileSystemAccess::Read,
            missing_path_behavior: None,
        });
        plan.file_system.entries.push(FileSystemEntry {
            path: FileSystemPath::Special {
                value: SpecialPath::Tmpdir,
            },
            access: FileSystemAccess::Write,
            missing_path_behavior: None,
        });
        plan.temporary_write_roots = vec![PathBuf::from(r"C:\turn-temp")];
        let authorities = vec![
            turn_root_authority(
                r"C:\workspace",
                SandboxPolicyRootAccess::Write,
                "00000000000000000000000000000011",
            ),
            turn_root_authority(
                r"C:\explicit-read",
                SandboxPolicyRootAccess::Read,
                "00000000000000000000000000000012",
            ),
            turn_root_authority(
                r"C:\turn-temp",
                SandboxPolicyRootAccess::Write,
                "00000000000000000000000000000013",
            ),
        ];
        assert!(
            plan.binds_sandbox_policy_root_authorities(&authorities, Path::new(r"C:\workspace"))
        );

        let mut wrong_access = authorities.clone();
        wrong_access[0].access = SandboxPolicyRootAccess::Read;
        assert!(
            !plan.binds_sandbox_policy_root_authorities(&wrong_access, Path::new(r"C:\workspace"))
        );
        let unmaterialized = turn_root_authority(
            r"C:\not-a-policy-root",
            SandboxPolicyRootAccess::Write,
            "00000000000000000000000000000014",
        );
        assert!(!plan
            .binds_sandbox_policy_root_authorities(&[unmaterialized], Path::new(r"C:\workspace")));

        let mut broad_read = plan;
        broad_read.file_system.entries.retain(|entry| {
            !matches!(
                &entry.path,
                FileSystemPath::Path { path } if path == r"C:\workspace"
            )
        });
        let workspace_read = turn_root_authority(
            r"C:\workspace",
            SandboxPolicyRootAccess::Read,
            "00000000000000000000000000000015",
        );
        assert!(broad_read.binds_sandbox_policy_root_authorities(
            &[workspace_read.clone()],
            Path::new(r"C:\workspace")
        ));
        let other_volume = turn_root_authority(
            r"D:\workspace",
            SandboxPolicyRootAccess::Read,
            "00000000000000000000000000000016",
        );
        assert!(!broad_read
            .binds_sandbox_policy_root_authorities(&[other_volume], Path::new(r"C:\workspace")));

        let mut additional = workspace_read;
        additional.authority_scope = SandboxPolicyRootAuthorityScope::AdditionalPermissions;
        assert!(!broad_read
            .binds_sandbox_policy_root_authorities(&[additional], Path::new(r"C:\workspace")));
    }

    #[test]
    fn schema_three_rejects_structural_windows_projection_drift() {
        let mut payload = managed_payload();
        payload.windows.as_mut().expect("windows").network = NetworkPolicy::Enabled;
        assert_eq!(
            validate_payload(payload, format!("sha256:{}", "a".repeat(64)))
                .unwrap_err()
                .reason_code,
            "runtime_sandbox_policy_invalid"
        );
    }

    #[test]
    fn temporary_roots_require_a_writable_tmpdir_entry() {
        let mut payload = managed_payload();
        payload
            .windows
            .as_mut()
            .expect("windows")
            .temporary_write_roots = vec![r"C:\temp".to_string()];
        assert_eq!(
            validate_payload(payload, format!("sha256:{}", "a".repeat(64)))
                .unwrap_err()
                .reason_code,
            "runtime_sandbox_windows_projection_mismatch"
        );
    }

    #[test]
    fn windows_mode_uses_materialized_write_roots() {
        let slash_tmp_only = vec![FileSystemEntry {
            path: FileSystemPath::Special {
                value: SpecialPath::SlashTmp,
            },
            access: FileSystemAccess::Write,
            missing_path_behavior: None,
        }];
        assert!(!windows_has_effective_write_roots(&slash_tmp_only, &[]));

        let tmpdir = vec![FileSystemEntry {
            path: FileSystemPath::Special {
                value: SpecialPath::Tmpdir,
            },
            access: FileSystemAccess::Write,
            missing_path_behavior: None,
        }];
        assert!(!windows_has_effective_write_roots(&tmpdir, &[]));
        assert!(windows_has_effective_write_roots(
            &tmpdir,
            &[PathBuf::from(r"C:\temp")]
        ));
    }

    #[test]
    fn profile_validation_has_no_codex_incompatible_entry_count_rule() {
        let entries = (0..513)
            .map(|_| FileSystemEntry {
                path: FileSystemPath::Special {
                    value: SpecialPath::Root,
                },
                access: FileSystemAccess::Read,
                missing_path_behavior: None,
            })
            .collect::<Vec<_>>();
        assert!(validate_entries(&entries).is_ok());
    }

    #[test]
    fn glob_depth_matches_the_typescript_safe_integer_contract() {
        let mut payload = managed_payload();
        let PermissionProfile::Managed { file_system, .. } = &mut payload.permission_profile else {
            unreachable!()
        };
        let ManagedFileSystemPermissions::Restricted {
            glob_scan_max_depth,
            ..
        } = file_system
        else {
            unreachable!()
        };
        *glob_scan_max_depth = Some(JAVASCRIPT_MAX_SAFE_INTEGER);
        let Some(WindowsResolvedPermissions { file_system, .. }) = &mut payload.windows else {
            unreachable!()
        };
        let RestrictedFileSystem::Restricted {
            glob_scan_max_depth,
            ..
        } = file_system;
        *glob_scan_max_depth = Some(JAVASCRIPT_MAX_SAFE_INTEGER);
        assert!(validate_payload(payload, format!("sha256:{}", "a".repeat(64))).is_ok());

        let mut payload = managed_payload();
        let PermissionProfile::Managed { file_system, .. } = &mut payload.permission_profile else {
            unreachable!()
        };
        let ManagedFileSystemPermissions::Restricted {
            glob_scan_max_depth,
            ..
        } = file_system
        else {
            unreachable!()
        };
        *glob_scan_max_depth = Some(JAVASCRIPT_MAX_SAFE_INTEGER + 1);
        let Some(WindowsResolvedPermissions { file_system, .. }) = &mut payload.windows else {
            unreachable!()
        };
        let RestrictedFileSystem::Restricted {
            glob_scan_max_depth,
            ..
        } = file_system;
        *glob_scan_max_depth = Some(JAVASCRIPT_MAX_SAFE_INTEGER + 1);
        assert_eq!(
            validate_payload(payload, format!("sha256:{}", "a".repeat(64)))
                .unwrap_err()
                .reason_code,
            "runtime_sandbox_policy_invalid"
        );
    }
}
