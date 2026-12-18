---
name: pdf
description: Read, create, combine, split, fill and visually verify PDF documents, including scanned pages and OCR. Use for PDF files and PDF deliverables; editing an Office source document belongs to its Word, Excel or PowerPoint skill.
---

# PDF documents

Read this skill with `skills_read`; HBS supplies `documentRuntime.python` and `helpersDirectory` and reuses its components across workspaces. Invoke `<python> -X utf8 <helpersDirectory>/<helper>` through `exec_command` with the workspace as `workdir` and `login: false`. Component readiness does not change command or file permissions. Report returned preparation errors; do not manage runtimes yourself.

For attachments, use `write` with `path` and `source_attachment` to create an exact workspace copy. Preserve the sent original. Keep reusable builder scripts and requested final documents in the workspace; deliver only requested final files with `deliver_artifact`.

Rendering and OCR default to the authorized workspace's `.tmp/document-previews/`, with a unique helper-created child for each run. Reuse that parent; do not create `preview-2`, `preview-3`, or similar folders beside the report. Use `--output-dir` only for an explicit alternate parent. Move any requested exports to their final location before cleaning up only this task's temporary files through authorized file tools. Preserve pre-existing files and other tasks' outputs.

Use `pdf.py doctor` when font paths or OCR languages are needed. PDF processing uses its own libraries. `pypdf` handles structure, text, pages, forms and password-protected files; `reportlab` generates new PDFs; `pypdfium2` renders them. Native PDF text/layout editing is not equivalent to editing a Word paragraph.

Run `read` directly on workspace `.pdf` files (or session attachments with `format="pdf_text"`) when you only need embedded text-layer extraction: omit windows for full text, or pass 1-based page `offset`/`limit` or 0-based Unicode `start`/`length`. For dimensions, rotation, AcroForm fields/widgets, password-protected files, or writing full extracted text directly to disk without flooding command `stdout` or single-turn assistant output, run `<python> -X utf8 <helpersDirectory>/pdf.py inspect <input.pdf> [--pages 1,3-5] [--text-output <out.txt>] [--output <out.json>]`. Empty text does not mean an empty page: render it before deciding whether OCR is needed. Page numbers are one-based in helpers and zero-based in Python libraries. For encrypted PDFs, pass a user-provided password through `--password-file <UTF-8-file>`; never put the password into logs or command arguments. Do not infer a password or weaken encryption silently.

## Create and change

- Author a reusable builder with ReportLab `Canvas` or Platypus. Embed a font covering the actual language: `pdfmetrics.registerFont(TTFont('DocumentFont', doctor_result['font']))` uses the supplied Noto Sans SC font for Chinese/Latin. Other scripts need suitable fonts. Check page breaks, margins, wrapping and table widths; basic built-in Helvetica does not cover Chinese.
- Combine or select pages using `pypdf.PdfWriter.append(reader, pages=[...])`. For a complete-document edit, use `clone_document_from_reader` to retain document-level objects. Do not recreate an existing PDF from extracted text when preserving its appearance matters.
- Preserve or explicitly reconcile bookmarks, links, attachments and form field names during merges. Two forms can share names; namespace them with `reader.add_form_topname(...)` when they must remain independent. Reopen the result and check page order and interactive fields.
- Before filling or flattening forms, read [references/forms.md](references/forms.md) via `skills_read({ id: "extension:hbs.office:pdf", scope: "system", resource: "references/forms.md" })`. Visual appearances and actual stored field values must both be correct. Signed PDFs and XFA forms require a specific workflow; ordinary rewriting does not preserve a cryptographic signature or guarantee XFA support.
- For extracting tables, compare text coordinates and rendered pages; ordinary text extraction does not reliably recover rows, merged cells or reading order. Keep uncertain values explicit.
- Ordinary page edits, generation and filling can use the supplied libraries directly; the helper is an inspection/rendering/OCR workflow, not a restriction on library capabilities.

## Scanned pages and OCR

Run `pdf.py doctor` before OCR. Use the installed language codes it reports in `pdf.py ocr <input.pdf> --language <code> [--pages 2-4] [--text-output <out.txt>] [--output <out.json>]`. Use Windows.Media.Ocr language tags on Windows and Tesseract codes such as `chi_sim+eng` on Linux or macOS. Without a language, Windows uses the profile preference and Tesseract requests `eng`. Report missing engines or language data without installing components or substituting languages.

Choose scanned pages or those with an unusable text layer. OCR runs locally and returns UTF-8 text, page numbers and word boxes in rendered image pixels. Use the output options to save the full transcript or manifest and get a compact terminal summary. Check uncertain characters against the page image.

OCR output is a text/coordinate artifact; it does not rewrite the source or automatically produce a searchable PDF. If a searchable copy is requested, add a verified text layer using a suitable PDF workflow and check that the source appearance is preserved; do not label a plain transcript as a searchable PDF. OCR is fallible: visually check requested content, especially names, numbers and tables. Windows OCR does not provide a confidence score; do not invent one.

## Render, inspect and deliver

Run `pdf.py render <output.pdf> [--dpi 144]`. Omit `--pages` for final whole-document review. The returned manifest includes the source hash, rendered page PNGs and renderer version. Inspect every final page with `view_image` for missing glyphs, overlap, clipping, broken tables, form appearances and unexpected blank pages. Fix the source/builder and render again. Saving or rendering successfully is not visual approval.

Reopen the final PDF with `pdf.py inspect` to verify intended content, page count/order and any form changes. If rendering or model vision is unavailable, state what remains unverified. Deliver only the requested final files with `deliver_artifact`; preview PNGs and OCR intermediates stay out of the deliverable list unless requested.
