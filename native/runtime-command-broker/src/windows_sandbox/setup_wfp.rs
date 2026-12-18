// SPDX-License-Identifier: MPL-2.0 AND Apache-2.0
// Modified by HBS. OpenAI Codex portions retain Apache-2.0, HBS changes use MPL-2.0.
// Upstream: codex-rs/windows-sandbox-rs/src/wfp.rs.
// HBS changed the filter identities, transaction handling and readback checks.
// See third_party/openai-codex/ for the revision, LICENSE and NOTICE.

#![cfg(windows)]

//! Best-effort Windows Filtering Platform hardening for the offline sandbox identity.
//!
//! The mandatory boundary remains the user-scoped Windows Firewall rules in
//! `setup_firewall.rs`. These persistent filters mirror the current Codex defense-in-depth
//! coverage for ICMP, DNS and SMB, but use an HBS-owned GUID namespace. Installation is
//! transactional and every object is structurally read back before commit.

use std::ffi::{c_void, OsStr};
use std::mem::{size_of, zeroed};
use std::os::windows::ffi::OsStrExt;
use std::ptr::{null, null_mut};

use windows_sys::core::GUID;
use windows_sys::Win32::Foundation::{
    LocalFree, FWP_E_ALREADY_EXISTS, FWP_E_FILTER_NOT_FOUND, FWP_E_NOT_FOUND, HANDLE, HLOCAL,
};
use windows_sys::Win32::NetworkManagement::WindowsFilteringPlatform::{
    FwpmEngineClose0, FwpmEngineOpen0, FwpmFilterAdd0, FwpmFilterDeleteByKey0, FwpmFilterGetByKey0,
    FwpmFreeMemory0, FwpmProviderAdd0, FwpmProviderGetByKey0, FwpmSubLayerAdd0,
    FwpmSubLayerGetByKey0, FwpmTransactionAbort0, FwpmTransactionBegin0, FwpmTransactionCommit0,
    FWPM_ACTION0, FWPM_ACTION0_0, FWPM_CONDITION_ALE_USER_ID, FWPM_CONDITION_IP_PROTOCOL,
    FWPM_CONDITION_IP_REMOTE_PORT, FWPM_DISPLAY_DATA0, FWPM_FILTER0, FWPM_FILTER0_0,
    FWPM_FILTER_CONDITION0, FWPM_FILTER_FLAG_PERSISTENT, FWPM_LAYER_ALE_AUTH_CONNECT_V4,
    FWPM_LAYER_ALE_AUTH_CONNECT_V6, FWPM_LAYER_ALE_RESOURCE_ASSIGNMENT_V4,
    FWPM_LAYER_ALE_RESOURCE_ASSIGNMENT_V6, FWPM_PROVIDER0, FWPM_PROVIDER_FLAG_PERSISTENT,
    FWPM_SESSION0, FWPM_SUBLAYER0, FWPM_SUBLAYER_FLAG_PERSISTENT, FWP_ACTION_BLOCK,
    FWP_ACTRL_MATCH_FILTER, FWP_BYTE_BLOB, FWP_CONDITION_VALUE0, FWP_CONDITION_VALUE0_0, FWP_EMPTY,
    FWP_MATCH_EQUAL, FWP_SECURITY_DESCRIPTOR_TYPE, FWP_UINT16, FWP_UINT8, FWP_VALUE0,
};
use windows_sys::Win32::Networking::WinSock::{IPPROTO_ICMP, IPPROTO_ICMPV6};
use windows_sys::Win32::Security::Authorization::{
    BuildSecurityDescriptorW, EXPLICIT_ACCESS_W, GRANT_ACCESS, TRUSTEE_IS_SID, TRUSTEE_IS_UNKNOWN,
    TRUSTEE_W,
};
use windows_sys::Win32::Security::{
    AclSizeInformation, EqualSid, GetAce, GetAclInformation, GetSecurityDescriptorDacl,
    IsValidSecurityDescriptor, ACL_SIZE_INFORMATION, PSECURITY_DESCRIPTOR,
};
use windows_sys::Win32::System::Rpc::RPC_C_AUTHN_DEFAULT;
use windows_sys::Win32::System::Threading::INFINITE;

use super::{sid_from_string, validate_sid};

