# Settings

Open **Settings** from the bottom-left activity bar, `/config`, or **Search** (`Ctrl+K`, which indexes setting names, descriptions, and aliases without indexing your personal content or secrets; use **Quick Open** `Ctrl+P` for workspace files). Configure base themes (`light`, `dark`, `paper`, `eink`) plus built-in/extension theme presets (supporting separate light/dark themes, drag-and-drop `.json` theme import on Appearance, and `Ctrl+Alt+Shift+S` UI customization safe mode), reading width, UI language under **Settings → Language and region** (11 built-in languages plus installed language-pack plugins), default integrated terminal shell, chat navigation rail style (`capsules` by default or `fisheye`), notifications, and keyboard shortcuts. Manage registered workspaces, isolated worktrees, and archived conversations (`autoArchiveDays`, 1–3650 days) under **Settings → Workspaces**, **Worktrees**, and **Archived conversations**.

Use **Settings → Personal profile** to change your photo, full name, username and contact email. HBS crops your photo to a centered square and scales it down to 512 × 512 pixels if needed. Smaller photos keep their cropped size. These details stay on this device.

Under **Settings → Conversation and sending → Conversation preferences**, set how the AI addresses you, your occupation, preferred language, and custom instructions, or open **Memory and sharing** to manage personal memory collection grants; the same page also controls model picker channel layout (row vs dockable bar), attachment strip layout, collapsing long pasted text into snippet cards, and the turn edited-files summary bar. The agent needs your confirmation each time it changes conversation preferences (and follows your active approval mode for other supported settings).

## Window and startup, voice

- **Window and startup**: Configure **Hardware acceleration** (applies on restart and notes when overridden by `HBS_DISABLE_GPU`), **Floating assistant**, **Close button behavior** (hide to tray vs quit), and default integrated terminal shell. Built-in workbench modules (Browser, Diff, Terminal) can be enabled or disabled under **Plugins → Installed**.
- **Voice and recording**: Under **Settings → Voice**, select a microphone and run a live input level test (**Test input**), choose recognition language, configure Live Voice call defaults and global hotkey, set dictation push-to-talk / double-tap hands-free / click-to-toggle shortcuts and cleanup modes, manage the 20 most recent local clips (play, re-transcribe, copy, or clear) and **Voice dictionary** hotwords, or jump to **Agent → Capability routing → Voice** for STT, TTS (including cache policy), and Live Voice routes. Recording audio defaults (`mediaCapture.defaultAudioScope` and `mediaCapture.muteBrowserOutputWhileRecording`) are also managed in Settings.

