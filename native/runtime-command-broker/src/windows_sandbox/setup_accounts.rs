// SPDX-License-Identifier: MPL-2.0

#![cfg(windows)]

//! HBS-owned local account and group provisioning for the elevated Windows sandbox.

use std::collections::BTreeSet;
use std::ffi::{c_void, OsStr};
use std::fmt;
use std::os::windows::ffi::OsStrExt;
use std::ptr::{null, null_mut};

use windows_sys::Win32::Foundation::{
    GetLastError, LocalFree, ERROR_ALIAS_EXISTS, ERROR_INSUFFICIENT_BUFFER, ERROR_MEMBER_IN_ALIAS,
    ERROR_MEMBER_NOT_IN_ALIAS, ERROR_NO_SUCH_MEMBER, HLOCAL,
};
use windows_sys::Win32::NetworkManagement::NetManagement::{
    NERR_GroupExists, NERR_GroupNotFound, NERR_Success, NERR_UserExists, NERR_UserNotFound,
    NetApiBufferFree, NetLocalGroupAdd, NetLocalGroupAddMembers, NetLocalGroupDelMembers,
    NetLocalGroupGetInfo, NetLocalGroupGetMembers, NetUserAdd, NetUserGetInfo,
    NetUserGetLocalGroups, NetUserSetInfo, NetWkstaGetInfo, LG_INCLUDE_INDIRECT, LOCALGROUP_INFO_1,
    LOCALGROUP_MEMBERS_INFO_0, LOCALGROUP_MEMBERS_INFO_3, LOCALGROUP_USERS_INFO_0,
    MAX_PREFERRED_LENGTH, UF_ACCOUNTDISABLE, UF_DONT_EXPIRE_PASSWD, UF_LOCKOUT, UF_NORMAL_ACCOUNT,
    UF_PASSWD_NOTREQD, UF_SCRIPT, USER_INFO_1, USER_INFO_1003, USER_INFO_1007, USER_INFO_1008,
    USER_INFO_4, USER_PRIV_USER, WKSTA_INFO_100,
};
use windows_sys::Win32::Security::Authorization::{ConvertSidToStringSidW, ConvertStringSidToSidW};
use windows_sys::Win32::Security::{
    CopySid, GetLengthSid, IsValidSid, LookupAccountNameW, SID_NAME_USE,
};

use super::super::{
    SetupError, SetupErrorCode, SetupResult, OFFLINE_ACCOUNT_NAME, ONLINE_ACCOUNT_NAME,
    SANDBOX_GROUP_NAME,
};

const REQUIRED_USER_FLAGS: u32 = UF_SCRIPT | UF_NORMAL_ACCOUNT | UF_DONT_EXPIRE_PASSWD;
const FORBIDDEN_USER_FLAGS: u32 = UF_ACCOUNTDISABLE | UF_PASSWD_NOTREQD | UF_LOCKOUT;
const OWNERSHIP_COMMENT_PREFIX: &str =
    "HBS Windows sandbox; namespace=com.hongbaoshu.windows-sandbox; installation=";
const INSTALLATION_ID_HEX_CHARS: usize = 32;
const BUILTIN_USERS_SID: &str = "S-1-5-32-545";
const ADMINISTRATORS_SID: &str = "S-1-5-32-544";
const DANGEROUS_LOCAL_GROUP_SIDS: &[&str] = &[
    ADMINISTRATORS_SID, // Administrators
    "S-1-5-32-547",     // Power Users
    "S-1-5-32-548",     // Account Operators
    "S-1-5-32-549",     // Server Operators
    "S-1-5-32-550",     // Print Operators
    "S-1-5-32-551",     // Backup Operators
    "S-1-5-32-555",     // Remote Desktop Users
    "S-1-5-32-556",     // Network Configuration Operators
    "S-1-5-32-569",     // Cryptographic Operators
    "S-1-5-32-573",     // Event Log Readers
    "S-1-5-32-578",     // Hyper-V Administrators
    "S-1-5-32-580",     // Remote Management Users
];

pub(crate) struct AccountEvidence {
    pub group_sid: String,
    pub offline_sid: String,
    pub online_sid: String,
}

#[derive(Debug)]
struct UserSnapshot {
    sid: Vec<u8>,
    sid_string: String,
    comment: String,
    flags: u32,
    privilege: u32,
}

#[derive(Debug)]
struct GroupSnapshot {
    sid_string: String,
    comment: String,
}

pub(crate) fn verify_owned_objects_or_absent(installation_id: &str) -> SetupResult<()> {
    let group_comment = ownership_comment(installation_id, "group");
    let offline_comment = ownership_comment(installation_id, "offline");
    let online_comment = ownership_comment(installation_id, "online");
    if let Some(group) = query_group(SANDBOX_GROUP_NAME)? {
        if group.comment != group_comment {
            return Err(unowned_collision("group", SANDBOX_GROUP_NAME));
        }
    }
    if let Some(user) = query_user(OFFLINE_ACCOUNT_NAME)? {
        if user.comment != offline_comment {
            return Err(unowned_collision("account", OFFLINE_ACCOUNT_NAME));
        }
    }
    if let Some(user) = query_user(ONLINE_ACCOUNT_NAME)? {
        if user.comment != online_comment {
            return Err(unowned_collision("account", ONLINE_ACCOUNT_NAME));
        }
    }
    Ok(())
}

