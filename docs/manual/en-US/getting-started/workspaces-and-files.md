# Workspaces and files

A workspace defines the primary filesystem scope for file tools and Git reviews. Switching workspaces never escalates permissions; active permission profiles, approval policies and protected paths always remain enforced.

In **Workspace settings → General**, attach folders and choose where the workspace appears under **Show in**. Clearing all locations keeps it accessible from workspace settings. This choice only affects workspace lists.

**Context** shows project instructions, memory, pinned material and estimated opening skill descriptions. Each folder has a 10,000-token auxiliary budget for `AGENTS.md` (or the fallback `CLAUDE.md`). Larger files use a heading index for on-demand reading. Opening estimates are separate from the skills on disk. See the conversation context ledger for actual requests.

**Memory** in **Workspace Settings** is enabled by default and stores project preferences and decisions in HBS’s private project memory storage on this device (isolated per project root, without writing to the repo; an existing `.hongbaoshu/memory/MEMORY.md` is read as an initial source only). Toggle, view, or edit it anytime; see [Memory](memory.md).

## Tools, skills and MCP

Under **Agent → Skills and workflows → Skills**, open **Where to use**. All surfaces includes future compatible surfaces. A selection limits the item to those surfaces. Tools and MCP services also support this setting. Personal secretary runs independently of projects, so it cannot use resources limited to named workspaces.

Change the timing for all selected surfaces or use **Set individually**. A skill can share a description at chat start or on lookup. Manual selection includes its instructions. Some authors disable automatic discovery. Plugin mounts that include full instructions at chat start are labeled.

Open **Shortcuts**, choose locations and select **Done**. In the editor, also save your changes. Hiding shortcuts preserves availability. Restoring shortcut defaults keeps tags and follows group or plugin settings. In Personal secretary, use the plus menu to insert a skill in your draft. Open plugin-managed settings from plugin details.

In a skill, tool or MCP service, choose **Allowed workspaces** to select one or more workspaces. **All workspaces** includes future workspaces. When you select specific workspaces, the item is unavailable for discovery and manual use elsewhere. Surface settings, local switches and execution permissions still apply.

Under **Workspace settings → Skills**, click **+** to create a skill, import Markdown or JSON, or add an existing skill. Save the workspace to apply additions. New and imported skills are saved in their editor and default to the current workspace. If the workspace has several folders, choose the target folder first.

Project skills remain in their source folder. In **Skills and workflows**, select the project and choose **Save as personal skill** to create a copy for other workspaces. Keep the original resources available for images and links in the copy.

Use tool details under **Agent → Tools** to expose parameters at chat start or on lookup. MCP tools retain the service’s mounting requirements and on-demand discovery.

In **Workspace settings**, select a surface under **Tools**, **Skills** or **MCP**. Click the timing text to change it. The menu marks the global value. **Use global** resets only the timing and keeps the switch unchanged. Tabs keep unsaved edits. **Save** applies changes to subsequent requests. Selecting a different folder changes the preview source within the same workspace.

Workspace choices respect global exclusions, persona settings, plugin restrictions and execution approvals. If an item is unavailable, check the plugin, default persona and target surface.

## Reading files and attachments

HBS checks the observed file version before editing or continuing a paged read. Notebook (`nbformat 4`) previews read saved cells, outputs and embedded images without running code (saved output may predate the current code); numeric values at risk of rounding, overflow, or underflow are preserved as literal strings with precision notes while leaving the source file unchanged.

Attachment text paging uniformly counts Unicode code points. For ZIP and Office attachments you can page through entry text by Unicode code point or read raw bytes. PDF text extraction identifies inspected pages and pages without extractable text; render those pages or use OCR to inspect scanned content. Reading SVG source as text does not run scripts. See the [file guide](../../tool-guides/reading.md) for examples.

## Referencing media, editing copies and previewing 3D models

Play a supported audio or video file in the reply, open it in the side panel or enlarge the preview (choose **Create compatible copy** if a format cannot play directly, or **Generation details** on generated media to inspect or reuse parameters). In the player, choose **Reference in draft**:

- **Reference this moment** records the playback position.
- **Select clip** lets you adjust both ends and preview the range. Choose **Add clip reference to draft** to keep it or press Esc to cancel.
- For video, **Capture current frame** attaches a PNG image, and **Annotate a region** freezes the frame so you can draw a selection with comments and insert the marked PNG plus timestamped reference into the draft.
- Choose **Edit a copy** from the player’s More menu or clip bar to export a non-destructive workspace MP4/WAV copy supporting **Keep selection**, **Remove selection**, **Volume**, **Fade in and out**, **Speed**, **Rotate**, **Center crop**, and **Extract audio**, with loop preview and **Original / Latest export** comparison verified against the source revision.

Workspace and delivered `.glb` 3D models open in an interactive scene viewer (inline, side panel, file viewer, or dialog) with perspective/top/front/right and **Quad** viewports, wireframe toggle, part/node picker with dimensions and triangle counts, animation clip/speed/loop controls, **Quote view** (bound to the model revision), **Capture frame**, and **Annotate a region**.

Moment and clip references include a file location and time information only. The original media stays out of the message. You decide when to send the draft. For model review of pictures or sound, see [Models and channels](models-and-channels.md).

## Moving and deleting files

File deletion sends items to the system recycle bin; restore deleted files there. Batch moves validate targets upfront and report completed and pending items separately; undo checks for changes before moving files back. Choose how files open inside the file viewer, and adjust reading width, file icon style, and window zoom in **Settings → Appearance**.

[Back to manual home](../index.md)
