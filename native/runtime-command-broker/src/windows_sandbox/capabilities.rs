// SPDX-License-Identifier: MPL-2.0

#![cfg(windows)]

use std::collections::{BTreeMap, BTreeSet};
use std::ffi::{c_void, OsStr};
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::os::windows::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::ptr::null;

use serde::{Deserialize, Serialize};
use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, WAIT_ABANDONED, WAIT_OBJECT_0};
use windows_sys::Win32::Storage::FileSystem::{
    MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
};
use windows_sys::Win32::System::Threading::{
    CreateMutexW, ReleaseMutex, WaitForSingleObject, INFINITE,
};

const CAPABILITY_SCHEMA_VERSION: u32 = 1;
const CAPABILITY_FILE_NAME: &str = "capability-sids.json";
const CAPABILITY_NAMESPACE: &str = "com.hongbaoshu.windows-sandbox.capabilities";
const CAPABILITY_TEMP_PREFIX: &str = ".capability-sids.json.";
const CAPABILITY_TEMP_SUFFIX: &str = ".tmp";
const CAPABILITY_TEMP_HEX_CHARS: usize = 16;
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CapabilityError {
    pub reason_code: &'static str,
    pub windows_error_code: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootCapability {
    pub root: PathBuf,
    pub sid: String,
}

impl RootCapability {
    fn overlaps_path(&self, path: &Path) -> bool {
        self.overlaps_path_with(path, |candidate| fs::canonicalize(candidate).ok())
    }

    fn overlaps_path_with(
        &self,
        path: &Path,
        canonicalize_existing: impl Fn(&Path) -> Option<PathBuf>,
    ) -> bool {
        let root = canonicalize_existing(&self.root).unwrap_or_else(|| self.root.clone());
        let candidate = canonicalize_existing(path).unwrap_or_else(|| path.to_path_buf());
        canonical_path_is_same_or_inside(&root, &candidate)
            || canonical_path_is_same_or_inside(&candidate, &root)
    }

    fn contains_path(&self, path: &Path) -> bool {
        self.contains_path_with(path, |candidate| fs::canonicalize(candidate).ok())
    }

    fn contains_path_with(
        &self,
        path: &Path,
        canonicalize_existing: impl Fn(&Path) -> Option<PathBuf>,
    ) -> bool {
        let root = canonicalize_existing(&self.root).unwrap_or_else(|| self.root.clone());
        let candidate = canonicalize_existing(path).unwrap_or_else(|| path.to_path_buf());
        canonical_path_is_same_or_inside(&root, &candidate)
    }
}

/// Mirrors current Codex deny-carveout capability selection. A canonical
/// overlap targets only the related capability SIDs. If a reparse-point
/// carveout resolves outside every writable root, denying every write
/// capability is the conservative fallback; the carveout must never become
/// writable merely because its logical and physical paths differ.
pub fn deny_root_capabilities_for_path<'a>(
    path: &Path,
    roots: &'a [RootCapability],
) -> Vec<&'a RootCapability> {
    let matching = roots
        .iter()
        .filter(|root| root.overlaps_path(path))
        .collect::<Vec<_>>();
    if matching.is_empty() {
        roots.iter().collect()
    } else {
        matching
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CapabilityPlan {
    ReadOnly { sid: String },
    WorkspaceWrite { roots: Vec<RootCapability> },
}

impl CapabilityPlan {
    pub fn token_sids(&self) -> Vec<String> {
        match self {
            Self::ReadOnly { sid } => vec![sid.clone()],
            Self::WorkspaceWrite { roots } => roots.iter().map(|root| root.sid.clone()).collect(),
        }
    }

    /// HBS keeps NUL compatibility best effort and chooses one primary
    /// capability SID: the readonly SID, or the first write-root SID. The
    /// complete SID set is still used by the restricted token and ACL plan.
    pub fn null_device_compatibility_sid(&self) -> Option<&str> {
        match self {
            Self::ReadOnly { sid } => Some(sid),
            Self::WorkspaceWrite { roots } => roots.first().map(|root| root.sid.as_str()),
        }
    }

    /// World-writable audit carveouts are directional: a flagged path is
    /// exempt only when it is inside an approved writable root. A parent of a
    /// writable root must still receive the capability deny.
    pub fn contains_writable_path(&self, path: &Path) -> bool {
        match self {
            Self::ReadOnly { .. } => false,
            Self::WorkspaceWrite { roots } => roots.iter().any(|root| root.contains_path(path)),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CapabilityStore {
    schema_version: u32,
    namespace: String,
    readonly_sid: String,
    root_sids: BTreeMap<String, String>,
}

struct OwnedMutex(*mut c_void);

impl Drop for OwnedMutex {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                ReleaseMutex(self.0);
                CloseHandle(self.0);
            }
        }
    }
}

pub fn load_or_create_readonly_capability(
    state_root: &Path,
) -> Result<CapabilityPlan, CapabilityError> {
    let _mutex = lock_store()?;
    let mut store = load_or_create_store(state_root)?;
    if store.readonly_sid.is_empty() {
        store.readonly_sid = random_capability_sid()?;
        persist_store(state_root, &store)?;
    }
    Ok(CapabilityPlan::ReadOnly {
        sid: store.readonly_sid,
    })
}

pub fn load_or_create_write_capabilities(
    state_root: &Path,
    roots: &[PathBuf],
) -> Result<CapabilityPlan, CapabilityError> {
    let roots = normalize_roots(roots)?;
    if roots.is_empty() {
        return Err(error("runtime_sandbox_capability_roots_invalid"));
    }
    let _mutex = lock_store()?;
    let mut store = load_or_create_store(state_root)?;
    let mut changed = false;
    let mut capabilities = Vec::with_capacity(roots.len());
    for (key, root) in roots {
        let sid = match store.root_sids.get(&key) {
            Some(value) => value.clone(),
            None => {
                let value = random_capability_sid()?;
                store.root_sids.insert(key, value.clone());
                changed = true;
                value
            }
        };
        capabilities.push(RootCapability { root, sid });
    }
    if changed {
        persist_store(state_root, &store)?;
    }
    Ok(CapabilityPlan::WorkspaceWrite {
        roots: capabilities,
    })
}

fn load_or_create_store(state_root: &Path) -> Result<CapabilityStore, CapabilityError> {
    validate_state_root(state_root)?;
    remove_interrupted_store_temps(state_root)?;
    let path = state_root.join(CAPABILITY_FILE_NAME);
    match read_store(&path)? {
        Some(store) => validate_store(store),
        None => {
            let store = CapabilityStore {
                schema_version: CAPABILITY_SCHEMA_VERSION,
                namespace: CAPABILITY_NAMESPACE.to_string(),
                readonly_sid: random_capability_sid()?,
                root_sids: BTreeMap::new(),
            };
            persist_store(state_root, &store)?;
            Ok(store)
        }
    }
}

fn remove_interrupted_store_temps(state_root: &Path) -> Result<(), CapabilityError> {
    use std::os::windows::fs::MetadataExt;

    let mut paths = Vec::new();
    let entries = fs::read_dir(state_root)
        .map_err(|_| error("runtime_sandbox_capability_store_read_failed"))?;
    for entry in entries {
        let entry = entry.map_err(|_| error("runtime_sandbox_capability_store_read_failed"))?;
        if !is_capability_temp_name(&entry.file_name()) {
            continue;
        }
        let path = entry.path();
        let metadata = fs::symlink_metadata(&path)
            .map_err(|_| error("runtime_sandbox_capability_store_read_failed"))?;
        if !metadata.is_file()
            || metadata.file_type().is_symlink()
            || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
        {
            return Err(error("runtime_sandbox_capability_store_invalid"));
        }
        paths.push(path);
    }
    for path in paths {
        fs::remove_file(path)
            .map_err(|_| error("runtime_sandbox_capability_store_write_failed"))?;
    }
    validate_state_root(state_root)
}

fn is_capability_temp_name(name: &OsStr) -> bool {
    let Some(name) = name.to_str() else {
        return false;
    };
    let Some(hex) = name
        .strip_prefix(CAPABILITY_TEMP_PREFIX)
        .and_then(|value| value.strip_suffix(CAPABILITY_TEMP_SUFFIX))
    else {
        return false;
    };
    hex.len() == CAPABILITY_TEMP_HEX_CHARS
        && hex
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn read_store(path: &Path) -> Result<Option<CapabilityStore>, CapabilityError> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(value) => value,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(error("runtime_sandbox_capability_store_read_failed")),
    };
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        return Err(error("runtime_sandbox_capability_store_invalid"));
    }
    let mut file = OpenOptions::new()
        .read(true)
        .open(path)
        .map_err(|_| error("runtime_sandbox_capability_store_read_failed"))?;
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.read_to_end(&mut bytes)
        .map_err(|_| error("runtime_sandbox_capability_store_read_failed"))?;
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|_| error("runtime_sandbox_capability_store_invalid"))
}