/// Returns the installation identity carried by a complete, already-provisioned
/// HBS principal set. This is the only marker-less adoption path used when a
/// second Windows user initializes their private setup state.
///
/// All three reserved objects must exist, carry exact role-scoped comments for
/// one lowercase 128-bit installation id, and pass the same account, SID and
/// membership validation used by ordinary readiness. A partial or unsafe set is
/// deliberately classified as a foreign collision rather than repaired.
pub(crate) fn inspect_adoptable_installation_id() -> SetupResult<Option<String>> {
    let group = query_group(SANDBOX_GROUP_NAME)?;
    let offline = query_user(OFFLINE_ACCOUNT_NAME)?;
    let online = query_user(ONLINE_ACCOUNT_NAME)?;
    if !reserved_set_is_complete_for_adoption(group.is_some(), offline.is_some(), online.is_some())?
    {
        return Ok(None);
    }
    let (Some(group), Some(offline), Some(online)) = (group, offline, online) else {
        return Err(adoption_collision(
            "the reserved group and both reserved accounts are not all present",
        ));
    };

    let installation_id =
        installation_id_from_ownership_comments(&group.comment, &offline.comment, &online.comment)?;
    validate_owned_account_snapshots(&installation_id, group, offline, online)
        .map_err(|error| adoption_collision(error.message))?;
    Ok(Some(installation_id))
}

fn reserved_set_is_complete_for_adoption(
    group_present: bool,
    offline_present: bool,
    online_present: bool,
) -> SetupResult<bool> {
    match (group_present, offline_present, online_present) {
        (false, false, false) => Ok(false),
        (true, true, true) => Ok(true),
        _ => Err(adoption_collision(
            "the reserved group and both reserved accounts are not all present",
        )),
    }
}

pub(crate) fn provision_accounts(
    installation_id: &str,
    offline_password: &str,
    online_password: &str,
) -> SetupResult<AccountEvidence> {
    verify_owned_objects_or_absent(installation_id)?;
    ensure_owned_group(installation_id)?;
    ensure_owned_user(
        OFFLINE_ACCOUNT_NAME,
        offline_password,
        &ownership_comment(installation_id, "offline"),
    )?;
    ensure_owned_user(
        ONLINE_ACCOUNT_NAME,
        online_password,
        &ownership_comment(installation_id, "online"),
    )?;

    let group = query_group(SANDBOX_GROUP_NAME)?.ok_or_else(|| {
        SetupError::new(
            SetupErrorCode::AccountProvisionFailed,
            "HBS sandbox group disappeared after creation",
        )
    })?;
    let offline = query_user(OFFLINE_ACCOUNT_NAME)?.ok_or_else(|| {
        SetupError::new(
            SetupErrorCode::AccountProvisionFailed,
            "HBS offline sandbox account disappeared after creation",
        )
    })?;
    let online = query_user(ONLINE_ACCOUNT_NAME)?.ok_or_else(|| {
        SetupError::new(
            SetupErrorCode::AccountProvisionFailed,
            "HBS online sandbox account disappeared after creation",
        )
    })?;

    ensure_group_members_exact(SANDBOX_GROUP_NAME, &[&offline.sid, &online.sid])?;
    remove_unsafe_local_group_memberships(OFFLINE_ACCOUNT_NAME, &group.sid_string)?;
    remove_unsafe_local_group_memberships(ONLINE_ACCOUNT_NAME, &group.sid_string)?;
    remove_group_from_dangerous_groups(SANDBOX_GROUP_NAME)?;

    inspect_owned_accounts(installation_id)
}

/// Rotates passwords only for the two accounts already proven to belong to this
/// installation. Missing accounts are never recreated by credential recovery,
/// and an ownership-label mismatch is rejected before `NetUserSetInfo`.
pub(crate) fn rotate_owned_account_passwords(
    installation_id: &str,
    offline_password: &str,
    online_password: &str,
) -> SetupResult<AccountEvidence> {
    inspect_owned_accounts(installation_id)?;
    set_existing_owned_user_password(
        OFFLINE_ACCOUNT_NAME,
        offline_password,
        &ownership_comment(installation_id, "offline"),
    )?;
    set_existing_owned_user_password(
        ONLINE_ACCOUNT_NAME,
        online_password,
        &ownership_comment(installation_id, "online"),
    )?;
    inspect_owned_accounts(installation_id)
}

pub(crate) fn inspect_owned_accounts(installation_id: &str) -> SetupResult<AccountEvidence> {
    let group = required_group(SANDBOX_GROUP_NAME)?;
    let offline = required_user(OFFLINE_ACCOUNT_NAME)?;
    let online = required_user(ONLINE_ACCOUNT_NAME)?;
    validate_owned_account_snapshots(installation_id, group, offline, online)
}

fn validate_owned_account_snapshots(
    installation_id: &str,
    group: GroupSnapshot,
    offline: UserSnapshot,
    online: UserSnapshot,
) -> SetupResult<AccountEvidence> {
    if group.comment != ownership_comment(installation_id, "group")
        || offline.comment != ownership_comment(installation_id, "offline")
        || online.comment != ownership_comment(installation_id, "online")
    {
        return Err(SetupError::new(
            SetupErrorCode::AccountValidationFailed,
            "HBS sandbox account/group ownership comments do not match the installation marker",
        ));
    }
    if group.sid_string.eq_ignore_ascii_case(&offline.sid_string)
        || group.sid_string.eq_ignore_ascii_case(&online.sid_string)
        || offline.sid_string.eq_ignore_ascii_case(&online.sid_string)
    {
        return Err(SetupError::new(
            SetupErrorCode::AccountValidationFailed,
            "HBS sandbox group and accounts do not have distinct SIDs",
        ));
    }
    verify_user_security(OFFLINE_ACCOUNT_NAME, &offline, &group.sid_string)?;
    verify_user_security(ONLINE_ACCOUNT_NAME, &online, &group.sid_string)?;
    verify_group_members_exact(
        SANDBOX_GROUP_NAME,
        &[&offline.sid_string, &online.sid_string],
    )?;

    Ok(AccountEvidence {
        group_sid: group.sid_string,
        offline_sid: offline.sid_string,
        online_sid: online.sid_string,
    })
}

