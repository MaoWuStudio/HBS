// SPDX-License-Identifier: MPL-2.0

#![cfg(windows)]

//! Mandatory Windows Firewall enforcement for the HBS offline sandbox identity.
//!
//! WFP remains optional defense in depth in `setup.rs`; these user-scoped Firewall rules and a
//! successful `LocalPolicyModifyState` check are mandatory readiness evidence.

use windows::core::{Interface, BSTR, HRESULT};
use windows::Win32::Foundation::{ERROR_FILE_NOT_FOUND, S_OK, VARIANT_TRUE};
use windows::Win32::NetworkManagement::WindowsFirewall::{
    INetFwPolicy2, INetFwRule3, INetFwRules, NetFwPolicy2, NetFwRule, NET_FW_ACTION_BLOCK,
    NET_FW_IP_PROTOCOL_ANY, NET_FW_IP_PROTOCOL_TCP, NET_FW_IP_PROTOCOL_UDP, NET_FW_MODIFY_STATE,
    NET_FW_MODIFY_STATE_OK, NET_FW_PROFILE2_ALL, NET_FW_RULE_DIR_OUT,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
    COINIT_APARTMENTTHREADED,
};
use windows::Win32::System::Variant::VARIANT;

use super::super::{OfflineFirewallConfig, SetupError, SetupErrorCode, SetupResult};

// Use the stable INetFwRule3 read-back spelling so complete post-write
// verification compares the same network sets that Windows persists. The
// Codex source literals `::` and `127.0.0.0/8` are normalized by Firewall COM
// to these semantically identical forms.
const NON_LOOPBACK_REMOTE_ADDRESSES: &str = "0.0.0.0-126.255.255.255,128.0.0.0-255.255.255.255,::-::,::2-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff";
const LOOPBACK_REMOTE_ADDRESSES: &str = "127.0.0.0/255.0.0.0,::/127";
const ALL_SCOPE: &str = "*";
const ALL_INTERFACE_TYPES: &str = "All";

/// Proves that every Firewall name reserved for this installation is either absent or already
/// carries this installation's exact ownership label. This is intentionally read-only: the
/// marker-less account-adoption path calls it before changing passwords, files, ACLs, or rules.
pub(super) fn verify_owned_rules_or_absent(installation_id: &str) -> SetupResult<()> {
    with_firewall_policy(|_, rules| {
        verify_owned_rule_names_or_absent(installation_id, |name| {
            read_firewall_rule_owner_description(rules, name)
        })
    })
}

pub(super) fn ensure_offline_firewall(
    config: &OfflineFirewallConfig,
    offline_sid: &str,
    installation_id: &str,
) -> SetupResult<()> {
    with_firewall_policy(|policy, rules| {
        ensure_local_policy_effective(policy)?;
        let names = FirewallNames::new(installation_id);
        let owner_description = firewall_owner_description(installation_id);
        let local_user = format!("O:LSD:(A;;CC;;;{offline_sid})");

        ensure_block_rule(
            rules,
            &FirewallRuleSpec {
                name: &names.non_loopback,
                description: &owner_description,
                protocol: NET_FW_IP_PROTOCOL_ANY.0,
                local_user: &local_user,
                offline_sid,
                remote_addresses: NON_LOOPBACK_REMOTE_ADDRESSES,
                remote_ports: None,
            },
        )?;

        if config.allow_local_binding {
            remove_owned_rule_if_present(rules, &names.loopback_tcp, &owner_description)?;
            remove_owned_rule_if_present(rules, &names.loopback_udp, &owner_description)?;
        } else {
            ensure_block_rule(
                rules,
                &FirewallRuleSpec {
                    name: &names.loopback_udp,
                    description: &owner_description,
                    protocol: NET_FW_IP_PROTOCOL_UDP.0,
                    local_user: &local_user,
                    offline_sid,
                    remote_addresses: LOOPBACK_REMOTE_ADDRESSES,
                    remote_ports: Some(ALL_SCOPE),
                },
            )?;
            // Establish a broad block first.  A later narrowing failure remains fail-closed.
            ensure_block_rule(
                rules,
                &FirewallRuleSpec {
                    name: &names.loopback_tcp,
                    description: &owner_description,
                    protocol: NET_FW_IP_PROTOCOL_TCP.0,
                    local_user: &local_user,
                    offline_sid,
                    remote_addresses: LOOPBACK_REMOTE_ADDRESSES,
                    remote_ports: Some("*"),
                },
            )?;
            if let Some(blocked_ports) = blocked_loopback_ports(&config.proxy_ports) {
                ensure_block_rule(
                    rules,
                    &FirewallRuleSpec {
                        name: &names.loopback_tcp,
                        description: &owner_description,
                        protocol: NET_FW_IP_PROTOCOL_TCP.0,
                        local_user: &local_user,
                        offline_sid,
                        remote_addresses: LOOPBACK_REMOTE_ADDRESSES,
                        remote_ports: Some(&blocked_ports),
                    },
                )?;
            }
        }
        verify_firewall_rules(rules, config, offline_sid, installation_id)
    })
}

