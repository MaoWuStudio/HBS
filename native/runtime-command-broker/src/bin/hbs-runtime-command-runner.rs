// SPDX-License-Identifier: MPL-2.0

#[cfg(windows)]
fn main() {
    if std::env::args().skip(1).collect::<Vec<_>>() == ["--runtime-contract"] {
        println!(
            "{}",
            serde_json::json!({
                "component": "windows-sandbox-runner",
                "componentVersion": "hbs-runtime-command-runner 0.1.0-s10",
                "protocolVersion": hbs_runtime_command_broker::windows_sandbox::contract::RUNNER_PROTOCOL_VERSION,
            })
        );
        return;
    }
    if let Err(reason_code) =
        hbs_runtime_command_broker::windows_sandbox::runner::run_from_process_arguments()
    {
        eprintln!("{reason_code}");
        std::process::exit(1);
    }
}

#[cfg(not(windows))]
fn main() {
    eprintln!("runtime_sandbox_runner_non_windows_unavailable");
    std::process::exit(78);
}
