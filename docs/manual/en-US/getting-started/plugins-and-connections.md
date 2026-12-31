# Plugins and connections

Open the **Plugins** page (`Ctrl+Shift+X`) to browse the Marketplace, manage browser extensions and installed plugins, and configure standalone or plugin-bundled MCP servers. Seven bundled plugins—Browser, Browser Control, Desktop Control (enabled by default on Windows, opt-in on Linux), Terminal, Diff, Office Documents, and Secretary—install automatically on first launch alongside eight built-in skill sets (Writing, Generative UI, Image Generation, Video Generation, Audio Generation, 3D Generation, Local Model Authoring, and Plugin Authoring), preserving your disable/uninstall choices and data across app updates.

## Installing and updating plugins

- Browse the **HBS Marketplace** for plugins and MCP services, filtering by **All plugins**, **Popular**, or **Favorites** (local bookmarks persist even if an item later leaves the catalog). Bookmark rows directly or open a plugin’s **More** menu for **Repository**, **Report an issue**, **Copy plugin link**, **Report plugin (public)**, and **Report security issue privately** (disclosing only public catalog metadata, version, and immutable 40-character commit SHA). HBS caches the HTTPS catalog for six hours, uses ETags to check for changes, and falls back to the bundled catalog offline.
- Choose **Add** and enter `owner/repo`, a GitHub repository, a subdirectory or manifest URL, a GitHub Release or an HTTPS ZIP address. You can also choose a local directory or drop a folder or ZIP onto the page.
- **Browser Extensions** manages the built-in browser separately (network access is enforced directly by the Host without an internal request-policy extension). Import packages from Chrome or Edge, select a ZIP, a signed CRX or a folder, or install the latest stable release from **50 curated open-source extensions across 10 shelves**. Imports leave browser settings and userscripts behind. Featured and imported extensions check their original sources in the background for updates (prompting on new permissions), surface desktop notifications, and expose per-extension controls (**Pin to browser toolbar**, **Allow access to file URLs**, **Allow user scripts**, extension options, reload, and optional data removal on uninstall).
- In the details of an enabled theme, select **Preview theme**. Restore the previous appearance or close the dialog to stop previewing. **Apply theme** saves your choice for the current mode when light and dark themes are configured separately.
- New remote plugins use `auto-compatible` by default. Existing installations keep their update settings. Choose `manual` to review updates or `pinned` to keep a version. HBS checks periodically and when the app regains focus, wakes or reconnects; live update phases (`checking`, `preparing`, `installing`) block duplicate concurrent updates and abort safely if the local installation changed after the reviewed update check. Major changes, a higher host requirement, added permissions, new command hooks and local edits require attention (you can back up local edits to `local-backups/` before updating). HBS also periodically syncs the fixed-origin moderation ledger (`HOLD` / `SUSPEND` / `REVOKE` / `BLOCK`), hiding suspended/blocked catalog items and **automatically disabling revoked marketplace plugins and matching personal HTTP MCP connections** while preserving local data and credentials.
- Local directories outside the bundled set have `devAutoReload` enabled by default. HBS checks the built files on startup and while running. Change this in Plugin Details.
- If saving pending document edits fails during an update, the current page remains editable. Resolve the save problem, then retry the update.
- **Plugin contributions**: Extensions can provide isolated workspace/panel apps, workspace display channels (`workspaceSlots`), manual documentation chapters (`docs`), themes, stylesheets, language packs (mounted under **Settings → Language and region**), regex rule packs (`regexRulePacks`), modality providers (`modalityProviders`), settings, slash commands, read-only subagent roles, widgets, protocol adapters (including declarative catalog mappings), lifecycle hooks (command hooks require explicit user trust in Plugin Details), skills, and MCP servers.

## Local discovery and installation scope

Open **Capability discovery** next to the search field in Plugins. By default, HBS suggests a strong match when a task calls for a tool, a public capability that needs setup, or a local marketplace candidate. Matching uses the current request and attachment types. It reads no attachment contents and makes no network or model calls. A short hint may accompany the request to the current model. Check the actual version, configuration and permissions before relying on a marketplace claim.