const SESSION_NAME: &str = "HBS Windows Sandbox WFP";
const PROVIDER_NAME: &str = "HBS Windows Sandbox WFP";
const PROVIDER_DESCRIPTION: &str =
    "Persistent WFP provider for HBS Windows sandbox defense-in-depth filters";
const SUBLAYER_NAME: &str = "HBS Windows Sandbox WFP";
const SUBLAYER_DESCRIPTION: &str =
    "Persistent WFP sublayer for HBS Windows sandbox defense-in-depth filters";

// These identities are intentionally stable and HBS-owned. They must never reuse Codex GUIDs.
const PROVIDER_KEY: GUID = GUID::from_u128(0xe44b160a_1db9_4e0a_b764_1dc955f2c94b);
const SUBLAYER_KEY: GUID = GUID::from_u128(0x316edfa3_bc88_4db6_88f1_9f8eea5b2c3f);

#[derive(Clone, Copy)]
enum ConditionSpec {
    User,
    Protocol(u8),
    RemotePort(u16),
}

#[derive(Clone, Copy)]
struct FilterSpec {
    key: GUID,
    name: &'static str,
    description: &'static str,
    layer_key: GUID,
    conditions: &'static [ConditionSpec],
}

const FILTER_SPECS: &[FilterSpec] = &[
    FilterSpec {
        key: GUID::from_u128(0xd35c2a08_69a7_4137_84f3_4a9b54687b0b),
        name: "hbs_wfp_icmp_connect_v4",
        description: "Block HBS offline sandbox ICMP connect v4",
        layer_key: FWPM_LAYER_ALE_AUTH_CONNECT_V4,
        conditions: &[
            ConditionSpec::User,
            ConditionSpec::Protocol(IPPROTO_ICMP as u8),
        ],
    },
    FilterSpec {
        key: GUID::from_u128(0x20f5dc99_a1f2_4c96_8362_759e60a14723),
        name: "hbs_wfp_icmp_connect_v6",
        description: "Block HBS offline sandbox ICMP connect v6",
        layer_key: FWPM_LAYER_ALE_AUTH_CONNECT_V6,
        conditions: &[
            ConditionSpec::User,
            ConditionSpec::Protocol(IPPROTO_ICMPV6 as u8),
        ],
    },
    FilterSpec {
        key: GUID::from_u128(0x59d8aeb1_1cbb_4188_9148_79642885fdff),
        name: "hbs_wfp_icmp_assign_v4",
        description: "Block HBS offline sandbox ICMP resource assignment v4",
        layer_key: FWPM_LAYER_ALE_RESOURCE_ASSIGNMENT_V4,
        conditions: &[
            ConditionSpec::User,
            ConditionSpec::Protocol(IPPROTO_ICMP as u8),
        ],
    },
    FilterSpec {
        key: GUID::from_u128(0x71f38f52_c2c0_408b_a958_3ec1b5cac134),
        name: "hbs_wfp_icmp_assign_v6",
        description: "Block HBS offline sandbox ICMP resource assignment v6",
        layer_key: FWPM_LAYER_ALE_RESOURCE_ASSIGNMENT_V6,
        conditions: &[
            ConditionSpec::User,
            ConditionSpec::Protocol(IPPROTO_ICMPV6 as u8),
        ],
    },
    FilterSpec {
        key: GUID::from_u128(0x264b6dba_5acf_4e0e_8e76_5a3dc45ee32b),
        name: "hbs_wfp_dns_53_v4",
        description: "Block HBS offline sandbox DNS port 53 v4",
        layer_key: FWPM_LAYER_ALE_AUTH_CONNECT_V4,
        conditions: &[ConditionSpec::User, ConditionSpec::RemotePort(53)],
    },
    FilterSpec {
        key: GUID::from_u128(0xd3514b75_5843_4539_9a3e_28362afdaf4f),
        name: "hbs_wfp_dns_53_v6",
        description: "Block HBS offline sandbox DNS port 53 v6",
        layer_key: FWPM_LAYER_ALE_AUTH_CONNECT_V6,
        conditions: &[ConditionSpec::User, ConditionSpec::RemotePort(53)],
    },
    FilterSpec {
        key: GUID::from_u128(0x09cd069d_ac56_4fef_aff7_cee9ca7ba6ed),
        name: "hbs_wfp_dns_853_v4",
        description: "Block HBS offline sandbox DNS-over-TLS port 853 v4",
        layer_key: FWPM_LAYER_ALE_AUTH_CONNECT_V4,
        conditions: &[ConditionSpec::User, ConditionSpec::RemotePort(853)],
    },
    FilterSpec {
        key: GUID::from_u128(0xdb60dd88_5889_4360_8bf5_0625ed6d6cdb),
        name: "hbs_wfp_dns_853_v6",
        description: "Block HBS offline sandbox DNS-over-TLS port 853 v6",
        layer_key: FWPM_LAYER_ALE_AUTH_CONNECT_V6,
        conditions: &[ConditionSpec::User, ConditionSpec::RemotePort(853)],
    },
    FilterSpec {
        key: GUID::from_u128(0x3cb9fff8_4d90_47ec_90f7_0bf5e61097b3),
        name: "hbs_wfp_smb_445_v4",
        description: "Block HBS offline sandbox SMB port 445 v4",
        layer_key: FWPM_LAYER_ALE_AUTH_CONNECT_V4,
        conditions: &[ConditionSpec::User, ConditionSpec::RemotePort(445)],
    },
    FilterSpec {
        key: GUID::from_u128(0x59b8a8a4_781c_40bc_8e12_de097460afc1),
        name: "hbs_wfp_smb_445_v6",
        description: "Block HBS offline sandbox SMB port 445 v6",
        layer_key: FWPM_LAYER_ALE_AUTH_CONNECT_V6,
        conditions: &[ConditionSpec::User, ConditionSpec::RemotePort(445)],
    },
    FilterSpec {
        key: GUID::from_u128(0x6eb266c4_387d_40c8_b56b_afd97c38aa50),
        name: "hbs_wfp_smb_139_v4",
        description: "Block HBS offline sandbox SMB port 139 v4",
        layer_key: FWPM_LAYER_ALE_AUTH_CONNECT_V4,
        conditions: &[ConditionSpec::User, ConditionSpec::RemotePort(139)],
    },
    FilterSpec {
        key: GUID::from_u128(0x4c1a3c01_54a4_4970_88bd_f42c9ea28006),
        name: "hbs_wfp_smb_139_v6",
        description: "Block HBS offline sandbox SMB port 139 v6",
        layer_key: FWPM_LAYER_ALE_AUTH_CONNECT_V6,
        conditions: &[ConditionSpec::User, ConditionSpec::RemotePort(139)],
    },
];

