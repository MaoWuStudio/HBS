// SPDX-License-Identifier: MPL-2.0 AND Apache-2.0
// Modified by HBS. OpenAI Codex portions retain Apache-2.0, HBS changes use MPL-2.0.
// Upstream: codex-rs/windows-sandbox-rs/src/setup.rs.
// HBS adapted the profile exclusions and root enumeration to its own state directories.
// See third_party/openai-codex/ for the revision, LICENSE and NOTICE.

#![cfg(windows)]

use std::fs;
use std::path::{Path, PathBuf};

use super::orchestrator::SandboxRuntimePreparationRequest;
use super::policy::{ResolvedSandboxPolicy, WritableRoot};
use super::process::NativeSandboxError;
use super::ssh_config_dependencies::ssh_config_dependency_paths;

// These are the current Codex USERPROFILE root exclusions. Keep this list
// exact; broader restrictions belong in an explicit policy, not this planner.
const USER_PROFILE_READ_EXCLUSIONS: &[&str] = &[
    ".ssh",
    ".tsh",
    ".brev",
    ".gnupg",
    ".aws",
    ".azure",
    ".kube",
    ".docker",
    ".config",
    ".npm",
    ".pki",
    ".terraform.d",
];
const WINDOWS_PLATFORM_READ_ROOTS: &[&str] = &[
    r"C:\Windows",
    r"C:\Program Files",
    r"C:\Program Files (x86)",
    r"C:\ProgramData",
];
#[derive(Debug)]
pub(super) struct RuntimeRootProtection {
    pub(super) user_profile: PathBuf,
    pub(super) ssh_dependency_paths: Vec<PathBuf>,
    pub(super) control_roots: Vec<PathBuf>,
}

pub(super) fn runtime_root_protection(
    request: &SandboxRuntimePreparationRequest,
) -> Result<RuntimeRootProtection, NativeSandboxError> {
    let runner_version_root = request
        .runner_executable
        .parent()
        .ok_or_else(|| error("runtime_sandbox_runner_path_invalid"))?;
    let protected_bin_root = runner_version_root
        .parent()
        .ok_or_else(|| error("runtime_sandbox_runner_path_invalid"))?
        .to_path_buf();
    // Match Codex's write-root filtering boundary: the sandbox state subtree
    // and protected helper-bin subtree are protected, while the packaged setup
    // helper's parent is not an additional policy root.
    runtime_root_protection_for_control_roots(vec![request.state_root.clone(), protected_bin_root])
}

pub(super) fn runtime_root_protection_for_control_roots(
    mut control_roots: Vec<PathBuf>,
) -> Result<RuntimeRootProtection, NativeSandboxError> {
    let user_profile = std::env::var_os("USERPROFILE")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute() && !path.as_os_str().is_empty())
        .ok_or_else(|| error("runtime_sandbox_user_profile_unavailable"))?;
    // Match current Codex: SSH dependency discovery protects every valid path
    // it can observe, while malformed/unreadable entries remain best-effort and
    // cannot block an unrelated sandbox command.
    let ssh_dependency_paths = ssh_config_dependency_paths(&user_profile);
    if control_roots
        .iter()
        .any(|path| !path.is_absolute() || path.as_os_str().is_empty())
    {
        return Err(error("runtime_sandbox_control_root_invalid"));
    }
    normalize_paths(&mut control_roots);
    Ok(RuntimeRootProtection {
        user_profile,
        ssh_dependency_paths,
        control_roots,
    })
}

