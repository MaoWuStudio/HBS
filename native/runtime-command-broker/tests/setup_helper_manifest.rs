// SPDX-License-Identifier: MPL-2.0

#![cfg(target_os = "windows")]

// Historical reference: this test previously adapted Codex helper_manifest.rs
// from rust-v0.148.0 (3ba0f711642a888aec92a611a3f3b2211157ff89), Apache-2.0.
// See third_party/openai-codex for the retained upstream license and notices.
// The resource lifetime and element-scoped checks below were rewritten for
// HBS's contract: only explicit Host setup may elevate the helper.

use anyhow::{ensure, Context, Result};
use std::collections::BTreeMap;
use std::ffi::c_void;
use std::io;
use std::os::windows::ffi::OsStrExt;
use std::path::Path;
use std::ptr::NonNull;
use windows_sys::Win32::Foundation::FreeLibrary;
use windows_sys::Win32::System::LibraryLoader::{
    FindResourceW, LoadLibraryExW, LoadResource, LockResource, SizeofResource,
    LOAD_LIBRARY_AS_DATAFILE, LOAD_LIBRARY_AS_IMAGE_RESOURCE,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CREATEPROCESS_MANIFEST_RESOURCE_ID, RT_MANIFEST,
};

/// A data/resource mapping never starts the helper or calls an entry point.
struct SetupImageResources(NonNull<c_void>);

impl SetupImageResources {
    fn open() -> Result<Self> {
        let path = Path::new(env!("CARGO_BIN_EXE_hbs-windows-sandbox-setup"));
        let mut name: Vec<u16> = path.as_os_str().encode_wide().collect();
        name.push(0);
        // SAFETY: `name` is a live, terminated path; the flags request data only.
        let handle = unsafe {
            LoadLibraryExW(
                name.as_ptr(),
                std::ptr::null_mut(),
                LOAD_LIBRARY_AS_DATAFILE | LOAD_LIBRARY_AS_IMAGE_RESOURCE,
            )
        };
        NonNull::new(handle)
            .map(Self)
            .ok_or_else(io::Error::last_os_error)
            .with_context(|| format!("map Cargo's setup executable: {}", path.display()))
    }

    fn manifest(&self) -> Result<&[u8]> {
        let module = self.0.as_ptr();
        // Integer resource IDs are encoded as pointer values by the Win32 API.
        let id = std::ptr::without_provenance(CREATEPROCESS_MANIFEST_RESOURCE_ID as usize);
        // SAFETY: the owned mapping remains live throughout all resource calls.
        let resource = unsafe { FindResourceW(module, id, RT_MANIFEST) };
        ensure!(
            !resource.is_null(),
            "embedded manifest #1 is missing: {}",
            io::Error::last_os_error()
        );
        let size = unsafe { SizeofResource(module, resource) } as usize;
        ensure!(size != 0, "embedded manifest #1 is empty");
        let data = unsafe { LoadResource(module, resource) };
        ensure!(
            !data.is_null(),
            "cannot access manifest #1: {}",
            io::Error::last_os_error()
        );
        let bytes = unsafe { LockResource(data) }.cast::<u8>();
        ensure!(!bytes.is_null(), "manifest #1 has no readable data");
        // SAFETY: the OS supplies `size` bytes, and this borrow cannot outlive
        // the mapping. No API in this test writes to the mapped resource.
        Ok(unsafe { std::slice::from_raw_parts(bytes, size) })
    }
}

impl Drop for SetupImageResources {
    fn drop(&mut self) {
        // Resource pointers die with this mapping, including on assertion/error
        // paths. Cleanup must not replace an earlier test failure with a panic.
        unsafe { FreeLibrary(self.0.as_ptr()) };
    }
}

/// Read the build-owned XML's start tags; this is not a general XML validator.
fn requested_execution_attributes(manifest: &str) -> Result<BTreeMap<&str, &str>> {
    let mut unread = manifest;
    let mut requested = None;
    while let Some(open) = unread.find('<') {
        unread = &unread[open + 1..];
        if let Some(comment) = unread.strip_prefix("!--") {
            unread = comment
                .split_once("-->")
                .context("unterminated XML comment")?
                .1;
            continue;
        }
        let mut quote = None;
        let end = unread
            .char_indices()
            .find_map(|(index, character)| {
                match (quote, character) {
                    (Some(delimiter), value) if delimiter == value => quote = None,
                    (None, '\'' | '"') => quote = Some(character),
                    (None, '>') => return Some(index),
                    _ => {}
                }
                None
            })
            .context("unterminated XML tag")?;
        let tag = &unread[..end];
        unread = &unread[end + 1..];
        let name_end = tag
            .find(|character: char| character.is_ascii_whitespace() || character == '/')
            .unwrap_or(tag.len());
        if &tag[..name_end] != "requestedExecutionLevel" {
            continue;
        }
        ensure!(
            requested.is_none(),
            "multiple requestedExecutionLevel elements"
        );
        requested = Some(&tag[name_end..]);
    }

    let mut attributes = requested
        .context("requestedExecutionLevel element is missing")?
        .trim();
    let mut values = BTreeMap::new();
    while !attributes.is_empty() && attributes != "/" {
        let (name, tail) = attributes
            .split_once('=')
            .context("attribute has no value")?;
        let name = name.trim();
        ensure!(
            !name.is_empty() && !name.contains(char::is_whitespace),
            "invalid attribute name"
        );
        let tail = tail.trim_start();
        let delimiter = tail.chars().next().context("attribute value is empty")?;
        ensure!(
            matches!(delimiter, '\'' | '"'),
            "attribute value is not quoted"
        );
        let value_end = tail[1..]
            .find(delimiter)
            .context("unterminated attribute value")?
            + 1;
        ensure!(
            values.insert(name, &tail[1..value_end]).is_none(),
            "duplicate attribute {name}"
        );
        attributes = tail[value_end + 1..].trim_start();
    }
    Ok(values)
}

#[test]
fn cargo_setup_binary_keeps_elevation_under_host_control() -> Result<()> {
    let image = SetupImageResources::open()?;
    let xml = std::str::from_utf8(image.manifest()?).context("setup manifest is not UTF-8")?;
    let attributes = requested_execution_attributes(xml)?;
    assert_eq!(
        attributes.get("level"),
        Some(&"asInvoker"),
        "implicit elevation in {xml}"
    );
    assert_eq!(
        attributes.get("uiAccess"),
        Some(&"false"),
        "unexpected UI access in {xml}"
    );
    Ok(())
}

#[test]
fn policy_attributes_come_from_the_execution_element() -> Result<()> {
    let xml = r#"<!-- <requestedExecutionLevel level="requireAdministrator"/> -->
        <requestedExecutionLevel uiAccess = 'false' level = "asInvoker" />
        <unrelated level="requireAdministrator" uiAccess="true"/>"#;
    let attributes = requested_execution_attributes(xml)?;
    assert_eq!(attributes.get("level"), Some(&"asInvoker"));
    assert_eq!(attributes.get("uiAccess"), Some(&"false"));

    let separate = requested_execution_attributes(
        r#"<requestedExecutionLevel level="asInvoker"/><unrelated uiAccess="false"/>"#,
    )?;
    assert!(!separate.contains_key("uiAccess"));
    Ok(())
}