pub(super) fn verify_offline_firewall(
    config: &OfflineFirewallConfig,
    offline_sid: &str,
    installation_id: &str,
) -> SetupResult<()> {
    with_firewall_policy(|policy, rules| {
        ensure_local_policy_effective(policy)?;
        verify_firewall_rules(rules, config, offline_sid, installation_id)
    })
}

struct ComApartment;

impl ComApartment {
    fn initialize() -> SetupResult<Self> {
        let result = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
        if result.is_err() {
            return Err(SetupError::new(
                SetupErrorCode::FirewallProvisionFailed,
                format!("CoInitializeEx for firewall policy failed: {result:?}"),
            ));
        }
        Ok(Self)
    }
}

impl Drop for ComApartment {
    fn drop(&mut self) {
        unsafe {
            CoUninitialize();
        }
    }
}

fn with_firewall_policy<T>(
    operation: impl FnOnce(&INetFwPolicy2, &INetFwRules) -> SetupResult<T>,
) -> SetupResult<T> {
    let _apartment = ComApartment::initialize()?;
    let policy: INetFwPolicy2 = unsafe {
        CoCreateInstance(&NetFwPolicy2, None, CLSCTX_INPROC_SERVER).map_err(|error| {
            SetupError::new(
                SetupErrorCode::FirewallProvisionFailed,
                format!("create INetFwPolicy2 failed: {error:?}"),
            )
        })?
    };
    let rules = unsafe { policy.Rules() }.map_err(|error| {
        SetupError::new(
            SetupErrorCode::FirewallProvisionFailed,
            format!("read INetFwPolicy2 rules failed: {error:?}"),
        )
    })?;
    operation(&policy, &rules)
}

fn ensure_local_policy_effective(policy: &INetFwPolicy2) -> SetupResult<()> {
    let mut state = NET_FW_MODIFY_STATE::default();
    let result = unsafe {
        (Interface::vtable(policy).LocalPolicyModifyState)(Interface::as_raw(policy), &mut state)
    };
    if result != S_OK || state != NET_FW_MODIFY_STATE_OK {
        return Err(SetupError::new(
            SetupErrorCode::FirewallPolicyIneffective,
            format!(
                "local Windows Firewall policy is not effective for every active profile: HRESULT={result:?}, state={state:?}"
            ),
        ));
    }
    Ok(())
}

struct FirewallNames {
    non_loopback: String,
    loopback_tcp: String,
    loopback_udp: String,
}

impl FirewallNames {
    fn new(installation_id: &str) -> Self {
        Self {
            non_loopback: format!("hbs_sandbox_{installation_id}_offline_non_loopback"),
            loopback_tcp: format!("hbs_sandbox_{installation_id}_offline_loopback_tcp"),
            loopback_udp: format!("hbs_sandbox_{installation_id}_offline_loopback_udp"),
        }
    }
}

fn verify_owned_rule_names_or_absent(
    installation_id: &str,
    mut read_owner_description: impl FnMut(&str) -> SetupResult<Option<String>>,
) -> SetupResult<()> {
    let names = FirewallNames::new(installation_id);
    let expected_description = firewall_owner_description(installation_id);
    for name in [
        &names.non_loopback,
        &names.loopback_tcp,
        &names.loopback_udp,
    ] {
        if read_owner_description(name)?
            .is_some_and(|description| description != expected_description)
        {
            return Err(SetupError::new(
                SetupErrorCode::UnownedObjectCollision,
                format!(
                    "firewall rule {name} exists without this installation's ownership label; it was not modified"
                ),
            ));
        }
    }
    Ok(())
}