/// Mirrors Codex's effective Windows ACL/capability grant filtering. Sensitive
/// profile and sandbox state roots are omitted rather than turning an otherwise
/// valid profile into a launch failure.
pub(super) fn filter_effective_policy_grants(
    policy: &mut ResolvedSandboxPolicy,
    protection: &RuntimeRootProtection,
) -> Result<(), NativeSandboxError> {
    let mut readable_roots = Vec::new();
    for root in std::mem::take(&mut policy.readable_roots) {
        if is_user_profile_root(&root, protection) {
            readable_roots.extend(
                profile_read_roots(protection)
                    .into_iter()
                    .filter(|child| dynamic_read_rejection(child, protection).is_none()),
            );
            continue;
        }
        if is_sensitive_user_profile_root(&root, protection) {
            continue;
        }
        validate_dynamic_read_root(&root, protection)?;
        readable_roots.push(root);
    }
    normalize_paths(&mut readable_roots);
    policy.readable_roots = readable_roots;

    let mut writable_roots = Vec::new();
    for root in std::mem::take(&mut policy.writable_roots) {
        if is_user_profile_root(&root.root, protection) {
            for child in profile_read_roots(protection) {
                if dynamic_write_rejection(&child, protection).is_some() {
                    continue;
                }
                writable_roots.push(WritableRoot {
                    read_only_subpaths: root
                        .read_only_subpaths
                        .iter()
                        .filter(|path| protected_path_is_same_or_inside(&child, path))
                        .cloned()
                        .collect(),
                    root: child,
                });
            }
            continue;
        }
        if is_sensitive_user_profile_root(&root.root, protection)
            || is_sensitive_control_write_root(&root.root, protection)
        {
            continue;
        }
        validate_dynamic_write_root(&root.root, protection)?;
        writable_roots.push(root);
    }
    normalize_writable_roots(&mut writable_roots);
    policy.writable_roots = writable_roots;
    Ok(())
}

pub(super) fn validate_write_roots(
    policy: &ResolvedSandboxPolicy,
    protection: &RuntimeRootProtection,
) -> Result<(), NativeSandboxError> {
    for root in policy.all_write_roots() {
        validate_dynamic_write_root(&root, protection)?;
    }
    Ok(())
}

pub(super) fn read_acl_roots(
    request: &SandboxRuntimePreparationRequest,
    policy: &ResolvedSandboxPolicy,
    protection: &RuntimeRootProtection,
) -> Result<Vec<PathBuf>, NativeSandboxError> {
    let platform_roots = WINDOWS_PLATFORM_READ_ROOTS
        .iter()
        .map(PathBuf::from)
        .filter(|path| path.exists())
        .collect::<Vec<_>>();
    // Setup accounts remain ordinary local Users. Dynamic refresh probes the
    // well-known read ACLs before deciding whether a platform grant is needed.
    let mut roots = policy.readable_roots.clone();
    roots.extend(policy.all_write_roots());
    if policy.has_root_read_access {
        roots.push(request.command_cwd.clone());
        roots.extend(
            profile_read_roots(protection)
                .into_iter()
                .filter(|root| dynamic_read_rejection(root, protection).is_none()),
        );
    }
    if policy.has_root_read_access || policy.include_platform_read_roots {
        roots.extend(platform_roots);
    }
    for executable in &request.command_executables {
        let covered = roots
            .iter()
            .any(|root| protected_path_is_same_or_inside(root, executable));
        if covered || !policy.has_root_read_access {
            continue;
        }
        validate_dynamic_read_root(executable, protection)?;
        roots.push(executable.clone());
        if let Some(parent) = executable.parent() {
            validate_dynamic_read_root(parent, protection)?;
            roots.push(parent.to_path_buf());
        }
    }
    normalize_paths(&mut roots);
    for root in &roots {
        validate_dynamic_read_root(root, protection)?;
    }
    Ok(roots)
}

fn profile_read_roots(protection: &RuntimeRootProtection) -> Vec<PathBuf> {
    let entries = match fs::read_dir(&protection.user_profile) {
        Ok(entries) => entries,
        Err(_) => return vec![protection.user_profile.clone()],
    };

    entries
        .filter_map(Result::ok)
        .map(|entry| (entry.file_name(), entry.path()))
        .filter(|(name, _)| {
            let name = name.to_string_lossy();
            !USER_PROFILE_READ_EXCLUSIONS
                .iter()
                .any(|excluded| name.eq_ignore_ascii_case(excluded))
        })
        .map(|(_, path)| path)
        .collect()
}

