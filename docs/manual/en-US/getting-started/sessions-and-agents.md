# Sessions and agents

HBS saves conversations and run history on this device. Archiving hides a chat from the active list. Restore it from archived conversations or delete it there. Clearing the model context and deleting chat history are separate actions.

Editing a sent message rewinds the conversation to that point. Fork first to keep the later messages in the original conversation. Rewinding leaves files on disk unchanged. Once the session accepts a new user message, you can no longer undo the rewind. If a turn stops abnormally or after a crash, HBS shows a **Previous run was interrupted** banner so you can inspect settled tool results and choose **Continue from interruption** manually without replaying uncertain operations.

During an automatic retry, hover over, focus or tap the information icon for the reason. If a reply is interrupted, open **Diagnostics** to inspect the original error. When both actions are available, continuing picks up after completed steps and retrying resends the failed request. Both actions may incur additional charges.

## Sending, composer commands, layout and queuing

After selecting Compact, Goal, or a Skill, continue typing after its command capsule (click `×` or press Backspace at the start of the body to remove the capsule while keeping your text and attachments).

- While a reply is running, queue the next message or steer the active turn when available. In the queue, use the arrow to steer or send immediately, the pencil to edit, or the trash icon to cancel. A queued `/compact` runs after the turn ends; add instructions such as `/compact Keep the API decisions` to guide the summary.
- Type `/explain` followed by the text you want to understand, or attach a file and choose `/explain`. Press Enter to prepare an editable draft. Review it before sending.
- Use `/predict` (`Ctrl+J`) to trigger smart instruction prediction or draft completion for the active surface. Use `/mcp` to open the scoped **Turn MCP** picker: servers connect lazily only after selection, letting you bind servers/tools for that turn or fill, preview, and insert MCP prompt templates into your draft without changing long-term preferences.
- Right-click the composer footer, open the `+` menu, or visit **Settings → Conversation and sending → Composer layout** to customize command placement (`bar`, `menu`, `more`, `hidden`), order, and shortcuts across scoped layers (`global`, `main`, `side`, `secretary`, `surface@workspace`, `plugin`, or `session`), storing only overrides.

## Dictation

Click the microphone or use the dictation shortcut. Stopping normally previews the transcript in gray at the original cursor or selection. Press `Tab` or `→` to insert it into the draft, or `Esc` to dismiss it. You can undo the insertion. Check incomplete transcripts before use. Direct send requires the explicit original-dictation action and a complete final transcript. A leading slash is escaped to keep commands literal.

Choose a mode in voice settings. Faithful dictation adds no generative request. Cleanup, rewriting and intent extraction produce editable suggestions. Use `Alt+[` or `Alt+]` to switch back to the original. Live enhancement can make extra requests for stable segments. Remote review sends text and permitted hints to the selected model. Configure the audio recognition channel separately.

Manage recent recordings, personal or project terms and explicit corrections independently. Recordings retain the original transcript. Unaccepted suggestions stay out of prediction history. Assistant and plugin review requires an enabled extension setting and an explicit review model.

## Groundcrawl

With desktop control enabled, you can ask the agent to operate your computer directly in chat. To talk while it works, open the call menu in the composer.

- **Voice control** lets the call assistant ask the session agent to take screenshots as needed and operate your desktop. With Realtime, you can keep talking or update the task as it runs. For example, say “Hold off on saving and change it to blue.”
- **Live view** lets a video-capable model follow changes on a shared screen or window. Try “When the progress bar finishes, circle the Save button.” If the window you selected is no longer available, choose a new source once the call connects.

Choose **Voice** or **On-screen** replies in either mode. On-screen replies show text without spoken playback. You can still use your microphone. Switching replies leaves screen sharing unchanged. The call menu remembers your choice for future calls. Changes during a call apply only to that call.

A circle drawn over the screen is temporary. To put a shape in a file, name the application and canvas, for example “In Windows Paint, draw a solid red square on the canvas.” With desktop control available, the assistant can use Paint’s own tools. Save the drawing in Paint to keep the result.

### Live voice/video calls, read-aloud and dynamic island

