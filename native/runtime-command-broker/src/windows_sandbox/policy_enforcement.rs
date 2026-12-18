// SPDX-License-Identifier: MPL-2.0

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fs;
use std::path::{Component, Path, PathBuf};

use globset::{GlobBuilder, GlobMatcher};

use super::policy::{
    error, path_key, validate_canonical_path, FileSystemAccess, FileSystemEntry, FileSystemPath,
    MissingPathBehavior, NativeSandboxPlan, PolicyError, ResolvedSandboxPolicy, SpecialPath,
    WritableRoot,
};

#[derive(Debug, Clone)]
struct ResolvedEntry {
    path: PathBuf,
    access: FileSystemAccess,
    existing_only: bool,
}

#[derive(Debug)]
struct GlobScanPlan {
    root: PathBuf,
    max_depth: Option<usize>,
}

pub(super) fn resolve_for_cwd(
    plan: &NativeSandboxPlan,
    cwd: &Path,
) -> Result<ResolvedSandboxPolicy, PolicyError> {
    let cwd = validate_canonical_path(&cwd.to_string_lossy())?;
    let volume_root = cwd
        .ancestors()
        .last()
        .ok_or_else(|| error("runtime_sandbox_policy_cwd_invalid"))?
        .to_path_buf();
    let mut resolved_entries = Vec::new();
    // Codex removes every `missing_path_behavior: skip` entry before resolving
    // direct Windows read restrictions. Keep a separate projection so an
    // existing metadata path can still participate in the legacy writable-root
    // carveout without becoming a deny-read ACL target.
    let mut direct_read_entries = Vec::new();
    let mut root_special_present = false;
    let mut minimal_access = None;
    let mut writable_tmpdir_requested = false;
    let mut deny_glob_patterns = Vec::new();
    // Preserve the original declaration shape for diagnostics. Backend support
    // decisions below use the separate direct-read projection and concrete glob
    // matches instead. On Windows only :slash_tmp is excluded because it has no
    // platform meaning.
    let has_declared_read_restrictions = plan.file_system.entries.iter().any(|entry| {
        entry.access == FileSystemAccess::Deny
            && !matches!(
                &entry.path,
                FileSystemPath::Special {
                    value: SpecialPath::SlashTmp,
                }
            )
    });

    for entry in &plan.file_system.entries {
        match &entry.path {
            FileSystemPath::Path { path } => {
                let path = PathBuf::from(path);
                if entry.missing_path_behavior != Some(MissingPathBehavior::Skip) {
                    direct_read_entries.push(ResolvedEntry {
                        path: path.clone(),
                        access: entry.access,
                        existing_only: false,
                    });
                }
                if should_skip_for_windows_acl(entry, &path) {
                    continue;
                }
                resolved_entries.push(ResolvedEntry {
                    path,
                    access: entry.access,
                    existing_only: entry.missing_path_behavior == Some(MissingPathBehavior::Skip),
                });
            }
            FileSystemPath::GlobPattern { pattern } => {
                if entry.missing_path_behavior == Some(MissingPathBehavior::Skip) {
                    continue;
                }
                let pattern = resolve_glob_pattern(pattern, &cwd)?;
                build_glob_matcher(&pattern)?;
                deny_glob_patterns.push(pattern);
            }
            FileSystemPath::Special { value } => match value {
                SpecialPath::Root => {
                    if entry.missing_path_behavior != Some(MissingPathBehavior::Skip) {
                        root_special_present = true;
                        direct_read_entries.push(ResolvedEntry {
                            path: volume_root.clone(),
                            access: entry.access,
                            existing_only: false,
                        });
                    }
                    resolved_entries.push(ResolvedEntry {
                        path: volume_root.clone(),
                        access: entry.access,
                        existing_only: false,
                    });
                }
                SpecialPath::Minimal => {
                    if entry.missing_path_behavior != Some(MissingPathBehavior::Skip) {
                        minimal_access = Some(
                            minimal_access.map_or(entry.access, |current: FileSystemAccess| {
                                current.max(entry.access)
                            }),
                        );
                    }
                }
                SpecialPath::Tmpdir => {
                    writable_tmpdir_requested |= entry.access.can_write();
                }
                SpecialPath::ProjectRoots { .. } => {
                    return Err(error("runtime_sandbox_windows_projection_mismatch"));
                }
                // `/tmp` has no Windows meaning. Unknown future Codex tokens are deliberately
                // ignored: they never grant access, and a deny cannot be mapped without a path.
                SpecialPath::SlashTmp | SpecialPath::Unknown { .. } => {}
            },
        }
    }

    // Codex strips both temporary-directory special tokens from the Windows
    // filesystem policy. Only a writable `:tmpdir` grants the concrete TEMP/TMP
    // roots resolved by the Host; read/deny entries and every `:slash_tmp` entry
    // have no Windows ACL materialization.
    if writable_tmpdir_requested {
        resolved_entries.extend(plan.temporary_write_roots.iter().cloned().map(|path| {
            ResolvedEntry {
                path,
                access: FileSystemAccess::Write,
                existing_only: false,
            }
        }));
    }
    deny_glob_patterns.sort();
    deny_glob_patterns.dedup();

    let effective = resolve_effective_entries(&resolved_entries)?;
    let direct_read_effective = resolve_effective_entries(&direct_read_entries)?;

    if plan.file_system.has_full_disk_write_access() {
        return Err(error("runtime_sandbox_full_root_write_unsupported"));
    }
    let has_root_read_access = root_special_present
        && effective_access(&direct_read_entries, &volume_root)
            .is_some_and(FileSystemAccess::can_read);
    let include_platform_read_roots =
        minimal_access.is_some_and(FileSystemAccess::can_read) && !has_root_read_access;
    let minimal_read_requested = minimal_access.is_some_and(FileSystemAccess::can_read);

    let mut readable_roots = direct_read_effective
        .iter()
        .filter(|(path, access, _)| access.can_read() && !is_file_system_root(path))
        .map(|(path, _, _)| path.clone())
        .collect::<Vec<_>>();
    let mut write_paths = effective
        .iter()
        .filter(|(_, access, _)| access.can_write())
        .map(|(path, _, _)| path.clone())
        .collect::<Vec<_>>();
    // A `:root = deny` selects Codex's split-read baseline: no broad root read
    // grant is emitted, while narrower concrete read roots remain. Current
    // Codex likewise does not install a deny ACE on the filesystem volume root.
    let mut deny_read_paths = direct_read_effective
        .iter()
        .filter(|(path, access, _)| *access == FileSystemAccess::Deny && !is_file_system_root(path))
        .map(|(path, _, _)| path.clone())
        .collect::<Vec<_>>();
    normalize_path_set(&mut readable_roots);
    normalize_path_set(&mut write_paths);
    normalize_path_set(&mut deny_read_paths);

    let mut deny_write_paths = effective
        .iter()
        .filter(|(_, access, _)| !access.can_write())
        .filter(|(candidate, _, _)| {
            write_paths
                .iter()
                .any(|root| path_is_strictly_inside(root, candidate))
        })
        .map(|(path, _, _)| path.clone())
        .collect::<Vec<_>>();
    normalize_path_set(&mut deny_write_paths);

    let deny_path_keys = deny_read_paths
        .iter()
        .chain(deny_write_paths.iter())
        .map(|path| path_key(path))
        .collect::<BTreeSet<_>>();
    let mut existing_only_deny_paths = effective
        .iter()
        .filter(|(path, _, existing_only)| {
            *existing_only && deny_path_keys.contains(&path_key(path))
        })
        .map(|(path, _, _)| path.clone())
        .collect::<Vec<_>>();
    normalize_path_set(&mut existing_only_deny_paths);

    // Keep the neutral Codex specificity result intact long enough to detect
    // profiles that Windows ACL materialization cannot safely represent.
    let writable_roots = write_paths
        .into_iter()
        .map(|root| WritableRoot {
            read_only_subpaths: deny_write_paths
                .iter()
                .filter(|path| path_is_strictly_inside(&root, path))
                .cloned()
                .collect(),
            root,
        })
        .collect();

    let resolved = ResolvedSandboxPolicy {
        has_root_read_access,
        has_declared_read_restrictions,
        minimal_read_requested,
        include_platform_read_roots,
        readable_roots,
        writable_roots,
        deny_read_paths,
        deny_write_paths,
        existing_only_deny_paths,
        deny_glob_patterns,
        glob_scan_max_depth: plan.file_system.glob_scan_max_depth,
    };
    validate_windows_representability(&resolved)?;
    Ok(resolved)
}