fn validate_dynamic_read_root(
    root: &Path,
    protection: &RuntimeRootProtection,
) -> Result<(), NativeSandboxError> {
    if !root.is_absolute() || root.as_os_str().is_empty() {
        return Err(error("runtime_sandbox_read_acl_plan_invalid"));
    }
    if let Some(reason_code) = dynamic_read_rejection(root, protection) {
        return Err(error(reason_code));
    }
    Ok(())
}

fn dynamic_read_rejection(root: &Path, protection: &RuntimeRootProtection) -> Option<&'static str> {
    if is_sensitive_user_profile_root(root, protection) {
        return Some("runtime_sandbox_sensitive_read_root_unsupported");
    }
    None
}

pub(super) fn validate_dynamic_write_root(
    root: &Path,
    protection: &RuntimeRootProtection,
) -> Result<(), NativeSandboxError> {
    if !root.is_absolute() || root.as_os_str().is_empty() {
        return Err(error("runtime_sandbox_write_acl_plan_invalid"));
    }
    if let Some(reason_code) = dynamic_write_rejection(root, protection) {
        return Err(error(reason_code));
    }
    Ok(())
}

pub(super) fn validate_dynamic_deny_root(
    root: &Path,
    _protection: &RuntimeRootProtection,
) -> Result<(), NativeSandboxError> {
    if !root.is_absolute() || root.as_os_str().is_empty() {
        return Err(error("runtime_sandbox_acl_plan_invalid"));
    }
    Ok(())
}

fn dynamic_write_rejection(
    root: &Path,
    protection: &RuntimeRootProtection,
) -> Option<&'static str> {
    if is_sensitive_user_profile_root(root, protection) {
        return Some("runtime_sandbox_sensitive_write_root_unsupported");
    }
    // The first protected subtree is the sandbox state directory. Its parent is
    // the HBS state home, analogous to CODEX_HOME: Codex filters that exact root
    // but does not reject an ancestor merely because it contains protected state.
    if is_sensitive_control_write_root(root, protection) {
        return Some("runtime_sandbox_control_write_root_unsupported");
    }
    None
}

fn is_sensitive_control_write_root(root: &Path, protection: &RuntimeRootProtection) -> bool {
    let state_home_is_exact = protection
        .control_roots
        .first()
        .and_then(|state_root| state_root.parent())
        .is_some_and(|state_home| canonical_path_key(state_home) == canonical_path_key(root));
    state_home_is_exact
        || protection
            .control_roots
            .iter()
            .any(|control| protected_path_is_same_or_inside(control, root))
}

fn is_user_profile_root(root: &Path, protection: &RuntimeRootProtection) -> bool {
    canonical_path_key(root) == canonical_path_key(&protection.user_profile)
}

fn is_sensitive_user_profile_root(root: &Path, protection: &RuntimeRootProtection) -> bool {
    if is_user_profile_root(root, protection) {
        return true;
    }
    if is_user_profile_root_exclusion(root, &protection.user_profile) {
        return true;
    }
    is_ssh_config_dependency_root(
        root,
        &protection.user_profile,
        &protection.ssh_dependency_paths,
    )
}

fn is_user_profile_root_exclusion(root: &Path, user_profile: &Path) -> bool {
    let Some(child_name) = user_profile_child_name(root, user_profile) else {
        return false;
    };
    USER_PROFILE_READ_EXCLUSIONS
        .iter()
        .any(|excluded| child_name.eq_ignore_ascii_case(excluded))
}

fn is_ssh_config_dependency_root(
    root: &Path,
    user_profile: &Path,
    dependency_paths: &[PathBuf],
) -> bool {
    let Some(child_name) = user_profile_child_name(root, user_profile) else {
        return false;
    };
    dependency_paths.iter().any(|dependency| {
        user_profile_child_name(dependency, user_profile)
            .is_some_and(|dependency_child| child_name.eq_ignore_ascii_case(&dependency_child))
    })
}