pub(super) fn install_for_offline_sid(offline_sid: &str) -> Result<usize, String> {
    let user_condition = UserMatchCondition::for_sid(offline_sid)?;
    let engine = Engine::open()?;
    let mut transaction = engine.begin_transaction()?;

    ensure_provider(engine.handle)?;
    verify_provider(engine.handle)?;
    ensure_sublayer(engine.handle)?;
    verify_sublayer(engine.handle)?;

    for spec in FILTER_SPECS {
        verify_existing_filter_ownership_or_absent(engine.handle, spec)?;
        delete_filter_if_present(engine.handle, &spec.key)?;
        add_filter(engine.handle, spec, &user_condition)?;
        verify_filter(engine.handle, spec, &user_condition.sid)?;
    }

    transaction.commit()?;
    Ok(FILTER_SPECS.len())
}

struct Engine {
    handle: HANDLE,
}

impl Engine {
    fn open() -> Result<Self, String> {
        let session_name = wide(SESSION_NAME);
        let mut session: FWPM_SESSION0 = unsafe { zeroed() };
        session.displayData = FWPM_DISPLAY_DATA0 {
            name: session_name.as_ptr() as *mut _,
            description: null_mut(),
        };
        session.txnWaitTimeoutInMSec = INFINITE;

        let mut handle = null_mut();
        let result = unsafe {
            FwpmEngineOpen0(
                null(),
                RPC_C_AUTHN_DEFAULT as u32,
                null(),
                &session,
                &mut handle,
            )
        };
        ensure_success(result, "FwpmEngineOpen0")?;
        if handle.is_null() {
            return Err("FwpmEngineOpen0 returned a null engine handle".to_string());
        }
        Ok(Self { handle })
    }

    fn begin_transaction(&self) -> Result<Transaction<'_>, String> {
        ensure_success(
            unsafe { FwpmTransactionBegin0(self.handle, 0) },
            "FwpmTransactionBegin0",
        )?;
        Ok(Transaction {
            engine: self,
            committed: false,
        })
    }
}