- **Multi-channel live calls and read-aloud**: Start a live call from the toolbar, global shortcut (`voice.live-call`), or an agent `request_voice_call` invitation across Google, OpenAI, Meta Muse, Qwen, xAI, and Doubao Voice routes, with optional screen, window, camera, or browser-tab video and target-audio sharing, `card` vs `bubbles` transcript views, and `persistent`, `memory`, or `transcript_only` recording modes. Message toolbars also offer reply read-aloud via configured TTS routes (DeepSeek, MiniMax, Xiaomi MiMo, Google, OpenAI, compatible endpoints, or plugin speech providers).
- **Top dynamic island and silent watch**: While a live call, `live_watch` screen watch, or desktop control session is active and the main window is unfocused or minimized, a content-protected always-on-top island capsule provides quick mic, speaker, shared-audio, video, hang-up, stop-watch, and desktop pause/resume/stop controls plus one-click return to the owning chat.
- **Continue work during a call.** In main chat, use `/goal` with an objective and a stopping condition. In a call, say “Start a persistent goal” followed by the task. Check the goal bar to confirm. Conversation and progress reports leave the objective active. Pause or end it in the goal bar.
- **Observe while working.** The main agent controls the tools. It can monitor an authorized window or tab in the background and request a summary, image or recording for review. Conversation can stay in the call. Use a recording to check brief changes that live sampling might miss.
- **Review evidence.** Start `live_watch` with `delivery=collect`, then use `read` with the returned `watch_id`. Set `include_frame=true` for the historical frame near the report. Starting a new watch, stopping or revoking the share retires the reference. For recordings, use `media_read` to check metadata and select a time range. Some providers still receive the original file.
- **Review a clip.** The recording receipt lists available readers. When frame extraction is available, local change detection reports adjacent source timestamps in `candidateFramePairsSec`. An empty or unavailable list cannot rule out a problem. Leave some context around a change when trimming. A model with image input can use `extract_keyframes` to inspect selected frames. With an explicit Media understanding route, `media_read` accepts a `review` question. The app sends the locally trimmed clip to the configured model and returns text and a receipt. Omitted tracks and time ranges include all. The additional inference is metered separately. Where available, a unique `task_handle` lets independent work continue during review. Omit it to wait, or use `wait_for_tools` and check the assessment before dependent steps. In a script, put the handle on the outer call.
- **Local media tools.** Some frame extraction, editing and conversion operations need FFmpeg. HBS does not download it at startup. To check availability, run `ffmpeg -version` and `ffprobe -version` in a terminal. For these features, install a distribution that includes both tools and make them available to HBS on the system path. Metadata-only requests can still report the file name and size if `ffprobe` is missing. The result flags the duration and tracks as unverified.
- **Locate changes.** Use `times_only` on `extract_keyframes` to locate candidate times without images. Scene sampling pairs adjacent frames across strong changes and falls back to interval sampling. Check a short range against the original frame timestamps for precision.
- **Independent observation during calls.** By default the agent reuses a covering call. When authorized, `observer=routed` opens a separate, potentially billable observation on the configured Live route. For an exact shared target it reuses only frames and forwards no microphone or call audio. Pass the last `report_count` as `after_report` to fetch updates. Missing reports do not establish success.
- **Plan ahead.** On routes with async tools, the model can plan while a script runs. Short scripts wait for results by default. Opt into overlap with `task_handle` and use `after_success` to order predictable follow-up scripts. Results arrive automatically. If blocked, wait for the relevant handles and check the results. Where available, call `wait_for_tools` alone with `until:"first"` to resume on one result while other tasks continue. Automatic continuation keeps the goal policy anchored and cannot send call invitations.
- **Carry work across replies.** Automatic continuation of the same goal keeps an authorized Windows window recording available for checkpoints or stopping, and lets the agent read an existing background watch by ID. Input control ends each turn and permissions still apply. Camera, full-screen sharing and elevated recording are excluded. Background command notices carry status, with output available on demand. Pausing, ending or replacing the goal releases its recording and watch. Start them again after resuming.
- **Choose a call channel.** Gemini API uses Live Interactions for `gemini-live-duplex-1` and a separate protocol for `gemini-live-1`. The duplex model may delay or omit tool calls. GPT-Live client delegation conveys a task identifier. Use the main model’s desktop tools for input on that route.

## Persona packages, personal commands and local automations

Under **Agent → Personas and prompts**, import or export native HBS persona preset packages (`hongbaoshu.personaPresetPackage` `.json`) into the asset pool, current preset, or a new preset.

Under **Agent → Skills and workflows → Skills**, choose when each surface receives a skill description. Use `/skill` to select writing improvement, proofreading or reformatting manually. Plugin authoring, local model adaptation and an installed Context7 skill appear when the model searches for them. The main chat estimate counts initial descriptions only. The complete catalog also includes names, identifiers and scopes.

Manage personal or workspace-scoped command assets under **Agent → Skills and workflows → Personal commands**. Commands support eight action types—text templates (with `$ARGUMENTS`, `$1`–`$9`, named parameters, local validation, and expansion preview), skills, host actions, plugin actions, workflows, shared capabilities, background tasks, and automations—along with JSON import/export and opt-in sharing of text templates with plugin and Secretary command pickers.