- **On-screen** — Toggle this in the call menu before choosing a mode. HBS remembers your choice on this device. See [Groundcrawl](sessions-and-agents.md#groundcrawl) for microphone, screen sharing and annotation controls.

## Instruction prediction, style profiles and composer layout

Under **Settings → Conversation and sending**, you can also configure:

- **Prediction policy and prompts**: Override settings per scope (Global, Current workspace, Current session, or Plugin), including chat/plugin/learning/local-only toggles, model route, context mode, sources, reasoning, direction, count, single-call input budget, and five customizable prompt modules (next turn, completion, thinking, multiple, profile) with local preview and trial run. When full-context prediction reuses the active conversation’s model, credential, and protocol after a settled pure-text reply (with no hosted tools, mid-turn tool calls, or steering), the Host verifies the wire request signature and appends the settled reply plus prediction prompt so upstream prompt caches can be reused (subject to provider cache receipts).
- **Input style profile and learning review**: Keeps up to 120 local interaction samples per scope (distilling up to 60 per batch) with manual view, edit, summarize, and clear controls.
- **Composer layout**: Customize command placement (`bar`, `menu`, `more`, `hidden`), order, and shortcuts per surface, workspace, or plugin scope (storing overrides only); agent edits to `commandLayout` also require manual confirmation every time.

Project [Memory](memory.md) is configured per workspace in **Workspace Settings** rather than global settings or agent presets.

## Regex rules and bidirectional privacy vault

Under **Settings → Regex rules**, configure text-processing rules across six pipeline stages (`user_input`, `tool_read`, `prompt_projection`, `output_persist`, `display`, `tts`) with regex or dictionary matching, ReDoS safety checks, Markdown code-block skipping, four scoping tiers (`global`, `scene`, `workspace`, `files`), an interactive sandbox tester, and HBS/SillyTavern rule-pack import/export.

Rule actions support **Replace (`replace`)**, **Bidirectional Privacy Vault (`vault`)**—masking sensitive entities into session-scoped placeholders (`⟦Category#N⟧`) before sending to remote models or external MCP servers and streamingly rehydrating them locally (with `remoteOnly` opt-out for local models)—and **Hooks (`block` / `inject_context`)**. Three built-in packs ship out of the box (TTS cleanup enabled by default; official-document formatting and basic privacy vault opt-in), and plugins can contribute `regexRulePacks`. Weakening or disabling active `vault` or `block` rules via `configure_agent(target='regex')` enforces a one-way human approval ratchet.

## Browser and translation, accounts and autofill

Under **Settings → Browser and translation**, configure built-in browser defaults (default search engine, wide-page auto-fit, session retention, opening links in panel, and Edge/Chrome/CSV browser data import), webpage translation (default offline local zh-en NMT engine with optional AI model fallback and auto-translate rules), offline language packs, downloads, and browsing history. Saved site credentials and autofill live under **Settings → Accounts and autofill**.

## Storage and diagnostics

Under **Settings → Storage**, inspect local storage usage by category, expand session database details (history, deduplicated text/images, and compression savings), clear TTS or recent dictation recording caches, open data folders, and export a redacted local **Diagnostics** failure report bundle when troubleshooting.

To investigate slow model replies, look for `provider_timing` in the bundle’s `events.jsonl`. Each observed response has its own protocol and transport. `firstChunkMs` measures the time from sending to the first nonempty HTTP body chunk or WebSocket response event. `streamMs` measures the interval between the first and last chunks or events, which is zero for a single chunk. The first chunk may contain only metadata. See `first_output` for the first text, reasoning or tool argument delta.

## Version and updates

When you start HBS from source, the app shows a development label in place of the release version. Use the build date and commit identifier, when available, to identify the build.

Windows installations keep a permanent root launcher (`鸿宝书.exe`) whose `current.json` pointer switches atomically across `versions/<id>/` slots (preserving shortcuts and taskbar pins, retiring older slots only after startup confirmation, and logging installer/switch activity to `%LOCALAPPDATA%\hongbaoshu-workbench-updater\install.log`), and download changed blocks when possible. Open the update icon or **About and updates** to see the transfer size and whether HBS switched to a full download. You can keep working while HBS extracts and checks the new version in a separate folder. Choose **Restart and update** once it is ready. The first upgrade from an older installation prepares the new version after you quit. Leave space for both versions and the temporary extraction files.

Open **About and updates** for the application version, build date and commit identifier when available, and toggle **Get the latest updates as soon as they are available** to opt into preview/beta builds. Internal test packages have no automatic update feed; use the new installer provided by the maintainers. For installations with update support, follow the prompts on this page to check, download and restart; on Windows public channels, HBS verifies the Ed25519 signature on update manifests with its packaged public key and re-checks the exact installer identity and SHA-512 digest against the release feed before installing or quitting so replaced or withdrawn releases are never installed silently.

When tasks are running, the app offers to update or quit after they finish. To proceed immediately, choose that option with the arrow, review how many tasks will be interrupted, then press the main button. Use the clock in the activity bar to change or cancel the schedule. New tasks join the wait. Tasks awaiting approval still need your attention.

HBS checks the downloaded update again before installation. If several versions have shipped, **Restart and update** downloads the latest eligible release on your channel and asks you to confirm the new version before restarting. If the check fails, the app stays open so you can try again later.

On an ordinary quit, HBS installs the download only if it is still current and leaves the app closed. If the release has changed, was withdrawn, or cannot be verified, HBS quits and checks again on the next launch. On a slow connection, you can choose **Quit without updating**.

If a draft fails to save, you can return to the app or retry. Only an ordinary quit offers the option to discard unsaved input. Hiding the window in the tray leaves scheduled actions in effect.

## Saving, Undo and Runtime Logs

HBS validates settings stored in the same file together. If a change spans multiple stores, check which items were saved, which failed and which have an uncertain result. Reread the affected settings before retrying.

Changes made with `manage_settings` can be undone from the change card when a record is available, even after restarting. Undo preserves newer manual edits and reports conflicts. Changes to **Conversation preferences** and **Composer layout** always require your confirmation. Thinking display settings affect only what you see, and display preference changes from a background session apply to that initiating session.

Redacted, rotating logs are stored in `logs/main.log` in the app data directory. See the [FAQ](faq.md) for missing conversations, archived databases and startup recovery.

See [Settings reference](../reference/settings.md) for all keys and defaults.

[Back to manual home](../index.md)