impl Drop for Engine {
    fn drop(&mut self) {
        if !self.handle.is_null() {
            unsafe {
                FwpmEngineClose0(self.handle);
            }
        }
    }
}

struct Transaction<'a> {
    engine: &'a Engine,
    committed: bool,
}

impl Transaction<'_> {
    fn commit(&mut self) -> Result<(), String> {
        ensure_success(
            unsafe { FwpmTransactionCommit0(self.engine.handle) },
            "FwpmTransactionCommit0",
        )?;
        self.committed = true;
        Ok(())
    }
}

impl Drop for Transaction<'_> {
    fn drop(&mut self) {
        if !self.committed {
            unsafe {
                FwpmTransactionAbort0(self.engine.handle);
            }
        }
    }
}

struct UserMatchCondition {
    security_descriptor: PSECURITY_DESCRIPTOR,
    blob: FWP_BYTE_BLOB,
    sid: Vec<u8>,
}

impl UserMatchCondition {
    fn for_sid(offline_sid: &str) -> Result<Self, String> {
        let sid = sid_from_string(offline_sid).map_err(|error| error.message)?;
        validate_sid(&sid).map_err(|error| error.message)?;
        let access = EXPLICIT_ACCESS_W {
            grfAccessPermissions: FWP_ACTRL_MATCH_FILTER,
            grfAccessMode: GRANT_ACCESS,
            grfInheritance: 0,
            Trustee: TRUSTEE_W {
                pMultipleTrustee: null_mut(),
                MultipleTrusteeOperation: 0,
                TrusteeForm: TRUSTEE_IS_SID,
                TrusteeType: TRUSTEE_IS_UNKNOWN,
                ptstrName: sid.as_ptr() as *mut u16,
            },
        };
        let mut security_descriptor = null_mut();
        let mut security_descriptor_length = 0;
        let result = unsafe {
            BuildSecurityDescriptorW(
                null(),
                null(),
                1,
                &access,
                0,
                null(),
                null_mut(),
                &mut security_descriptor_length,
                &mut security_descriptor,
            )
        };
        ensure_success(result, "BuildSecurityDescriptorW(ALE_USER_ID)")?;
        if security_descriptor.is_null() || security_descriptor_length == 0 {
            return Err("BuildSecurityDescriptorW returned an empty descriptor".to_string());
        }
        Ok(Self {
            security_descriptor,
            blob: FWP_BYTE_BLOB {
                size: security_descriptor_length,
                data: security_descriptor as *mut u8,
            },
            sid,
        })
    }
}

impl Drop for UserMatchCondition {
    fn drop(&mut self) {
        if !self.security_descriptor.is_null() {
            unsafe {
                LocalFree(self.security_descriptor as HLOCAL);
            }
        }
    }
}

fn ensure_provider(engine: HANDLE) -> Result<(), String> {
    let name = wide(PROVIDER_NAME);
    let description = wide(PROVIDER_DESCRIPTION);
    let provider = FWPM_PROVIDER0 {
        providerKey: PROVIDER_KEY,
        displayData: FWPM_DISPLAY_DATA0 {
            name: name.as_ptr() as *mut _,
            description: description.as_ptr() as *mut _,
        },
        flags: FWPM_PROVIDER_FLAG_PERSISTENT,
        providerData: empty_blob(),
        serviceName: null_mut(),
    };
    ensure_success_or(
        unsafe { FwpmProviderAdd0(engine, &provider, null_mut()) },
        "FwpmProviderAdd0(HBS)",
        &[FWP_E_ALREADY_EXISTS as u32],
    )
}

fn verify_provider(engine: HANDLE) -> Result<(), String> {
    let mut pointer = null_mut();
    ensure_success(
        unsafe { FwpmProviderGetByKey0(engine, &PROVIDER_KEY, &mut pointer) },
        "FwpmProviderGetByKey0(HBS)",
    )?;
    if pointer.is_null() {
        return Err("FwpmProviderGetByKey0 returned null".to_string());
    }
    let result = (|| {
        let provider = unsafe { &*pointer };
        if !guid_equal(&provider.providerKey, &PROVIDER_KEY)
            || provider.flags & FWPM_PROVIDER_FLAG_PERSISTENT == 0
            || unsafe { wide_pointer_to_string(provider.displayData.name) } != PROVIDER_NAME
            || unsafe { wide_pointer_to_string(provider.displayData.description) }
                != PROVIDER_DESCRIPTION
        {
            return Err("HBS WFP provider ownership/read-back mismatch".to_string());
        }
        Ok(())
    })();
    unsafe {
        FwpmFreeMemory0(&mut pointer as *mut _ as *mut *mut c_void);
    }
    result
}

