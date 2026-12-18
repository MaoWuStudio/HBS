# Runtime Command Broker

This Rust 2021 crate builds the three executables in the native Windows command bundle (`build/runtime-command-broker/win32-${arch}`):

- `hbs-runtime-command-broker.exe`: real-user control owner, Job, output, and signed receipt owner.
- `hbs-runtime-command-runner.exe`: dedicated restricted runner.
- `hbs-windows-sandbox-setup.exe`: UAC-elevated HBS account, ACL, Firewall, and WFP setup helper.

The bundle also ships pinned Microsoft ConPTY `1.25.260930003` (`conpty.dll` + `OpenConsole.exe`, recorded in [SOURCE.md](../../third_party/microsoft-conpty/SOURCE.md)) exclusively for `host_owned` interactive user terminals; bounded model commands and restricted runners use the system API. All five artifacts are verified against compiled-in digests and the schema-v2 manifest with no `PATH`/env override or unsandboxed fallback.

## 1. Restricted Backends & Provisioning

Following the Codex native Windows model (upstream provenance in [SOURCE.md](../../third_party/openai-codex/SOURCE.md), without Hyper-V/AppContainer), both restricted backends combine capability SIDs, a `DISABLE_MAX_PRIVILEGE | LUA_TOKEN | WRITE_RESTRICTED` token, a private desktop by default (or explicit `Winsta0\Default`), and atomic Job assignment:

- **Elevated backend**: Uses HBS-owned Offline/Online standard users, machine-DPAPI credentials, authenticated named pipes, Offline Windows Firewall rules, and best-effort WFP. The UAC setup pipe uses a random 128-bit first-instance name, an owner/Administrators/SYSTEM DACL, helper PID check, and `SecurityIdentification` impersonation level. Setup writes a versioned `Provisioning` marker before mutating state, verifies exact installation-owner descriptions on the three Firewall rule names before adopting or mutating them, and refreshes stale account credentials at most once when the target has not yet started.
- **Unelevated backend**: Uses the signed-in user with capability ACLs and `WRITE_RESTRICTED`, admitting only full-root-read profiles without direct `deny-read` rules; its `restricted` network mode reflects offline env vars and denybin stubs rather than kernel network isolation.
- **Capability store safety**: Elevated and unelevated state use separate sibling roots. The append-only capability map enforces no historical entry-count or byte ceiling, cleans atomic-write residue only under the store mutex, and fails closed on final reparse-point ACL targets while applying `deny-read` to both lexical and canonical paths.

## 2. Profile Schema, Environment & ACL Rules

- **Schema 3 `PermissionProfile`**: Structurally verifies the materialized profile against the Windows tuple (hash alone is never authority). Supports HBS custom profiles and `:workspace` (does not ingest legacy `config.toml` `SandboxWorkspaceWrite`); only writable `:tmpdir` binds Host TEMP/TMP roots, existing `skip` paths are enforced, and unrepresentable profiles fail closed.
- **Target environment**: `/dev/null` aliases map to `NUL`, absent pagers receive non-interactive defaults, and only the elevated account route injects process-scoped Git `safe.directory` for the discovered worktree and descendant repos without touching global Git config.
- **Writable-root & shared DACL serialization**: Before granting elevated sandbox writes, Host ensures an inheritable Modify + `WRITE_DAC` ACE (without `FILE_DELETE_CHILD`) for the real user on validated writable roots. Pre-dispatch Everyone-write audits and capability-SID deny-write updates serialize via a machine-wide owner/SYSTEM/Administrators mutex (failing closed on cross-owner or integrity contention; NULL DACLs are materialized before adding denies). Token default DACLs restrict process/thread/IPC full access to the logon SID (`READ_CONTROL` to `OWNER RIGHTS`), and `CreateProcessWithLogonW` scopes `SetErrorMode` only around the launch call.

## 3. Job Lifecycle, Signed Receipts & User Terminals

- **Job tuple & output drain**: Restricted targets launch under `KILL_ON_JOB_CLOSE | BREAKAWAY_OK` (`0x2800`). Cancellation, timeout, or Host-owner loss while live terminates the Job; normal root exit clears `KILL_ON_JOB_CLOSE` (verifying `0x0800`), drains root stdout for up to 2 seconds, and freezes output without killing surviving background descendants.
- **HMAC terminal receipts**: Restarted Hosts trust only the HMAC-signed `TerminalReceiptEnvelope` (`schemaVersion: 1`, embedding `sandboxEvidence` `schemaVersion: 3` for restricted launches or `2` for explicit full-access launches), never reconnecting to old pipes, adopting processes, or trusting `.task.json` sidecars (which expose interrupted runs only as outcome unknown).
- **Provider commands vs. user terminals**: The Provider `bash` wire is strictly non-TTY. Interactive user terminals are created separately via `TerminalWorkbenchService` (`lifetime: host_owned` + `host_process_containment` + vendor ConPTY), persisting raw VT logs in Main across surface close/reload; `ClosePseudoConsole` runs on a background owner so backpressured output cannot stall control paths.

## 4. Development, Verification & Opt-in Real-OS Smoke

Do not hand-edit `target/` or staged files under `build/runtime-command-broker/`, and keep `Cargo.toml` and `Cargo.lock` synchronized. Run from the repository root:

```powershell
cargo fmt --manifest-path native/runtime-command-broker/Cargo.toml
npm run check:native:fmt
npm run test:native
npm run build:runtime-command-broker:dry-run
```

Ordinary tests modify ACLs only on disposable temp fixtures. The real Windows Sandbox matrix prompts for UAC and creates persistent HBS-owned OS accounts, group, ACL, Firewall, and WFP state (with no automatic OS deprovisioner, HBS closed during the run). Run it only when the host owner explicitly accepts persistent host changes:

```powershell
npm run smoke:windows-sandbox -- --accept-persistent-host-changes
```
