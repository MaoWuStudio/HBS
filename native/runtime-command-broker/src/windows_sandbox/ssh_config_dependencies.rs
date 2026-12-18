// SPDX-License-Identifier: MPL-2.0

#![cfg(windows)]

// Earlier revisions of this collector used Codex source as a reference. This
// HBS implementation follows the existing dependency-order contract; historical
// provenance is retained in third_party/openai-codex/SOURCE.md.
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

const MAX_CONFIG_DEPTH: usize = 32;

enum SshDependency {
    Include(PathBuf),
    File(PathBuf),
}

struct ConfigFrame<'a> {
    depth: usize,
    dependencies: Box<dyn Iterator<Item = SshDependency> + 'a>,
}

struct SshDirective {
    includes: bool,
    arguments: Vec<String>,
}

pub(super) fn ssh_config_dependency_paths(user_profile: &Path) -> Vec<PathBuf> {
    let config_root = user_profile.join(".ssh");
    let config = config_root.join("config");
    let mut dependencies = vec![config.clone()];
    let mut visited = HashSet::new();
    let mut frames = Vec::new();
    if let Some(frame) = config_frame(&config, 0, &mut visited, user_profile, &config_root) {
        frames.push(frame);
    }

    // A child frame is exhausted before its parent's iterator advances. This
    // retains depth-first order without recursively borrowing the output list.
    while let Some((child_depth, dependency)) = frames
        .last_mut()
        .map(|frame| (frame.depth + 1, frame.dependencies.next()))
    {
        match dependency {
            None => {
                frames.pop();
            }
            Some(SshDependency::File(path)) => dependencies.push(path),
            Some(SshDependency::Include(path)) => {
                // Every Include occurrence is a dependency, even if its target
                // has already been read or is beyond the existing depth bound.
                dependencies.push(path.clone());
                if let Some(frame) =
                    config_frame(&path, child_depth, &mut visited, user_profile, &config_root)
                {
                    frames.push(frame);
                }
            }
        }
    }
    dependencies
}

fn config_frame<'a>(
    path: &Path,
    depth: usize,
    visited: &mut HashSet<PathBuf>,
    user_profile: &'a Path,
    config_root: &'a Path,
) -> Option<ConfigFrame<'a>> {
    if depth >= MAX_CONFIG_DEPTH {
        return None;
    }
    let identity = fs::canonicalize(path).unwrap_or_else(|_| path.to_owned());
    if !visited.insert(identity) {
        return None;
    }
    let source = fs::read_to_string(path).ok()?;
    let directives: Vec<_> = source.lines().filter_map(parse_ssh_directive).collect();
    let dependencies = directives
        .into_iter()
        .flat_map(move |directive| directive.dependencies(user_profile, config_root));
    Some(ConfigFrame {
        depth,
        dependencies: Box::new(dependencies),
    })
}

impl SshDirective {
    fn dependencies<'a>(
        self,
        user_profile: &'a Path,
        config_root: &'a Path,
    ) -> Box<dyn Iterator<Item = SshDependency> + 'a> {
        let includes = self.includes;
        let relative_base = includes.then_some(config_root);
        let paths = self.arguments.into_iter().filter_map(move |argument| {
            resolve_dependency_path(&argument, user_profile, relative_base)
        });
        if includes {
            // Leave argument and glob iteration lazy: an included file is read
            // before the next matching file or later argument is inspected.
            Box::new(
                paths
                    .flat_map(|pattern| {
                        glob::glob(&pattern.to_string_lossy().replace('\\', "/"))
                            .ok()
                            .into_iter()
                            .flatten()
                            .filter_map(Result::ok)
                    })
                    .map(SshDependency::Include),
            )
        } else {
            Box::new(paths.map(SshDependency::File))
        }
    }
}

fn parse_ssh_directive(line: &str) -> Option<SshDirective> {
    let mut fields = ssh_fields(line).into_iter();
    let header = fields.next()?;
    let separator = header.find('=').filter(|position| *position != 0);
    let (name, mut arguments) = match separator {
        Some(position) => {
            let mut arguments = Vec::new();
            let value = &header[position + 1..];
            if !value.is_empty() {
                arguments.push(value.to_owned());
            }
            arguments.extend(fields);
            (header[..position].to_owned(), arguments)
        }
        None => (header, fields.collect::<Vec<_>>()),
    };
    // The separate '=' form belongs to the first argument only. With an '='
    // already in the header, later argument text is kept as it appeared.
    if separator.is_none() {
        if let Some(first) = arguments.first_mut() {
            if first.starts_with('=') {
                first.remove(0);
            }
        }
        arguments.retain(|argument| !argument.is_empty());
    }
    let includes = match name.to_ascii_lowercase().as_str() {
        "include" => true,
        "certificatefile"
        | "controlpath"
        | "globalknownhostsfile"
        | "identityagent"
        | "identityfile"
        | "revokedhostkeys"
        | "userknownhostsfile" => false,
        _ => return None,
    };
    Some(SshDirective {
        includes,
        arguments,
    })
}