fn ensure_sublayer(engine: HANDLE) -> Result<(), String> {
    let name = wide(SUBLAYER_NAME);
    let description = wide(SUBLAYER_DESCRIPTION);
    let provider_key = PROVIDER_KEY;
    let sublayer = FWPM_SUBLAYER0 {
        subLayerKey: SUBLAYER_KEY,
        displayData: FWPM_DISPLAY_DATA0 {
            name: name.as_ptr() as *mut _,
            description: description.as_ptr() as *mut _,
        },
        flags: FWPM_SUBLAYER_FLAG_PERSISTENT,
        providerKey: &provider_key as *const _ as *mut _,
        providerData: empty_blob(),
        weight: 0x8000,
    };
    ensure_success_or(
        unsafe { FwpmSubLayerAdd0(engine, &sublayer, null_mut()) },
        "FwpmSubLayerAdd0(HBS)",
        &[FWP_E_ALREADY_EXISTS as u32],
    )
}

fn verify_sublayer(engine: HANDLE) -> Result<(), String> {
    let mut pointer = null_mut();
    ensure_success(
        unsafe { FwpmSubLayerGetByKey0(engine, &SUBLAYER_KEY, &mut pointer) },
        "FwpmSubLayerGetByKey0(HBS)",
    )?;
    if pointer.is_null() {
        return Err("FwpmSubLayerGetByKey0 returned null".to_string());
    }
    let result = (|| {
        let sublayer = unsafe { &*pointer };
        if !guid_equal(&sublayer.subLayerKey, &SUBLAYER_KEY)
            || sublayer.flags & FWPM_SUBLAYER_FLAG_PERSISTENT == 0
            || sublayer.providerKey.is_null()
            || !guid_equal(unsafe { &*sublayer.providerKey }, &PROVIDER_KEY)
            || sublayer.weight != 0x8000
            || unsafe { wide_pointer_to_string(sublayer.displayData.name) } != SUBLAYER_NAME
            || unsafe { wide_pointer_to_string(sublayer.displayData.description) }
                != SUBLAYER_DESCRIPTION
        {
            return Err("HBS WFP sublayer ownership/read-back mismatch".to_string());
        }
        Ok(())
    })();
    unsafe {
        FwpmFreeMemory0(&mut pointer as *mut _ as *mut *mut c_void);
    }
    result
}

fn verify_existing_filter_ownership_or_absent(
    engine: HANDLE,
    spec: &FilterSpec,
) -> Result<(), String> {
    let mut pointer = null_mut();
    let status = unsafe { FwpmFilterGetByKey0(engine, &spec.key, &mut pointer) };
    if status == FWP_E_FILTER_NOT_FOUND as u32 || status == FWP_E_NOT_FOUND as u32 {
        return Ok(());
    }
    ensure_success(status, &format!("FwpmFilterGetByKey0({})", spec.name))?;
    if pointer.is_null() {
        return Err(format!("WFP filter {} read-back returned null", spec.name));
    }
    let result = (|| {
        let filter = unsafe { &*pointer };
        if filter.providerKey.is_null()
            || !guid_equal(unsafe { &*filter.providerKey }, &PROVIDER_KEY)
            || !guid_equal(&filter.subLayerKey, &SUBLAYER_KEY)
            || !guid_equal(&filter.layerKey, &spec.layer_key)
            || unsafe { wide_pointer_to_string(filter.displayData.name) } != spec.name
            || unsafe { wide_pointer_to_string(filter.displayData.description) } != spec.description
        {
            return Err(format!(
                "refusing to replace WFP filter {} without HBS ownership evidence",
                spec.name
            ));
        }
        Ok(())
    })();
    unsafe {
        FwpmFreeMemory0(&mut pointer as *mut _ as *mut *mut c_void);
    }
    result
}