- Pick **Manual queries only**, **Suggest strong matches** or **Expose admitted tools when relevant** for each surface. Dynamic visibility can affect request size and cache reuse for that turn. With scripting disabled, the agent can still search, inspect and call admitted tools through `access_tool_catalog`.
- Under **Match preferences**, enter a tool name, public capability ID or marketplace ID. Add comma-separated aliases and exclusions, or ignore the item. For example, add “hearing transcript” to `transcribe_media` and exclude “proofread”. Save your changes. Manual searches still include ignored items.
- Turn off **Include local marketplace suggestions** to stop proactive catalog matches, enable **Reduce repeated suggestions** to curb repeated hints, or turn off **Sync marketplace catalog automatically** to stop scheduled and wake-up checks. Manual refresh and installed plugin update policies remain available.

The marketplace defaults to **Install only**. A marketplace install via a chat card or an agent in chat defaults to the current conversation. Before installing, you can choose a surface, a persona or the global default persona. **Register provider only** keeps declared capabilities available for configuration without exposing the underlying MCP tools to chat. Existing routes, data permissions and schedules stay unchanged. Connect an account separately if needed.

Open **Dependency repairs** in capability details to check package sources and affected consumers before installing selected dependencies together. Resolve missing or ambiguous sources first. For a controlled local stdio declaration, you can authorize a single automatic installation on the next check. A change in the source or dependency revision requires another review. Verify the service and complete the binding after installation.

## Shared capabilities and adapters

Open **Shared capabilities and adapters** under capability routing or in plugin details. Check the target interface, select a provider, and authorize each page, Chat or background task separately. A locally launched program may still use the network. Revoking access removes pending results for that grant.

Create a local draft or ask the configured extraction model to propose one. Generation reads the selected service interface and consumes model usage. Check the mapping and units against independent examples. A live test calls the service and may incur usage. Subsequent field conversions run locally.

Preview the file before exporting one or more adapters. Share reviewed declarations and synthetic examples only. Install the resulting plugin directory in the new environment, supply missing targets, check the interface and grant access again. Compare conflicting upstream changes with local edits or restore the previous draft. Check uncertain external operations before retrying.

## Plugin background tasks

Expand a task in plugin details or under Background in the task center. Review its purpose, model and service before allowing manual, scheduled or plugin event triggers. Schedules process submitted data. Work continues when you close the plugin page. If you exit the workbench, recovery starts the next time it opens.

- Use Routing to select a model. Task choices take precedence over plugin and global defaults. Disabled capabilities and local restrictions still apply. The local model setting covers host requests. Bundled services may use their own network connections.
- Pause suspends new inputs and further processing. Stop run targets one execution. Check unconfirmed jobs before trying again. Revoking access removes host copies and results. External work may continue. Updates and disabling the plugin require a new grant.
- View results in the task center or reopen the plugin. Optional Secretary notices report completion. Usage can be filtered by installation and task, and is retained when task history is cleared.

## Secretary and Unified App Connectors

- **Unified app connectors and multi-mailbox management**: Manage external account connections via OAuth or local CLI—Google (Gmail, Calendar, Drive, Contacts via system-browser OAuth or `gws` CLI), Microsoft (Outlook Mail, Calendar, OneDrive, Contacts via OAuth), GitHub (OAuth or `gh` CLI), IMAP/SMTP email presets (Gmail, Outlook, QQ, 163, Feishu, Tencent Exmail, or custom), and OAuth MCP servers—with incremental scope upgrades. Secretary can manage multiple concurrent mailboxes by ID, address, or label (aggregated inbox search, per-mailbox `read_only` / `confirm` / `autonomous` decision modes, and direct-send rules) and surfaces Host-local confidential credential cards in chat for email or managed site sign-in without sending secrets in message text.
- **Proactive research, time zones, and automations**: Opt-in background monitoring covers email, GitHub, and calendar (default 300s interval), with separate **Digest time zone** and **Research quiet hours time zone** controls (Follow system or searchable fixed IANA zones) and per-matter mute/stop controls. Scheduled plugin automations support single `dry-run` previews, scoped authority, and four-question run receipts.
- **Reply suggestions, command picker, and editable proposals**: Secretary’s composer includes **Suggest a reply** plus a document-bound **Choose command** / **Composer layout** menu (supporting pinned shareable personal templates; scoped prediction policy and learning live under **Settings → Conversation and sending**, and scoped plugin model selection under [Models and channels](models-and-channels.md)). Sensitive outbound actions surface editable action proposals (editable fields and batch item selection) before confirmation. Secretary also supports automatic memory distillation (`secretary.autoDreamEnabled` / `secretary.dreamPrompt`), and three approval modes (`autonomous`, `approve_for_me`, `strict`).
- **Chat activity duration**. In the assistant profile or **Settings → Extensions → Secretary**, follow the channel, select 5, 30 or 60 minutes, or enter a custom duration. Unknown channels default to 30 minutes. The timer starts when a chat turn finishes. Background reports do not extend it. Active chats keep tool exchanges and use host compaction as needed. You can select a separate summary model.
- **After cooldown**. The default history budget of 4096 estimated tokens covers up to 6 activity entries and 12 visible messages. Adjust each setting independently. Zero disables the corresponding content. Pending work is restored separately. Longer messages may appear as references. Ask the assistant to look up the original message, a checkpoint summary or a tool result. Cooldown and compaction preserve the chapter. Activity duration does not guarantee a cache hit.