fn validate_store(store: CapabilityStore) -> Result<CapabilityStore, CapabilityError> {
    if store.schema_version != CAPABILITY_SCHEMA_VERSION
        || store.namespace != CAPABILITY_NAMESPACE
        || !is_sid(&store.readonly_sid)
        || store
            .root_sids
            .iter()
            .any(|(key, sid)| key.is_empty() || key.contains('\0') || !is_sid(sid))
    {
        return Err(error("runtime_sandbox_capability_store_invalid"));
    }
    let mut all_sids = BTreeSet::new();
    all_sids.insert(store.readonly_sid.to_ascii_uppercase());
    if store
        .root_sids
        .values()
        .any(|sid| !all_sids.insert(sid.to_ascii_uppercase()))
    {
        return Err(error("runtime_sandbox_capability_store_invalid"));
    }
    Ok(store)
}

fn persist_store(state_root: &Path, store: &CapabilityStore) -> Result<(), CapabilityError> {
    let store = validate_store(store.clone())?;
    let bytes = serde_json::to_vec_pretty(&store)
        .map_err(|_| error("runtime_sandbox_capability_store_write_failed"))?;
    let nonce = random_hex(8)?;
    let temporary = state_root.join(format!(".{CAPABILITY_FILE_NAME}.{nonce}.tmp"));
    let destination = state_root.join(CAPABILITY_FILE_NAME);
    let result = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)?;
        file.write_all(&bytes)?;
        file.write_all(b"\n")?;
        file.sync_all()?;
        let temporary_wide = to_wide_os(&temporary);
        let destination_wide = to_wide_os(&destination);
        let moved = unsafe {
            MoveFileExW(
                temporary_wide.as_ptr(),
                destination_wide.as_ptr(),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        };
        if moved == 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
        return Err(error("runtime_sandbox_capability_store_write_failed"));
    }
    Ok(())
}