To run on a schedule or event, configure a **Local binding** on the command: run manually or execute a live **Trial run**, then explicitly enable schedules (one-time, interval, or timezone-aware daily) or workbench events (`TurnEnd`, `PostToolUse`, `PostCompact`), with pause, resume, revoke, and run receipts. `configure_agent(target='command')` manages declarations only and never grants or triggers automations.

## Dual-model collaboration and goals

Choose **Dual-Model** in the model picker (or click its gear icon for **Agent → Dual-Model**) to pair a read-only planner with an executor, setting reasoning effort and service speed separately. The planner answers questions directly or hands a self-contained plan to the executor under the session’s permissions; blockers, repeated check failures, mid-turn user additions, or review checkpoints automatically return control to the planner.

Use `/goal <task>` (or ask in main chat) to track multi-turn work; ordinary multi-step work stays in one turn, and agents explain why and ask before creating a persistent goal. Goals have no token, turn, or duration limit. Pause (which interrupts the active turn and reports background task stop status), expand the full goal in place, jump to pending approvals/questions, resume, or cancel from the goal bar above the composer; cancelling keeps chat, goal history, and generated files, and completed goals exit the bar automatically. After restarting HBS, review progress and resume when ready. Turning off the **Create goal** tool pauses automatic continuation for existing goals.

## Finding and exporting conversations

Use the navigation rail to preview or jump to a previous turn. Scrolling inside the rail moves only the node list; fade edges indicate additional turns, scrolling past the earliest loaded node fetches older history on demand, and Arrow / Page Up / Page Down / Home / End / Enter navigate by keyboard. Settings lets you choose clustered capsules or fisheye ticks and move the rail to either side.

The conversation menu lets you copy a local link (`hongbaoshu://session/<id>`), copy Markdown or export a Markdown file. A link opens the local record on this device. Share the exported content when another device needs a copy.

An agent can search previous conversations (excluding the current session, including archived ones) on request. Access across workspaces requires confirmation. Results include message text, attachment names and brief activity, excluding raw reasoning, full tool output and attachment contents; retrieved history is untrusted reference material rather than new instructions, and unread history never enters model context automatically.

## Subtasks and tools

Agents can delegate, continue, inspect and interrupt subtasks within the inherited tool and permission scope. With explicit permission or the coordinator role, they can delegate directly. Otherwise they first explain the proposed split and wait for approval. Under **Agent → Subagents**, configure reusable API subagent profiles (persona preset, dedicated or inherited model, reasoning tier, input token budget, and `Ask approval` / `Approve for me` / `Follow parent permissions`, with bulk enable/disable/delete and read-only plugin-contributed subagent roles).

Install and manage plugins, browser extensions, and standalone MCP servers under **Plugins** (**HBS Marketplace**, **Browser Extensions**, and **Installed**, plus the **Add** menu and folder/ZIP drag-and-drop; see [Plugins and connections](plugins-and-connections.md)).

**Agent → Tools** groups tools by category and MCP source while keeping technical IDs searchable alongside localized names; changes to a persona’s toggles apply on subsequent turns while active turns keep their original tool set. Each MCP server counts as one top-level entry (opening details loads its sub-tools without starting disabled servers). Subtask creation, workflow creation, management tools, and `run_tool_script` can be toggled per persona, while lifecycle inspection/stop tools and `read_tool_result` stay available for existing work.

When a choice is missing, the agent can use `ask_user_question` to show a question card with up to four questions. Select an option or type an answer, then submit the card. A suggested choice takes effect only after submission.

## Model-specific prompts

Open **Agent → Context → Model-specific prompts**. Select a model family and model to see the applicable instructions. Families are enabled by default. A model can override its family setting. Choose **Use family setting** to clear that override.

To understand the token estimate, check the selected model and scenario in the context preview. Some sections apply only to the main conversation or when the browser tool is available. The preview shows the applicable sections and their estimated token count.

## Usage and cache activity

Open **Agent → Overview**. Select a workspace, dates and channel. In **Filters**, combine executor, trigger, plugin, model or metering status and choose **Apply**. Activity, Analysis and Predictions share this selection. Account balances are shared across workspaces. Check the provider’s billing page for charges.

- **Activity**. To investigate overnight activity, select background requests on the heatmap, open a day and inspect related runs.

