# Command execution and recovery

Read this page for Git/Sandbox recovery or saved-output examples. Current tool schemas, Host permission state and returned diagnostics decide what can actually run. This page grants no permissions.

## Shell and execution

Pass the selected shell's script body in `exec_command.cmd`, without wrapping ordinary commands in `powershell -Command`, `pwsh -Command`, `cmd /c` or `bash -c`. Use `workdir` instead of changing directories inside the script. Omitted `shell` and `login` follow the active Environment; a relative `workdir` resolves from the active Location.

On Windows the host prefers the bundled PowerShell 7 (`pwsh.exe`). If PowerShell 7 is unavailable the command reports an error. For Windows PowerShell 5.1 compatibility, explicitly set `shell` to `powershell.exe` and avoid `&&` and `||`. PowerShell uses backtick escapes and literal single quotes. `login:false` uses `-NoProfile -Command`; `login:true` uses `-Command`. Prefer `login:false` for self-contained automation that does not need a profile. Profile startup errors can precede a successful command: inspect `status`, `exit_code` and the actual diagnostic, rather than interpreting every stderr line as failure.

`yield_time_ms` controls the initial wait for output, not the execution timeout. On Windows it is normalized to 10000–30000 ms. `tty` requests an interactive terminal; `max_output_tokens` budgets returned output. A returned `session_id` may identify a running process or saved logs after completion; inspect `status` and `exit_code`.

Independent commands may execute concurrently, each with its own approval, process and cancellation ownership. Await commands with shared-file or earlier-result dependencies; Host does not infer script read/write dependencies.

## Git and Sandbox recovery

For Git operations in a repository below the workspace, set `workdir` to that repository root so Host prepares sandbox Git ownership compatibility for the correct root.

Workspace write access can still leave `.git` metadata read-only. If a necessary Git command encounters a Sandbox permission error, request `sandbox_permissions:"require_escalated"` with a short justification for that exact command only when the active approval policy permits it. Host applies the configured reviewer; do not ask for the same approval separately in chat. If approvals are unavailable, report the boundary and continue independent work.

Ownership trust (`safe.directory`) and filesystem write permission are different. Do not repeatedly change Git configuration to fix a `.git` permission error, set `safe.directory=*`, or change ACLs to bypass Sandbox. A local remote can run a separate receiving Git process, so command-scoped ownership configuration may not reach it.

A push can update the remote and then fail to save local upstream/tracking refs, even with `exit_code:0`. Inspect the diagnostic and observe the remote branch before retrying. If the remote update succeeded, repair only unfinished local tracking. Do not automatically repeat an operation whose effects are partial or unknown.

Filesystem, process and network authority come from the active permission profile. Paths inside `cmd` do not expand access. Tool request fields request review; they do not grant authority. Use structured workspace tools for ordinary file mutations and the admitted config API or native file tools for config changes/backups.

## Continue commands and read saved logs

Poll or send input with `control_command` using the original `session_id`. Empty or omitted `chars` polls new output. Non-empty `chars` writes to the same execution. Polls and stdin writes for one session queue in arrival order. Cancelling a queued write before it starts sends no input. Different sessions may be polled concurrently.

Set `terminate:true` with that `session_id` to stop the selected command, including a non-interactive command. Termination can proceed while an output poll is waiting. Check `termination` and `status` for the outcome. Saved logs remain readable.

Command output arrives in bounded byte windows (`max_output_tokens` budgets one window). When a command finishes in the foreground and exceeds that budget, `exec_command` returns both the head and tail with an inline byte-range marker, and `read_output` points to the omitted middle range. While a command is still running, pages are sequential and normal polls advance the live cursor. Pass the returned `read_output` to `control_command` to read omitted or remaining pages, or request a specific byte offset with `chars` omitted:

```json
{"session_id":123,"output_offset":0,"output_limit":4096,"max_output_tokens":2000}
```

Continue following `read_output` until `output_complete` is true (`has_more_output:false` and `local_evidence_truncated:false`). Explicit log reads leave the live poll cursor in place and use the same execution's saved bytes. `local_evidence_truncated` indicates that the retained log is incomplete. Session references can expire.

[Back to manual home](../en-US/index.md)