fn ensure_owned_group(installation_id: &str) -> SetupResult<()> {
    let expected_comment = ownership_comment(installation_id, "group");
    if let Some(group) = query_group(SANDBOX_GROUP_NAME)? {
        if group.comment != expected_comment {
            return Err(unowned_collision("group", SANDBOX_GROUP_NAME));
        }
        return Ok(());
    }
    let name = wide(SANDBOX_GROUP_NAME);
    let comment = wide(&expected_comment);
    let info = LOCALGROUP_INFO_1 {
        lgrpi1_name: name.as_ptr() as *mut u16,
        lgrpi1_comment: comment.as_ptr() as *mut u16,
    };
    let mut parameter_error = 0;
    let status = unsafe {
        NetLocalGroupAdd(
            null(),
            1,
            &info as *const _ as *const u8,
            &mut parameter_error,
        )
    };
    if status != NERR_Success {
        // A racing setup process cannot happen under our mutex.  Treat any collision as unowned.
        if status == NERR_GroupExists || status == ERROR_ALIAS_EXISTS {
            return Err(unowned_collision("group", SANDBOX_GROUP_NAME));
        }
        return Err(net_error(
            SetupErrorCode::AccountProvisionFailed,
            format!("NetLocalGroupAdd({SANDBOX_GROUP_NAME})"),
            status,
        ));
    }
    let created = required_group(SANDBOX_GROUP_NAME)?;
    if created.comment != expected_comment {
        return Err(SetupError::new(
            SetupErrorCode::AccountValidationFailed,
            "created HBS sandbox group failed ownership read-back",
        ));
    }
    Ok(())
}

fn ensure_owned_user(name: &str, password: &str, expected_comment: &str) -> SetupResult<()> {
    if let Some(user) = query_user(name)? {
        if user.comment != expected_comment {
            return Err(unowned_collision("account", name));
        }
    } else {
        let name_w = wide(name);
        let password_w = wide(password);
        let comment_w = wide(expected_comment);
        let info = USER_INFO_1 {
            usri1_name: name_w.as_ptr() as *mut u16,
            usri1_password: password_w.as_ptr() as *mut u16,
            usri1_password_age: 0,
            usri1_priv: USER_PRIV_USER,
            usri1_home_dir: null_mut(),
            usri1_comment: comment_w.as_ptr() as *mut u16,
            usri1_flags: REQUIRED_USER_FLAGS,
            usri1_script_path: null_mut(),
        };
        let status = unsafe { NetUserAdd(null(), 1, &info as *const _ as *const u8, null_mut()) };
        if status != NERR_Success {
            if status == NERR_UserExists {
                return Err(unowned_collision("account", name));
            }
            return Err(net_error(
                SetupErrorCode::AccountProvisionFailed,
                format!("NetUserAdd({name})"),
                status,
            ));
        }
    }

    // Password and flags are updated only after the ownership comment has been verified.
    let name_w = wide(name);
    let password_w = wide(password);
    let password_info = USER_INFO_1003 {
        usri1003_password: password_w.as_ptr() as *mut u16,
    };
    set_user_info(name, &name_w, 1003, &password_info)?;
    let flags_info = USER_INFO_1008 {
        usri1008_flags: REQUIRED_USER_FLAGS,
    };
    set_user_info(name, &name_w, 1008, &flags_info)?;
    let comment_w = wide(expected_comment);
    let comment_info = USER_INFO_1007 {
        usri1007_comment: comment_w.as_ptr() as *mut u16,
    };
    set_user_info(name, &name_w, 1007, &comment_info)?;

    finalize_owned_user_security(
        name,
        expected_comment,
        ensure_users_group_membership,
        required_user,
    )
}

fn finalize_owned_user_security(
    name: &str,
    expected_comment: &str,
    ensure_regular_user_membership: impl FnOnce(&str) -> SetupResult<()>,
    read_user: impl FnOnce(&str) -> SetupResult<UserSnapshot>,
) -> SetupResult<()> {
    // Windows derives USER_INFO_4.usri4_priv from local group membership. A
    // newly created account can therefore read back as USER_PRIV_GUEST until
    // it joins the built-in Users group. Codex establishes that membership
    // before treating the principal as a regular local user; validate only
    // after the same ordering has completed.
    ensure_regular_user_membership(name)?;
    let user = read_user(name)?;
    if user.comment != expected_comment
        || user.privilege != USER_PRIV_USER
        || user.flags & REQUIRED_USER_FLAGS != REQUIRED_USER_FLAGS
        || user.flags & FORBIDDEN_USER_FLAGS != 0
    {
        return Err(SetupError::new(
            SetupErrorCode::AccountValidationFailed,
            format!("sandbox account {name} failed security read-back"),
        ));
    }
    Ok(())
}

fn set_existing_owned_user_password(
    name: &str,
    password: &str,
    expected_comment: &str,
) -> SetupResult<()> {
    let user = required_user(name)?;
    if user.comment != expected_comment {
        return Err(unowned_collision("account", name));
    }
    let name_w = wide(name);
    let password_w = wide(password);
    let password_info = USER_INFO_1003 {
        usri1003_password: password_w.as_ptr() as *mut u16,
    };
    set_user_info(name, &name_w, 1003, &password_info)
}

