// SPDX-License-Identifier: MPL-2.0

#![cfg(windows)]

//! Bounded Codex-compatible preflight for paths writable by `Everyone`.
//!
//! `WRITE_RESTRICTED` evaluates both the ordinary identity and every restricting
//! SID. An `Everyone` write ACE can therefore satisfy the restricting side of
//! that check outside approved roots. Current Codex mitigates this by adding a
//! capability-SID deny ACE to discovered external paths. Discovery and ACL
//! application remain bounded and best effort, matching Codex compatibility.

use std::collections::{BTreeMap, HashSet};
use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use super::capabilities::CapabilityPlan;
use super::setup::{
    apply_explicit_sid_acl_requirements, path_has_everyone_write_allow, AclAccess, AclPrincipal,
    AclRequirement, SetupResult,
};

const MAX_ITEMS_PER_DIRECTORY: usize = 1_000;
const AUDIT_TIME_LIMIT: Duration = Duration::from_secs(2);
const MAX_CHECKED_PATHS: usize = 50_000;
const SKIP_DIRECTORY_SUFFIXES: &[&str] = &[
    "/windows/installer",
    "/windows/registration",
    "/programdata",
];

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(super) struct WorldWritableAuditReport {
    pub checked_path_count: usize,
    pub flagged_path_count: usize,
    pub workspace_carveout_count: usize,
    pub deny_satisfied_count: usize,
    pub acl_probe_failure_count: usize,
    pub deny_failure_count: usize,
    pub scan_truncated: bool,
}

#[derive(Debug, Default)]
struct AuditScan {
    flagged: Vec<PathBuf>,
    checked_path_count: usize,
    acl_probe_failure_count: usize,
    scan_truncated: bool,
}

/// The caller must hold the shared ACL mutation lock across this function
/// and every adjacent capability/NUL DACL update for the launch.
pub(super) fn apply_world_writable_scan_and_denies_under_shared_acl_lock(
    cwd: &Path,
    environment: &BTreeMap<String, String>,
    capability_plan: &CapabilityPlan,
) -> WorldWritableAuditReport {
    apply_world_writable_scan_and_denies_with(
        cwd,
        environment,
        capability_plan,
        |path| path_has_everyone_write_allow(path).map_err(|_| ()),
        apply_explicit_sid_acl_requirements,
    )
}

fn apply_world_writable_scan_and_denies_with(
    cwd: &Path,
    environment: &BTreeMap<String, String>,
    capability_plan: &CapabilityPlan,
    probe: impl FnMut(&Path) -> Result<bool, ()>,
    mut apply: impl FnMut(&[AclRequirement]) -> SetupResult<()>,
) -> WorldWritableAuditReport {
    let scan = audit_everyone_writable_with_probe(cwd, environment, probe);
    let (requirements, workspace_carveout_count) =
        plan_capability_denies(&scan.flagged, capability_plan);
    let mut deny_satisfied_count = 0;
    let mut deny_failure_count = 0;
    for requirement in &requirements {
        match apply(std::slice::from_ref(requirement)) {
            Ok(()) => deny_satisfied_count += 1,
            Err(error) => {
                deny_failure_count += 1;
                eprintln!(
                    "runtime_sandbox_world_writable_deny_failed path={} error={}",
                    requirement.path.display(),
                    error
                );
            }
        }
    }
    if scan.acl_probe_failure_count > 0 || scan.scan_truncated {
        eprintln!(
            "runtime_sandbox_world_writable_audit_incomplete probe_failures={} truncated={}",
            scan.acl_probe_failure_count, scan.scan_truncated
        );
    }
    WorldWritableAuditReport {
        checked_path_count: scan.checked_path_count,
        flagged_path_count: scan.flagged.len(),
        workspace_carveout_count,
        deny_satisfied_count,
        acl_probe_failure_count: scan.acl_probe_failure_count,
        deny_failure_count,
        scan_truncated: scan.scan_truncated,
    }
}

