// SPDX-License-Identifier: MPL-2.0

#![cfg(windows)]

//! One-shot recovery for stale elevated-sandbox logon credentials.
//!
//! Password rotation remains an operation of the UAC-elevated setup helper.
//! The unelevated broker supplies only the already-validated setup contract,
//! waits for that authority to finish, and then reloads the DPAPI-protected
//! credential through the normal deep-readiness gate.

use std::path::Path;

use super::authorization::LaunchAuthorizationDeadline;
use super::policy::NetworkPolicy;
use super::process::NativeSandboxError;
use super::setup::{load_ready_credentials, SandboxCredential, SandboxCredentials, SetupRequest};
use super::setup_helper::{run_elevated_setup_helper, SetupHelperOperation};

/// Asks the existing elevated setup authority to rotate its owned accounts,
/// then returns the newly committed credential for the selected network mode.
pub fn refresh_logon_sandbox_credential(
    setup_executable: &Path,
    base_request: &SetupRequest,
    network: NetworkPolicy,
    authorization_deadline: Option<LaunchAuthorizationDeadline>,
) -> Result<SandboxCredential, NativeSandboxError> {
    run_elevated_setup_helper(
        setup_executable,
        base_request,
        SetupHelperOperation::RefreshCredentials,
        authorization_deadline,
    )?;
    let credentials = load_ready_credentials(base_request)
        .map_err(|_| error("runtime_sandbox_credential_refresh_readiness_failed"))?;
    Ok(select_sandbox_credential(credentials, network))
}

fn select_sandbox_credential(
    credentials: SandboxCredentials,
    network: NetworkPolicy,
) -> SandboxCredential {
    match network {
        NetworkPolicy::Restricted => credentials.offline,
        NetworkPolicy::Enabled => credentials.online,
    }
}

fn error(reason_code: &'static str) -> NativeSandboxError {
    NativeSandboxError::plain(reason_code)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn credential(username: &str, password: &str) -> SandboxCredential {
        SandboxCredential {
            username: username.to_string(),
            sid: "S-1-5-21-1-2-3-1001".to_string(),
            password: password.to_string(),
        }
    }

    #[test]
    fn network_mode_selects_only_the_matching_rotated_account() {
        let credentials = SandboxCredentials {
            offline: credential("HBSSandboxOffline", "offline-new"),
            online: credential("HBSSandboxOnline", "online-new"),
        };
        assert_eq!(
            select_sandbox_credential(credentials.clone(), NetworkPolicy::Restricted).password,
            "offline-new"
        );
        assert_eq!(
            select_sandbox_credential(credentials, NetworkPolicy::Enabled).password,
            "online-new"
        );
    }
}