fn set_user_info<T>(name: &str, name_w: &[u16], level: u32, info: &T) -> SetupResult<()> {
    let status = unsafe {
        NetUserSetInfo(
            null(),
            name_w.as_ptr(),
            level,
            info as *const _ as *const u8,
            null_mut(),
        )
    };
    if status != NERR_Success {
        return Err(net_error(
            SetupErrorCode::AccountProvisionFailed,
            format!("NetUserSetInfo({name}, level={level})"),
            status,
        ));
    }
    Ok(())
}

fn query_user(name: &str) -> SetupResult<Option<UserSnapshot>> {
    let name_w = wide(name);
    let mut buffer = null_mut();
    let status = unsafe { NetUserGetInfo(null(), name_w.as_ptr(), 4, &mut buffer) };
    if status == NERR_UserNotFound {
        return Ok(None);
    }
    if status != NERR_Success {
        return Err(net_error(
            SetupErrorCode::AccountValidationFailed,
            format!("NetUserGetInfo({name})"),
            status,
        ));
    }
    if buffer.is_null() {
        return Err(SetupError::new(
            SetupErrorCode::AccountValidationFailed,
            format!("NetUserGetInfo({name}) returned a null buffer"),
        ));
    }
    let info = unsafe { &*(buffer as *const USER_INFO_4) };
    let result = (|| {
        let sid = copy_sid(info.usri4_user_sid)?;
        Ok(UserSnapshot {
            sid_string: sid_to_string(&sid)?,
            sid,
            comment: unsafe { string_from_wide_ptr(info.usri4_comment) },
            flags: info.usri4_flags,
            privilege: info.usri4_priv,
        })
    })();
    unsafe {
        NetApiBufferFree(buffer as *const c_void);
    }
    result.map(Some)
}

fn query_group(name: &str) -> SetupResult<Option<GroupSnapshot>> {
    let name_w = wide(name);
    let mut buffer = null_mut();
    let status = unsafe { NetLocalGroupGetInfo(null(), name_w.as_ptr(), 1, &mut buffer) };
    if status == NERR_GroupNotFound {
        return Ok(None);
    }
    if status != NERR_Success {
        return Err(net_error(
            SetupErrorCode::AccountValidationFailed,
            format!("NetLocalGroupGetInfo({name})"),
            status,
        ));
    }
    if buffer.is_null() {
        return Err(SetupError::new(
            SetupErrorCode::AccountValidationFailed,
            format!("NetLocalGroupGetInfo({name}) returned a null buffer"),
        ));
    }
    let info = unsafe { &*(buffer as *const LOCALGROUP_INFO_1) };
    let result = (|| {
        let sid = resolve_local_principal_sid(name)?;
        Ok(GroupSnapshot {
            sid_string: sid_to_string(&sid)?,
            comment: unsafe { string_from_wide_ptr(info.lgrpi1_comment) },
        })
    })();
    unsafe {
        NetApiBufferFree(buffer as *const c_void);
    }
    result.map(Some)
}

fn required_user(name: &str) -> SetupResult<UserSnapshot> {
    query_user(name)?.ok_or_else(|| {
        SetupError::new(
            SetupErrorCode::AccountValidationFailed,
            format!("required sandbox account {name} is missing"),
        )
    })
}

fn required_group(name: &str) -> SetupResult<GroupSnapshot> {
    query_group(name)?.ok_or_else(|| {
        SetupError::new(
            SetupErrorCode::AccountValidationFailed,
            format!("required sandbox group {name} is missing"),
        )
    })
}

fn ensure_users_group_membership(username: &str) -> SetupResult<()> {
    let users_group = account_name_for_sid(BUILTIN_USERS_SID)?;
    add_named_group_member(&users_group, username)
}

fn add_named_group_member(group: &str, member: &str) -> SetupResult<()> {
    let group_w = wide(group);
    let member_w = wide(member);
    let info = LOCALGROUP_MEMBERS_INFO_3 {
        lgrmi3_domainandname: member_w.as_ptr() as *mut u16,
    };
    let status = unsafe {
        NetLocalGroupAddMembers(
            null(),
            group_w.as_ptr(),
            3,
            &info as *const _ as *const u8,
            1,
        )
    };
    if status != NERR_Success && status != ERROR_MEMBER_IN_ALIAS {
        return Err(net_error(
            SetupErrorCode::AccountProvisionFailed,
            format!("NetLocalGroupAddMembers({group}, {member})"),
            status,
        ));
    }
    Ok(())
}

fn remove_named_group_member(group: &str, member: &str) -> SetupResult<()> {
    let group_w = wide(group);
    let member_w = wide(member);
    let info = LOCALGROUP_MEMBERS_INFO_3 {
        lgrmi3_domainandname: member_w.as_ptr() as *mut u16,
    };
    let status = unsafe {
        NetLocalGroupDelMembers(
            null(),
            group_w.as_ptr(),
            3,
            &info as *const _ as *const u8,
            1,
        )
    };
    if status != NERR_Success
        && status != ERROR_MEMBER_NOT_IN_ALIAS
        && status != ERROR_NO_SUCH_MEMBER
    {
        return Err(net_error(
            SetupErrorCode::AccountProvisionFailed,
            format!("NetLocalGroupDelMembers({group}, {member})"),
            status,
        ));
    }
    Ok(())
}

