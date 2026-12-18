# Memory

HBS separates directory-scoped **Project memory** from the grant-governed local **Personal and role memory library**:

- **Project memory** keeps preferences, decisions, and useful references for a specific project directory (isolated per worktree) and is shared across models in main HBS chats bound to that project. Conversations without a project never pick up another project’s memory, and external CLI agents use their own memory mechanisms.
- **Personal and role memory library** (**Settings → Conversation and sending → Conversation preferences → Memory and sharing**, or **Assistant hub → Memory → Memory and sharing**) manages cross-project personal collections and per-role private memories. You can grant read-only collection or entry access (pinning versions or excluding individual entries) to **ordinary main chats** (assembled read-only within a default 3,000-token whole-entry budget without writing to workspace files), Secretary roles, or `agentRuntimeV1` plugin roles, with per-recipient revocation, retroactive forgetting, and per-role Dream consolidation—see [Plugins and connections](plugins-and-connections.md).

## Managing project memory

Memory is enabled by default. You can ask the assistant naturally to “remember this convention,” “correct that note,” or “forget this,” and the agent may also organize clearly useful project details on demand without needing to edit memory every turn.

Manage the **Memory** toggle in **Workspace Settings** (or when creating a workspace after picking a folder). Toggle changes apply starting on the next user message; turning memory off keeps the file intact.

Use **View and edit** to open the Markdown editor and preview window (saved independently from workspace settings). When no memory file exists yet, choose **Add memory** to draft one—the file is only created on disk on the first nonempty save (opening an empty draft never writes an empty file). Content is stored in HBS’s private per-project memory directory on this device; put team-shared repository rules in `AGENTS.md` at the project root. An existing `.hongbaoshu/memory/MEMORY.md` is read as an initial read-only seed while subsequent saves go to private storage. Removing a note leaves past conversations and already-sent requests unchanged, and old history must never automatically restore forgotten entries.

## How the model sees memory

The Host automatically supplies fixed maintenance rules together with the current project memory path, status, and available content. Because the Host assembles these rules directly, “Memory” does not appear in persona presets, prompt modules, or Skills. Even before a file is created, enabled main sessions still receive the maintenance rules and missing status, and the model does not need to call `read` before using assembled memory.

Memory introduces no special tools: the model uses regular file read/write/edit/delete tools subject to active permissions, approval policies, user stop, and conflict checks—**Approve for me** never bypasses write approval for memory.

## When changes reach the model

| Situation | Behavior |
| --- | --- |
| Next user message | Re-reads the current file and toggle state |
| Further tool calls or automatic retries in the same turn | Keeps the memory snapshot from the start of the turn |
| Model updates memory successfully | Saves immediately; tool result enters the current turn and assembled memory refreshes on the next user turn |
| Manual or other-session edit | Applied on the next user turn (re-read explicitly if needed mid-turn) |
| Automatic compaction | Uses the current turn’s memory snapshot |
| Manual compaction | Reads memory under the active project and permissions (not required for memory to take effect) |

Fixed maintenance rules are system policy, whereas editable memory content is per-turn reference context—it never becomes new system instructions, permissions, or proof of tool success, and your current instructions and corrections always take precedence.

## Checking actual usage

Normal automatic assembly does not emit an extra “loaded” row. When the model reads or edits memory, the activity stream shows explicit read/create/update/delete memory entries and preserves real error reasons on failure.

In **Context & Session Lineage**, compare the turn’s snapshot against the current file (they can differ). If memory is unexpectedly absent, verify the workspace binding, the memory toggle, the running version, and assembly errors—do not infer availability from persona lists or model self-reports. See [Workspaces and files](workspaces-and-files.md), [Sessions and agents](sessions-and-agents.md), and [Plugins and connections](plugins-and-connections.md).

[Back to manual home](../index.md)