fn user_profile_child_name(path: &Path, user_profile: &Path) -> Option<String> {
    let path = canonical_path_key(path);
    let profile = canonical_path_key(user_profile);
    let relative = path.strip_prefix(&format!("{}/", profile.trim_end_matches('/')))?;
    relative
        .split('/')
        .next()
        .filter(|name| !name.is_empty())
        .map(str::to_string)
}

fn normalize_paths(paths: &mut Vec<PathBuf>) {
    paths.sort_by_key(|path| canonical_path_key(path));
    paths.dedup_by(|left, right| canonical_path_key(left) == canonical_path_key(right));
}

fn normalize_writable_roots(roots: &mut Vec<WritableRoot>) {
    roots.sort_by_key(|root| canonical_path_key(&root.root));
    let mut normalized: Vec<WritableRoot> = Vec::with_capacity(roots.len());
    for mut root in std::mem::take(roots) {
        normalize_paths(&mut root.read_only_subpaths);
        if let Some(previous) = normalized
            .last_mut()
            .filter(|previous| canonical_path_key(&previous.root) == canonical_path_key(&root.root))
        {
            previous.read_only_subpaths.extend(root.read_only_subpaths);
            normalize_paths(&mut previous.read_only_subpaths);
        } else {
            normalized.push(root);
        }
    }
    *roots = normalized;
}

fn protected_path_is_same_or_inside(root: &Path, candidate: &Path) -> bool {
    let root = canonical_path_key(root);
    let candidate = canonical_path_key(candidate);
    candidate == root || candidate.starts_with(&format!("{}/", root.trim_end_matches('/')))
}

fn canonical_path_key(path: &Path) -> String {
    let canonical = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    normalize_path_key(&canonical)
}

fn normalize_path_key(path: &Path) -> String {
    let key = path
        .to_string_lossy()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_ascii_lowercase();
    if let Some(rest) = key.strip_prefix("//?/unc/") {
        format!("//{rest}")
    } else if let Some(rest) = key.strip_prefix("//?/") {
        rest.to_string()
    } else {
        key
    }
}

fn error(reason_code: &'static str) -> NativeSandboxError {
    NativeSandboxError::plain(reason_code)
}

#[cfg(test)]
mod tests {
    use super::super::policy::WritableRoot;
    use super::*;
    use std::collections::HashSet;

    struct TestDirectory(PathBuf);