- The default range covers 52 weeks including today. Choose the last 7 or 30 days, or enter a custom range including both local dates. Page through the calendar for longer ranges. Colors are relative to the selected scope. The most frequent channels and models use request shares over this range. Session spans include idle time.
- **Analysis**. Group by channel, model or executor. Hover or use the arrow keys to preview a group. Click to pin it, then click again or press Esc to unpin. View details for the pinned group or for the whole selection when nothing is pinned. Switch to the table to compare inputs, outputs, cache reads, writes and paired requests. Adding origin and executor totals would count delegated work twice.
- Measured tokens equal full input minus cache reads plus output. Missing input, output or cache reads, or cache reads exceeding input, exclude that request from the subtotal. The cache hit rate divides summed cache reads by summed input for the same paired samples. These pairs remain valid when output is missing. Unknown usage is distinct from a measured zero.
- If only some steps of a Gemini continuation report valid cache counts, the hit rate uses the matching inputs and reads for those steps. The full request stays out of the measured-token subtotal. Usage details show ordinary input, reads and writes when the provider reports enough information. Writes by lifetime are part of the write total and count only once. Token counts alone do not determine the bill.
- Host observations include native chat, secretary runs, persistent and temporary plugin inference, summaries and proactive research assessments. Observable retries count separately. Repeated stream snapshots replace earlier ones. Local automation checks and research scans are operations and may involve no model request. Opening a plugin is not tracked.
- External CLIs, plugins’ own requests and internal provider retries are outside this view. Coverage of media, voice and auxiliary services is incomplete. Historical attribution uses the available session and workspace evidence at migration. New observations retain the workspace at request time.

For more precision, click the clock in the toolbar. Requests count by local start time, including the start of the range and excluding the end. The range can cross midnight and keeps the current workspace and filters. Select a record to inspect its receipt and related runs. Concurrent changes in cache keys, tools or conversation prefixes can help investigate an issue but cannot establish its cause.

**Predictions** groups suggestions, interactions and incomplete operations by type. Display, acceptance and send rates use generated, shown and accepted results as their respective denominators. Partial acceptance counts once per operation. Inaction does not count as rejection. An operation can have zero or more model requests. Tokens per acceptance uses all measured tokens divided by acceptances and is unavailable for incomplete usage or zero acceptances. Profile synthesis shows processing and usage only. Preview and export aggregate numbers for all matching types in `hbs-predictions.json`. The export excludes suggestion text.

### Usage alerts and background budgets

By default the app only records usage. Click the bell in **Overview**, then choose **Usage alerts and budgets → New rule**. Rules run locally without calling a model. You can manage them and inspect incidents even when **Secretary** is disabled.

1. Choose a scope, rolling window and metric. Monitor requests, measured tokens, retries, consecutive failures, cache hit rate or an available account balance. Balance rules use existing snapshots within the freshness period. Missing readings leave the result unknown.
2. **Cache hit rate drop** compares consecutive windows of equal duration within a comparable group. It requires enough paired input and consecutive samples, a sustained drop in hit rate and increases in both requests and uncached input. Select **View usage for this period** to reopen the original interval, then **Related runs** to inspect the task.
3. Choose recording only, desktop notifications, a digest or a Secretary message. Ongoing incidents stay grouped. Quiet hours and cooldowns defer alerts for another check. Desktop alerts cover an unavailable Secretary. Muting affects notifications only. Delivery may be delayed while the app is closed or the computer is asleep.
4. To restrict sampling, choose **Limit background requests** on a request or measured token rule. Check the scope and select need discovery, Dream, research assessment or a specific Secretary routine. Limiting model requests leaves the schedule intact. Pause the routine in Secretary to stop its scheduled checks.

At the threshold, new requests in that scope stop. Ordinary chats and other scopes continue. In-flight requests may still settle, and incomplete measurements cannot contribute to token totals, so the limit is approximate. Requests resume as usage leaves the rolling window unless you pause manually. **Resume and reset counter** starts a fresh count.

Deleting a conversation removes the navigation link and keeps its usage. **Clear usage statistics** permanently removes usage, incidents and related links across the entire local profile, including workspaces outside the current filters. Rules, manual pauses, conversations, message metadata, channel settings and official bills remain intact. New requests in existing chats count again.

## Secretary tool catalog

The chief secretary and topics inheriting its tool configuration use `access_tool_catalog` for authorized provider, local model, settings, service, skill and plugin management tools. If the catalog is unavailable, authorized management tools remain directly accessible when available. Turning off the tools source disables both the catalog and the tools. The catalog does not enable scripting. The secretary uses `schedule` for reminders and recurring checks. Role permissions, approvals and read-only restrictions still apply.

In Secretary tool settings, `media_read` reads authorized audio or video when supported by the current model and channel. Playback alone does not send a file to a model. `inspect_runtime` checks only a view that declares read access in this conversation. Dream and research assessment run without tools.