### Inspect context and runs

Open **Context and runs** from the chat’s **More** menu or contact profile. To investigate a specific reply, right-click its bubble and choose **View requests**.

- **Next preview** estimates the next assembly from current settings. Expand instructions, persona, tools, dynamic additions, compaction and approval rules. Previewing makes no model call. When an activity reuses its baseline, new memory selections take effect on refresh.
- **Requests** shows the model, message range, tools and usage for each sampling attempt. A single reply can involve several requests. Open one to see content verified against the host’s records. Unverifiable content appears as an index. Totals use final usage reports. A dash means unknown. Text estimates exclude images and other attachments.
- **Activities** expands the current chapter by activity, listing compaction checkpoints and summary ranges and letting you inspect visible turn messages and tool call arguments/results (rechecking current tool permissions, hidden status, and memory revocations on each open).
- **Background** shows routine runs, the **Follow-ups** ledger (source, timestamps, linked matter counts, and notification state, reading authorized source content only when opened), notifications, and auxiliary model activity. Open a routine run to review delivery and coverage. Text reminders and structured GitHub checks can complete without model calls.

### Manage personal memory and role access

Choose a recipient in **Assistant hub → Memory → Memory and sharing**, or open sharing from role settings or **Settings → Conversation and sending → Conversation preferences → Memory and sharing**. Each Secretary role and `agentRuntimeV1` multi-role plugin instance isolates its own private memories, chapter timelines, Dream learning, and prediction feedback (keeping invalidated role memories isolated), while new chapters continue using the same role’s memories.

- **Profile**. The chief uses the configured name and reply language by default. Occupation and instructions require separate choices. Specialists can override the name and language or turn off profile inheritance. Profile and long-term memory have separate switches.
- **Collections**. Add an entry to a personal collection and grant read-only access to the chief, a specialist, ordinary main chats or a plugin app. Collection grants cover future entries. Individual grants may follow changes or pin the current version. Independent copies belong to their destination. Reinstalled apps require new grants.
- **Selection**. Choose private, shared, both or off. The default budget is 3000 estimated tokens. Whole pinned entries take priority. Authorized tools can retrieve entries outside the budget. Expired entries and conclusions awaiting review stay out of automatic selection.
- Expand **Access and usage** on an entry to review the versions used by each recipient and revoke access individually. Excluding an entry from a shared collection preserves access to the rest of the collection and future entries.
- **Removal**. Removing an entry stops active use. Revoking a grant leaves independent copies intact. Forgetting previews the impact before removing known versions, copies and derivatives and excluding associated records from learning and replay. Original chats remain visible to you. Separate backups, third-party storage and previously sent requests are outside this operation.

### Choose how each role learns

Open **Role learning & persona** from role settings or **Assistant hub → Memory → Memory consolidation & prompt**. Select a role and open **Role model & learning scope** to override the Secretary default model, require local inference, or choose sources and outputs. The panel shows the effective route and model issues. Parent local-only restrictions still apply.