#[derive(Clone, Copy)]
enum QuoteMode {
    Bare,
    Quoted(char),
}

fn ssh_fields(line: &str) -> Vec<String> {
    let mut mode = QuoteMode::Bare;
    let mut escaped = false;
    let mut field = String::new();
    let mut fields = Vec::new();
    for character in line.chars() {
        if escaped {
            escaped = false;
            let quoted = matches!(mode, QuoteMode::Quoted(_));
            if matches!(character, '\'' | '"' | '\\') || (!quoted && character == ' ') {
                field.push(character);
                continue;
            }
            field.push('\\');
        }
        if character == '\\' {
            escaped = true;
            continue;
        }
        match mode {
            QuoteMode::Quoted(delimiter) => {
                if character == delimiter {
                    mode = QuoteMode::Bare;
                } else {
                    field.push(character);
                }
            }
            QuoteMode::Bare => {
                if character == '#' {
                    break;
                }
                if matches!(character, '\'' | '"') {
                    mode = QuoteMode::Quoted(character);
                } else if character.is_whitespace() {
                    if !field.is_empty() {
                        fields.push(std::mem::take(&mut field));
                    }
                } else {
                    field.push(character);
                }
            }
        }
    }
    // Unclosed quotes and a dangling escape retain their literal text under
    // the existing best-effort behavior.
    if escaped {
        field.push('\\');
    }
    if !field.is_empty() {
        fields.push(field);
    }
    fields
}

