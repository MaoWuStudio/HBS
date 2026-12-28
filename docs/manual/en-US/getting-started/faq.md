# FAQ

## Why does the same tool differ across sessions?

Available tools are determined jointly by the active provider, model, workspace, permission profile, enabled plugins, and task state. Always rely on the actual tools exposed and tool results returned in the current turn.

## Can read-only mode move or delete files?

No. Read-only profiles never mount file move or delete tools; changing permission modes always requires your direct action.

## Why is a conversation missing from search results?

Check the scanned range and continue if another page is available. If conversations changed during the search, start the query again.

## Can I share a `hongbaoshu://session/...` link with another computer?

No. Session links only resolve local SQLite records on this device and never upload or sync your conversation. Export Markdown when sharing externally.

## What if a saved setting has no visible effect?

Check the application status for each setting—do not resubmit already-saved edits; re-read the setting or reopen the panel first. Undo actions apply only to retained change records. See [Settings](settings.md).

## Why does a compacted conversation show multiple checkpoints?

Each compaction records a summary and the message range it covers. Open **Context & Session Lineage** (`Ctrl+Alt+L`) and select **Compaction timeline** to inspect the summaries and browse retained messages in groups of 50.

## How do I check local plugin updates?

Non-bundled local directory plugins default to **Dev Auto-Reload** enabled and sync changed artifacts on app launch as well as on live saves. Open the plugin's detail dialog to confirm **Dev Auto-Reload** is enabled and that the source directory is still bound.

## How do I switch between Chinese and English manual chapters?

Change the interface language under **Settings → Language and region**. Chinese locales use the Simplified Chinese manual. Other interface languages use English. Enabled plugins can add their own guides.

## How can an agent search the manual?

Try asking “Look up On-screen in the installed HBS manual. Can I still use my microphone? Link me to the relevant section.”

With the read tools available, the agent can use `read` on `hongbaoshu://help/en-US/index.md` or `grep` with `path` set to `hongbaoshu://help/en-US/` and `pattern` set to `On-screen`. Open the returned Markdown path with `read` for the surrounding instructions. The root `hongbaoshu://help/` opens the Chinese index when read and searches both languages when used with `grep`.

The manual ships with the app. A listed tool may be unavailable in the current session. Check the enabled plugins, selected model and current permissions before relying on it.

## What if a feature is not covered in the manual?

Treat the live UI and actual tool results as authoritative. Never assume planned features or capabilities from external reference projects exist in HBS.

## Where did my conversations go after an update?

Check archived conversations first. You can restore individual archived chats from the archive list. If you chose **Start trial**, that profile has separate chats and settings.

Supported upgrades keep your conversations in place. Before migrating, HBS saves a standalone `workbench.db` snapshot in `.config/backups/workbench-before-upgrade-<timestamp>-<suffix>/` under the app storage directory. This snapshot contains only the database. Keep your original attachments and interactive UI resources as well. If the drive is full, free up space and retry.

When the desktop app recognizes a session database format that it cannot migrate directly, it moves `workbench.db` and any `-wal`, `-shm` and `-journal` files together to `.config/backups/workbench-legacy-schema-<timestamp>/` under the app storage directory. HBS then creates a fresh database and keeps your settings and API keys. The old conversations remain in the backup. They are not imported into the active list or search results.

Search `logs/main.log` in the app data directory for `Archived legacy database` to find the actual backup path (on Windows packaged installs, updater and version-launcher switch logs are written separately to `%LOCALAPPDATA%\hongbaoshu-workbench-updater\install.log`). Keep both the entire backup folder and the current database. Replacing the current database could erase new conversations.

## What if HBS cannot open the session database?

Check the error details and log path. If the disk is full, quit HBS, free up space and retry with the existing session database. If HBS prompts you to update, update the app and then reopen your original profile.