- By default, each role consolidates daily while idle, only when it has new evidence. Choose a time and zone, after activity, a sample threshold, or manual only. Starting a chapter respects the automatic consolidation switch.
- Reuse of prediction edits is off by default. It also requires prediction learning and profile access. Only verified edits sent to this role qualify. Unchanged suggestions, local-only prediction data and other profiles are excluded. Writing style is used for suggestions in the original conversation only. Service preferences guide the role’s replies. Resetting the prediction profile suspends linked learning results for review.
- Write a persona module or copy expression text from a preset. Changes stay private to this role. New learned modules wait for approval by default. Automatic changes take effect at the next activity or compaction rebuild. Open an entry to inspect sources, disable, lock, edit, restore or forget it. Restoring locks the result. Skill candidates cannot run on their own.

### Ask the secretary to follow up

Try “I’m going to Tokyo next week. Tell me if the meeting changes and remind me on Wednesday morning to prepare my slides.” Once the secretary has calendar access and identifies the meeting, a reminder relative to that meeting moves with it. The separate Wednesday reminder keeps its own time. An unavailable calendar check leaves the meeting status uncertain. You can ask about the trip in another secretary conversation.

In an ordinary chat, choose **Share with assistant** on a message. Check the recipient and the selected text or filename, then choose a new follow-up, a reminder or a link to a follow-up in that chat. The shared item retains a reference to the original message. One-time reminders and routine checks can also run independently.

Use **Add → Recent activity and routines** next to the message box to review progress, next steps and sources. Open a follow-up to edit, reschedule, pause or resume it. Completing or cancelling ends the follow-up. Shared work can continue. Clearing read activity keeps your requests. Permanently deleting a source chat invalidates references to it. When deleting chats individually, you can also cancel linked follow-ups. **Forget follow-up** removes dedicated content and links while keeping independently stored chats, documents and usage records.

### Monitor a bounded time window

Create a routine under **Recent activity and routines**. A text reminder sends its body directly without a model. Choose **Agent inspection** for research or **Read-only GitHub monitoring** for repository activity.

For seven checks, set the first occurrence to 12:30 and the end to 13:00, repeat every five minutes and include both endpoints. Add a start message and enable the closing report. You can also specify an occurrence count.

- Enter one `owner/repo` per line. Anonymous access covers public repositories. For a private repository, add it to the Secretary work account, select that connection and explicitly allow the listed private repositories. Browser and CLI logins do not grant background access. Review the plan if credentials change.
- Choose pull requests, issues, comments, reviews and inline comments. Exclude accounts as needed. **Check background access** shows role and scope constraints. Website and API access use separate domains, `github.com` and `api.github.com`. A plan without a usable route is saved paused.
- Missed checks are combined by default. An expired plan checks only available records in its original window. You can also skip missed checks. Inspect coverage by source and look for unresolved membership labels.
- Paused routines can resume. Stopping is final. Stopping or deleting a plan retains the run log. To remove that log, choose **Clear run log** after stopping. Chat and recent activity are managed separately.

### Choose sources and notifications

Open **Collaboration and discovery** in **Recent activity and routines**.

- **Independent** uses secretary conversations and material you provide.
- **On demand** is the default. It accepts explicit shares and authorized results. Ordinary chat text stays outside automatic analysis.
- **Proactive discovery** reviews new messages in your chosen sources after activation. Choose ordinary chats by workspace or select individual chats. Set the interval and local hours. To include older messages, choose **Review past messages once** and specify a range. You can cancel a pending review. Configure the model, reasoning and local-only restriction under **Auxiliary models**. Analysis consumes model usage. Open **Suggestions** to review the evidence, accept a new follow-up, link an existing one or dismiss the suggestion.

In **Follow-up notifications**, choose record only, a daily digest, messages or calls. Individual follow-ups can override the default. Follow-ups observe workbench quiet hours. Proactive research uses its own schedule. Delivery can be delayed while the device is asleep, offline or the desktop app is closed.

Open **More message actions** or right-click an update to review its source and delivery. You can also Tab to a message action and press Shift+F10. Muting or deferring a notification keeps the follow-up running. On research messages, **Stop watching source** disables proactive research for that source. Proposals still offer their confirmation, editing and dismissal actions in the conversation.