fn audit_everyone_writable_with_probe(
    cwd: &Path,
    environment: &BTreeMap<String, String>,
    mut probe: impl FnMut(&Path) -> Result<bool, ()>,
) -> AuditScan {
    let started = Instant::now();
    let mut scan = AuditScan::default();
    let mut seen = HashSet::new();

    if let Ok(entries) = fs::read_dir(cwd) {
        for entry in entries.flatten().take(MAX_ITEMS_PER_DIRECTORY) {
            if audit_budget_exhausted(started, scan.checked_path_count) {
                scan.scan_truncated = true;
                break;
            }
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            if file_type.is_symlink() || !file_type.is_dir() {
                continue;
            }
            scan_path(entry.path(), &mut scan, &mut seen, &mut probe);
        }
    }

    for root in gather_candidates(cwd, environment) {
        if audit_budget_exhausted(started, scan.checked_path_count) {
            scan.scan_truncated = true;
            break;
        }
        scan_path(root.clone(), &mut scan, &mut seen, &mut probe);
        if let Ok(entries) = fs::read_dir(&root) {
            for entry in entries.flatten().take(MAX_ITEMS_PER_DIRECTORY) {
                if audit_budget_exhausted(started, scan.checked_path_count) {
                    scan.scan_truncated = true;
                    break;
                }
                let Ok(file_type) = entry.file_type() else {
                    continue;
                };
                if file_type.is_symlink() || !file_type.is_dir() {
                    continue;
                }
                let path = entry.path();
                if should_skip_directory(&path) {
                    continue;
                }
                scan_path(path, &mut scan, &mut seen, &mut probe);
            }
        }
    }
    scan
}

fn scan_path(
    path: PathBuf,
    scan: &mut AuditScan,
    seen: &mut HashSet<String>,
    probe: &mut impl FnMut(&Path) -> Result<bool, ()>,
) {
    scan.checked_path_count += 1;
    match probe(&path) {
        Ok(true) => {
            let path = fs::canonicalize(&path).unwrap_or(path);
            if seen.insert(canonical_path_key(&path)) {
                scan.flagged.push(path);
            }
        }
        Ok(false) => {}
        Err(()) => scan.acl_probe_failure_count += 1,
    }
}

fn plan_capability_denies(
    flagged: &[PathBuf],
    capability_plan: &CapabilityPlan,
) -> (Vec<AclRequirement>, usize) {
    let mut requirements = Vec::new();
    let mut workspace_carveout_count = 0;
    let sids = capability_plan.token_sids();
    for path in flagged {
        if capability_plan.contains_writable_path(path) {
            workspace_carveout_count += 1;
            continue;
        }
        for sid in &sids {
            requirements.push(AclRequirement {
                path: path.clone(),
                principal: AclPrincipal::Sid(sid.clone()),
                access: AclAccess::DenyWrite,
            });
        }
    }
    (requirements, workspace_carveout_count)
}

fn gather_candidates(cwd: &Path, environment: &BTreeMap<String, String>) -> Vec<PathBuf> {
    let mut seen = HashSet::new();
    let mut candidates = Vec::new();
    unique_push(&mut seen, &mut candidates, cwd.to_path_buf());
    for key in ["TEMP", "TMP"] {
        if let Some(value) = environment_value(environment, key).or_else(|| std::env::var(key).ok())
        {
            unique_push(&mut seen, &mut candidates, PathBuf::from(value));
        }
    }
    if let Some(value) = std::env::var_os("USERPROFILE") {
        unique_push(&mut seen, &mut candidates, PathBuf::from(value));
    }
    if let Some(value) = std::env::var_os("PUBLIC") {
        unique_push(&mut seen, &mut candidates, PathBuf::from(value));
    }
    if let Some(value) =
        environment_value(environment, "PATH").or_else(|| std::env::var("PATH").ok())
    {
        for entry in std::env::split_paths(OsStr::new(&value)) {
            if !entry.as_os_str().is_empty() {
                unique_push(&mut seen, &mut candidates, entry);
            }
        }
    }
    for path in [PathBuf::from("C:/"), PathBuf::from("C:/Windows")] {
        unique_push(&mut seen, &mut candidates, path);
    }
    candidates
}

fn unique_push(seen: &mut HashSet<PathBuf>, output: &mut Vec<PathBuf>, path: PathBuf) {
    if let Ok(canonical) = fs::canonicalize(path) {
        if seen.insert(canonical.clone()) {
            output.push(canonical);
        }
    }
}

fn environment_value(environment: &BTreeMap<String, String>, requested: &str) -> Option<String> {
    environment
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(requested))
        .map(|(_, value)| value.clone())
}

fn should_skip_directory(path: &Path) -> bool {
    let normalized = path
        .to_string_lossy()
        .replace('\\', "/")
        .to_ascii_lowercase();
    SKIP_DIRECTORY_SUFFIXES
        .iter()
        .any(|suffix| normalized.ends_with(suffix))
}

fn audit_budget_exhausted(started: Instant, checked_path_count: usize) -> bool {
    started.elapsed() > AUDIT_TIME_LIMIT || checked_path_count > MAX_CHECKED_PATHS
}

