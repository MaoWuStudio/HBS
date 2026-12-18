// SPDX-License-Identifier: MPL-2.0

#![cfg(windows)]

//! Best-effort product hygiene for the dedicated elevated-sandbox accounts.
//!
//! These operations match Codex's current Windows behavior, but they are not
//! security boundaries and therefore never participate in setup readiness.

use std::ffi::OsStr;
use std::os::windows::ffi::OsStrExt;
use std::path::Path;
use std::ptr::{null, null_mut};

use windows_sys::Win32::Foundation::{GetLastError, ERROR_SUCCESS};
use windows_sys::Win32::Storage::FileSystem::{
    GetFileAttributesW, SetFileAttributesW, FILE_ATTRIBUTE_HIDDEN, FILE_ATTRIBUTE_SYSTEM,
    INVALID_FILE_ATTRIBUTES,
};
use windows_sys::Win32::System::Registry::{
    RegCloseKey, RegCreateKeyExW, RegSetValueExW, HKEY, HKEY_LOCAL_MACHINE, KEY_WRITE, REG_DWORD,
    REG_OPTION_NON_VOLATILE,
};

const USER_LIST_KEY: &str =
    r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon\SpecialAccounts\UserList";

/// Hides the HBS-owned sandbox identities from the interactive Winlogon picker.
///
/// Setup has already proved ownership before calling this function. Registry
/// failures remain best-effort because account hiding is UI hygiene rather than
/// an isolation or readiness guarantee.
pub(super) fn hide_sandbox_accounts(account_names: &[&str]) {
    let Ok(key) = create_user_list_key() else {
        return;
    };
    for account_name in account_names {
        if account_name.is_empty() || account_name.contains('\0') {
            continue;
        }
        let name = wide(account_name);
        let value = 0_u32;
        unsafe {
            let _ = RegSetValueExW(
                key,
                name.as_ptr(),
                0,
                REG_DWORD,
                (&value as *const u32).cast(),
                std::mem::size_of_val(&value) as u32,
            );
        }
    }
    unsafe {
        RegCloseKey(key);
    }
}

/// Hides the current sandbox user's profile directory after Windows creates it.
///
/// The elevated runner uses `CreateProcessWithLogonW` without loading profile
/// state, just like Codex. If Windows nevertheless materialized USERPROFILE,
/// mark it hidden/system without affecting command dispatch on failure.
pub(super) fn hide_current_sandbox_profile() {
    let Some(profile) = std::env::var_os("USERPROFILE") else {
        return;
    };
    let profile = Path::new(&profile);
    if !profile.exists() {
        return;
    }
    let path = wide_os(profile.as_os_str());
    let attributes = unsafe { GetFileAttributesW(path.as_ptr()) };
    if attributes == INVALID_FILE_ATTRIBUTES {
        return;
    }
    let hidden = hidden_profile_attributes(attributes);
    if hidden != attributes {
        unsafe {
            let _ = SetFileAttributesW(path.as_ptr(), hidden);
        }
    }
}

fn create_user_list_key() -> Result<HKEY, u32> {
    let path = wide(USER_LIST_KEY);
    let mut key: HKEY = null_mut();
    let result = unsafe {
        RegCreateKeyExW(
            HKEY_LOCAL_MACHINE,
            path.as_ptr(),
            0,
            null_mut(),
            REG_OPTION_NON_VOLATILE,
            KEY_WRITE,
            null(),
            &mut key,
            null_mut(),
        )
    };
    if result != ERROR_SUCCESS || key.is_null() {
        return Err(if result == ERROR_SUCCESS {
            unsafe { GetLastError() }
        } else {
            result
        });
    }
    Ok(key)
}

fn hidden_profile_attributes(attributes: u32) -> u32 {
    attributes | FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM
}

fn wide(value: &str) -> Vec<u16> {
    wide_os(OsStr::new(value))
}

fn wide_os(value: &OsStr) -> Vec<u16> {
    value.encode_wide().chain(std::iter::once(0)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profile_hiding_preserves_existing_attributes() {
        let existing = 0x20_u32;
        let hidden = hidden_profile_attributes(existing);
        assert_eq!(hidden & existing, existing);
        assert_ne!(hidden & FILE_ATTRIBUTE_HIDDEN, 0);
        assert_ne!(hidden & FILE_ATTRIBUTE_SYSTEM, 0);
    }
}
