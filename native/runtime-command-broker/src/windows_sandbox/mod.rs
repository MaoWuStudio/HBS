// SPDX-License-Identifier: MPL-2.0

mod acl_root_protection;
pub mod authorization;
pub mod broker_contract;
pub mod capabilities;
pub mod conpty;
pub mod contract;
pub mod credentials;
mod hide_users;
mod null_device;
pub mod orchestrator;
pub mod parent;
pub mod policy;
mod policy_enforcement;
pub mod process;
pub mod runner;
pub mod sandbox_policy_root_authority;
pub mod setup;
mod setup_helper;
mod ssh_config_dependencies;
pub mod unelevated;
pub mod windows_path;
mod world_writable_audit;

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut value = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        value.push(HEX[(byte >> 4) as usize] as char);
        value.push(HEX[(byte & 0x0f) as usize] as char);
    }
    value
}

#[cfg(test)]
mod tests {
    use sha2::{Digest, Sha256};

    use super::hex_encode;

    #[test]
    fn sha256_hex_keeps_the_existing_lowercase_wire_encoding() {
        assert_eq!(
            hex_encode(&Sha256::digest(b"abc")),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(hex_encode(&[0, 1, 15, 16, 127, 255]), "00010f107fff");
    }
}
