---
name: powerpoint
description: Create, inspect, edit and visually verify PowerPoint PPTX presentations, including existing templates, slide text, diagrams, images and charts. Use for editable slide decks rather than a single image or an HTML presentation.
---

# PowerPoint files

Read this skill with `skills_read`; HBS supplies `documentRuntime.python` and `helpersDirectory` and reuses its components across workspaces. Invoke `<python> -X utf8 <helpersDirectory>/<helper>` through `exec_command` with the workspace as `workdir` and `login: false`. Component readiness does not change command or file permissions. Report returned preparation errors; do not manage runtimes yourself.

Copy attachments with `write` (`path`, `source_attachment`). Preserve originals. Keep builders and results in the workspace. Use `deliver_artifact` only for requested files. On confirmation give plain filenames. Never invent download links.

Rendering and OCR default to the authorized workspace's `.tmp/document-previews/`, with a unique helper-created child for each run. Reuse that parent; do not create `preview-2`, `preview-3`, or similar folders beside the report. Use `--output-dir` only for an explicit alternate parent. Move any requested exports to their final location before cleaning up only this task's temporary files through authorized file tools. Preserve pre-existing files and other tasks' outputs.

For batches import `hbs_artifact` from `helpersDirectory` in one managed Python script. Read `references/artifacts.md` via `skills_read` (same id and scope, set `resource`) for the API. Use `slides`, `find` and `edit` for targeted changes. Inspect `groupMembers` and `groupIssues`. Check `compare` for animation losses. Use `add_chart`, `edit_chart` and `check_charts` for embedded charts. On Windows x64 or Linux `deck.native()` draws selected slides or shapes directly. Use `checkpoint()` and `art.resume(path, token)` between calls. `review_changes` identifies pages to inspect. CLI shortcuts include `inspect --summary` and `render --pages 1,3-5 --summary`.

Keep content and layout consistent with the user's audience and template. Preserve editable objects and existing masters.

Make the main point easy to find at presentation size. Compare the title, body and margins with a similar slide. For a crowded title, use clearer wording if allowed, then try a natural line break or more space within scope before reducing type. Check `compare` for `newTypographyIssues` and inspect the whole slide. If exact wording and a fixed single line force small type, keep the constraints, use native `live.title_trials` when available, check the chosen size in the full file and explain the trade-off.

- Inspect with `slides()` or `office.py inspect <file.pptx>` for slide order, text, geometry and notes. Render an existing template to understand its visual conventions.
- Use python-pptx for ordinary creation and edits. Change existing runs, shapes and charts for small edits; replacing an entire text frame loses inline formatting.
- For unsupported animations, embedded objects or diagrams, preserve their OOXML parts and relationships and use targeted edits. Do not flatten editable slides into screenshots unless requested.
- Keep the original, save a separate output and compare slide order, text, notes and editable objects after reopening it.
- Cross-check copied figures against recalculated source data, including quantity totals and summary text. A slide can fit visually while its numbers disagree.

For full review use `render()` or `office.py render <deck.pptx>` and inspect every slide. HBS uses Collabora Office on Windows and the system LibreOffice on Linux and macOS for printed pages. For a scoped edit use native tiles or page images, compare the package, and inspect all affected slides with `view_image`. Check overlap, overflow, media, fonts and chart readability. Fix and rerender as needed. Report review scope and any unverified details. Static previews cannot play animations or video. Deliver the editable PPTX and only requested additional exports.