fn add_filter(
    engine: HANDLE,
    spec: &FilterSpec,
    user_condition: &UserMatchCondition,
) -> Result<(), String> {
    let name = wide(spec.name);
    let description = wide(spec.description);
    let mut conditions = build_conditions(spec.conditions, user_condition);
    let provider_key = PROVIDER_KEY;
    let filter = FWPM_FILTER0 {
        filterKey: spec.key,
        displayData: FWPM_DISPLAY_DATA0 {
            name: name.as_ptr() as *mut _,
            description: description.as_ptr() as *mut _,
        },
        flags: FWPM_FILTER_FLAG_PERSISTENT,
        providerKey: &provider_key as *const _ as *mut _,
        providerData: empty_blob(),
        layerKey: spec.layer_key,
        subLayerKey: SUBLAYER_KEY,
        weight: empty_value(),
        numFilterConditions: conditions.len() as u32,
        filterCondition: conditions.as_mut_ptr(),
        action: FWPM_ACTION0 {
            r#type: FWP_ACTION_BLOCK,
            Anonymous: FWPM_ACTION0_0 {
                filterType: GUID::from_u128(0),
            },
        },
        Anonymous: FWPM_FILTER0_0 { rawContext: 0 },
        reserved: null_mut(),
        filterId: 0,
        effectiveWeight: empty_value(),
    };
    let mut filter_id = 0;
    ensure_success(
        unsafe { FwpmFilterAdd0(engine, &filter, null_mut(), &mut filter_id) },
        &format!("FwpmFilterAdd0({})", spec.name),
    )
}

fn build_conditions(
    specs: &[ConditionSpec],
    user_condition: &UserMatchCondition,
) -> Vec<FWPM_FILTER_CONDITION0> {
    specs
        .iter()
        .map(|spec| match spec {
            ConditionSpec::User => FWPM_FILTER_CONDITION0 {
                fieldKey: FWPM_CONDITION_ALE_USER_ID,
                matchType: FWP_MATCH_EQUAL,
                conditionValue: FWP_CONDITION_VALUE0 {
                    r#type: FWP_SECURITY_DESCRIPTOR_TYPE,
                    Anonymous: FWP_CONDITION_VALUE0_0 {
                        sd: &user_condition.blob as *const _ as *mut _,
                    },
                },
            },
            ConditionSpec::Protocol(protocol) => FWPM_FILTER_CONDITION0 {
                fieldKey: FWPM_CONDITION_IP_PROTOCOL,
                matchType: FWP_MATCH_EQUAL,
                conditionValue: FWP_CONDITION_VALUE0 {
                    r#type: FWP_UINT8,
                    Anonymous: FWP_CONDITION_VALUE0_0 { uint8: *protocol },
                },
            },
            ConditionSpec::RemotePort(port) => FWPM_FILTER_CONDITION0 {
                fieldKey: FWPM_CONDITION_IP_REMOTE_PORT,
                matchType: FWP_MATCH_EQUAL,
                conditionValue: FWP_CONDITION_VALUE0 {
                    r#type: FWP_UINT16,
                    Anonymous: FWP_CONDITION_VALUE0_0 { uint16: *port },
                },
            },
        })
        .collect()
}

fn verify_filter(engine: HANDLE, spec: &FilterSpec, expected_sid: &[u8]) -> Result<(), String> {
    let mut pointer = null_mut();
    ensure_success(
        unsafe { FwpmFilterGetByKey0(engine, &spec.key, &mut pointer) },
        &format!("FwpmFilterGetByKey0({})", spec.name),
    )?;
    if pointer.is_null() {
        return Err(format!("WFP filter {} read-back returned null", spec.name));
    }
    let result = (|| {
        let filter = unsafe { &*pointer };
        if !guid_equal(&filter.filterKey, &spec.key)
            || filter.flags & FWPM_FILTER_FLAG_PERSISTENT == 0
            || filter.providerKey.is_null()
            || !guid_equal(unsafe { &*filter.providerKey }, &PROVIDER_KEY)
            || !guid_equal(&filter.layerKey, &spec.layer_key)
            || !guid_equal(&filter.subLayerKey, &SUBLAYER_KEY)
            || filter.action.r#type != FWP_ACTION_BLOCK
            || unsafe { wide_pointer_to_string(filter.displayData.name) } != spec.name
            || unsafe { wide_pointer_to_string(filter.displayData.description) } != spec.description
            || filter.numFilterConditions as usize != spec.conditions.len()
            || (filter.numFilterConditions != 0 && filter.filterCondition.is_null())
        {
            return Err(format!(
                "WFP filter {} failed structural read-back",
                spec.name
            ));
        }
        let conditions = unsafe {
            std::slice::from_raw_parts(filter.filterCondition, filter.numFilterConditions as usize)
        };
        for expected in spec.conditions {
            let actual = conditions
                .iter()
                .find(|actual| condition_field_matches(actual, *expected))
                .ok_or_else(|| {
                    format!("WFP filter {} is missing an expected condition", spec.name)
                })?;
            verify_condition(actual, *expected, expected_sid, spec.name)?;
        }
        Ok(())
    })();
    unsafe {
        FwpmFreeMemory0(&mut pointer as *mut _ as *mut *mut c_void);
    }
    result
}