fn remove_unsafe_local_group_memberships(
    username: &str,
    sandbox_group_sid: &str,
) -> SetupResult<()> {
    let direct_groups = user_local_group_names(username, false)?;
    for group_name in direct_groups {
        let sid = resolve_enumerated_local_group_sid(&group_name)?;
        let sid_string = sid_to_string(&sid)?;
        if !sid_string.eq_ignore_ascii_case(BUILTIN_USERS_SID)
            && !sid_string.eq_ignore_ascii_case(sandbox_group_sid)
        {
            remove_named_group_member(&group_name, username)?;
        }
    }
    for dangerous_sid in DANGEROUS_LOCAL_GROUP_SIDS {
        if let Ok(group_name) = account_name_for_sid(dangerous_sid) {
            remove_named_group_member(&group_name, username)?;
        }
    }
    Ok(())
}

fn remove_group_from_dangerous_groups(group_name: &str) -> SetupResult<()> {
    for dangerous_sid in DANGEROUS_LOCAL_GROUP_SIDS {
        if let Ok(parent_group) = account_name_for_sid(dangerous_sid) {
            remove_named_group_member(&parent_group, group_name)?;
        }
    }
    Ok(())
}

fn verify_user_security(
    name: &str,
    user: &UserSnapshot,
    sandbox_group_sid: &str,
) -> SetupResult<()> {
    if user.privilege != USER_PRIV_USER
        || user.flags & REQUIRED_USER_FLAGS != REQUIRED_USER_FLAGS
        || user.flags & FORBIDDEN_USER_FLAGS != 0
    {
        return Err(SetupError::new(
            SetupErrorCode::AccountValidationFailed,
            format!("sandbox account {name} has unsafe flags or privilege"),
        ));
    }
    let mut expected = BTreeSet::new();
    expected.insert(BUILTIN_USERS_SID.to_string());
    expected.insert(sandbox_group_sid.to_string());
    let actual = user_local_group_sids(name, true)?;
    if !actual.is_subset(&expected)
        || !actual.contains(BUILTIN_USERS_SID)
        || !actual.contains(sandbox_group_sid)
    {
        return Err(SetupError::new(
            SetupErrorCode::AccountValidationFailed,
            format!(
                "sandbox account {name} has unexpected direct or indirect local group memberships: {actual:?}"
            ),
        ));
    }
    Ok(())
}

fn user_local_group_names(username: &str, include_indirect: bool) -> SetupResult<Vec<String>> {
    let username_w = wide(username);
    let mut buffer = null_mut();
    let mut entries_read = 0;
    let mut total_entries = 0;
    let status = unsafe {
        NetUserGetLocalGroups(
            null(),
            username_w.as_ptr(),
            0,
            if include_indirect {
                LG_INCLUDE_INDIRECT
            } else {
                0
            },
            &mut buffer,
            MAX_PREFERRED_LENGTH,
            &mut entries_read,
            &mut total_entries,
        )
    };
    if status != NERR_Success {
        return Err(net_error(
            SetupErrorCode::AccountValidationFailed,
            format!("NetUserGetLocalGroups({username})"),
            status,
        ));
    }
    let mut names = Vec::with_capacity(entries_read as usize);
    if !buffer.is_null() {
        let entries = unsafe {
            std::slice::from_raw_parts(
                buffer as *const LOCALGROUP_USERS_INFO_0,
                entries_read as usize,
            )
        };
        for entry in entries {
            names.push(unsafe { string_from_wide_ptr(entry.lgrui0_name) });
        }
        unsafe {
            NetApiBufferFree(buffer as *const c_void);
        }
    }
    Ok(names)
}

fn user_local_group_sids(username: &str, include_indirect: bool) -> SetupResult<BTreeSet<String>> {
    user_local_group_names(username, include_indirect)?
        .into_iter()
        .map(|name| resolve_enumerated_local_group_sid(&name).and_then(|sid| sid_to_string(&sid)))
        .collect()
}

fn resolve_enumerated_local_group_sid(name: &str) -> SetupResult<Vec<u8>> {
    // NetUserGetLocalGroups returns unqualified local-alias names. Prefixing
    // those names with the computer name breaks built-in aliases such as
    // BUILTIN\Users; let Windows resolve the enumerated alias as returned.
    resolve_account_sid(name)
}

fn ensure_group_members_exact(group_name: &str, desired: &[&Vec<u8>]) -> SetupResult<()> {
    let desired_strings = desired
        .iter()
        .map(|sid| sid_to_string(sid))
        .collect::<SetupResult<BTreeSet<_>>>()?;
    let existing = group_member_sids(group_name)?;
    let group_w = wide(group_name);
    for sid_string in existing.difference(&desired_strings) {
        let sid = sid_from_string(sid_string)?;
        let info = LOCALGROUP_MEMBERS_INFO_0 {
            lgrmi0_sid: sid.as_ptr() as *mut c_void,
        };
        let status = unsafe {
            NetLocalGroupDelMembers(
                null(),
                group_w.as_ptr(),
                0,
                &info as *const _ as *const u8,
                1,
            )
        };
        if status != NERR_Success
            && status != ERROR_MEMBER_NOT_IN_ALIAS
            && status != ERROR_NO_SUCH_MEMBER
        {
            return Err(net_error(
                SetupErrorCode::AccountProvisionFailed,
                format!("remove unexpected member from {group_name}"),
                status,
            ));
        }
    }
    for sid_string in desired_strings.difference(&existing) {
        let sid = sid_from_string(sid_string)?;
        let info = LOCALGROUP_MEMBERS_INFO_0 {
            lgrmi0_sid: sid.as_ptr() as *mut c_void,
        };
        let status = unsafe {
            NetLocalGroupAddMembers(
                null(),
                group_w.as_ptr(),
                0,
                &info as *const _ as *const u8,
                1,
            )
        };
        if status != NERR_Success && status != ERROR_MEMBER_IN_ALIAS {
            return Err(net_error(
                SetupErrorCode::AccountProvisionFailed,
                format!("add expected member to {group_name}"),
                status,
            ));
        }
    }
    verify_group_members_exact(
        group_name,
        &desired_strings
            .iter()
            .map(String::as_str)
            .collect::<Vec<_>>(),
    )
}