fn read_firewall_rule_owner_description(
    rules: &INetFwRules,
    name: &str,
) -> SetupResult<Option<String>> {
    let name_bstr = BSTR::from(name);
    let existing = match unsafe { rules.Item(&name_bstr) } {
        Ok(existing) => existing,
        Err(error)
            if classify_firewall_rule_lookup_failure(error.code())
                == FirewallRuleLookupFailure::Absent =>
        {
            return Ok(None);
        }
        Err(error) => {
            return Err(SetupError::new(
                SetupErrorCode::FirewallValidationFailed,
                format!("query firewall rule {name} failed: {error:?}"),
            ));
        }
    };
    let rule: INetFwRule3 = existing.cast().map_err(|error| {
        SetupError::new(
            SetupErrorCode::FirewallValidationFailed,
            format!("cast firewall rule {name} failed: {error:?}"),
        )
    })?;
    let description = unsafe { rule.Description() }.map_err(|error| {
        SetupError::new(
            SetupErrorCode::FirewallValidationFailed,
            format!("read firewall rule owner {name} failed: {error:?}"),
        )
    })?;
    Ok(Some(description.to_string()))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FirewallRuleLookupFailure {
    Absent,
    QueryFailed,
}

fn classify_firewall_rule_lookup_failure(error: HRESULT) -> FirewallRuleLookupFailure {
    if error == HRESULT::from_win32(ERROR_FILE_NOT_FOUND.0) {
        FirewallRuleLookupFailure::Absent
    } else {
        FirewallRuleLookupFailure::QueryFailed
    }
}

struct FirewallRuleSpec<'a> {
    name: &'a str,
    description: &'a str,
    protocol: i32,
    local_user: &'a str,
    offline_sid: &'a str,
    remote_addresses: &'a str,
    remote_ports: Option<&'a str>,
}

fn firewall_owner_description(installation_id: &str) -> String {
    format!(
        "HBS Windows sandbox mandatory offline block; owner=com.hongbaoshu.windows-sandbox:{installation_id}"
    )
}

fn ensure_block_rule(rules: &INetFwRules, spec: &FirewallRuleSpec<'_>) -> SetupResult<()> {
    let name = BSTR::from(spec.name);
    let rule: INetFwRule3 = match unsafe { rules.Item(&name) } {
        Ok(existing) => {
            let rule: INetFwRule3 = existing.cast().map_err(|error| {
                SetupError::new(
                    SetupErrorCode::FirewallProvisionFailed,
                    format!("cast firewall rule {} failed: {error:?}", spec.name),
                )
            })?;
            let description = unsafe { rule.Description() }.map_err(|error| {
                SetupError::new(
                    SetupErrorCode::FirewallValidationFailed,
                    format!("read firewall rule owner {} failed: {error:?}", spec.name),
                )
            })?;
            if description.to_string() != spec.description {
                return Err(SetupError::new(
                    SetupErrorCode::UnownedObjectCollision,
                    format!(
                        "firewall rule {} exists without this installation's ownership label; it was not modified",
                        spec.name
                    ),
                ));
            }
            rule
        }
        Err(error)
            if classify_firewall_rule_lookup_failure(error.code())
                == FirewallRuleLookupFailure::Absent =>
        {
            let rule: INetFwRule3 = unsafe {
                CoCreateInstance(&NetFwRule, None, CLSCTX_INPROC_SERVER).map_err(|error| {
                    SetupError::new(
                        SetupErrorCode::FirewallProvisionFailed,
                        format!("create firewall rule {} failed: {error:?}", spec.name),
                    )
                })?
            };
            unsafe { rule.SetName(&name) }.map_err(|error| {
                SetupError::new(
                    SetupErrorCode::FirewallProvisionFailed,
                    format!("set firewall rule name failed: {error:?}"),
                )
            })?;
            configure_firewall_rule(&rule, spec)?;
            unsafe { rules.Add(&rule) }.map_err(|error| {
                SetupError::new(
                    SetupErrorCode::FirewallProvisionFailed,
                    format!("add firewall rule {} failed: {error:?}", spec.name),
                )
            })?;
            rule
        }
        Err(error) => {
            return Err(SetupError::new(
                SetupErrorCode::FirewallValidationFailed,
                format!("query firewall rule {} failed: {error:?}", spec.name),
            ));
        }
    };
    configure_firewall_rule(&rule, spec)?;
    verify_firewall_rule(&rule, spec)
}