fn condition_field_matches(actual: &FWPM_FILTER_CONDITION0, expected: ConditionSpec) -> bool {
    match expected {
        ConditionSpec::User => guid_equal(&actual.fieldKey, &FWPM_CONDITION_ALE_USER_ID),
        ConditionSpec::Protocol(_) => guid_equal(&actual.fieldKey, &FWPM_CONDITION_IP_PROTOCOL),
        ConditionSpec::RemotePort(_) => {
            guid_equal(&actual.fieldKey, &FWPM_CONDITION_IP_REMOTE_PORT)
        }
    }
}

fn verify_condition(
    actual: &FWPM_FILTER_CONDITION0,
    expected: ConditionSpec,
    expected_sid: &[u8],
    filter_name: &str,
) -> Result<(), String> {
    if actual.matchType != FWP_MATCH_EQUAL {
        return Err(format!(
            "WFP filter {filter_name} condition match type changed"
        ));
    }
    let valid = match expected {
        ConditionSpec::User => {
            if !guid_equal(&actual.fieldKey, &FWPM_CONDITION_ALE_USER_ID)
                || actual.conditionValue.r#type != FWP_SECURITY_DESCRIPTOR_TYPE
            {
                false
            } else {
                let blob = unsafe { actual.conditionValue.Anonymous.sd };
                verify_user_security_descriptor(blob, expected_sid)?;
                true
            }
        }
        ConditionSpec::Protocol(protocol) => {
            guid_equal(&actual.fieldKey, &FWPM_CONDITION_IP_PROTOCOL)
                && actual.conditionValue.r#type == FWP_UINT8
                && unsafe { actual.conditionValue.Anonymous.uint8 } == protocol
        }
        ConditionSpec::RemotePort(port) => {
            guid_equal(&actual.fieldKey, &FWPM_CONDITION_IP_REMOTE_PORT)
                && actual.conditionValue.r#type == FWP_UINT16
                && unsafe { actual.conditionValue.Anonymous.uint16 } == port
        }
    };
    if !valid {
        return Err(format!(
            "WFP filter {filter_name} condition failed read-back"
        ));
    }
    Ok(())
}

fn verify_user_security_descriptor(
    blob: *mut FWP_BYTE_BLOB,
    expected_sid: &[u8],
) -> Result<(), String> {
    if blob.is_null() {
        return Err("WFP ALE_USER_ID condition has no security descriptor blob".to_string());
    }
    let blob = unsafe { &*blob };
    if blob.data.is_null()
        || blob.size == 0
        || blob.size > 64 * 1024
        || unsafe { IsValidSecurityDescriptor(blob.data as PSECURITY_DESCRIPTOR) } == 0
    {
        return Err("WFP ALE_USER_ID security descriptor is invalid".to_string());
    }
    let mut present = 0;
    let mut defaulted = 0;
    let mut dacl = null_mut();
    if unsafe {
        GetSecurityDescriptorDacl(
            blob.data as PSECURITY_DESCRIPTOR,
            &mut present,
            &mut dacl,
            &mut defaulted,
        )
    } == 0
        || present == 0
        || dacl.is_null()
    {
        return Err("WFP ALE_USER_ID security descriptor has no DACL".to_string());
    }
    let mut info: ACL_SIZE_INFORMATION = unsafe { zeroed() };
    if unsafe {
        GetAclInformation(
            dacl,
            &mut info as *mut _ as *mut c_void,
            size_of::<ACL_SIZE_INFORMATION>() as u32,
            AclSizeInformation,
        )
    } == 0
        || info.AceCount != 1
    {
        return Err("WFP ALE_USER_ID DACL is not single-principal".to_string());
    }
    let mut ace = null_mut();
    if unsafe { GetAce(dacl, 0, &mut ace) } == 0 || ace.is_null() {
        return Err("WFP ALE_USER_ID DACL ACE is unavailable".to_string());
    }
    let entry = unsafe { &*(ace as *const BasicAce) };
    let sid = &entry.sid_start as *const u32 as *mut c_void;
    if entry.header.ace_type != 0
        || entry.mask & FWP_ACTRL_MATCH_FILTER != FWP_ACTRL_MATCH_FILTER
        || unsafe { EqualSid(sid, expected_sid.as_ptr() as *mut c_void) } == 0
    {
        return Err("WFP ALE_USER_ID DACL does not match the offline SID".to_string());
    }
    Ok(())
}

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