## Connecting an MCP server

Open **Plugins → Add** (or click an installed MCP card / **Configure** inside **Agent → Tools**) to create or edit a standalone server, inspect tools, or manage sign-in. Local servers use `stdio` (`configure_service` `runtimes` lists Host-provided runtimes including bundled Node, `plainEnv` holds public env vars, and `mcp-env` credentials go through secure input). Plugin-bundled MCP servers support host-side enable/disable, credentials, and endpoint overrides without modifying read-only packages; `delete` removes standalone definitions while preserving shared credentials, downloads, and plugin data.

When installing an HTTP MCP service from the Marketplace, a warning can indicate that the configuration was saved but the connection could not be confirmed. Check the installed MCP entries, including the server name, address and account, before trying again. The service has not been bound to the default role. Multiple accounts can share an address.

Complete any required sign-in and mount the intended connection (`mount` overrides persona selections and applies on the next turn); you can also type `/mcp` in the composer to lazily connect an admitted server for the current turn, scope tools, or preview and insert external prompt templates. Signing in does not replay an earlier failed operation, and signing out clears local OAuth tokens or header bindings while keeping public settings. Check the service status and tool list separately.

## Search and agent management

Remote MCP connections use Streamable HTTP and the application proxy. HBS negotiates `2026-07-28` first and supports earlier 2025 and 2024 revisions. Unauthenticated remote MCP servers automatically enter sign-in state on `401` challenges; OAuth supports RFC 7591 dynamic client registration, client metadata URLs (CIMD), and pre-registered clients. Built-in search providers include Brave, Exa (API key separate from Exa MCP), Serper, and Tavily with read-only fixed endpoints (Bing and Mock are retired from the normal list while retaining existing config/keys). See [Models and channels](models-and-channels.md) for search routing.

If a remote MCP tool disconnects and reports an unknown outcome, the action may already have taken effect. Check the destination file, submission history or service state before retrying. HBS only resends a tool call after reconnecting when it has reliable evidence that a retry is safe.

| Configuration task | Tool |
| --- | --- |
| Personas, prompts, hooks, regex rules, prediction policy, personal command declarations, and search/image/video/3D/voice/interactive-view/decision capability routing | `configure_agent` |
| Model channels, credentials, local generation registrations, and subscription sign-in | `configure_provider` |
| Search providers and local/remote MCP services | `configure_service` |
| Local Ollama service and models | `manage_ollama` |
| Marketplace/local plugins, `prepare_authoring`, `export_theme`, `generate_language_pack`, and public plugin `settings`/`set_settings` | `manage_plugins` |
| Install, update, discover, and read skills (including relative UTF-8 `resource` files) | `manage_skills`, `skills_list`, `skills_read` |

These tools follow the active approval policy, and updates preserve local edits and installation identity. Switching to a built-in theme clears any active extension theme (undo restores both).

Use `/skill` to select an enabled skill. To test a specific search provider, save its configuration first and click **Test** (or run `configure_service` `test_search` with `providerId`); testing a saved provider leaves your default selection unchanged.

## Browser companion

- **Connect Chrome / Edge**: Attach to an already-open Chrome or Edge browser without closing it or exporting encrypted cookies—either via extensionless official Chrome DevTools Direct Connect on Chrome 144+ (`chrome://inspect/#remote-debugging`) or via the per-tab Companion Extension (user-level Native Messaging bridge registration, isolating all unapproved tabs).

## Windows desktop control

On Windows, Desktop Control runs the manifest- and SHA-256-verified native `hbs-cu-sidecar.exe` with standard user privileges by default. You can control regular windows and start Live Voice without granting administrator access. When sharing your screen, choose the display or window to share.

Windows may ask for confirmation (UAC) when you control a window running as administrator. In Full Access mode, the current session can reuse temporary access until a restart. When HBS prompts you, you can allow just the current action. Only an explicit choice to allow persistent access sets up the hash-bound helper that survives restarts. View, update, or revoke access in **Settings → Extensions → Desktop Control**.

### Manual browser verification