fn verify_group_members_exact(group_name: &str, desired: &[&str]) -> SetupResult<()> {
    let actual = group_member_sids(group_name)?;
    let desired = desired
        .iter()
        .map(|sid| sid.to_ascii_uppercase())
        .collect::<BTreeSet<_>>();
    if actual != desired {
        return Err(SetupError::new(
            SetupErrorCode::AccountValidationFailed,
            format!("sandbox group {group_name} membership mismatch: {actual:?}"),
        ));
    }
    Ok(())
}

fn group_member_sids(group_name: &str) -> SetupResult<BTreeSet<String>> {
    let group_w = wide(group_name);
    let mut resume = 0usize;
    let mut result = BTreeSet::new();
    loop {
        let mut buffer = null_mut();
        let mut entries_read = 0;
        let mut total_entries = 0;
        let status = unsafe {
            NetLocalGroupGetMembers(
                null(),
                group_w.as_ptr(),
                0,
                &mut buffer,
                MAX_PREFERRED_LENGTH,
                &mut entries_read,
                &mut total_entries,
                &mut resume,
            )
        };
        if status != NERR_Success && status != 234 {
            return Err(net_error(
                SetupErrorCode::AccountValidationFailed,
                format!("NetLocalGroupGetMembers({group_name})"),
                status,
            ));
        }
        if !buffer.is_null() {
            let entries = unsafe {
                std::slice::from_raw_parts(
                    buffer as *const LOCALGROUP_MEMBERS_INFO_0,
                    entries_read as usize,
                )
            };
            for entry in entries {
                let sid = copy_sid(entry.lgrmi0_sid)?;
                result.insert(sid_to_string(&sid)?);
            }
            unsafe {
                NetApiBufferFree(buffer as *const c_void);
            }
        }
        if status == NERR_Success {
            break;
        }
    }
    Ok(result)
}

pub(crate) fn resolve_account_sid(name: &str) -> SetupResult<Vec<u8>> {
    let name_w = wide(name);
    let mut sid_length = 0;
    let mut domain_length = 0;
    let mut use_type: SID_NAME_USE = 0;
    unsafe {
        LookupAccountNameW(
            null(),
            name_w.as_ptr(),
            null_mut(),
            &mut sid_length,
            null_mut(),
            &mut domain_length,
            &mut use_type,
        );
    }
    if unsafe { GetLastError() } != ERROR_INSUFFICIENT_BUFFER || sid_length == 0 {
        return Err(last_error(
            SetupErrorCode::AccountValidationFailed,
            format!("LookupAccountNameW preflight for {name}"),
        ));
    }
    let mut sid = vec![0u8; sid_length as usize];
    let mut domain = vec![0u16; domain_length as usize];
    if unsafe {
        LookupAccountNameW(
            null(),
            name_w.as_ptr(),
            sid.as_mut_ptr() as *mut c_void,
            &mut sid_length,
            domain.as_mut_ptr(),
            &mut domain_length,
            &mut use_type,
        )
    } == 0
    {
        return Err(last_error(
            SetupErrorCode::AccountValidationFailed,
            format!("LookupAccountNameW for {name}"),
        ));
    }
    sid.truncate(sid_length as usize);
    validate_sid(&sid)?;
    Ok(sid)
}

fn resolve_local_principal_sid(name: &str) -> SetupResult<Vec<u8>> {
    resolve_account_sid(&format!(r"{}\{name}", local_computer_name()?))
}

fn local_computer_name() -> SetupResult<String> {
    let mut buffer = null_mut();
    let status = unsafe { NetWkstaGetInfo(null(), 100, &mut buffer) };
    if status != NERR_Success || buffer.is_null() {
        if !buffer.is_null() {
            unsafe {
                NetApiBufferFree(buffer as *const c_void);
            }
        }
        return Err(net_error(
            SetupErrorCode::AccountProvisionFailed,
            "NetWkstaGetInfo(level 100)",
            status,
        ));
    }

    let info = unsafe { &*(buffer as *const WKSTA_INFO_100) };
    let computer_name = unsafe { string_from_wide_ptr(info.wki100_computername) };
    unsafe {
        NetApiBufferFree(buffer as *const c_void);
    }
    if computer_name.is_empty() {
        return Err(SetupError::new(
            SetupErrorCode::AccountProvisionFailed,
            "NetWkstaGetInfo returned an empty local computer name",
        ));
    }
    Ok(computer_name)
}

pub(crate) fn sid_from_string(value: &str) -> SetupResult<Vec<u8>> {
    let value_w = wide(value);
    let mut sid = null_mut();
    if unsafe { ConvertStringSidToSidW(value_w.as_ptr(), &mut sid) } == 0 {
        return Err(last_error(
            SetupErrorCode::InvalidRequest,
            format!("ConvertStringSidToSidW({value})"),
        ));
    }
    let result = copy_sid(sid);
    unsafe {
        LocalFree(sid as HLOCAL);
    }
    result
}