fn resolve_dependency_path(
    value: &str,
    user_profile: &Path,
    relative_base: Option<&Path>,
) -> Option<PathBuf> {
    if value.eq_ignore_ascii_case("none") {
        return None;
    }
    for marker in ["~", "%d", "${HOME}"] {
        if let Some(suffix) = value.strip_prefix(marker) {
            if suffix.is_empty() {
                return Some(user_profile.to_owned());
            }
            if let Some(relative) = suffix
                .strip_prefix('/')
                .or_else(|| suffix.strip_prefix('\\'))
            {
                return Some(user_profile.join(relative));
            }
        }
    }
    let path = Path::new(value);
    match (path.is_absolute(), relative_base) {
        (true, _) => Some(path.to_owned()),
        (false, Some(base)) => Some(base.join(path)),
        (false, None) => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_TEST_DIRECTORY: AtomicU64 = AtomicU64::new(0);

    struct TestDirectory(PathBuf);

    impl TestDirectory {
        fn new(name: &str) -> Self {
            let sequence = NEXT_TEST_DIRECTORY.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "hbs-ssh-config-test-{}-{sequence}-{name}",
                std::process::id()
            ));
            fs::create_dir_all(&path).expect("create test directory");
            Self(path)
        }
    }

    impl Drop for TestDirectory {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn collects_profile_path_directives_without_persisting_state() {
        let directory = TestDirectory::new("directives");
        let profile = &directory.0;
        fs::create_dir_all(profile.join(".ssh")).expect("create ssh directory");
        fs::write(
            profile.join(".ssh/config"),
            "IdentityFile ~/.keys/id_ed25519\nCertificateFile = %d/.certs/cert.pub\nUserKnownHostsFile '${HOME}/.known hosts'\n",
        )
        .expect("write config");

        let paths = ssh_config_dependency_paths(profile);
        assert!(paths.contains(&profile.join(".ssh/config")));
        assert!(paths.contains(&profile.join(".keys/id_ed25519")));
        assert!(paths.contains(&profile.join(".certs/cert.pub")));
        assert!(paths.contains(&profile.join(".known hosts")));
    }

    #[test]
    fn recursively_collects_globbed_include_dependencies() {
        let directory = TestDirectory::new("includes");
        let profile = &directory.0;
        let ssh_dir = profile.join(".ssh");
        fs::create_dir_all(ssh_dir.join("conf.d")).expect("create include directory");
        fs::write(ssh_dir.join("config"), "Include conf.d/*.conf\n").expect("write config");
        fs::write(
            ssh_dir.join("conf.d/dev.conf"),
            "IdentityFile ~/.included/id_ed25519\n",
        )
        .expect("write include");

        let paths = ssh_config_dependency_paths(profile);
        assert!(paths.contains(&ssh_dir.join("conf.d/dev.conf")));
        assert!(paths.contains(&profile.join(".included/id_ed25519")));
    }

    #[test]
    fn malformed_include_globs_are_skipped_without_losing_valid_dependencies() {
        let directory = TestDirectory::new("invalid-glob");
        let profile = &directory.0;
        let ssh_dir = profile.join(".ssh");
        fs::create_dir_all(ssh_dir.join("conf.d")).expect("create ssh directory");
        fs::write(
            ssh_dir.join("config"),
            "Include conf.d/[z-a].conf conf.d/valid.conf\nIdentityFile ~/.keys/root\n",
        )
        .expect("write config");
        fs::write(
            ssh_dir.join("conf.d/valid.conf"),
            "IdentityFile ~/.keys/included\n",
        )
        .expect("write valid include");

        let paths = ssh_config_dependency_paths(profile);
        assert!(paths.contains(&ssh_dir.join("config")));
        assert!(paths.contains(&ssh_dir.join("conf.d/valid.conf")));
        assert!(paths.contains(&profile.join(".keys/root")));
        assert!(paths.contains(&profile.join(".keys/included")));
    }

    #[test]
    fn unreadable_configs_are_skipped_but_large_configs_are_parsed() {
        let directory = TestDirectory::new("bad-entry");
        let profile = &directory.0;
        let ssh_dir = profile.join(".ssh");
        fs::create_dir_all(ssh_dir.join("conf.d")).expect("create ssh directory");
        fs::write(
            ssh_dir.join("config"),
            "Include conf.d/non-utf8.conf conf.d/oversized.conf conf.d/valid.conf\n",
        )
        .expect("write config");
        fs::write(ssh_dir.join("conf.d/non-utf8.conf"), [0xff, 0xfe])
            .expect("write non-utf8 include");
        let mut large_config = "#".repeat(1024 * 1024 + 1);
        large_config.push_str("\nIdentityFile ~/.keys/from-large-config\n");
        fs::write(ssh_dir.join("conf.d/oversized.conf"), large_config)
            .expect("write large include");
        fs::write(
            ssh_dir.join("conf.d/valid.conf"),
            "IdentityFile ~/.keys/valid\n",
        )
        .expect("write valid include");

        let paths = ssh_config_dependency_paths(profile);
        assert!(paths.contains(&ssh_dir.join("conf.d/non-utf8.conf")));
        assert!(paths.contains(&ssh_dir.join("conf.d/oversized.conf")));
        assert!(paths.contains(&ssh_dir.join("conf.d/valid.conf")));
        assert!(paths.contains(&profile.join(".keys/from-large-config")));
        assert!(paths.contains(&profile.join(".keys/valid")));
    }

    #[test]
    fn globbed_dependency_paths_are_not_truncated_at_legacy_limits() {
        let directory = TestDirectory::new("glob-count");
        let profile = &directory.0;
        let ssh_dir = profile.join(".ssh");
        let include_dir = ssh_dir.join("many.d");
        fs::create_dir_all(&include_dir).expect("create include directory");
        for index in 0..=4_096 {
            fs::write(include_dir.join(format!("include-{index:04}.conf")), "")
                .expect("write included config");
        }
        fs::write(ssh_dir.join("config"), "Include many.d/*.conf\n").expect("write config");

        let paths = ssh_config_dependency_paths(profile);
        assert_eq!(4_098, paths.len());
        assert!(paths.contains(&include_dir.join("include-4096.conf")));
    }

    #[test]
    fn include_depth_limit_stops_only_the_deeper_branch() {
        let directory = TestDirectory::new("depth-limit");
        let profile = &directory.0;
        let ssh_dir = profile.join(".ssh");
        fs::create_dir_all(&ssh_dir).expect("create ssh directory");
        fs::write(
            ssh_dir.join("config"),
            "Include level-00.conf\nIdentityFile ~/.keys/root\n",
        )
        .expect("write root config");
        for index in 0..=MAX_CONFIG_DEPTH {
            fs::write(
                ssh_dir.join(format!("level-{index:02}.conf")),
                format!(
                    "Include level-{:02}.conf\nIdentityFile ~/.keys/level-{index:02}\n",
                    index + 1
                ),
            )
            .expect("write nested config");
        }

        let paths = ssh_config_dependency_paths(profile);
        assert!(paths.contains(&profile.join(".keys/root")));
        assert!(paths.contains(&ssh_dir.join("level-31.conf")));
        assert!(!paths.contains(&profile.join(".keys/level-31")));
        assert!(!paths.contains(&ssh_dir.join("level-32.conf")));
    }

    #[test]
    fn quoted_paths_comments_equals_and_escapes_keep_the_observed_dependencies() {
        let directory = TestDirectory::new("line-syntax");
        let profile = &directory.0;
        let ssh_dir = profile.join(".ssh");
        fs::create_dir_all(&ssh_dir).expect("create ssh directory");
        fs::write(
            ssh_dir.join("config"),
            r##"iDeNtItYfIlE="~/.keys/name#part" # ignored
CertificateFile = %d/.certs/with\ space
UserKnownHostsFile ${HOME}/.known\\hosts
ControlPath '~/.control/unclosed # value
IdentityAgent none NONE relative-only
RevokedHostKeys ~/.keys/final\
"##,
        )
        .expect("write config");

        assert_eq!(
            ssh_config_dependency_paths(profile),
            vec![
                ssh_dir.join("config"),
                profile.join(".keys/name#part"),
                profile.join(".certs/with space"),
                profile.join(r".known\hosts"),
                profile.join(".control/unclosed # value"),
                profile.join(r".keys/final\"),
            ]
        );
        assert_eq!(
            ssh_config_dependency_paths(profile)
                .last()
                .expect("last dependency")
                .as_os_str(),
            profile.join(r".keys/final\").as_os_str()
        );
    }

    #[test]
    fn include_cycles_preserve_occurrence_order_without_reading_a_file_twice() {
        let directory = TestDirectory::new("include-cycle");
        let profile = &directory.0;
        let ssh_dir = profile.join(".ssh");
        fs::create_dir_all(&ssh_dir).expect("create ssh directory");
        fs::write(
            ssh_dir.join("config"),
            "IdentityFile ~/.before\nInclude a.conf a.conf\nIdentityFile ~/.after\n",
        )
        .expect("write root config");
        fs::write(
            ssh_dir.join("a.conf"),
            "IdentityFile ~/.inside ~/.inside\nInclude config\nIdentityFile ~/.tail\n",
        )
        .expect("write cyclic include");

        assert_eq!(
            ssh_config_dependency_paths(profile),
            vec![
                ssh_dir.join("config"),
                profile.join(".before"),
                ssh_dir.join("a.conf"),
                profile.join(".inside"),
                profile.join(".inside"),
                ssh_dir.join("config"),
                profile.join(".tail"),
                ssh_dir.join("a.conf"),
                profile.join(".after"),
            ]
        );
    }

    #[test]
    fn nested_include_patterns_are_based_at_ssh_root_and_expand_in_order() {
        let directory = TestDirectory::new("include-base");
        let profile = &directory.0;
        let ssh_dir = profile.join(".ssh");
        for child in ["groups/shared", "shared"] {
            fs::create_dir_all(ssh_dir.join(child)).expect("create config directory");
        }
        fs::write(ssh_dir.join("config"), "Include groups/entry.conf\n")
            .expect("write root config");
        fs::write(
            ssh_dir.join("groups/entry.conf"),
            "Include shared/*.conf\nIdentityFile ~/.tail\n",
        )
        .expect("write nested config");
        for (name, contents) in [
            ("shared/b.conf", "IdentityFile ~/.from-b\n"),
            ("shared/a.conf", "IdentityFile ~/.from-a\n"),
            ("groups/shared/unused.conf", "IdentityFile ~/.wrong-base\n"),
        ] {
            fs::write(ssh_dir.join(name), contents).expect("write included config");
        }

        assert_eq!(
            ssh_config_dependency_paths(profile),
            vec![
                ssh_dir.join("config"),
                ssh_dir.join("groups/entry.conf"),
                ssh_dir.join("shared/a.conf"),
                profile.join(".from-a"),
                ssh_dir.join("shared/b.conf"),
                profile.join(".from-b"),
                profile.join(".tail"),
            ]
        );
    }

    #[test]
    fn profile_markers_absolute_paths_and_repeated_file_values_are_retained() {
        let directory = TestDirectory::new("profile-markers");
        let profile = &directory.0;
        let ssh_dir = profile.join(".ssh");
        let absolute = profile.join(".absolute/known-hosts");
        fs::create_dir_all(&ssh_dir).expect("create ssh directory");
        fs::write(
            ssh_dir.join("config"),
            format!(
                "IdentityFile ~ %d ${{HOME}} ~/a ~\\b %d/c %d\\d ${{HOME}}/e ${{HOME}}\\f ~/a none NONE relative\nGlobalKnownHostsFile \"{}\"\n",
                absolute.display()
            ),
        )
        .expect("write config");

        assert_eq!(
            ssh_config_dependency_paths(profile),
            vec![
                ssh_dir.join("config"),
                profile.to_path_buf(),
                profile.to_path_buf(),
                profile.to_path_buf(),
                profile.join("a"),
                profile.join("b"),
                profile.join("c"),
                profile.join("d"),
                profile.join("e"),
                profile.join("f"),
                profile.join("a"),
                absolute,
            ]
        );
    }
}