fn delete_filter_if_present(engine: HANDLE, key: &GUID) -> Result<(), String> {
    ensure_success_or(
        unsafe { FwpmFilterDeleteByKey0(engine, key) },
        "FwpmFilterDeleteByKey0(HBS)",
        &[FWP_E_FILTER_NOT_FOUND as u32, FWP_E_NOT_FOUND as u32],
    )
}

fn ensure_success(result: u32, operation: &str) -> Result<(), String> {
    ensure_success_or(result, operation, &[])
}

fn ensure_success_or(result: u32, operation: &str, allowed: &[u32]) -> Result<(), String> {
    if result == 0 || allowed.contains(&result) {
        Ok(())
    } else {
        Err(format!("{operation} failed: 0x{result:08X}"))
    }
}

fn empty_blob() -> FWP_BYTE_BLOB {
    FWP_BYTE_BLOB {
        size: 0,
        data: null_mut(),
    }
}

fn empty_value() -> FWP_VALUE0 {
    FWP_VALUE0 {
        r#type: FWP_EMPTY,
        Anonymous: unsafe { zeroed() },
    }
}

fn guid_equal(left: &GUID, right: &GUID) -> bool {
    left.data1 == right.data1
        && left.data2 == right.data2
        && left.data3 == right.data3
        && left.data4 == right.data4
}

fn wide(value: &str) -> Vec<u16> {
    OsStr::new(value).encode_wide().chain(Some(0)).collect()
}

unsafe fn wide_pointer_to_string(pointer: *const u16) -> String {
    if pointer.is_null() {
        return String::new();
    }
    let mut length = 0;
    while length < 32 * 1024 && *pointer.add(length) != 0 {
        length += 1;
    }
    String::from_utf16_lossy(std::slice::from_raw_parts(pointer, length))
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use super::*;

    #[test]
    fn hbs_wfp_filter_identities_are_unique_and_not_codex_owned() {
        let keys = FILTER_SPECS
            .iter()
            .map(|spec| {
                (
                    spec.key.data1,
                    spec.key.data2,
                    spec.key.data3,
                    spec.key.data4,
                )
            })
            .collect::<BTreeSet<_>>();
        let names = FILTER_SPECS
            .iter()
            .map(|spec| spec.name)
            .collect::<BTreeSet<_>>();
        assert_eq!(keys.len(), FILTER_SPECS.len());
        assert_eq!(names.len(), FILTER_SPECS.len());
        assert!(FILTER_SPECS
            .iter()
            .all(|spec| spec.name.starts_with("hbs_wfp_") && !spec.name.contains("codex")));
        assert!(!guid_equal(&PROVIDER_KEY, &SUBLAYER_KEY));
    }

    #[test]
    fn hbs_wfp_filter_set_matches_current_codex_defense_in_depth_coverage() {
        assert_eq!(FILTER_SPECS.len(), 12);
        let ports = FILTER_SPECS
            .iter()
            .flat_map(|spec| spec.conditions)
            .filter_map(|condition| match condition {
                ConditionSpec::RemotePort(port) => Some(*port),
                _ => None,
            })
            .collect::<BTreeSet<_>>();
        assert_eq!(ports, BTreeSet::from([53, 139, 445, 853]));
        assert!(FILTER_SPECS.iter().all(|spec| {
            spec.conditions
                .iter()
                .any(|condition| matches!(condition, ConditionSpec::User))
        }));
    }
}