fn configure_firewall_rule(rule: &INetFwRule3, spec: &FirewallRuleSpec<'_>) -> SetupResult<()> {
    let empty = BSTR::from("");
    let all_scope = BSTR::from(ALL_SCOPE);
    let all_interface_types = BSTR::from(ALL_INTERFACE_TYPES);
    let all_interfaces = VARIANT::default();
    let common_result = unsafe {
        rule.SetDescription(&BSTR::from(spec.description))
            .and_then(|_| rule.SetApplicationName(&empty))
            .and_then(|_| rule.SetServiceName(&empty))
            .and_then(|_| rule.SetLocalAppPackageId(&empty))
            .and_then(|_| rule.SetLocalUserOwner(&empty))
            .and_then(|_| rule.SetRemoteUserAuthorizedList(&empty))
            .and_then(|_| rule.SetRemoteMachineAuthorizedList(&empty))
            .and_then(|_| rule.SetSecureFlags(0))
            .and_then(|_| rule.SetDirection(NET_FW_RULE_DIR_OUT))
            .and_then(|_| rule.SetAction(NET_FW_ACTION_BLOCK))
            .and_then(|_| rule.SetEnabled(VARIANT_TRUE))
            .and_then(|_| rule.SetProfiles(NET_FW_PROFILE2_ALL.0))
            .and_then(|_| rule.SetProtocol(spec.protocol))
            .and_then(|_| rule.SetLocalAddresses(&all_scope))
            .and_then(|_| rule.SetRemoteAddresses(&BSTR::from(spec.remote_addresses)))
            .and_then(|_| rule.SetInterfaces(&all_interfaces))
            .and_then(|_| rule.SetInterfaceTypes(&all_interface_types))
            .and_then(|_| rule.SetLocalUserAuthorizedList(&BSTR::from(spec.local_user)))
    };
    common_result.map_err(|error| {
        SetupError::new(
            SetupErrorCode::FirewallProvisionFailed,
            format!("configure firewall rule {} failed: {error:?}", spec.name),
        )
    })?;
    if let Some(remote_ports) = expected_port_scope(spec) {
        unsafe {
            rule.SetLocalPorts(&all_scope)
                .and_then(|_| rule.SetRemotePorts(&BSTR::from(remote_ports)))
        }
        .map_err(|error| {
            SetupError::new(
                SetupErrorCode::FirewallProvisionFailed,
                format!(
                    "configure firewall rule {} port scope failed: {error:?}",
                    spec.name
                ),
            )
        })?;
    }
    Ok(())
}