pub(crate) fn sid_to_string(sid: &[u8]) -> SetupResult<String> {
    validate_sid(sid)?;
    let mut value = null_mut();
    if unsafe { ConvertSidToStringSidW(sid.as_ptr() as *mut c_void, &mut value) } == 0 {
        return Err(last_error(
            SetupErrorCode::AccountValidationFailed,
            "ConvertSidToStringSidW",
        ));
    }
    let result = unsafe { string_from_wide_ptr(value) }.to_ascii_uppercase();
    unsafe {
        LocalFree(value as HLOCAL);
    }
    Ok(result)
}

fn account_name_for_sid(value: &str) -> SetupResult<String> {
    let sid = sid_from_string(value)?;
    let mut name_length = 0;
    let mut domain_length = 0;
    let mut use_type: SID_NAME_USE = 0;
    unsafe {
        windows_sys::Win32::Security::LookupAccountSidW(
            null(),
            sid.as_ptr() as *mut c_void,
            null_mut(),
            &mut name_length,
            null_mut(),
            &mut domain_length,
            &mut use_type,
        );
    }
    if unsafe { GetLastError() } != ERROR_INSUFFICIENT_BUFFER || name_length == 0 {
        return Err(last_error(
            SetupErrorCode::AccountValidationFailed,
            format!("LookupAccountSidW preflight for {value}"),
        ));
    }
    let mut name = vec![0u16; name_length as usize];
    let mut domain = vec![0u16; domain_length as usize];
    if unsafe {
        windows_sys::Win32::Security::LookupAccountSidW(
            null(),
            sid.as_ptr() as *mut c_void,
            name.as_mut_ptr(),
            &mut name_length,
            domain.as_mut_ptr(),
            &mut domain_length,
            &mut use_type,
        )
    } == 0
    {
        return Err(last_error(
            SetupErrorCode::AccountValidationFailed,
            format!("LookupAccountSidW for {value}"),
        ));
    }
    Ok(String::from_utf16_lossy(&name)
        .trim_end_matches('\0')
        .to_string())
}

fn copy_sid(sid: *mut c_void) -> SetupResult<Vec<u8>> {
    if sid.is_null() || unsafe { IsValidSid(sid) } == 0 {
        return Err(SetupError::new(
            SetupErrorCode::AccountValidationFailed,
            "Windows returned an invalid account SID",
        ));
    }
    let length = unsafe { GetLengthSid(sid) };
    if length == 0 || length > 256 {
        return Err(SetupError::new(
            SetupErrorCode::AccountValidationFailed,
            "Windows returned an invalid account SID length",
        ));
    }
    let mut bytes = vec![0u8; length as usize];
    if unsafe { CopySid(length, bytes.as_mut_ptr() as *mut c_void, sid) } == 0 {
        return Err(last_error(
            SetupErrorCode::AccountValidationFailed,
            "CopySid",
        ));
    }
    Ok(bytes)
}

pub(crate) fn validate_sid(sid: &[u8]) -> SetupResult<()> {
    if sid.is_empty()
        || unsafe { IsValidSid(sid.as_ptr() as *mut c_void) } == 0
        || unsafe { GetLengthSid(sid.as_ptr() as *mut c_void) } as usize != sid.len()
    {
        return Err(SetupError::new(
            SetupErrorCode::InvalidRequest,
            "invalid Windows SID",
        ));
    }
    Ok(())
}

fn ownership_comment(installation_id: &str, role: &str) -> String {
    format!("{OWNERSHIP_COMMENT_PREFIX}{installation_id}; role={role}")
}

fn parse_ownership_comment<'a>(comment: &'a str, expected_role: &str) -> Option<&'a str> {
    let role_suffix = format!("; role={expected_role}");
    let installation_id = comment
        .strip_prefix(OWNERSHIP_COMMENT_PREFIX)?
        .strip_suffix(&role_suffix)?;
    (installation_id.len() == INSTALLATION_ID_HEX_CHARS
        && installation_id
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)))
    .then_some(installation_id)
}

fn installation_id_from_ownership_comments(
    group_comment: &str,
    offline_comment: &str,
    online_comment: &str,
) -> SetupResult<String> {
    let group_id = parse_ownership_comment(group_comment, "group")
        .ok_or_else(|| adoption_collision("the reserved group ownership comment is invalid"))?;
    let offline_id = parse_ownership_comment(offline_comment, "offline")
        .ok_or_else(|| adoption_collision("the offline account ownership comment is invalid"))?;
    let online_id = parse_ownership_comment(online_comment, "online")
        .ok_or_else(|| adoption_collision("the online account ownership comment is invalid"))?;
    if group_id != offline_id || group_id != online_id {
        return Err(adoption_collision(
            "the reserved objects do not carry one installation identity",
        ));
    }
    Ok(group_id.to_string())
}

fn unowned_collision(kind: &str, name: &str) -> SetupError {
    SetupError::new(
        SetupErrorCode::UnownedObjectCollision,
        format!(
            "reserved HBS sandbox {kind} {name} exists without this installation's ownership label; it was not modified"
        ),
    )
}

fn adoption_collision(detail: impl fmt::Display) -> SetupError {
    SetupError::new(
        SetupErrorCode::UnownedObjectCollision,
        format!(
            "reserved HBS sandbox objects cannot be adopted safely: {detail}; they were not modified"
        ),
    )
}

fn wide(value: &str) -> Vec<u16> {
    OsStr::new(value).encode_wide().chain(Some(0)).collect()
}

