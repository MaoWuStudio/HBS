// SPDX-License-Identifier: MPL-2.0

//! Shared lexical boundary for Windows paths crossing native sandbox protocols.
//!
//! Codex normalizes the supported `\\?\` / `\\.\` drive and UNC aliases
//! before they become absolute-path values. HBS does the same in Main, so raw
//! device namespaces must not cross this native boundary.

const WINDOWS_MAX_PATH_BYTES: usize = 32_767;

pub fn is_safe_windows_absolute_path(value: &str) -> bool {
    if value.is_empty()
        || value.len() > WINDOWS_MAX_PATH_BYTES
        || value.contains('\0')
        || value.chars().any(|character| {
            character.is_control() || matches!(character, '*' | '?' | '"' | '<' | '>' | '|')
        })
    {
        return false;
    }

    let normalized = value.replace('/', "\\");
    let lower = normalized.to_ascii_lowercase();
    if lower.starts_with(r"\\?\")
        || lower.starts_with(r"\\.\")
        || lower.starts_with(r"\??\")
        || lower.starts_with(r"\\??\")
        || normalized
            .bytes()
            .enumerate()
            .any(|(index, byte)| byte == b':' && index != 1)
        || normalized
            .split('\\')
            .filter(|component| !component.is_empty())
            .any(|component| matches!(component, "." | ".." | "~"))
    {
        return false;
    }

    is_drive_absolute(&normalized) || is_unc_absolute(&normalized)
}

fn is_drive_absolute(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'\\'
}

fn is_unc_absolute(value: &str) -> bool {
    let Some(tail) = value.strip_prefix(r"\\") else {
        return false;
    };
    let mut components = tail.split('\\');
    components.next().is_some_and(|server| !server.is_empty())
        && components.next().is_some_and(|share| !share.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_the_native_codex_compatible_path_category_matrix() {
        let cases = [
            (r"C:\workspace", true),
            (r"D:\other-drive\workspace", true),
            (r"C:/workspace/tool.exe", true),
            (r"\\server\share", true),
            (r"\\server\share\workspace", true),
            (r"relative\workspace", false),
            (r"\root-relative", false),
            (r"C:drive-relative", false),
            (r"C:\workspace\file:stream", false),
            (r"\\server\share\file:stream", false),
            (r"C:\workspace\..\outside", false),
            (r"C:\workspace\.\tool.exe", false),
            (r"\\server", false),
            (r"\\?\C:\workspace", false),
            (r"\\.\C:\workspace", false),
            (r"\\?\UNC\server\share\workspace", false),
            (r"\\.\UNC\server\share\workspace", false),
            (r"\\?\GLOBALROOT\Device\HarddiskVolume1", false),
            (r"\\.\pipe\sandbox", false),
            (r"\??\C:\workspace", false),
            (r"\\??\C:\workspace", false),
        ];

        for (value, expected) in cases {
            assert_eq!(
                is_safe_windows_absolute_path(value),
                expected,
                "unexpected classification for {value:?}"
            );
        }

        let long_path_tail = ["nested"; 200].join(r"\");
        let long_drive_path = format!(r"C:\{long_path_tail}");
        let long_unc_path = format!(r"\\server\share\{long_path_tail}");
        assert!(long_drive_path.len() > 1024);
        assert!(is_safe_windows_absolute_path(&long_drive_path));
        assert!(is_safe_windows_absolute_path(&long_unc_path));

        let at_shared_boundary = format!(r"C:\{}", r"a\".repeat(16_382));
        assert_eq!(at_shared_boundary.len(), WINDOWS_MAX_PATH_BYTES);
        assert!(is_safe_windows_absolute_path(&at_shared_boundary));
        assert!(!is_safe_windows_absolute_path(&format!(
            "{at_shared_boundary}a"
        )));
    }
}
