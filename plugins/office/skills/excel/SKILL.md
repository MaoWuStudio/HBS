---
name: excel
description: Create, read, modify and verify Excel XLSX/XLSM workbooks, formulas, tables, charts and formatted reports. Use when the primary input or output is an Excel file; live control of an open Excel window requires a separate integration.
---

# Excel files

Read this skill with `skills_read`; HBS supplies `documentRuntime.python` and `helpersDirectory` and reuses its components across workspaces. Invoke `<python> -X utf8 <helpersDirectory>/<helper>` through `exec_command` with the workspace as `workdir` and `login: false`. Component readiness does not change command or file permissions. Report returned preparation errors; do not manage runtimes yourself.

Copy attachments with `write` (`path`, `source_attachment`). Preserve originals. Keep builders and results in the workspace. Use `deliver_artifact` only for requested files. On confirmation give plain filenames. Never invent download links.

Rendering and OCR default to the authorized workspace's `.tmp/document-previews/`, with a unique helper-created child for each run. Reuse that parent; do not create `preview-2`, `preview-3`, or similar folders beside the report. Use `--output-dir` only for an explicit alternate parent. Move any requested exports to their final location before cleaning up only this task's temporary files through authorized file tools. Preserve pre-existing files and other tasks' outputs.

For batches import `hbs_artifact` from `helpersDirectory` in one managed Python script. Read `references/artifacts.md` via `skills_read` (same id and scope, set `resource`) for the API. `region` checks styles, validations and conditional colors. Use `add_chart`, `edit_chart`, `check_charts` and `drawings` for native charts. Verify labels, negative bars and print margins. For largest-magnitude highlights, match the saved point color to `maxAbsSource`. `edit(..., recalc=True)` accepts matrices and relative formula fills. `compare` separates input, formula and feature changes. `trace(..., details=True)` gives static steps with values. On Windows x64 or Linux use `book.native()` for Calc dependencies, scenario tests and range images. Use `checkpoint()` and `art.resume(path, token)` between calls. `review_changes` identifies pages to inspect. CLI shortcuts include `inspect --summary` and `render --pages 1,3-5 --summary`.

Inspect sheet names, input ranges, formulas and important features before editing. Keep calculated outputs as formulas so changing inputs still works.

- Prefer targeted `edit` for existing workbooks. Use XlsxWriter or openpyxl for new ones. openpyxl does not calculate formulas.
- Load formulas normally for editing. A data_only=True load is for inspection only; saving it can replace formulas with values.
- Preserve VBA with keep_vba=True, external links, tables, charts, validations, names and print areas. Libraries do not retain every pivot, slicer or vendor extension. For such workbooks use targeted OOXML changes and compare relevant ZIP parts rather than rebuilding from extracted cells.
- Preserve dynamic-array intent, including cell metadata (`cm`), `xl/metadata.xml`, its relationships and content type, and spill references such as `_xlfn.ANCHORARRAY`. The bundled openpyxl 3.1.5 drops this metadata on an ordinary load/save even when formula text survives. `office.py inspect` lists dynamic arrays. For input-value changes use `office.py edit-inputs <file> --changes <changes.json> --output <edited.xlsx>` with a JSON array such as `[{"sheet":"Budget","cell":"A1","value":5}]`; it preserves the package and clears stale formula caches. For formula or formatting changes use targeted OOXML edits. Verify growth, shrinkage, dependent formulas and occupied spill cells after recalculation; preserved formula text or unchanged cached values alone do not prove dynamic behavior.
- Use `formulas()`, `errors()` or `office.py inspect <file>` to inspect formulas, cached values and errors. Verify the expected numerical results.
- After changing inputs, cross-check totals, chart labels and explanatory text, including data outside print areas. Preserving that data does not make an old numerical statement current.

Use `edit(..., recalc=True)`, `recalculate(output=...)` or `office.py recalc <input.xlsx> --output <output.xlsx>`. HBS calculates a private copy using Collabora Office on Windows and the system LibreOffice on Linux and macOS, then transfers formula caches into the original workbook package. Formulas and other workbook parts remain intact. The source is only replaced when the requested output explicitly names it. Errors or missing caches remain visible and prevent a success claim. Never replace formulas with constants to pass checks. External links are not deliberately refreshed. Do not claim external data has been updated. Unsupported Excel functions or changed array results require inspection and an accurate limitation report.

Change a representative input and recalculate a separate copy when verifying a model's behavior. For layout changes, run `office.py render <file>` and inspect the returned page PNGs with `view_image`. Check charts, Chinese text, labels, columns and print areas. PDF printing only covers printed areas; use the table view and structural inspection for all data. Deliver the editable workbook, with remaining unsupported or unverified features stated.