fn validate_windows_representability(policy: &ResolvedSandboxPolicy) -> Result<(), PolicyError> {
    let has_reopened_descendant = policy.writable_roots.iter().any(|writable_root| {
        writable_root.read_only_subpaths.iter().any(|carveout| {
            policy.writable_roots.iter().any(|candidate| {
                path_key(&candidate.root) != path_key(&writable_root.root)
                    && path_is_same_or_inside(carveout, &candidate.root)
            })
        })
    });
    if has_reopened_descendant {
        return Err(error(
            "runtime_sandbox_reopened_writable_descendant_unsupported",
        ));
    }
    Ok(())
}

pub(super) fn expand_deny_globs(
    policy: &ResolvedSandboxPolicy,
) -> Result<Vec<PathBuf>, PolicyError> {
    let mut output = Vec::new();
    let mut seen_paths = BTreeSet::new();
    let scans = policy
        .deny_glob_patterns
        .iter()
        .map(|pattern| {
            let matcher = build_glob_matcher(pattern)?;
            let scan = glob_scan_plan(pattern, policy.glob_scan_max_depth)?;
            if scan.max_depth.is_none() && scan.root.parent().is_none() {
                return Err(error("runtime_sandbox_policy_glob_unbounded_root"));
            }
            Ok((matcher, scan))
        })
        .collect::<Result<Vec<_>, PolicyError>>()?;
    for (matcher, scan) in scans {
        let mut seen_scan_dirs = HashSet::new();
        collect_existing_glob_matches(
            &scan.root,
            &matcher,
            &mut output,
            &mut seen_paths,
            &mut seen_scan_dirs,
            scan.max_depth,
            0,
        )?;
    }
    output.sort_by_key(|path| path_key(path));
    Ok(output)
}