fn canonical_path_key(path: &Path) -> String {
    let canonical = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let key = canonical
        .to_string_lossy()
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_ascii_lowercase();
    if let Some(rest) = key.strip_prefix(r"\\?\unc\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = key.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        key
    }
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;

    use super::*;
    use crate::windows_sandbox::capabilities::RootCapability;
    use crate::windows_sandbox::setup::{SetupError, SetupErrorCode};

    struct TestDirectory(PathBuf);

    impl Drop for TestDirectory {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn canonical_path_key_resolves_existing_lexical_aliases() {
        let root = std::env::temp_dir().join(format!(
            "hbs-world-audit-canonical-key-{}",
            std::process::id()
        ));
        let child = root.join("child");
        fs::create_dir_all(&child).expect("create canonical-key test root");
        let _cleanup = TestDirectory(root.clone());

        assert_eq!(
            canonical_path_key(&child.join("..")),
            canonical_path_key(&root)
        );
    }

    #[test]
    fn deny_plan_uses_only_filesystem_capability_sids_and_keeps_workspace_writable() {
        let plan = CapabilityPlan::WorkspaceWrite {
            roots: vec![
                RootCapability {
                    root: PathBuf::from(r"C:\workspace"),
                    sid: "S-1-5-21-1-2-3-4".to_string(),
                },
                RootCapability {
                    root: PathBuf::from(r"D:\other-root"),
                    sid: "S-1-5-21-5-6-7-8".to_string(),
                },
            ],
        };
        let (requirements, carveouts) = plan_capability_denies(
            &[
                PathBuf::from(r"C:\workspace\generated"),
                PathBuf::from(r"E:\everyone-writable"),
            ],
            &plan,
        );
        assert_eq!(carveouts, 1);
        assert_eq!(requirements.len(), 2);
        assert!(requirements.iter().all(|entry| {
            entry.path == PathBuf::from(r"E:\everyone-writable")
                && entry.access == AclAccess::DenyWrite
        }));
        assert_eq!(
            requirements
                .iter()
                .map(|entry| entry.principal.clone())
                .collect::<std::collections::BTreeSet<_>>(),
            std::collections::BTreeSet::from([
                AclPrincipal::Sid("S-1-5-21-1-2-3-4".to_string()),
                AclPrincipal::Sid("S-1-5-21-5-6-7-8".to_string()),
            ])
        );
    }

    #[test]
    fn readonly_plan_denies_every_flagged_external_path() {
        let plan = CapabilityPlan::ReadOnly {
            sid: "S-1-5-21-1-2-3-4".to_string(),
        };
        let (requirements, carveouts) =
            plan_capability_denies(&[PathBuf::from(r"C:\unsafe")], &plan);
        assert_eq!(carveouts, 0);
        assert_eq!(requirements.len(), 1);
        assert_eq!(requirements[0].access, AclAccess::DenyWrite);
    }

    #[test]
    fn known_everyone_write_deny_failure_is_best_effort() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "hbs-world-audit-known-failure-{}-{unique}",
            std::process::id()
        ));
        fs::create_dir(&root).expect("create test root");
        let _cleanup = TestDirectory(root.clone());
        let root_key = canonical_path_key(&root);
        let apply_called = Cell::new(false);
        let report = apply_world_writable_scan_and_denies_with(
            &root,
            &BTreeMap::new(),
            &CapabilityPlan::ReadOnly {
                sid: "S-1-5-21-1-2-3-4".to_string(),
            },
            |path| Ok(canonical_path_key(path) == root_key),
            |requirements| {
                apply_called.set(true);
                assert_eq!(requirements.len(), 1);
                Err(SetupError::new(
                    SetupErrorCode::AclProvisionFailed,
                    "synthetic deny failure",
                ))
            },
        );

        assert_eq!(report.flagged_path_count, 1);
        assert_eq!(report.deny_satisfied_count, 0);
        assert_eq!(report.deny_failure_count, 1);
        assert!(apply_called.get());
    }

    #[test]
    fn skip_list_matches_the_pinned_codex_system_directories() {
        assert!(should_skip_directory(Path::new(r"C:\Windows\Installer")));
        assert!(should_skip_directory(Path::new(r"C:\Windows\Registration")));
        assert!(should_skip_directory(Path::new(r"C:\ProgramData")));
        assert!(!should_skip_directory(Path::new(r"C:\Windows\System32")));
    }
}
