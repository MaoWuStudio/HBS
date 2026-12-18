---
name: powerpoint
description: Create, inspect, edit and visually verify PowerPoint PPTX presentations, including existing templates, slide text, diagrams, images and charts. Use for editable slide decks rather than a single image or an HTML presentation.
---

# PowerPoint files

Read this skill with `skills_read`; HBS supplies `documentRuntime.python` and `helpersDirectory` and reuses its components across workspaces. Invoke `<python> -X utf8 <helpersDirectory>/<helper>` through `exec_command` with the workspace as `workdir` and `login: false`. Component readiness does not change command or file permissions. Report returned preparation errors; do not manage runtimes yourself.

For attachments, use `write` with `path` and `source_attachment` to create an exact workspace copy. Preserve the sent original. Keep reusable builder scripts and requested final documents in the workspace; deliver only requested final files with `deliver_artifact`.

Rendering and OCR default to the authorized workspace's `.tmp/document-previews/`, with a unique helper-created child for each run. Reuse that parent; do not create `preview-2`, `preview-3`, or similar folders beside the report. Use `--output-dir` only for an explicit alternate parent. Move any requested exports to their final location before cleaning up only this task's temporary files through authorized file tools. Preserve pre-existing files and other tasks' outputs.

Keep content and layout consistent with the user's audience and template. Preserve editable objects and existing masters.

- Inspect with `office.py inspect <file.pptx>` for slide order, text, geometry and notes. Render an existing template to understand its visual conventions.
- Use python-pptx for ordinary creation and edits. Change existing runs, shapes and charts for small edits; replacing an entire text frame loses inline formatting.
- For unsupported animations, embedded objects or diagrams, preserve their OOXML parts and relationships and use targeted edits. Do not flatten editable slides into screenshots unless requested.
- Keep the original, save a separate output and compare slide order, text, notes and editable objects after reopening it.
- Cross-check copied figures against recalculated source data, including quantity totals and summary text. A slide can fit visually while its numbers disagree.

Run `office.py render <deck.pptx>`. HBS uses Collabora Office on Windows and the system LibreOffice on Linux and macOS for static PDF pages and returns page PNGs and source hash. Use `view_image` to inspect every slide for overlap, overflow, missing media, font substitution and chart readability. Object bounds alone do not establish text fit. Fix and rerender as needed; report unavailable or incomplete visual checks. Static previews do not play animations, video or interactive presentations. Deliver the editable PPTX and only requested additional exports.
