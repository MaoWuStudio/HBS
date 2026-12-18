---
name: excel
description: Create, read, modify and verify Excel XLSX/XLSM workbooks, formulas, tables, charts and formatted reports. Use when the primary input or output is an Excel file; live control of an open Excel window requires a separate integration.
---

# Excel files

Read this skill with `skills_read`; HBS supplies `documentRuntime.python` and `helpersDirectory` and reuses its components across workspaces. Invoke `<python> -X utf8 <helpersDirectory>/<helper>` through `exec_command` with the workspace as `workdir` and `login: false`. Component readiness does not change command or file permissions. Report returned preparation errors; do not manage runtimes yourself.

For attachments, use `write` with `path` and `source_attachment` to create an exact workspace copy. Preserve the sent original. Keep reusable builder scripts and requested final documents in the workspace; deliver only requested final files with `deliver_artifact`.

Rendering and OCR default to the authorized workspace's `.tmp/document-previews/`, with a unique helper-created child for each run. Reuse that parent; do not create `preview-2`, `preview-3`, or similar folders beside the report. Use `--output-dir` only for an explicit alternate parent. Move any requested exports to their final location before cleaning up only this task's temporary files through authorized file tools. Preserve pre-existing files and other tasks' outputs.

Inspect sheet names, input ranges, formulas and important features before editing. Keep calculated outputs as formulas so changing inputs still works.

- Use openpyxl for normal edits and XlsxWriter or openpyxl for new workbooks. openpyxl does not calculate formulas.
- Load formulas normally for editing. A data_only=True load is for inspection only; saving it can replace formulas with values.
- Preserve VBA with keep_vba=True, external links, tables, charts, validations, names and print areas. Libraries do not retain every pivot, slicer or vendor extension. For such workbooks use targeted OOXML changes and compare relevant ZIP parts rather than rebuilding from extracted cells.
- Preserve dynamic-array intent, including cell metadata (`cm`), `xl/metadata.xml`, its relationships and content type, and spill references such as `_xlfn.ANCHORARRAY`. The bundled openpyxl 3.1.5 drops this metadata on an ordinary load/save even when formula text survives. `office.py inspect` lists dynamic arrays. For input-value changes use `office.py edit-inputs <file> --changes <changes.json> --output <edited.xlsx>` with a JSON array such as `[{"sheet":"Budget","cell":"A1","value":5}]`; it preserves the package and clears stale formula caches. For formula or formatting changes use targeted OOXML edits. Verify growth, shrinkage, dependent formulas and occupied spill cells after recalculation; preserved formula text or unchanged cached values alone do not prove dynamic behavior.
- Run `office.py inspect <file>` to inspect formulas, cached values and errors. Verify expected numerical results, not only the absence of errors.
- After changing inputs, cross-check totals, chart labels and explanatory text, including data outside print areas. Preserving that data does not make an old numerical statement current.

Run `office.py recalc <input.xlsx> --output <output.xlsx>`. HBS calculates a private copy using Collabora Office on Windows and the system LibreOffice on Linux and macOS, then transfers formula caches into the original workbook package. Formulas and other workbook parts remain intact. The source is only replaced when the requested output explicitly names it. Errors or missing caches remain visible and prevent a success claim. Never replace formulas with constants to pass checks. External links are not deliberately refreshed; do not claim external data has been updated. Unsupported Excel functions or changed array results require inspection and an accurate limitation report.

Change a representative input and recalculate a separate copy when verifying a model's behavior. For layout changes, run `office.py render <file>` and inspect the returned page PNGs with `view_image`. Check charts, Chinese text, labels, columns and print areas. PDF printing only covers printed areas; use the table view and structural inspection for all data. Deliver the editable workbook, with remaining unsupported or unverified features stated.