    impl TestDirectory {
        fn new(label: &str) -> Self {
            let unique = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("clock")
                .as_nanos();
            let path = std::env::temp_dir().join(format!(
                "hbs-acl-root-{label}-{}-{unique}",
                std::process::id()
            ));
            assert!(!path.exists());
            fs::create_dir_all(&path).expect("create test directory");
            Self(path)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TestDirectory {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn protection() -> RuntimeRootProtection {
        RuntimeRootProtection {
            user_profile: PathBuf::from(r"C:\Users\owner"),
            ssh_dependency_paths: vec![
                PathBuf::from(r"C:\Users\owner\.ssh\config"),
                PathBuf::from(r"C:\Users\owner\.keys\id_ed25519"),
            ],
            control_roots: vec![
                PathBuf::from(r"C:\hbs-state\windows-sandbox"),
                PathBuf::from(r"C:\hbs-state\windows-sandbox-bin"),
            ],
        }
    }

    #[test]
    fn profile_root_exclusions_and_ssh_dependencies_are_rejected_uniformly() {
        let protection = protection();
        for root in [
            PathBuf::from(r"C:\Users\owner"),
            PathBuf::from(r"C:\Users\owner\.keys\project"),
        ] {
            assert_eq!(
                validate_dynamic_read_root(&root, &protection)
                    .unwrap_err()
                    .reason_code,
                "runtime_sandbox_sensitive_read_root_unsupported"
            );
            assert_eq!(
                validate_dynamic_write_root(&root, &protection)
                    .unwrap_err()
                    .reason_code,
                "runtime_sandbox_sensitive_write_root_unsupported"
            );
        }
        for excluded in USER_PROFILE_READ_EXCLUSIONS {
            let root = protection
                .user_profile
                .join(excluded)
                .join("nested-project");
            assert_eq!(
                validate_dynamic_read_root(&root, &protection)
                    .unwrap_err()
                    .reason_code,
                "runtime_sandbox_sensitive_read_root_unsupported"
            );
            assert_eq!(
                validate_dynamic_write_root(&root, &protection)
                    .unwrap_err()
                    .reason_code,
                "runtime_sandbox_sensitive_write_root_unsupported"
            );
        }
        for root in [
            PathBuf::from(r"C:\Users\owner\Documents\repo"),
            PathBuf::from(r"C:\Users\owner\Desktop\repo"),
            PathBuf::from(r"C:\Users"),
        ] {
            assert!(validate_dynamic_read_root(&root, &protection).is_ok());
            assert!(validate_dynamic_write_root(&root, &protection).is_ok());
        }
    }

    #[test]
    fn explicit_sensitive_policy_roots_are_filtered_without_dropping_ordinary_grants() {
        let protection = protection();
        let sensitive = PathBuf::from(r"C:\Users\owner\.aws\project");
        let ordinary = PathBuf::from(r"C:\workspace");
        let mut policy = ResolvedSandboxPolicy {
            has_root_read_access: false,
            has_declared_read_restrictions: false,
            minimal_read_requested: false,
            include_platform_read_roots: false,
            readable_roots: vec![ordinary.clone(), sensitive.clone()],
            writable_roots: vec![
                WritableRoot {
                    root: ordinary.clone(),
                    read_only_subpaths: Vec::new(),
                },
                WritableRoot {
                    root: sensitive.clone(),
                    read_only_subpaths: Vec::new(),
                },
            ],
            deny_read_paths: Vec::new(),
            deny_write_paths: Vec::new(),
            existing_only_deny_paths: Vec::new(),
            deny_glob_patterns: Vec::new(),
            glob_scan_max_depth: None,
        };
        filter_effective_policy_grants(&mut policy, &protection).unwrap();
        assert_eq!(policy.readable_roots, vec![ordinary.clone()]);
        assert_eq!(policy.all_write_roots(), vec![ordinary]);

        let mut sensitive_only = ResolvedSandboxPolicy {
            readable_roots: vec![sensitive.clone()],
            writable_roots: vec![WritableRoot {
                root: sensitive,
                read_only_subpaths: Vec::new(),
            }],
            ..policy
        };
        filter_effective_policy_grants(&mut sensitive_only, &protection).unwrap();
        assert!(sensitive_only.readable_roots.is_empty());
        assert!(sensitive_only.writable_roots.is_empty());
    }

    #[test]
    fn control_roots_only_filter_exact_state_home_and_protected_write_subtrees() {
        let protection = protection();
        for root in [
            PathBuf::from(r"C:\hbs-state"),
            PathBuf::from(r"C:\hbs-state\windows-sandbox"),
            PathBuf::from(r"C:\hbs-state\windows-sandbox\secrets"),
            PathBuf::from(r"C:\hbs-state\windows-sandbox-bin"),
            PathBuf::from(r"C:\hbs-state\windows-sandbox-bin\nested"),
        ] {
            assert!(validate_dynamic_read_root(&root, &protection).is_ok());
            assert!(validate_dynamic_deny_root(&root, &protection).is_ok());
        }

        for root in [
            PathBuf::from(r"C:\hbs-state"),
            PathBuf::from(r"C:\hbs-state\windows-sandbox"),
            PathBuf::from(r"C:\hbs-state\windows-sandbox\capabilities"),
            PathBuf::from(r"C:\hbs-state\windows-sandbox-bin"),
            PathBuf::from(r"C:\hbs-state\windows-sandbox-bin\temp"),
        ] {
            assert_eq!(
                validate_dynamic_write_root(&root, &protection)
                    .unwrap_err()
                    .reason_code,
                "runtime_sandbox_control_write_root_unsupported"
            );
        }
        for root in [
            Path::new(r"C:\"),
            Path::new(r"C:\hbs-state\workspace"),
            Path::new(r"C:\other-workspace"),
        ] {
            assert!(validate_dynamic_read_root(root, &protection).is_ok());
            assert!(validate_dynamic_write_root(root, &protection).is_ok());
            assert!(validate_dynamic_deny_root(root, &protection).is_ok());
        }
    }

    #[test]
    fn protected_control_write_roots_are_filtered_without_failing_the_policy() {
        let protection = protection();
        let ordinary = PathBuf::from(r"C:\workspace");
        let mut policy = ResolvedSandboxPolicy {
            has_root_read_access: false,
            has_declared_read_restrictions: false,
            minimal_read_requested: false,
            include_platform_read_roots: false,
            readable_roots: Vec::new(),
            writable_roots: vec![
                WritableRoot {
                    root: PathBuf::from(r"C:\hbs-state"),
                    read_only_subpaths: Vec::new(),
                },
                WritableRoot {
                    root: PathBuf::from(r"C:\hbs-state\windows-sandbox\nested"),
                    read_only_subpaths: Vec::new(),
                },
                WritableRoot {
                    root: ordinary.clone(),
                    read_only_subpaths: Vec::new(),
                },
            ],
            deny_read_paths: Vec::new(),
            deny_write_paths: Vec::new(),
            existing_only_deny_paths: Vec::new(),
            deny_glob_patterns: Vec::new(),
            glob_scan_max_depth: None,
        };

        filter_effective_policy_grants(&mut policy, &protection)
            .expect("stable silently omits protected CODEX_HOME write roots");
        assert_eq!(policy.all_write_roots(), vec![ordinary]);
    }

    #[test]
    fn fixed_bin_digest_and_runner_only_reject_dynamic_write_grants() {
        let state_root = PathBuf::from(r"C:\hbs-state\windows-sandbox");
        let bin_root = PathBuf::from(r"C:\hbs-state\windows-sandbox-bin");
        let digest_root = bin_root.join("a".repeat(64));
        let runner = digest_root.join("hbs-runtime-command-runner.exe");
        let protection = RuntimeRootProtection {
            user_profile: PathBuf::from(r"C:\Users\owner"),
            ssh_dependency_paths: Vec::new(),
            control_roots: vec![state_root, bin_root.clone()],
        };

        for target in [&bin_root, &digest_root, &runner] {
            assert!(validate_dynamic_read_root(target, &protection).is_ok());
            assert_eq!(
                validate_dynamic_write_root(target, &protection)
                    .expect_err("protected runner write ACL must be setup-owned")
                    .reason_code,
                "runtime_sandbox_control_write_root_unsupported"
            );
            assert!(validate_dynamic_deny_root(target, &protection).is_ok());
        }
        let ancestor = Path::new(r"C:\");
        assert!(validate_dynamic_read_root(ancestor, &protection).is_ok());
        assert!(validate_dynamic_write_root(ancestor, &protection).is_ok());
        assert!(validate_dynamic_deny_root(ancestor, &protection).is_ok());
    }

    #[test]
    fn ordinary_temp_is_independent_but_cannot_cover_a_control_root() {
        let protection = protection();
        assert!(validate_dynamic_write_root(
            Path::new(r"C:\Users\owner\AppData\Local\Temp"),
            &protection,
        )
        .is_ok());
        assert_eq!(
            validate_dynamic_write_root(
                Path::new(r"C:\hbs-state\windows-sandbox-bin\temp"),
                &protection,
            )
            .unwrap_err()
            .reason_code,
            "runtime_sandbox_control_write_root_unsupported"
        );

        let policy = ResolvedSandboxPolicy {
            has_root_read_access: false,
            has_declared_read_restrictions: false,
            minimal_read_requested: false,
            include_platform_read_roots: false,
            readable_roots: vec![PathBuf::from(r"C:\hbs-state\windows-sandbox-bin\temp")],
            writable_roots: vec![WritableRoot {
                root: PathBuf::from(r"C:\hbs-state\windows-sandbox-bin\temp"),
                read_only_subpaths: Vec::new(),
            }],
            deny_read_paths: Vec::new(),
            deny_write_paths: Vec::new(),
            existing_only_deny_paths: Vec::new(),
            deny_glob_patterns: Vec::new(),
            glob_scan_max_depth: None,
        };
        assert_eq!(
            validate_write_roots(&policy, &protection)
                .unwrap_err()
                .reason_code,
            "runtime_sandbox_control_write_root_unsupported"
        );
    }

    #[test]
    fn profile_enumeration_failure_matches_stable_profile_root_fallback() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let missing_profile = std::env::temp_dir().join(format!(
            "hbs-missing-profile-{}-{unique}",
            std::process::id()
        ));
        assert!(!missing_profile.exists());
        let protection = RuntimeRootProtection {
            user_profile: missing_profile.clone(),
            ssh_dependency_paths: Vec::new(),
            control_roots: protection().control_roots,
        };
        assert_eq!(profile_read_roots(&protection), vec![missing_profile]);
    }

    #[test]
    fn profile_read_roots_only_excludes_fixed_stable_top_level_names() {
        let profile = TestDirectory::new("profile-enumeration");
        let documents = profile.path().join("Documents");
        let short_name = profile.path().join("short~1");
        let ssh_dependency = profile.path().join(".keys");
        let excluded_ssh = profile.path().join(".ssh");
        let excluded_case_variant = profile.path().join(".AWS");
        for path in [
            &documents,
            &short_name,
            &ssh_dependency,
            &excluded_ssh,
            &excluded_case_variant,
        ] {
            fs::create_dir_all(path).expect("create profile child");
        }
        let protection = RuntimeRootProtection {
            user_profile: profile.path().to_path_buf(),
            ssh_dependency_paths: vec![ssh_dependency.join("id_ed25519")],
            control_roots: protection().control_roots,
        };

        let actual = profile_read_roots(&protection)
            .into_iter()
            .collect::<HashSet<_>>();
        let expected = [documents, short_name, ssh_dependency]
            .into_iter()
            .collect::<HashSet<_>>();
        assert_eq!(actual, expected);
    }

    #[test]
    fn expanded_profile_grants_apply_only_the_fixed_stable_filter_pipeline() {
        let profile = TestDirectory::new("profile-expansion");
        let documents = profile.path().join("Documents");
        let short_name = profile.path().join("short~1");
        let ssh_dependency = profile.path().join(".keys");
        let excluded_ssh = profile.path().join(".ssh");
        for path in [&documents, &short_name, &ssh_dependency, &excluded_ssh] {
            fs::create_dir_all(path).expect("create profile child");
        }
        fs::write(ssh_dependency.join("id_ed25519"), "").expect("write SSH dependency");
        let protection = RuntimeRootProtection {
            user_profile: profile.path().to_path_buf(),
            ssh_dependency_paths: vec![ssh_dependency.join("id_ed25519")],
            control_roots: protection().control_roots,
        };
        let mut policy = ResolvedSandboxPolicy {
            has_root_read_access: false,
            has_declared_read_restrictions: false,
            minimal_read_requested: false,
            include_platform_read_roots: false,
            readable_roots: vec![profile.path().to_path_buf()],
            writable_roots: vec![WritableRoot {
                root: profile.path().to_path_buf(),
                read_only_subpaths: Vec::new(),
            }],
            deny_read_paths: Vec::new(),
            deny_write_paths: Vec::new(),
            existing_only_deny_paths: Vec::new(),
            deny_glob_patterns: Vec::new(),
            glob_scan_max_depth: None,
        };

        filter_effective_policy_grants(&mut policy, &protection).unwrap();

        let expected = [documents, short_name].into_iter().collect::<HashSet<_>>();
        assert_eq!(
            policy
                .readable_roots
                .iter()
                .cloned()
                .collect::<HashSet<_>>(),
            expected
        );
        assert_eq!(
            policy.all_write_roots().into_iter().collect::<HashSet<_>>(),
            expected
        );
    }
}
