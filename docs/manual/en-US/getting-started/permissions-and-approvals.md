# Permissions and approvals

Windows isolates restricted commands through the Native Command Broker, restricted runner, and optional Sandbox/ACL policies, while Linux uses Bubblewrap. Read-only mode protects host files, workspace mode permits changes in authorized directories while protecting existing project metadata, and a command's private temporary directory is discarded when the sandbox exits. If the system or permission profile cannot provide the requested isolation, the command stops without falling back to full access.

If setup or credential settings report that Linux is using basic storage, unlock your system keyring and restart HBS before saving credentials. The application still restricts access to the credential files.

HBS separates permission profiles, approval policies and reviewers into clear modes: **Ask for approval**, **Approve for me** and **Full access**. Read-only profiles never expose file write, move or delete tools regardless of prompt text.

Expand a review under **Approve for me**. Select the elapsed time to see each stage or the request count to switch between totals and individual model calls. Input already includes cache reads and writes. Output includes reasoning. Missing values stay unknown. You can copy the review ID and each model request ID separately.

Each tool invocation, external MCP action, plugin command hook, and escalated sandbox request is checked by the Host against the active session's authority before execution. Changes to **Conversation preferences** (which agents cannot infer, fill in, or proactively propose) and **Composer layout** (`commandLayout`) always require manual confirmation, destructive/permission settings remain manual-only (rejecting mixed batches atomically), and weakening or disabling active regex `vault`/`block` rules via `configure_agent` triggers a one-way manual approval ratchet. Personal automation bindings also require explicit user confirmation and revision checks; `configure_agent(target='command')` manages declarations only and never grants or triggers automations.

The bundled **Secretary** has its own approval modes: **Autonomous (`autonomous`)** (aligned with full access and `never` policy, still prompting when desktop control targets HBS's own window), **Approve for me (`approve_for_me`)**, and **Strict (`strict`)**. The [permissions reference](../reference/permissions.md) lists the main conversation modes.

You can ask the agent to configure search providers, remote MCP servers, skills, or plugins under the active approval policy. Installing a package never executes install scripts or escalates conversation permissions. Provide secrets through secure input or approved local import sources (named environment variables, approved files, browser downloads, webpage credential fields, or local channel configuration files), and complete OAuth sign-in on the provider’s page. A saved configuration, a signed-in account, and an available tool are separate states, and sign-in never auto-replays earlier failed operations.

Approval covers the operation shown on the card. HBS checks the target and permissions again if the underlying data changes. When sending local images, video, audio or generated assets across channels, you can also inspect and revoke saved per-chat grants under **Media permissions for this chat** in the composer permission menu (see [Image transfers and recovery](models-and-channels.md#image-transfers-and-recovery)). After a failure, check what completed before retrying. For configurations saved but not yet bound to a role, see [Plugins and connections](plugins-and-connections.md).

[Back to manual home](../index.md)
