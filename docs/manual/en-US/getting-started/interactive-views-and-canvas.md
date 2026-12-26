# Interactive views and canvas

Interactive views let you try a calculator, explore a chart, run a simulation or compare interface prototypes directly in a reply. They run in a local offline sandbox, follow all four themes (Light, Dark, Paper and Ink, E-ink), make no external network requests, and never write temporary demo code into your project workspace. Adjusting controls locally uses no model quota.

## Charts in ordinary replies

The default chat can display Markdown tables, math, Mermaid diagrams and `chart` data blocks with tools turned off. Ask for a comparison of measurements or a trend with actual sampling times. The model chooses the output format.

Open Data to check the original values. Select a cell or a point and choose Quote to insert a reading into the current draft. Copy charts as SVG or PNG and tables as CSV. Unrecognized data remains available as source text.

The missing reading at minute 4 breaks the line in this example.

```chart
{"type":"line","title":"Water level","xUnit":"min","unit":"cm","x":[0,1,4,9],"series":[{"name":"Sensor A","values":[12,14,null,17]}]}
```

## Enabling views

Enable `publish_ui` for the current persona under **Agent → Tools** (effective on the next turn). Set the default under **Agent → Capability routing → Interactive views** or override it per conversation:

- **Auto (`auto`)**: Offers interactive views when helpful in general chats; project-bound coding chats use a conservative default.
- **On demand (`on_demand`)**: Uses a view only when you explicitly ask for one.
- **Off (`off`)**: Disables interactive view guidance and automatic suggestions.

## Using a view

Cards appear inline by default (wide full-page desktop prototypes expand cleanly). Click **Expand in panel** to move a card into the right workbench panel or **Return to chat** to move it back without losing state. State is saved per conversation and revision, and earlier messages keep their snapshots when the agent updates a card.

If a view provides a follow-up button, use it to place a summary of the selected parameters in your draft, then review and send it. Use Markdown tables or Mermaid for static comparisons and fixed diagrams, `deliver_artifact` when you need a standalone file saved to disk, and `manage_plugins` (see [Plugins and connections](plugins-and-connections.md)) for reusable workbench panels.

Extension workspaces that support project collaboration (such as Studio) can also host a dynamic multi-tab collaboration dock—adding conversation, files, Git diffs, multi-terminal, built-in browser, tasks, image canvas, user manual, and context ledger tabs on demand without mutating Main Chat state.

## Inspect and replay

Hover over a supported view or use Tab to reach its controls. Pausing stops the simulation. Freezing a frame captures a single moment. Select an area and add a comment to place the marked image in your draft for review before sending.

If a view offers checkpoints, save one before trying a sequence of steps. Recording captures supported toolbar actions that completed successfully during this visit. Replay starts at the current state. Restore the starting conditions first to reproduce a sequence. The view determines how long checkpoints remain available.

The optional `inspect_runtime` and `control_runtime` tools operate on active sandboxed views in this conversation. Each can be disabled separately and both depend on interactive views being enabled. A new instance needs a new target ID.

## Review media and segmented recording

Desktop control (`inspect_visual` for Windows windows/regions and cross-platform camera capture) and the built-in browser (`browser` tabs) support bounded clips (`record_clip`, 1–60 s) and continuous segmented capture (`record_start` → `record_checkpoint` → `record_stop`, up to 120 s per segment, sealing intermediate MP4 attachments without stopping capture), following `mediaCapture.defaultAudioScope` (`none`, target/process audio, or `system_exclude_hbs`) and `mediaCapture.muteBrowserOutputWhileRecording`.

In an enlarged delivery, choose **Session media** to browse deliveries from loaded replies. Pin one item for comparison, open another, and switch between the two. Choose **Compare side by side** for items of the same kind. Two audio or video files share a timeline and you can listen to either track (the shorter one stops at its end), or open **Edit a copy** for non-destructive trimming and audio/video adjustments. Open the filmstrip or waveform to seek by position. Generated images, videos, and 3D models expose **Generation details** with one-click parameter reuse in your draft; 3D previews also provide single/Quad viewports, wireframe, node dimensions and triangle counts, animation playback controls, and **Quote view**. Video and 3D annotations include a marked snapshot and a location in the original version; if the source file changes later, you can still inspect the snapshot sent with the annotation.

[Back to manual home](../index.md)
