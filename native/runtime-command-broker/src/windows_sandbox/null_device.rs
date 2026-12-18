// SPDX-License-Identifier: MPL-2.0

#![cfg(windows)]

use std::ffi::c_void;
use std::mem::size_of;
use std::ptr::null_mut;

use windows_sys::Win32::Foundation::{
    CloseHandle, LocalFree, ERROR_SUCCESS, HLOCAL, INVALID_HANDLE_VALUE,
};
use windows_sys::Win32::Security::Authorization::{
    ConvertStringSidToSidW, GetSecurityInfo, SetEntriesInAclW, SetSecurityInfo, EXPLICIT_ACCESS_W,
    SE_KERNEL_OBJECT, TRUSTEE_IS_SID, TRUSTEE_IS_UNKNOWN, TRUSTEE_W,
};
use windows_sys::Win32::Security::{EqualSid, GetAce, ACL, DACL_SECURITY_INFORMATION};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, FILE_ATTRIBUTE_NORMAL, FILE_GENERIC_EXECUTE, FILE_GENERIC_READ,
    FILE_GENERIC_WRITE, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
};

const SET_ACCESS: i32 = 2;
const ACCESS_ALLOWED_ACE_TYPE: u8 = 0;
const READ_CONTROL: u32 = 0x0002_0000;
const WRITE_DAC: u32 = 0x0004_0000;
const NULL_ACCESS_MASK: u32 = FILE_GENERIC_READ | FILE_GENERIC_WRITE | FILE_GENERIC_EXECUTE;

#[repr(C)]
struct AceHeader {
    ace_type: u8,
    ace_flags: u8,
    ace_size: u16,
}

#[repr(C)]
struct BasicAce {
    header: AceHeader,
    mask: u32,
    sid_start: u32,
}

struct LocalSid(*mut c_void);

impl LocalSid {
    fn parse(value: &str) -> Option<Self> {
        if value.is_empty() || value.contains('\0') {
            return None;
        }
        let mut sid = null_mut();
        if unsafe { ConvertStringSidToSidW(to_wide(value).as_ptr(), &mut sid) } == 0
            || sid.is_null()
        {
            return None;
        }
        Some(Self(sid))
    }
}

impl Drop for LocalSid {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                LocalFree(self.0 as HLOCAL);
            }
        }
    }
}

/// Current Codex treats the NUL grant as best-effort compatibility preparation,
/// not an isolation boundary. Return honest read-back evidence without making
/// the grant a launch prerequisite.
pub(super) fn allow_null_device_for_sid(sid: Option<&str>) -> bool {
    sid.is_some_and(allow_null_device)
}

fn allow_null_device(sid: &str) -> bool {
    let Some(sid) = LocalSid::parse(sid) else {
        return false;
    };
    let handle = unsafe {
        CreateFileW(
            to_wide(r"\\.\NUL").as_ptr(),
            READ_CONTROL | WRITE_DAC,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            null_mut(),
            OPEN_EXISTING,
            FILE_ATTRIBUTE_NORMAL,
            null_mut(),
        )
    };
    if handle.is_null() || handle == INVALID_HANDLE_VALUE {
        return false;
    }
    let result = (|| {
        let (dacl, descriptor) = read_kernel_dacl(handle)?;
        let trustee = TRUSTEE_W {
            pMultipleTrustee: null_mut(),
            MultipleTrusteeOperation: 0,
            TrusteeForm: TRUSTEE_IS_SID,
            TrusteeType: TRUSTEE_IS_UNKNOWN,
            ptstrName: sid.0 as *mut u16,
        };
        let explicit = EXPLICIT_ACCESS_W {
            grfAccessPermissions: NULL_ACCESS_MASK,
            grfAccessMode: SET_ACCESS,
            grfInheritance: 0,
            Trustee: trustee,
        };
        let mut new_dacl: *mut ACL = null_mut();
        let set = unsafe { SetEntriesInAclW(1, &explicit, dacl, &mut new_dacl) };
        unsafe {
            LocalFree(descriptor as HLOCAL);
        }
        if set != ERROR_SUCCESS || new_dacl.is_null() {
            if !new_dacl.is_null() {
                unsafe {
                    LocalFree(new_dacl as HLOCAL);
                }
            }
            return None;
        }
        let applied = unsafe {
            SetSecurityInfo(
                handle,
                SE_KERNEL_OBJECT,
                DACL_SECURITY_INFORMATION,
                null_mut(),
                null_mut(),
                new_dacl,
                null_mut(),
            )
        };
        unsafe {
            LocalFree(new_dacl as HLOCAL);
        }
        if applied != ERROR_SUCCESS {
            return None;
        }
        kernel_dacl_has_allow(handle, sid.0, NULL_ACCESS_MASK).then_some(())
    })()
    .is_some();
    unsafe {
        CloseHandle(handle);
    }
    result
}

fn read_kernel_dacl(handle: *mut c_void) -> Option<(*mut ACL, *mut c_void)> {
    let mut descriptor = null_mut();
    let mut dacl = null_mut();
    let status = unsafe {
        GetSecurityInfo(
            handle,
            SE_KERNEL_OBJECT,
            DACL_SECURITY_INFORMATION,
            null_mut(),
            null_mut(),
            &mut dacl,
            null_mut(),
            &mut descriptor,
        )
    };
    (status == ERROR_SUCCESS && !dacl.is_null() && !descriptor.is_null())
        .then_some((dacl, descriptor))
}

fn kernel_dacl_has_allow(handle: *mut c_void, sid: *mut c_void, mask: u32) -> bool {
    let Some((dacl, descriptor)) = read_kernel_dacl(handle) else {
        return false;
    };
    let mut info = windows_sys::Win32::Security::ACL_SIZE_INFORMATION {
        AceCount: 0,
        AclBytesInUse: 0,
        AclBytesFree: 0,
    };
    let info_ok = unsafe {
        windows_sys::Win32::Security::GetAclInformation(
            dacl,
            &mut info as *mut _ as *mut c_void,
            size_of::<windows_sys::Win32::Security::ACL_SIZE_INFORMATION>() as u32,
            windows_sys::Win32::Security::AclSizeInformation,
        )
    } != 0;
    let mut found = false;
    if info_ok {
        for index in 0..info.AceCount {
            let mut ace = null_mut();
            if unsafe { GetAce(dacl, index, &mut ace) } == 0 || ace.is_null() {
                break;
            }
            let entry = unsafe { &*(ace as *const BasicAce) };
            if entry.header.ace_type != ACCESS_ALLOWED_ACE_TYPE || entry.mask & mask != mask {
                continue;
            }
            let entry_sid = &entry.sid_start as *const u32 as *mut c_void;
            if unsafe { EqualSid(entry_sid, sid) } != 0 {
                found = true;
                break;
            }
        }
    }
    unsafe {
        LocalFree(descriptor as HLOCAL);
    }
    found
}

fn to_wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}