fn normalize_roots(roots: &[PathBuf]) -> Result<Vec<(String, PathBuf)>, CapabilityError> {
    let mut values = BTreeMap::new();
    for root in roots {
        if !root.is_absolute() || root.as_os_str().is_empty() {
            return Err(error("runtime_sandbox_capability_roots_invalid"));
        }
        let canonical = fs::canonicalize(root)
            .map_err(|_| error("runtime_sandbox_capability_roots_invalid"))?;
        let key = canonical
            .to_string_lossy()
            .replace('/', "\\")
            .to_ascii_lowercase();
        values.entry(key).or_insert_with(|| root.clone());
    }
    Ok(values.into_iter().collect())
}

fn canonical_path_is_same_or_inside(root: &Path, candidate: &Path) -> bool {
    let root = canonical_path_key(root);
    let candidate = canonical_path_key(candidate);
    candidate == root || candidate.starts_with(&format!("{}\\", root.trim_end_matches('\\')))
}

fn canonical_path_key(path: &Path) -> String {
    let key = path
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

fn validate_state_root(state_root: &Path) -> Result<(), CapabilityError> {
    use std::os::windows::fs::MetadataExt;

    if !state_root.is_absolute() {
        return Err(error("runtime_sandbox_capability_store_invalid"));
    }
    let metadata = fs::symlink_metadata(state_root)
        .map_err(|_| error("runtime_sandbox_capability_store_invalid"))?;
    if !state_root_shape_is_safe(
        metadata.is_dir(),
        metadata.file_type().is_symlink(),
        metadata.file_attributes(),
    ) {
        return Err(error("runtime_sandbox_capability_store_invalid"));
    }
    Ok(())
}

fn state_root_shape_is_safe(is_directory: bool, is_symlink: bool, file_attributes: u32) -> bool {
    is_directory && !is_symlink && file_attributes & FILE_ATTRIBUTE_REPARSE_POINT == 0
}

fn lock_store() -> Result<OwnedMutex, CapabilityError> {
    let name = to_wide("Global\\HBS.WindowsSandbox.CapabilityStore.v1");
    let handle = unsafe { CreateMutexW(null(), 0, name.as_ptr()) };
    if handle.is_null() {
        return Err(last_error("runtime_sandbox_capability_store_lock_failed"));
    }
    let wait = unsafe { WaitForSingleObject(handle, INFINITE) };
    if wait != WAIT_OBJECT_0 && wait != WAIT_ABANDONED {
        unsafe {
            CloseHandle(handle);
        }
        return Err(last_error("runtime_sandbox_capability_store_lock_failed"));
    }
    Ok(OwnedMutex(handle))
}

fn random_capability_sid() -> Result<String, CapabilityError> {
    let bytes = random_bytes(16)?;
    let mut components = [0_u32; 4];
    for (index, component) in components.iter_mut().enumerate() {
        let offset = index * 4;
        *component = u32::from_le_bytes(bytes[offset..offset + 4].try_into().unwrap_or_default());
    }
    if components.iter().all(|value| *value == 0) {
        return Err(error("runtime_sandbox_capability_random_failed"));
    }
    Ok(format!(
        "S-1-5-21-{}-{}-{}-{}",
        components[0], components[1], components[2], components[3]
    ))
}

fn random_hex(length: usize) -> Result<String, CapabilityError> {
    Ok(random_bytes(length)?
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

fn random_bytes(length: usize) -> Result<Vec<u8>, CapabilityError> {
    #[link(name = "advapi32")]
    unsafe extern "system" {
        #[link_name = "SystemFunction036"]
        fn rtl_gen_random(buffer: *mut c_void, length: u32) -> u8;
    }
    let mut bytes = vec![0_u8; length];
    if unsafe { rtl_gen_random(bytes.as_mut_ptr().cast(), length as u32) } == 0 {
        return Err(last_error("runtime_sandbox_capability_random_failed"));
    }
    Ok(bytes)
}

fn is_sid(value: &str) -> bool {
    value.len() >= 7
        && value.len() <= 184
        && value.starts_with("S-1-")
        && value
            .bytes()
            .all(|byte| byte == b'S' || byte == b'-' || byte.is_ascii_digit())
}

fn to_wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

fn to_wide_os(value: &Path) -> Vec<u16> {
    value
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

fn error(reason_code: &'static str) -> CapabilityError {
    CapabilityError {
        reason_code,
        windows_error_code: None,
    }
}

fn last_error(reason_code: &'static str) -> CapabilityError {
    CapabilityError {
        reason_code,
        windows_error_code: Some(unsafe { GetLastError() }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capability_store_rejects_duplicate_sids() {
        let sid = "S-1-5-21-1-2-3-4".to_string();
        let store = CapabilityStore {
            schema_version: CAPABILITY_SCHEMA_VERSION,
            namespace: CAPABILITY_NAMESPACE.to_string(),
            readonly_sid: sid.clone(),
            root_sids: BTreeMap::from([(r"c:\workspace".to_string(), sid)]),
        };
        assert!(validate_store(store).is_err());
    }

    #[test]
    fn capability_state_root_rejects_every_reparse_shape() {
        assert!(state_root_shape_is_safe(true, false, 0));
        assert!(!state_root_shape_is_safe(false, false, 0));
        assert!(!state_root_shape_is_safe(true, true, 0));
        assert!(!state_root_shape_is_safe(
            true,
            false,
            FILE_ATTRIBUTE_REPARSE_POINT
        ));
    }

    #[test]
    fn capability_store_has_no_semantic_historical_count_or_byte_limit() {
        let root_sids = (0..30_000)
            .map(|index| {
                (
                    format!(r"c:\workspace\{index}"),
                    format!("S-1-5-21-1-2-3-{}", index + 10),
                )
            })
            .collect();
        let store = CapabilityStore {
            schema_version: CAPABILITY_SCHEMA_VERSION,
            namespace: CAPABILITY_NAMESPACE.to_string(),
            readonly_sid: "S-1-5-21-1-2-3-1".to_string(),
            root_sids,
        };

        assert!(
            serde_json::to_vec(&store).expect("serialize store").len() > 1024 * 1024,
            "fixture must exceed the removed byte cap"
        );
        assert!(validate_store(store).is_ok());
    }

    #[test]
    fn capability_temp_cleanup_is_exact_and_preserves_canonical_state() {
        let root = std::env::temp_dir().join(format!(
            "hbs-capability-temp-policy-{}",
            random_hex(8).expect("random test directory")
        ));
        fs::create_dir(&root).expect("create test directory");
        let _cleanup = TestDirectory(root.clone());
        let canonical = root.join(CAPABILITY_FILE_NAME);
        let nearby = root.join(".capability-sids.json.0123456789abcdef.tmp.json");
        let interrupted = root.join(".capability-sids.json.fedcba9876543210.tmp");
        fs::write(&canonical, b"canonical").expect("write canonical state");
        fs::write(&nearby, b"nearby").expect("write nearby state");
        fs::write(&interrupted, b"partial").expect("write interrupted state");

        remove_interrupted_store_temps(&root).expect("remove interrupted capability state");

        assert!(canonical.exists());
        assert!(nearby.exists());
        assert!(!interrupted.exists());
        assert!(is_capability_temp_name(OsStr::new(
            ".capability-sids.json.0123456789abcdef.tmp"
        )));
        assert!(!is_capability_temp_name(OsStr::new(
            ".capability-sids.json.0123456789abcdeF.tmp"
        )));
    }

    #[test]
    fn capability_temp_cleanup_rejects_deceptive_exact_entry_before_deleting() {
        let root = std::env::temp_dir().join(format!(
            "hbs-capability-temp-shape-{}",
            random_hex(8).expect("random test directory")
        ));
        fs::create_dir(&root).expect("create test directory");
        let _cleanup = TestDirectory(root.clone());
        let interrupted = root.join(".capability-sids.json.0123456789abcdef.tmp");
        let deceptive = root.join(".capability-sids.json.fedcba9876543210.tmp");
        fs::write(&interrupted, b"partial").expect("write interrupted state");
        fs::create_dir(&deceptive).expect("create deceptive exact-name directory");

        let error = remove_interrupted_store_temps(&root)
            .expect_err("deceptive capability temp must fail closed");
        assert_eq!(
            error.reason_code,
            "runtime_sandbox_capability_store_invalid"
        );
        assert!(interrupted.exists(), "classification must precede deletion");
        assert!(deceptive.exists());
    }

    #[test]
    fn generated_capability_sid_uses_windows_sid_shape() {
        let sid = random_capability_sid().expect("sid");
        assert!(is_sid(&sid));
        assert_eq!(sid.split('-').count(), 8);
    }

    #[test]
    fn null_device_compatibility_uses_only_the_relevant_single_sid() {
        let readonly = CapabilityPlan::ReadOnly {
            sid: "S-1-5-21-1-2-3-4".to_string(),
        };
        assert_eq!(
            readonly.null_device_compatibility_sid(),
            Some("S-1-5-21-1-2-3-4")
        );

        let workspace = CapabilityPlan::WorkspaceWrite {
            roots: vec![
                RootCapability {
                    root: PathBuf::from(r"C:\alpha"),
                    sid: "S-1-5-21-5-6-7-8".to_string(),
                },
                RootCapability {
                    root: PathBuf::from(r"C:\beta"),
                    sid: "S-1-5-21-9-10-11-12".to_string(),
                },
            ],
        };
        assert_eq!(
            workspace.null_device_compatibility_sid(),
            Some("S-1-5-21-5-6-7-8")
        );
    }

    #[test]
    fn canonical_alias_carveout_matches() {
        let capability = RootCapability {
            root: PathBuf::from(r"C:\junction"),
            sid: "S-1-5-21-1-2-3-4".to_string(),
        };
        let carveout = PathBuf::from(r"C:\junction\.git");

        assert!(capability.overlaps_path_with(&carveout, |candidate| {
            if candidate == capability.root {
                Some(PathBuf::from(r"D:\workspace"))
            } else if candidate == carveout {
                Some(PathBuf::from(r"D:\workspace\.git"))
            } else {
                None
            }
        }));
    }

    #[test]
    fn escaped_reparse_carveout_denies_every_write_capability() {
        let roots = vec![
            RootCapability {
                root: PathBuf::from(r"C:\first-link"),
                sid: "S-1-5-21-1-2-3-4".to_string(),
            },
            RootCapability {
                root: PathBuf::from(r"C:\second-link"),
                sid: "S-1-5-21-5-6-7-8".to_string(),
            },
        ];

        let matching = deny_root_capabilities_for_path(Path::new(r"E:\outside\secret"), &roots);
        assert_eq!(matching, roots.iter().collect::<Vec<_>>());
    }

    #[test]
    fn world_writable_carveout_is_directional() {
        let candidate = PathBuf::from(r"D:\workspace\generated");
        let root = RootCapability {
            root: PathBuf::from(r"C:\workspace-link"),
            sid: "S-1-5-21-1-2-3-4".to_string(),
        };
        assert!(root.contains_path_with(&candidate, |path| {
            if path == root.root {
                Some(PathBuf::from(r"D:\workspace"))
            } else {
                Some(path.to_path_buf())
            }
        }));
        assert!(!root.contains_path_with(Path::new(r"D:\"), |path| {
            if path == root.root {
                Some(PathBuf::from(r"D:\workspace"))
            } else {
                Some(path.to_path_buf())
            }
        }));
        let plan = CapabilityPlan::ReadOnly {
            sid: root.sid.clone(),
        };
        assert!(!plan.contains_writable_path(&candidate));
    }

    struct TestDirectory(PathBuf);

    impl Drop for TestDirectory {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
}