fn resolve_effective_entries(
    entries: &[ResolvedEntry],
) -> Result<Vec<(PathBuf, FileSystemAccess, bool)>, PolicyError> {
    entries
        .iter()
        .map(|entry| (path_key(&entry.path), entry.path.clone()))
        .collect::<BTreeMap<_, _>>()
        .into_values()
        .map(|path| {
            let (access, existing_only) = effective_entry(entries, &path)
                .ok_or_else(|| error("runtime_sandbox_policy_invalid"))?;
            Ok((path, access, existing_only))
        })
        .collect()
}

fn should_skip_for_windows_acl(entry: &FileSystemEntry, path: &Path) -> bool {
    // Preserve existing metadata paths in the writable-root projection, while
    // never materializing a missing `skip` target as an extra filesystem side
    // effect. Direct deny-read resolution removes all `skip` entries above.
    entry.missing_path_behavior == Some(MissingPathBehavior::Skip) && !path.exists()
}

fn effective_access(entries: &[ResolvedEntry], candidate: &Path) -> Option<FileSystemAccess> {
    effective_entry(entries, candidate).map(|(access, _)| access)
}

fn effective_entry(
    entries: &[ResolvedEntry],
    candidate: &Path,
) -> Option<(FileSystemAccess, bool)> {
    let winning_key = entries
        .iter()
        .filter(|entry| path_is_same_or_inside(&entry.path, candidate))
        .map(|entry| (entry.path.components().count(), entry.access))
        .max()?;
    let existing_only = entries
        .iter()
        .filter(|entry| {
            path_is_same_or_inside(&entry.path, candidate)
                && (entry.path.components().count(), entry.access) == winning_key
        })
        .all(|entry| entry.existing_only);
    Some((winning_key.1, existing_only))
}

pub(super) fn path_is_same_or_inside(root: &Path, candidate: &Path) -> bool {
    let root = path_key(root);
    let candidate = path_key(candidate);
    candidate == root || candidate.starts_with(&format!("{}\\", root.trim_end_matches('\\')))
}

fn path_is_strictly_inside(root: &Path, candidate: &Path) -> bool {
    path_key(root) != path_key(candidate) && path_is_same_or_inside(root, candidate)
}

fn is_file_system_root(path: &Path) -> bool {
    path.parent().is_none()
}

fn normalize_path_set(paths: &mut Vec<PathBuf>) {
    paths.sort_by_key(|path| path_key(path));
    paths.dedup_by(|left, right| path_key(left) == path_key(right));
}

fn resolve_glob_pattern(pattern: &str, cwd: &Path) -> Result<String, PolicyError> {
    let path = Path::new(pattern);
    let resolved = if path.is_absolute() {
        path.to_path_buf()
    } else {
        normalize_lexical_path(&cwd.join(path))?
    };
    let pattern = resolved.to_string_lossy().to_string();
    if pattern.is_empty() || pattern.contains('\0') {
        return Err(error("runtime_sandbox_policy_glob_invalid"));
    }
    Ok(pattern)
}

fn normalize_lexical_path(value: &Path) -> Result<PathBuf, PolicyError> {
    let mut normalized = PathBuf::new();
    for component in value.components() {
        match component {
            Component::Prefix(_) | Component::RootDir | Component::Normal(_) => {
                normalized.push(component.as_os_str());
            }
            Component::CurDir => {}
            Component::ParentDir => {
                if !normalized.pop() {
                    return Err(error("runtime_sandbox_policy_glob_invalid"));
                }
            }
        }
    }
    Ok(normalized)
}

fn build_glob_matcher(pattern: &str) -> Result<GlobMatcher, PolicyError> {
    GlobBuilder::new(pattern)
        .literal_separator(true)
        .allow_unclosed_class(true)
        .build()
        .map(|glob| glob.compile_matcher())
        .map_err(|_| error("runtime_sandbox_policy_glob_invalid"))
}