For a specific browser, name it in the task, for example “Open Microsoft Edge and search the store for a desk lamp.” During desktop control, HBS can recognize certain press-and-hold verification pages in external browsers. Complete the verification yourself in the original tab and leave that window open.

When HBS can confirm that the same tab and address are usable again, it can resume the task. Switching windows or tabs, changing the address or stopping the task can end the wait. If the task stays paused, check the active page and tell the assistant where to continue.

## Linux desktop control

Enable Desktop Control in Plugins. On X11 and Wayland, HBS can use AT-SPI to find controls, click buttons, select checkboxes and enter Unicode text. It can also request an installed app by desktop ID. Observe again when a control changes.

- **X11** supports single-window capture and local crops. For coordinate clicks, scrolling, dragging and shortcuts, focus the window and keep the target point unobstructed. The input shield applies to accessibility actions.
- **Wayland** can inspect controls without sharing pixels. For images, select a window or monitor in the system picker. Keep access view-only unless you want to allow remote interaction. A shared monitor can include other apps, and keyboard input goes to the current focus. The desktop manages sharing indicators and input. HBS leaves your keyboard and pointer available. Pausing, stopping and ending the turn close sharing. The desktop can decline focus or sharing requests.

On Ubuntu, install `at-spi2-core`, `gir1.2-atspi-2.0`, `python3-gi` and `python3-pil`. X11 also needs `python3-xlib`. Wayland sharing requires the desktop's `xdg-desktop-portal` backend, PipeWire, `gir1.2-gtk-3.0`, `gir1.2-gstreamer-1.0`, `gir1.2-gst-plugins-base-1.0`, `gstreamer1.0-plugins-base` and `gstreamer1.0-pipewire`. ScreenCast supports viewing. Input also requires RemoteDesktop. Tesseract is optional for local OCR. These system components are independent of the document interpreter.

## Office documents

The Office plugin handles Word, Excel, PowerPoint and PDF files. Windows prepares managed Python and the Collabora Office conversion engine on first use. Linux and macOS preview builds include Python and use an installed copy of LibreOffice for page layout, export and recalculation. Conversion uses a private profile and a working copy.

Ask the assistant to edit a specific paragraph or slide object, save a copy and list what changed. For Excel, specify the inputs and results you want to compare. For example, “Try unit prices of 80 and 100, compare net profit and keep the original workbook.” Dependency analysis may miss indirect references, so check the recalculated values. Review the actual pages for possible overflow or blank pages flagged by layout checks. In some engines, negative bars can appear on the wrong side of zero. HBS disables inverted fills in affected previews to preserve the sign. Colors can differ from Excel, and the original setting stays in the file.

You can request editable Excel charts or changes to a chart’s embedded workbook in Word and PowerPoint. For example, “Bind the second series to the budget column, preserve all other charts and cells, and compare the chart cache with the source data.” Checks flag potential contrast and overlap issues involving theme colors, conditional formatting and grouped shapes. Review external data, complex rules and the final layout separately.

On Windows x64 and Linux, the assistant can inspect a page, shape or cell range directly, follow formulas across sheets, refresh existing Word contents entries from bookmarks and preview title sizes. Native sessions on Linux require a system LibreOffice installation with UI resources and its matching Python UNO bridge (`python3-uno` on Debian or Ubuntu). Check line breaks and pagination in the target environment when fonts differ. Keep the original when rebuilding an entire index. Its entries and layout may change. Printed labels can differ from page positions in the editor and PDF. When prompted to send previews to a model, check the files and destination. Protect temporary previews and checkpoints in the workspace like the source document.

Scanned PDFs use Windows OCR on Windows and Tesseract on Linux and macOS. Install the relevant recognition languages, such as `eng` or `chi_sim` for Tesseract. Check the output against the original pages. The source PDF remains unchanged.

## Plugin Documentation

- Every installed plugin with a package-root `README.<locale>.md` or `README.md` displays a **Documentation** tab inside its Plugin Details dialog.
- Workspace plugins can declare `contributes.docs` in `extensions['com.hongbaoshu']` to register structured Markdown guides under the **Extension guides** section of this manual (and **Search** `Ctrl+K`) whenever enabled.

[Back to manual home](../index.md)