fn verify_firewall_rule(rule: &INetFwRule3, spec: &FirewallRuleSpec<'_>) -> SetupResult<()> {
    let description = unsafe { rule.Description() }.map_err(firewall_read_error)?;
    let application_name = unsafe { rule.ApplicationName() }.map_err(firewall_read_error)?;
    let service_name = unsafe { rule.ServiceName() }.map_err(firewall_read_error)?;
    let local_app_package_id = unsafe { rule.LocalAppPackageId() }.map_err(firewall_read_error)?;
    let local_user_owner = unsafe { rule.LocalUserOwner() }.map_err(firewall_read_error)?;
    let remote_user_authorized_list =
        unsafe { rule.RemoteUserAuthorizedList() }.map_err(firewall_read_error)?;
    let remote_machine_authorized_list =
        unsafe { rule.RemoteMachineAuthorizedList() }.map_err(firewall_read_error)?;
    let secure_flags = unsafe { rule.SecureFlags() }.map_err(firewall_read_error)?;
    let direction = unsafe { rule.Direction() }.map_err(firewall_read_error)?;
    let action = unsafe { rule.Action() }.map_err(firewall_read_error)?;
    let enabled = unsafe { rule.Enabled() }.map_err(firewall_read_error)?;
    let profiles = unsafe { rule.Profiles() }.map_err(firewall_read_error)?;
    let protocol = unsafe { rule.Protocol() }.map_err(firewall_read_error)?;
    let local_addresses = unsafe { rule.LocalAddresses() }.map_err(firewall_read_error)?;
    let addresses = unsafe { rule.RemoteAddresses() }.map_err(firewall_read_error)?;
    let (local_ports, remote_ports) = if expected_port_scope(spec).is_some() {
        (
            Some(unsafe { rule.LocalPorts() }.map_err(firewall_read_error)?),
            Some(unsafe { rule.RemotePorts() }.map_err(firewall_read_error)?),
        )
    } else {
        (None, None)
    };
    let interfaces = unsafe { rule.Interfaces() }.map_err(firewall_read_error)?;
    let interface_types = unsafe { rule.InterfaceTypes() }.map_err(firewall_read_error)?;
    let local_user = unsafe { rule.LocalUserAuthorizedList() }.map_err(firewall_read_error)?;
    let local_user = local_user.to_string();
    let scope = FirewallScopeReadback {
        application_name: application_name.to_string(),
        service_name: service_name.to_string(),
        local_app_package_id: local_app_package_id.to_string(),
        local_user_owner: local_user_owner.to_string(),
        remote_user_authorized_list: remote_user_authorized_list.to_string(),
        remote_machine_authorized_list: remote_machine_authorized_list.to_string(),
        secure_flags,
        local_addresses: local_addresses.to_string(),
        local_ports: local_ports.map(|value| value.to_string()),
        remote_ports: remote_ports.map(|value| value.to_string()),
        interfaces_empty: interfaces.is_empty(),
        interface_types: interface_types.to_string(),
    };
    if description.to_string() != spec.description
        || direction != NET_FW_RULE_DIR_OUT
        || action != NET_FW_ACTION_BLOCK
        || enabled != VARIANT_TRUE
        || profiles != NET_FW_PROFILE2_ALL.0
        || protocol != spec.protocol
        || !firewall_text_equal(&addresses.to_string(), spec.remote_addresses)
        || !firewall_scope_matches(spec, &scope)
        || !firewall_text_equal(&local_user, spec.local_user)
        || !local_user
            .to_ascii_uppercase()
            .contains(&spec.offline_sid.to_ascii_uppercase())
    {
        return Err(SetupError::new(
            SetupErrorCode::FirewallValidationFailed,
            format!("firewall rule {} failed complete read-back", spec.name),
        ));
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct FirewallScopeReadback {
    application_name: String,
    service_name: String,
    local_app_package_id: String,
    local_user_owner: String,
    remote_user_authorized_list: String,
    remote_machine_authorized_list: String,
    secure_flags: i32,
    local_addresses: String,
    local_ports: Option<String>,
    remote_ports: Option<String>,
    interfaces_empty: bool,
    interface_types: String,
}

fn expected_port_scope<'a>(spec: &'a FirewallRuleSpec<'_>) -> Option<&'a str> {
    if spec.protocol == NET_FW_IP_PROTOCOL_TCP.0 || spec.protocol == NET_FW_IP_PROTOCOL_UDP.0 {
        Some(spec.remote_ports.unwrap_or(ALL_SCOPE))
    } else {
        None
    }
}

fn firewall_scope_matches(spec: &FirewallRuleSpec<'_>, actual: &FirewallScopeReadback) -> bool {
    let ports_match = match expected_port_scope(spec) {
        Some(expected_remote_ports) => {
            actual
                .local_ports
                .as_deref()
                .is_some_and(|value| firewall_text_equal(value, ALL_SCOPE))
                && actual
                    .remote_ports
                    .as_deref()
                    .is_some_and(|value| firewall_text_equal(value, expected_remote_ports))
        }
        None => actual.local_ports.is_none() && actual.remote_ports.is_none(),
    };
    actual.application_name.is_empty()
        && actual.service_name.is_empty()
        && actual.local_app_package_id.is_empty()
        && actual.local_user_owner.is_empty()
        && actual.remote_user_authorized_list.is_empty()
        && actual.remote_machine_authorized_list.is_empty()
        && actual.secure_flags == 0
        && firewall_text_equal(&actual.local_addresses, ALL_SCOPE)
        && ports_match
        && actual.interfaces_empty
        && firewall_text_equal(&actual.interface_types, ALL_INTERFACE_TYPES)
}

fn firewall_read_error(error: windows::core::Error) -> SetupError {
    SetupError::new(
        SetupErrorCode::FirewallValidationFailed,
        format!("read firewall rule failed: {error:?}"),
    )
}

fn remove_owned_rule_if_present(
    rules: &INetFwRules,
    name: &str,
    expected_description: &str,
) -> SetupResult<()> {
    let name_bstr = BSTR::from(name);
    let existing = match unsafe { rules.Item(&name_bstr) } {
        Ok(existing) => existing,
        Err(error)
            if classify_firewall_rule_lookup_failure(error.code())
                == FirewallRuleLookupFailure::Absent =>
        {
            return Ok(());
        }
        Err(error) => {
            return Err(SetupError::new(
                SetupErrorCode::FirewallValidationFailed,
                format!("query firewall rule {name} before removal failed: {error:?}"),
            ));
        }
    };
    let rule: INetFwRule3 = existing.cast().map_err(firewall_read_error)?;
    let description = unsafe { rule.Description() }.map_err(firewall_read_error)?;
    if description.to_string() != expected_description {
        return Err(SetupError::new(
            SetupErrorCode::UnownedObjectCollision,
            format!("refusing to remove unowned firewall rule {name}"),
        ));
    }
    unsafe { rules.Remove(&name_bstr) }.map_err(|error| {
        SetupError::new(
            SetupErrorCode::FirewallProvisionFailed,
            format!("remove obsolete firewall rule {name} failed: {error:?}"),
        )
    })
}

fn verify_firewall_rules(
    rules: &INetFwRules,
    config: &OfflineFirewallConfig,
    offline_sid: &str,
    installation_id: &str,
) -> SetupResult<()> {
    let names = FirewallNames::new(installation_id);
    let description = firewall_owner_description(installation_id);
    let local_user = format!("O:LSD:(A;;CC;;;{offline_sid})");
    verify_named_firewall_rule(
        rules,
        &FirewallRuleSpec {
            name: &names.non_loopback,
            description: &description,
            protocol: NET_FW_IP_PROTOCOL_ANY.0,
            local_user: &local_user,
            offline_sid,
            remote_addresses: NON_LOOPBACK_REMOTE_ADDRESSES,
            remote_ports: None,
        },
    )?;
    if config.allow_local_binding {
        ensure_owned_rule_absent(rules, &names.loopback_tcp, &description)?;
        ensure_owned_rule_absent(rules, &names.loopback_udp, &description)?;
        return Ok(());
    }
    verify_named_firewall_rule(
        rules,
        &FirewallRuleSpec {
            name: &names.loopback_udp,
            description: &description,
            protocol: NET_FW_IP_PROTOCOL_UDP.0,
            local_user: &local_user,
            offline_sid,
            remote_addresses: LOOPBACK_REMOTE_ADDRESSES,
            remote_ports: Some(ALL_SCOPE),
        },
    )?;
    let blocked_ports =
        blocked_loopback_ports(&config.proxy_ports).unwrap_or_else(|| "*".to_string());
    verify_named_firewall_rule(
        rules,
        &FirewallRuleSpec {
            name: &names.loopback_tcp,
            description: &description,
            protocol: NET_FW_IP_PROTOCOL_TCP.0,
            local_user: &local_user,
            offline_sid,
            remote_addresses: LOOPBACK_REMOTE_ADDRESSES,
            remote_ports: Some(&blocked_ports),
        },
    )
}

fn verify_named_firewall_rule(rules: &INetFwRules, spec: &FirewallRuleSpec<'_>) -> SetupResult<()> {
    let name = BSTR::from(spec.name);
    let existing = unsafe { rules.Item(&name) }.map_err(|error| {
        SetupError::new(
            SetupErrorCode::FirewallValidationFailed,
            format!(
                "mandatory firewall rule {} is missing: {error:?}",
                spec.name
            ),
        )
    })?;
    let rule: INetFwRule3 = existing.cast().map_err(firewall_read_error)?;
    verify_firewall_rule(&rule, spec)
}

fn ensure_owned_rule_absent(
    rules: &INetFwRules,
    name: &str,
    expected_description: &str,
) -> SetupResult<()> {
    let name_bstr = BSTR::from(name);
    let existing = match unsafe { rules.Item(&name_bstr) } {
        Ok(existing) => existing,
        Err(error)
            if classify_firewall_rule_lookup_failure(error.code())
                == FirewallRuleLookupFailure::Absent =>
        {
            return Ok(());
        }
        Err(error) => {
            return Err(SetupError::new(
                SetupErrorCode::FirewallValidationFailed,
                format!("query firewall rule {name} before absence check failed: {error:?}"),
            ));
        }
    };
    let rule: INetFwRule3 = existing.cast().map_err(firewall_read_error)?;
    let description = unsafe { rule.Description() }.map_err(firewall_read_error)?;
    let ownership = if description.to_string() == expected_description {
        "owned rule remains"
    } else {
        "unowned collision exists"
    };
    Err(SetupError::new(
        SetupErrorCode::FirewallValidationFailed,
        format!("loopback firewall mode mismatch for {name}: {ownership}"),
    ))
}

fn blocked_loopback_ports(proxy_ports: &[u16]) -> Option<String> {
    let mut ports = proxy_ports
        .iter()
        .copied()
        .filter(|port| *port != 0)
        .collect::<Vec<_>>();
    ports.sort_unstable();
    ports.dedup();
    let mut ranges = Vec::new();
    let mut start = 1u32;
    for port in ports {
        let port = u32::from(port);
        if port > start {
            ranges.push(port_range(start, port - 1));
        }
        start = port.saturating_add(1);
    }
    if start <= u32::from(u16::MAX) {
        ranges.push(port_range(start, u32::from(u16::MAX)));
    }
    if ranges.is_empty() {
        None
    } else {
        Some(ranges.join(","))
    }
}

fn port_range(start: u32, end: u32) -> String {
    if start == end {
        start.to_string()
    } else {
        format!("{start}-{end}")
    }
}

fn firewall_text_equal(left: &str, right: &str) -> bool {
    left.chars()
        .filter(|character| !character.is_ascii_whitespace())
        .flat_map(char::to_lowercase)
        .eq(right
            .chars()
            .filter(|character| !character.is_ascii_whitespace())
            .flat_map(char::to_lowercase))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocked_port_complement_matches_codex_proxy_strategy() {
        assert_eq!(blocked_loopback_ports(&[]).as_deref(), Some("1-65535"));
        assert_eq!(
            blocked_loopback_ports(&[80, 443]).as_deref(),
            Some("1-79,81-442,444-65535")
        );
    }

    #[test]
    fn firewall_names_do_not_alias_codex_or_retired_hbs_rules() {
        let names = FirewallNames::new("00112233445566778899aabbccddeeff");
        for name in [names.non_loopback, names.loopback_tcp, names.loopback_udp] {
            assert!(name.starts_with("hbs_sandbox_"));
            assert!(!name.contains("codex_sandbox"));
            assert!(!name.to_ascii_lowercase().starts_with("hbs-commandsandbox-"));
        }
    }

    #[test]
    fn production_address_scopes_use_stable_firewall_com_readback_forms() {
        let _apartment = ComApartment::initialize().expect("Firewall COM should initialize");
        for expected in [NON_LOOPBACK_REMOTE_ADDRESSES, LOOPBACK_REMOTE_ADDRESSES] {
            let rule: INetFwRule3 = unsafe {
                CoCreateInstance(&NetFwRule, None, CLSCTX_INPROC_SERVER)
                    .expect("Firewall rule COM object should be available")
            };
            unsafe { rule.SetRemoteAddresses(&BSTR::from(expected)) }
                .expect("production address scope should be accepted");
            let actual = unsafe { rule.RemoteAddresses() }
                .expect("production address scope should be readable")
                .to_string();
            assert!(
                firewall_text_equal(&actual, expected),
                "Firewall COM canonicalized {expected:?} as {actual:?}",
            );
        }
    }

    #[test]
    fn ownership_preflight_reads_all_exact_dynamic_names_and_accepts_owned_or_absent() {
        let installation_id = "00112233445566778899aabbccddeeff";
        let expected_description = firewall_owner_description(installation_id);
        let mut queried = Vec::new();
        verify_owned_rule_names_or_absent(installation_id, |name| {
            queried.push(name.to_string());
            if name.ends_with("offline_non_loopback") {
                Ok(None)
            } else {
                Ok(Some(expected_description.clone()))
            }
        })
        .expect("owned and absent rules must pass the read-only preflight");

        assert_eq!(
            queried,
            [
                format!("hbs_sandbox_{installation_id}_offline_non_loopback"),
                format!("hbs_sandbox_{installation_id}_offline_loopback_tcp"),
                format!("hbs_sandbox_{installation_id}_offline_loopback_udp"),
            ]
        );
    }

    #[test]
    fn ownership_preflight_rejects_a_foreign_rule_at_each_reserved_name() {
        let installation_id = "00112233445566778899aabbccddeeff";
        let names = FirewallNames::new(installation_id);
        for foreign_name in [
            &names.non_loopback,
            &names.loopback_tcp,
            &names.loopback_udp,
        ] {
            let foreign_description =
                firewall_owner_description("ffeeddccbbaa99887766554433221100");
            let error = verify_owned_rule_names_or_absent(installation_id, |name| {
                Ok((name == foreign_name).then(|| foreign_description.clone()))
            })
            .expect_err("a foreign ownership description must fail closed");
            assert_eq!(error.code, SetupErrorCode::UnownedObjectCollision);
            assert!(error.message.contains(foreign_name));
        }
    }

    #[test]
    fn ownership_preflight_propagates_lookup_errors_instead_of_treating_them_as_absent() {
        let error = verify_owned_rule_names_or_absent("00112233445566778899aabbccddeeff", |_| {
            Err(SetupError::new(
                SetupErrorCode::FirewallValidationFailed,
                "synthetic COM query failure",
            ))
        })
        .expect_err("lookup errors are not absence evidence");
        assert_eq!(error.code, SetupErrorCode::FirewallValidationFailed);
        assert_eq!(error.message, "synthetic COM query failure");
    }

    #[test]
    fn only_file_not_found_hresult_is_absence_evidence() {
        assert_eq!(
            classify_firewall_rule_lookup_failure(HRESULT::from_win32(ERROR_FILE_NOT_FOUND.0)),
            FirewallRuleLookupFailure::Absent,
        );
        assert_eq!(
            classify_firewall_rule_lookup_failure(HRESULT::from_win32(5)),
            FirewallRuleLookupFailure::QueryFailed,
        );
    }

    #[test]
    fn firewall_scope_readback_rejects_every_supported_narrowing_dimension() {
        let spec = FirewallRuleSpec {
            name: "test",
            description: "test",
            protocol: NET_FW_IP_PROTOCOL_UDP.0,
            local_user: "O:LSD:(A;;CC;;;S-1-5-21-1-2-3-4)",
            offline_sid: "S-1-5-21-1-2-3-4",
            remote_addresses: LOOPBACK_REMOTE_ADDRESSES,
            remote_ports: Some(ALL_SCOPE),
        };
        let expected = FirewallScopeReadback {
            application_name: String::new(),
            service_name: String::new(),
            local_app_package_id: String::new(),
            local_user_owner: String::new(),
            remote_user_authorized_list: String::new(),
            remote_machine_authorized_list: String::new(),
            secure_flags: 0,
            local_addresses: ALL_SCOPE.to_string(),
            local_ports: Some(ALL_SCOPE.to_string()),
            remote_ports: Some(ALL_SCOPE.to_string()),
            interfaces_empty: true,
            interface_types: ALL_INTERFACE_TYPES.to_string(),
        };
        assert!(firewall_scope_matches(&spec, &expected));

        for narrowed in [
            FirewallScopeReadback {
                application_name: r"C:\tool.exe".to_string(),
                ..expected.clone()
            },
            FirewallScopeReadback {
                service_name: "service".to_string(),
                ..expected.clone()
            },
            FirewallScopeReadback {
                local_app_package_id: "package".to_string(),
                ..expected.clone()
            },
            FirewallScopeReadback {
                local_user_owner: "S-1-5-21-1-2-3-4".to_string(),
                ..expected.clone()
            },
            FirewallScopeReadback {
                remote_user_authorized_list: "D:(A;;CC;;;S-1-5-21-1-2-3-4)".to_string(),
                ..expected.clone()
            },
            FirewallScopeReadback {
                remote_machine_authorized_list: "D:(A;;CC;;;S-1-5-21-1-2-3-4)".to_string(),
                ..expected.clone()
            },
            FirewallScopeReadback {
                secure_flags: 1,
                ..expected.clone()
            },
            FirewallScopeReadback {
                local_addresses: "127.0.0.1".to_string(),
                ..expected.clone()
            },
            FirewallScopeReadback {
                local_ports: Some("53".to_string()),
                ..expected.clone()
            },
            FirewallScopeReadback {
                remote_ports: Some("53".to_string()),
                ..expected.clone()
            },
            FirewallScopeReadback {
                interfaces_empty: false,
                ..expected.clone()
            },
            FirewallScopeReadback {
                interface_types: "Lan".to_string(),
                ..expected.clone()
            },
        ] {
            assert!(!firewall_scope_matches(&spec, &narrowed));
        }
    }

    #[test]
    fn port_protocol_without_an_explicit_remote_scope_means_all_ports() {
        let spec = FirewallRuleSpec {
            name: "test",
            description: "test",
            protocol: NET_FW_IP_PROTOCOL_UDP.0,
            local_user: "O:LSD:(A;;CC;;;S-1-5-21-1-2-3-4)",
            offline_sid: "S-1-5-21-1-2-3-4",
            remote_addresses: LOOPBACK_REMOTE_ADDRESSES,
            remote_ports: None,
        };
        assert_eq!(expected_port_scope(&spec), Some(ALL_SCOPE));
    }
}