fn collect_existing_glob_matches(
    path: &Path,
    matcher: &GlobMatcher,
    output: &mut Vec<PathBuf>,
    seen_paths: &mut BTreeSet<String>,
    seen_scan_dirs: &mut HashSet<PathBuf>,
    max_depth: Option<usize>,
    depth: usize,
) -> Result<(), PolicyError> {
    if !path.exists() {
        return Ok(());
    }
    let canonical_path = fs::canonicalize(path).ok();
    if (matcher.is_match(path)
        || canonical_path
            .as_deref()
            .is_some_and(|canonical| matcher.is_match(canonical)))
        && seen_paths.insert(path_key(path))
    {
        output.push(path.to_path_buf());
    }
    let Ok(metadata) = path.metadata() else {
        return Ok(());
    };
    if !metadata.is_dir() || max_depth.is_some_and(|limit| depth >= limit) {
        return Ok(());
    }
    let scan_key = canonical_path.unwrap_or_else(|| path.to_path_buf());
    if !seen_scan_dirs.insert(scan_key) {
        return Ok(());
    }
    let Ok(entries) = fs::read_dir(path) else {
        return Ok(());
    };
    for entry in entries.flatten() {
        collect_existing_glob_matches(
            &entry.path(),
            matcher,
            output,
            seen_paths,
            seen_scan_dirs,
            max_depth,
            depth + 1,
        )?;
    }
    Ok(())
}

fn glob_scan_plan(
    pattern: &str,
    configured_max_depth: Option<u64>,
) -> Result<GlobScanPlan, PolicyError> {
    let first_glob = pattern
        .char_indices()
        .find(|(_, character)| matches!(character, '*' | '?' | '['))
        .map(|(index, _)| index)
        .unwrap_or(pattern.len());
    let literal_prefix = &pattern[..first_glob];
    let Some(separator_index) = literal_prefix.rfind(['/', '\\']) else {
        return Ok(GlobScanPlan {
            root: PathBuf::from("."),
            max_depth: effective_glob_scan_max_depth(pattern, configured_max_depth)?,
        });
    };
    let pattern_suffix = &pattern[separator_index + 1..];
    let is_drive_root_separator = separator_index > 0
        && literal_prefix
            .as_bytes()
            .get(separator_index - 1)
            .is_some_and(|character| *character == b':');
    let root = if separator_index == 0 || is_drive_root_separator {
        PathBuf::from(&literal_prefix[..=separator_index])
    } else {
        PathBuf::from(&literal_prefix[..separator_index])
    };
    Ok(GlobScanPlan {
        root,
        max_depth: effective_glob_scan_max_depth(pattern_suffix, configured_max_depth)?,
    })
}