unsafe fn string_from_wide_ptr(pointer: *const u16) -> String {
    if pointer.is_null() {
        return String::new();
    }
    let mut length = 0usize;
    while length < 32 * 1024 && *pointer.add(length) != 0 {
        length += 1;
    }
    String::from_utf16_lossy(std::slice::from_raw_parts(pointer, length))
}

fn last_error(code: SetupErrorCode, operation: impl fmt::Display) -> SetupError {
    SetupError::new(
        code,
        format!("{operation} failed: {}", unsafe { GetLastError() }),
    )
}

fn net_error(code: SetupErrorCode, operation: impl fmt::Display, status: u32) -> SetupError {
    SetupError::new(code, format!("{operation} failed: NET_API_STATUS={status}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ownership_comments_are_installation_scoped() {
        let left = ownership_comment("00112233445566778899aabbccddeeff", "offline");
        let right = ownership_comment("ffeeddccbbaa99887766554433221100", "offline");
        assert_ne!(left, right);
        assert!(left.contains("com.hongbaoshu.windows-sandbox"));
    }

    #[test]
    fn adoption_comment_parser_requires_exact_role_and_lowercase_128_bit_id() {
        let installation_id = "00112233445566778899aabbccddeeff";
        let comment = ownership_comment(installation_id, "offline");
        assert_eq!(
            parse_ownership_comment(&comment, "offline"),
            Some(installation_id)
        );
        assert_eq!(parse_ownership_comment(&comment, "online"), None);
        assert_eq!(
            parse_ownership_comment(
                &ownership_comment("00112233445566778899AABBCCDDEEFF", "offline"),
                "offline"
            ),
            None
        );
        assert_eq!(
            parse_ownership_comment(
                &ownership_comment("00112233445566778899aabbccddee", "offline"),
                "offline"
            ),
            None
        );
        assert_eq!(
            parse_ownership_comment(&format!("{comment}; role=offline"), "offline"),
            None
        );
    }

    #[test]
    fn adoption_requires_all_roles_to_share_one_installation_id() {
        let first = "00112233445566778899aabbccddeeff";
        let second = "ffeeddccbbaa99887766554433221100";
        assert_eq!(
            installation_id_from_ownership_comments(
                &ownership_comment(first, "group"),
                &ownership_comment(first, "offline"),
                &ownership_comment(first, "online"),
            )
            .expect("matching ownership comments"),
            first
        );
        let mismatch = installation_id_from_ownership_comments(
            &ownership_comment(first, "group"),
            &ownership_comment(first, "offline"),
            &ownership_comment(second, "online"),
        )
        .expect_err("mixed installations must fail closed");
        assert_eq!(mismatch.code, SetupErrorCode::UnownedObjectCollision);
        let wrong_role = installation_id_from_ownership_comments(
            &ownership_comment(first, "group"),
            &ownership_comment(first, "online"),
            &ownership_comment(first, "offline"),
        )
        .expect_err("role-swapped comments must fail closed");
        assert_eq!(wrong_role.code, SetupErrorCode::UnownedObjectCollision);
    }

    #[test]
    fn adoption_rejects_every_partial_reserved_object_set() {
        assert!(!reserved_set_is_complete_for_adoption(false, false, false)
            .expect("an empty machine has nothing to adopt"));
        assert!(reserved_set_is_complete_for_adoption(true, true, true)
            .expect("the complete set may continue to deep validation"));
        for presence in [
            (true, false, false),
            (false, true, false),
            (false, false, true),
            (true, true, false),
            (true, false, true),
            (false, true, true),
        ] {
            let error = reserved_set_is_complete_for_adoption(presence.0, presence.1, presence.2)
                .expect_err("partial reserved set must fail closed");
            assert_eq!(error.code, SetupErrorCode::UnownedObjectCollision);
        }
    }

    #[test]
    fn dangerous_group_list_includes_administrators() {
        assert!(DANGEROUS_LOCAL_GROUP_SIDS.contains(&ADMINISTRATORS_SID));
        assert!(!DANGEROUS_LOCAL_GROUP_SIDS.contains(&BUILTIN_USERS_SID));
    }

    #[test]
    fn builtin_users_sid_name_round_trips_without_truncation() {
        let name = account_name_for_sid(BUILTIN_USERS_SID)
            .expect("built-in Users SID should resolve to its localized account name");
        let resolved_sid = resolve_enumerated_local_group_sid(&name)
            .expect("resolved built-in Users account name should remain complete");
        assert_eq!(
            sid_to_string(&resolved_sid).expect("resolved account SID should be valid"),
            BUILTIN_USERS_SID
        );
    }

    #[test]
    fn regular_users_membership_precedes_privilege_read_back() {
        use std::cell::Cell;

        let membership_established = Cell::new(false);
        let comment = ownership_comment("00112233445566778899aabbccddeeff", "offline");
        finalize_owned_user_security(
            OFFLINE_ACCOUNT_NAME,
            &comment,
            |_| {
                membership_established.set(true);
                Ok(())
            },
            |_| {
                assert!(
                    membership_established.get(),
                    "USER_INFO_4 privilege must not be read before built-in Users membership"
                );
                Ok(UserSnapshot {
                    sid: vec![1],
                    sid_string: "S-1-5-21-1-2-3-1001".to_string(),
                    comment: comment.clone(),
                    flags: REQUIRED_USER_FLAGS,
                    privilege: USER_PRIV_USER,
                })
            },
        )
        .expect("regular user security should validate after group membership");
    }
}