- **Back up & reset** moves the current database to `.config/backups/workbench-manual-recovery-<timestamp>/` and starts fresh with your settings and API keys. It does not merge old chats into the new database.
- **Export diagnostics** saves a redacted local failure report bundle for troubleshooting (also available under **Settings → Storage** once launched).
- **Start trial** opens a separate profile when one is available in the packaged Windows app.
- Choose **Quit** to inspect the original data first; in a source checkout, you can also run the offline storage maintenance CLI (`npm run storage -- check|backup|restore|restore-snapshot|repair`) to inspect, back up, or rebuild damaged sessions from immutable history.

## What if a website blocks sign-in inside the built-in browser?

Any website, cross-domain OAuth / Auth Broker flow (such as ChatGPT, Auth0, Supabase, Firebase, or popup sign-in), or Google / Apple account can use **Sign in with external Chrome** from the built-in browser or Secretary browser **More** menu (also offered automatically when Google or Apple blocks embedded sign-in) to complete login in your installed Chrome or Edge browser and sync multi-domain session cookies (excluding CHIPS partitioned cookies) plus target-origin `localStorage` back to the HBS tab.

## Why is Google billing still waiting after sign-in?

Windows Hello verification or a Google sign-in notice does not mean the billing page has finished loading. Continue to the AI Studio billing page and confirm the billing account; HBS reads it automatically when ready (or click **Read account**), hides the window once connected, and lets you link each key manually (keys sharing one billing account share a single balance). If a page stalls, inspect **Diagnostic details** (domain and error codes only, distinguishing blocked redirects, load failures, and unresponsive pages without exposing credentials); HBS never misreports web sign-in errors as an invalid API key, and legacy external connections show **Reconnect required** while keeping the last balance and key links until the same billing account is re-verified inside HBS.

In **Context window → API rate limits**, Gemini Developer API reads the 28-day [AI Studio rate-limit](https://aistudio.google.com/rate-limit) input TPM/RPM/RPD peaks and limits (triggered on the first message, shared per billing account/project, refreshed every 15 minutes; if an older link spans multiple keys or projects, confirm the project on the billing page and re-link the matching key), and Vertex AI reads project per-minute input tokens and requests from Google Cloud Monitoring (requires `monitoring.timeSeries.list` IAM permission on the project), alongside local 60-second HBS request and reported input-token counters. **Disconnect reading** stops background billing/dashboard reads while keeping the web session; **Sign out of web session** signs out that built-in window—both keep the last balance and key links.

## Where can I see OpenAI costs and credit balance?

Open **Models and providers → OpenAI → Quota and billing**. HBS uses separate connections for the two figures:

- **API credit balance**: Sign in through the built-in billing window, verify the organization, and link the balance. HBS refreshes linked organizations every 15 minutes in the background (reusing login state across restarts without replaying missed intervals, pausing while the window is open, 1-minute manual cooldown, exponential backoff 30/60/120 min on failure, and pausing on auth/org mismatch). If the window stalls or shows a blank page, expand **Diagnostic details** for error codes, origin domains, and page-detection status (redacting email addresses, URL parameters, request bodies, and auth tokens). Linked channels also show current-model TPM/RPM from the [official rate-limit dashboard](https://platform.openai.com/usage?usage_section=rate-limits) under **Context window → API rate limits** (15-minute refresh, cached across restarts).
- **Cumulative spend**: Configure an organization **Admin API key** (stored separately in the local credential store with main-process clipboard copy; leave blank when re-editing to keep it, and use project ID or API key ID—not the secret key—when scoping to a project or single key) to query the current UTC month via the [OpenAI Costs API](https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/costs) every 10 minutes (honoring server `Retry-After` windows or waiting one 10-minute refresh cycle when rate-limited while showing the last reading). Costs are displayed independently from web credit balance and do not trigger low-balance failover; use **Balance / Billing** or **Usage details** to open the corresponding OpenAI platform pages.

Removing billing authorization in HBS removes only that chat credential’s billing configuration in HBS, keeping the chat key and leaving the organization’s Admin API key active on OpenAI.

[Back to manual home](../index.md)