fn effective_glob_scan_max_depth(
    pattern_suffix: &str,
    configured_max_depth: Option<u64>,
) -> Result<Option<usize>, PolicyError> {
    let components = pattern_suffix
        .split(['/', '\\'])
        .filter(|component| !component.is_empty())
        .collect::<Vec<_>>();
    let configured = configured_max_depth
        .map(usize::try_from)
        .transpose()
        .map_err(|_| error("runtime_sandbox_policy_invalid"))?;
    if components.contains(&"**") {
        return Ok(configured);
    }
    Ok(Some(configured.map_or(components.len(), |limit| {
        limit.min(components.len())
    })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::windows_sandbox::policy::{
        NativeFileSystemPolicy, NetworkPolicy, ProfileKind, SandboxMode,
    };

    fn entry(path: &str, access: FileSystemAccess) -> FileSystemEntry {
        FileSystemEntry {
            path: FileSystemPath::Path {
                path: path.to_string(),
            },
            access,
            missing_path_behavior: None,
        }
    }

    fn plan(entries: Vec<FileSystemEntry>) -> NativeSandboxPlan {
        NativeSandboxPlan {
            mode: SandboxMode::WorkspaceWrite,
            network: NetworkPolicy::Restricted,
            policy_sha256: format!("sha256:{}", "a".repeat(64)),
            profile_kind: ProfileKind::PermissionProfile,
            workspace_roots: vec![PathBuf::from(r"C:\workspace")],
            temporary_write_roots: Vec::new(),
            file_system: NativeFileSystemPolicy {
                entries,
                glob_scan_max_depth: None,
            },
        }
    }

    fn unique_test_root(label: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "hbs-policy-{label}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("clock")
                .as_nanos()
        ))
    }

    #[test]
    fn exact_rules_use_specificity_and_deny_write_carveouts() {
        let resolved = resolve_for_cwd(
            &plan(vec![
                FileSystemEntry {
                    path: FileSystemPath::Special {
                        value: SpecialPath::Root,
                    },
                    access: FileSystemAccess::Read,
                    missing_path_behavior: None,
                },
                entry(r"C:\workspace", FileSystemAccess::Write),
                entry(r"C:\workspace\private", FileSystemAccess::Read),
                entry(r"C:\workspace\secret", FileSystemAccess::Deny),
            ]),
            Path::new(r"C:\workspace"),
        )
        .expect("resolve");

        assert!(resolved.has_root_read_access);
        assert!(resolved.has_declared_read_restrictions);
        assert_eq!(
            resolved.writable_roots[0].read_only_subpaths,
            vec![
                PathBuf::from(r"C:\workspace\private"),
                PathBuf::from(r"C:\workspace\secret")
            ]
        );
        assert_eq!(
            resolved.deny_read_paths,
            vec![PathBuf::from(r"C:\workspace\secret")]
        );
    }

    #[test]
    fn same_specificity_deny_beats_write() {
        let resolved = resolve_for_cwd(
            &plan(vec![
                entry(r"C:\workspace", FileSystemAccess::Write),
                entry(r"C:\workspace", FileSystemAccess::Deny),
            ]),
            Path::new(r"C:\workspace"),
        )
        .expect("resolve");
        assert!(resolved.writable_roots.is_empty());
        assert_eq!(
            resolved.deny_read_paths,
            vec![PathBuf::from(r"C:\workspace")]
        );
    }

    #[test]
    fn exact_main_authority_deny_carves_out_broad_root_read() {
        let authority_root = PathBuf::from(r"C:\Users\operator\AppData\Roaming\HBS");
        let resolved = resolve_for_cwd(
            &plan(vec![
                FileSystemEntry {
                    path: FileSystemPath::Special {
                        value: SpecialPath::Root,
                    },
                    access: FileSystemAccess::Read,
                    missing_path_behavior: None,
                },
                entry(
                    authority_root.to_string_lossy().as_ref(),
                    FileSystemAccess::Deny,
                ),
            ]),
            Path::new(r"C:\workspace"),
        )
        .expect("exact authority deny remains representable under broad root read");

        assert!(resolved.has_root_read_access);
        assert!(resolved.has_declared_read_restrictions);
        assert_eq!(resolved.deny_read_paths, vec![authority_root]);
    }

    #[test]
    fn exact_authority_deny_carves_out_parent_write_and_cannot_be_reopened() {
        let authority_root = PathBuf::from(r"C:\workspace\.config");
        let resolved = resolve_for_cwd(
            &plan(vec![
                entry(r"C:\workspace", FileSystemAccess::Write),
                entry(
                    authority_root.to_string_lossy().as_ref(),
                    FileSystemAccess::Deny,
                ),
            ]),
            Path::new(r"C:\workspace"),
        )
        .expect("authority deny is a read/write carveout beneath the workspace");

        assert_eq!(resolved.deny_read_paths, vec![authority_root.clone()]);
        assert_eq!(resolved.deny_write_paths, vec![authority_root.clone()]);
        assert_eq!(
            resolved.writable_roots[0].read_only_subpaths,
            vec![authority_root.clone()]
        );

        let failure = resolve_for_cwd(
            &plan(vec![
                entry(r"C:\workspace", FileSystemAccess::Write),
                entry(
                    authority_root.to_string_lossy().as_ref(),
                    FileSystemAccess::Deny,
                ),
                entry(r"C:\workspace\.config\reopened", FileSystemAccess::Write),
            ]),
            Path::new(r"C:\workspace"),
        )
        .expect_err("a narrower write must not reopen a denied authority subtree");
        assert_eq!(
            failure.reason_code,
            "runtime_sandbox_reopened_writable_descendant_unsupported"
        );
    }

    #[test]
    fn narrower_read_under_an_authority_deny_keeps_codex_specificity_result() {
        let authority_root = PathBuf::from(r"C:\Users\operator\AppData\Roaming\HBS");
        let reopened_child = authority_root.join("public");
        let resolved = resolve_for_cwd(
            &plan(vec![
                FileSystemEntry {
                    path: FileSystemPath::Special {
                        value: SpecialPath::Root,
                    },
                    access: FileSystemAccess::Read,
                    missing_path_behavior: None,
                },
                entry(
                    authority_root.to_string_lossy().as_ref(),
                    FileSystemAccess::Deny,
                ),
                entry(
                    reopened_child.to_string_lossy().as_ref(),
                    FileSystemAccess::Read,
                ),
            ]),
            Path::new(r"C:\workspace"),
        )
        .expect("Codex does not reject a command-wide reopened-readable projection");
        assert_eq!(resolved.deny_read_paths, vec![authority_root]);
        assert_eq!(resolved.readable_roots, vec![reopened_child]);
    }

    #[test]
    fn narrower_write_under_a_broader_read_carveout_fails_closed() {
        let failure = resolve_for_cwd(
            &plan(vec![
                entry(r"C:\workspace", FileSystemAccess::Write),
                entry(r"C:\workspace\private", FileSystemAccess::Read),
                entry(r"C:\workspace\private\published", FileSystemAccess::Write),
            ]),
            Path::new(r"C:\workspace"),
        )
        .expect_err("Windows ACLs cannot safely reopen a descendant under a carveout");
        assert_eq!(
            failure.reason_code,
            "runtime_sandbox_reopened_writable_descendant_unsupported"
        );
    }

    #[test]
    fn skip_enforces_existing_paths_and_does_not_materialize_missing_metadata() {
        let root = unique_test_root("skip");
        let existing = root.join("existing");
        let missing = root.join("missing");
        let missing_metadata = root.join(".git");
        fs::create_dir_all(&existing).expect("create existing target");
        let skip_entry = FileSystemEntry {
            path: FileSystemPath::Path {
                path: existing.to_string_lossy().to_string(),
            },
            access: FileSystemAccess::Read,
            missing_path_behavior: Some(MissingPathBehavior::Skip),
        };
        assert!(!should_skip_for_windows_acl(&skip_entry, &existing));
        assert!(should_skip_for_windows_acl(&skip_entry, &missing));
        assert!(should_skip_for_windows_acl(&skip_entry, &missing_metadata));

        let resolved = resolve_for_cwd(
            &plan(vec![
                entry(root.to_string_lossy().as_ref(), FileSystemAccess::Write),
                skip_entry.clone(),
            ]),
            &root,
        )
        .expect("existing skip path resolves as a read-only carveout");
        assert_eq!(resolved.deny_write_paths, vec![existing.clone()]);
        assert_eq!(resolved.existing_only_deny_paths, vec![existing.clone()]);

        let skip_deny_entry = FileSystemEntry {
            path: FileSystemPath::Path {
                path: existing.to_string_lossy().to_string(),
            },
            access: FileSystemAccess::Deny,
            missing_path_behavior: Some(MissingPathBehavior::Skip),
        };
        let skip_glob_entry = FileSystemEntry {
            path: FileSystemPath::GlobPattern {
                pattern: format!(r"{}\**\*", root.display()),
            },
            access: FileSystemAccess::Deny,
            missing_path_behavior: Some(MissingPathBehavior::Skip),
        };
        let resolved_skip_deny = resolve_for_cwd(
            &plan(vec![
                FileSystemEntry {
                    path: FileSystemPath::Special {
                        value: SpecialPath::Root,
                    },
                    access: FileSystemAccess::Read,
                    missing_path_behavior: None,
                },
                entry(root.to_string_lossy().as_ref(), FileSystemAccess::Write),
                skip_deny_entry,
                skip_glob_entry,
            ]),
            &root,
        )
        .expect("existing skip deny remains only a metadata write carveout");
        assert!(resolved_skip_deny.deny_read_paths.is_empty());
        assert!(resolved_skip_deny.deny_glob_patterns.is_empty());
        assert_eq!(resolved_skip_deny.deny_write_paths, vec![existing.clone()]);
        assert_eq!(
            resolved_skip_deny.existing_only_deny_paths,
            vec![existing.clone()]
        );

        let mandatory_duplicate = resolve_for_cwd(
            &plan(vec![
                entry(root.to_string_lossy().as_ref(), FileSystemAccess::Write),
                skip_entry,
                entry(existing.to_string_lossy().as_ref(), FileSystemAccess::Read),
            ]),
            &root,
        )
        .expect("mandatory duplicate keeps materializing semantics");
        assert!(mandatory_duplicate.existing_only_deny_paths.is_empty());
        fs::remove_dir_all(&root).expect("clean test root");
    }

    #[test]
    fn declaration_diagnostics_do_not_create_windows_deny_read_targets() {
        let missing_root = unique_test_root("declared-denies");
        let root_read = FileSystemEntry {
            path: FileSystemPath::Special {
                value: SpecialPath::Root,
            },
            access: FileSystemAccess::Read,
            missing_path_behavior: None,
        };
        let cases = [
            (
                "missing skip path",
                FileSystemEntry {
                    path: FileSystemPath::Path {
                        path: missing_root
                            .join("missing.env")
                            .to_string_lossy()
                            .to_string(),
                    },
                    access: FileSystemAccess::Deny,
                    missing_path_behavior: Some(MissingPathBehavior::Skip),
                },
            ),
            (
                "zero-match glob",
                FileSystemEntry {
                    path: FileSystemPath::GlobPattern {
                        pattern: format!(r"{}\**\*.env", missing_root.display()),
                    },
                    access: FileSystemAccess::Deny,
                    missing_path_behavior: None,
                },
            ),
            (
                "tmpdir",
                FileSystemEntry {
                    path: FileSystemPath::Special {
                        value: SpecialPath::Tmpdir,
                    },
                    access: FileSystemAccess::Deny,
                    missing_path_behavior: None,
                },
            ),
            (
                "minimal",
                FileSystemEntry {
                    path: FileSystemPath::Special {
                        value: SpecialPath::Minimal,
                    },
                    access: FileSystemAccess::Deny,
                    missing_path_behavior: None,
                },
            ),
            (
                "unknown",
                FileSystemEntry {
                    path: FileSystemPath::Special {
                        value: SpecialPath::Unknown {
                            path: "future-codex-token".to_string(),
                            subpath: None,
                        },
                    },
                    access: FileSystemAccess::Deny,
                    missing_path_behavior: None,
                },
            ),
        ];

        for (label, denial) in cases {
            let resolved = resolve_for_cwd(
                &plan(vec![root_read.clone(), denial]),
                Path::new(r"C:\workspace"),
            )
            .unwrap_or_else(|failure| panic!("resolve {label}: {}", failure.reason_code));
            assert!(resolved.has_root_read_access, "{label}");
            assert!(resolved.has_declared_read_restrictions, "{label}");
            assert!(resolved.deny_read_paths.is_empty(), "{label}");
        }

        assert!(!missing_root.exists());
    }

    #[test]
    fn windows_slash_tmp_deny_is_not_a_declared_read_restriction() {
        let resolved = resolve_for_cwd(
            &plan(vec![
                FileSystemEntry {
                    path: FileSystemPath::Special {
                        value: SpecialPath::Root,
                    },
                    access: FileSystemAccess::Read,
                    missing_path_behavior: None,
                },
                FileSystemEntry {
                    path: FileSystemPath::Special {
                        value: SpecialPath::SlashTmp,
                    },
                    access: FileSystemAccess::Deny,
                    missing_path_behavior: None,
                },
            ]),
            Path::new(r"C:\workspace"),
        )
        .expect("Windows ignores the Unix-only /tmp deny declaration");

        assert!(resolved.has_root_read_access);
        assert!(!resolved.has_declared_read_restrictions);
    }

    #[test]
    fn narrower_write_under_broader_read_is_supported() {
        let resolved = plan(vec![
            entry(r"C:\workspace", FileSystemAccess::Read),
            entry(r"C:\workspace\generated", FileSystemAccess::Write),
        ])
        .resolve_for_cwd(Path::new(r"C:\workspace"))
        .expect("narrow write is representable");
        assert_eq!(
            resolved.writable_roots,
            vec![WritableRoot {
                root: PathBuf::from(r"C:\workspace\generated"),
                read_only_subpaths: Vec::new(),
            }]
        );
    }

    #[test]
    fn full_volume_write_fails_closed() {
        let error = resolve_for_cwd(
            &plan(vec![FileSystemEntry {
                path: FileSystemPath::Special {
                    value: SpecialPath::Root,
                },
                access: FileSystemAccess::Write,
                missing_path_behavior: None,
            }]),
            Path::new(r"C:\workspace"),
        )
        .expect_err("full root write must be rejected");
        assert_eq!(
            error.reason_code,
            "runtime_sandbox_full_root_write_unsupported"
        );
    }

    #[test]
    fn volume_write_with_a_narrower_read_carveout_is_representable() {
        let carveout = PathBuf::from(r"C:\protected");
        let resolved = resolve_for_cwd(
            &plan(vec![
                FileSystemEntry {
                    path: FileSystemPath::Special {
                        value: SpecialPath::Root,
                    },
                    access: FileSystemAccess::Write,
                    missing_path_behavior: None,
                },
                entry(carveout.to_string_lossy().as_ref(), FileSystemAccess::Read),
            ]),
            Path::new(r"C:\workspace"),
        )
        .expect("stable permits root write when a concrete entry narrows it");

        assert_eq!(
            resolved.writable_roots,
            vec![WritableRoot {
                root: PathBuf::from(r"C:\"),
                read_only_subpaths: vec![carveout.clone()],
            }]
        );
        assert_eq!(resolved.deny_write_paths, vec![carveout]);
    }

    #[test]
    fn same_target_write_override_does_not_create_a_root_write_carveout() {
        let error = resolve_for_cwd(
            &plan(vec![
                FileSystemEntry {
                    path: FileSystemPath::Special {
                        value: SpecialPath::Root,
                    },
                    access: FileSystemAccess::Write,
                    missing_path_behavior: None,
                },
                entry(r"C:\protected", FileSystemAccess::Read),
                entry(r"C:\protected", FileSystemAccess::Write),
            ]),
            Path::new(r"C:\workspace"),
        )
        .expect_err("shadowed read does not narrow full-disk write");

        assert_eq!(
            error.reason_code,
            "runtime_sandbox_full_root_write_unsupported"
        );
    }

    #[test]
    fn glob_scan_depth_matches_codex_rules() {
        assert_eq!(
            glob_scan_plan(r"C:\work\**\*.env", Some(2))
                .unwrap()
                .max_depth,
            Some(2)
        );
        assert_eq!(
            glob_scan_plan(r"C:\work\*\*.env", None).unwrap().max_depth,
            Some(2)
        );
    }

    #[test]
    fn recursive_filesystem_root_glob_without_depth_fails_before_scan() {
        let resolved = resolve_for_cwd(
            &plan(vec![FileSystemEntry {
                path: FileSystemPath::GlobPattern {
                    pattern: r"C:\**\*.env".to_string(),
                },
                access: FileSystemAccess::Deny,
                missing_path_behavior: None,
            }]),
            Path::new(r"C:\workspace"),
        )
        .expect("resolve glob declaration");

        assert_eq!(
            expand_deny_globs(&resolved)
                .expect_err("unbounded recursive filesystem-root glob")
                .reason_code,
            "runtime_sandbox_policy_glob_unbounded_root"
        );
    }

    #[test]
    fn non_write_temp_entries_do_not_materialize_but_tmpdir_deny_remains_declared() {
        let resolved = resolve_for_cwd(
            &plan(vec![
                FileSystemEntry {
                    path: FileSystemPath::Special {
                        value: SpecialPath::Root,
                    },
                    access: FileSystemAccess::Read,
                    missing_path_behavior: None,
                },
                FileSystemEntry {
                    path: FileSystemPath::Special {
                        value: SpecialPath::Tmpdir,
                    },
                    access: FileSystemAccess::Read,
                    missing_path_behavior: None,
                },
                FileSystemEntry {
                    path: FileSystemPath::Special {
                        value: SpecialPath::Tmpdir,
                    },
                    access: FileSystemAccess::Deny,
                    missing_path_behavior: None,
                },
                FileSystemEntry {
                    path: FileSystemPath::Special {
                        value: SpecialPath::SlashTmp,
                    },
                    access: FileSystemAccess::Write,
                    missing_path_behavior: None,
                },
            ]),
            Path::new(r"C:\workspace"),
        )
        .expect("non-write tmpdir and slash_tmp entries have no Windows materialization");

        assert!(resolved.has_root_read_access);
        assert!(resolved.has_declared_read_restrictions);
        assert!(resolved.readable_roots.is_empty());
        assert!(resolved.writable_roots.is_empty());
        assert!(resolved.deny_read_paths.is_empty());
        assert!(resolved.deny_write_paths.is_empty());
    }

    #[test]
    fn writable_tmpdir_maps_host_resolved_temp_roots() {
        let mut native_plan = plan(vec![
            FileSystemEntry {
                path: FileSystemPath::Special {
                    value: SpecialPath::Tmpdir,
                },
                access: FileSystemAccess::Write,
                missing_path_behavior: None,
            },
            FileSystemEntry {
                path: FileSystemPath::Special {
                    value: SpecialPath::Tmpdir,
                },
                access: FileSystemAccess::Deny,
                missing_path_behavior: None,
            },
        ]);
        native_plan.temporary_write_roots = vec![
            PathBuf::from(r"C:\host-temp"),
            PathBuf::from(r"C:\host-tmp"),
        ];

        let resolved = resolve_for_cwd(&native_plan, Path::new(r"C:\workspace"))
            .expect("any writable tmpdir entry grants the Host-resolved TEMP/TMP roots");
        assert_eq!(
            resolved.writable_roots,
            vec![
                WritableRoot {
                    root: PathBuf::from(r"C:\host-temp"),
                    read_only_subpaths: Vec::new(),
                },
                WritableRoot {
                    root: PathBuf::from(r"C:\host-tmp"),
                    read_only_subpaths: Vec::new(),
                },
            ]
        );
    }

    #[test]
    fn root_deny_selects_split_read_roots_without_a_volume_root_acl() {
        let resolved = resolve_for_cwd(
            &plan(vec![
                FileSystemEntry {
                    path: FileSystemPath::Special {
                        value: SpecialPath::Root,
                    },
                    access: FileSystemAccess::Deny,
                    missing_path_behavior: None,
                },
                entry(r"C:\workspace", FileSystemAccess::Read),
            ]),
            Path::new(r"C:\workspace"),
        )
        .expect("Codex split-read baseline");
        assert!(!resolved.has_root_read_access);
        assert_eq!(
            resolved.readable_roots,
            vec![PathBuf::from(r"C:\workspace")]
        );
        assert!(resolved.deny_read_paths.is_empty());
    }
}