Messages, documents and routine baselines render charts and Mermaid offline. Source text remains available if rendering fails. Browser activity cards show the latest available frame and offer pause, resume or handoff according to current ownership. Closed or expired pages cannot be controlled from an old card.

Routine details separate text delivery from call status. Busy or quiet means the call did not ring. A ringing call can be answered, declined or missed. Answering does not confirm the task. Calls delayed by more than 20 minutes use a text report.

## Context and compaction history

**Agent → Context** estimates the initial request for the current configuration. The skill catalog separates initial descriptions, on-demand lookup and manual selection. Open the original text to inspect what is included. A deferred catalog counts only its lookup hint. If a plugin explicitly mounts instructions at the start, the estimate includes those instructions. Plugin attribution reuses the same entries without adding them to the total again.

Skill and prompt previews estimate one token per four UTF-8 bytes, rounded up. The catalog includes instructions and separators, so its total can differ from the sum of individually rounded entries. Check the context ledger for recorded requests and the provider’s records for actual usage.

The composer ring shows estimated context usage and cache statistics. Open **Context & Session Lineage** (`Ctrl+Alt+L`) for details.

- The left pane connects the original conversation, forks, side sessions and delegated subtasks.
- The right pane shows project memory, granted personal memory collections, workspace instructions, pinned documents, prompts, tools, the current summary and later messages. Tool definitions come from the latest retained request. If no request is available, the tool list is empty.
- The compaction timeline includes summaries inherited before a fork. Expand a summary and browse the original messages in groups of 50 or jump to the conversation. Automatic compaction always keeps the latest indivisible turn group and uses up to a 64,000-token retention budget to preserve user-uploaded images, full user text requests, and recent complete action groups newest-first while raw messages and pixels remain in local SQLite (main-chat agents can query `access_tool_catalog` with `query="@images"` to locate historical images and re-inspect them via `view_image` under current permissions).

In **Handoff and compaction**, preview the estimated scope, focus, and model before running. Choosing handoff-only saves a standalone handoff without changing the compaction checkpoint; choosing **Save handoff and compact** verifies that the handoff is stored before compacting, then pauses on completion (offering continuation only for resumable tasks). In handoff history, select any saved version and open **Receipt** to check its source messages, reused records and any confirmed compaction checkpoint. Typing `/compact` directly still runs standalone compaction.

## Prediction and draft completion

Press `Ctrl+J` (or click the sparkle button) to preview the next message or continue your draft. Suggestions appear in gray at the insertion point, with controls above the composer. Scroll inside the field for long suggestions. Use `Alt+[` or `Alt+]` to cycle, `Tab` or the right arrow to accept, `Ctrl+Right` to accept part, and `Esc` to dismiss. Moving the caret pauses completion. Returning to the same position resumes it if the conversation and draft still match.

Typing hides a whole-message suggestion. After requesting a continuation or accepting part of a suggestion, type its opening words to keep only the rest in gray. Different wording hides the suggestion. If the conversation and settings still match, switching back, canceling IME composition or restoring the original draft and caret can bring the same suggestion back without a new model request. Dismissing, sending or receiving a new reply ends the preview.

The default input is the conversation context, or you can switch to summary and recent messages only (changing models keeps this choice). Ordinary prediction performs no background retrieval; to supply extra materials for one prediction, open **Add (`+`) → Prediction materials** to attach related records, handoffs, or local audio/video clip slices (confirming uses model quota). In the context ledger, choose the upcoming prediction for a local estimate or a past request for its reported usage. Cache writes are not added twice, and a dash indicates an unavailable measurement.

Open **Prediction history** from an assistant reply’s **More** menu to inspect past candidate batches, favorite, delete, copy, or edit them, or choose **Fork** to start a new conversation from that reply prefilled with an editable draft. Ordinary chats and Secretary store next-turn suggestions locally by default while unsent continuations are kept only when favorited; temporary and private chats retain no candidates, and standalone plugins must opt in explicitly. Manage global defaults under **Settings → Conversation and sending**, with per-workspace and per-conversation overrides for profile reading, sample collection, automatic distillation, and candidate history.

## Combining tool calls

Agents can use `run_tool_script` to combine admitted tools in a script, handling step dependencies, filtering data, and returning only selected output, while `read_tool_result` reads retained results in the current session without repeating the operation. Parallel tool calls, single-file batch edits (`edits[]`), and scripted orchestration are distinct capabilities—only scripted orchestration adds those two tools, and every child call follows its normal permissions and approval rules. See [Tools reference](../reference/tools.md).

[Back to manual home](../index.md)
