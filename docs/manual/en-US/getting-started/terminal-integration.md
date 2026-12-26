# Terminal integration

Open **Terminal** from the workbench menu or press Ctrl + backtick. HBS reuses an available terminal associated with this conversation or opens one; switching panels, hiding, or resizing never recreates the process. Use the instance menu to switch terminals or start another detected local shell (shells whose version cannot be read show as unknown and remain launchable). Configure the default interpreter under **Settings → Window and startup → Integrated terminal → Default shell**; changing it affects new terminals only and leaves running terminals and AI command tools unchanged.

In a workspace with several roots, new terminals show a directory list below the prompt. Select a directory or press Alt and its number at an idle prompt; HBS waits for the shell to confirm the directory, collapses the list after the first command while keeping Alt + number active, never injects `cd` into running or interactive programs, and shows **Current directory unknown** when the filesystem path cannot be verified. Switching directories here leaves the conversation and file panel in their current workspace.

## Running a code block

Choose **Run** on a command code block (`shell`, `bash`, `sh`, `powershell`, `pwsh`, `cmd`) to execute it in a terminal (requires the interpreter and enabled Terminal plugin). HBS prefers an idle instance with the same shell, conversation, and workspace, and opens a new terminal when a program is still running, waiting for input, or in an unknown state. To always isolate runs, set **Settings → Window and startup → Integrated terminal → Terminal command behavior** to **Create a terminal for each command**, or choose **Run in new terminal** on a block. On Windows, `powershell` and `ps1` use the bundled PowerShell 7 by default. To run these blocks in 5.1, select **Windows PowerShell** as your default terminal. The `pwsh` tag always requests PowerShell 7. Linux and macOS support installed Bash, Zsh, Fish, `sh`, and `pwsh`, preferring a recognized login shell automatically. Ask the AI for one command per block without prompts (`$`, `PS>`) or output.

The code block and terminal show the same execution. Expanding output or opening in Terminal does not rerun the command; **Run again** starts a fresh execution after completion. Single-line PowerShell commands enter literally so `↑` recalls them in history. While running, use the input field to send stdin to the program; no new output does not guarantee the program has exited.

- **Interrupt** sends Ctrl+C to the program.
- **Stop** ends the shell and keeps its output available.
- **Clear** clears the display only; **Close and remove** / removing an instance removes it from the list (leaving an empty state until you create or explicitly open a terminal). Both leave disk logs intact, and the More menu provides Export and log-directory shortcuts.

## Referencing output

Quote a selection or the latest command output into the composer; **Ask AI** adds the same quote with a default prompt when the draft is empty. Neither sends automatically. References from earlier code blocks stay isolated from later commands in the same terminal.

When the right Terminal panel is open, its visible terminal is associated read-only with the current conversation (hidden panels never associate with other conversations, and draft-session associations migrate before the first message). Ask the agent to use `read` on `hongbaoshu://terminal-output/selected` for the latest associated command output, or supply the fixed `hongbaoshu://terminal-output/…` address from a quote to read that snapshot. Long results provide `nextPath` and `nextOffset`, and readback metadata includes stable terminal ID/name plus execution ID and command when known (different URIs denote distinct snapshots, not new terminals). Output addresses are read-only analysis data and cannot send input, rerun, or interrupt commands. Restoring saved output after a restart does not restart the process.

Agent-invoked commands (`exec_command` / `control_command`) run through the Host command broker with independent approval, sandbox policy, and bounded log readback.

## Bundled plugin updates

The bundled Terminal plugin syncs updated code automatically on restart while keeping its enabled state and data; uninstalled plugins are not reinstalled automatically, and disabled ones remain disabled until re-enabled.

See the [command guide](../../tool-guides/commands.md) for command logs and continuation.

[Back to manual home](../index.md)
