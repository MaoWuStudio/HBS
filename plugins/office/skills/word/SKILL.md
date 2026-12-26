---
name: word
description: Create, inspect, edit and validate Word DOCX documents, including tables, images, styles, comments and tracked revisions. Use for Word reports and existing .docx files; ordinary Markdown writing does not need this skill.
---

# Word files

Read this skill with `skills_read`; HBS supplies `documentRuntime.python` and `helpersDirectory` and reuses its components across workspaces. Invoke `<python> -X utf8 <helpersDirectory>/<helper>` through `exec_command` with the workspace as `workdir` and `login: false`. Component readiness does not change command or file permissions. Report returned preparation errors; do not manage runtimes yourself.

Copy attachments with `write` (`path`, `source_attachment`). Preserve originals. Keep builders and results in the workspace. Use `deliver_artifact` only for requested files. On confirmation give plain filenames. Never invent download links.

Rendering and OCR default to the authorized workspace's `.tmp/document-previews/`, with a unique helper-created child for each run. Reuse that parent; do not create `preview-2`, `preview-3`, or similar folders beside the report. Use `--output-dir` only for an explicit alternate parent. Move any requested exports to their final location before cleaning up only this task's temporary files through authorized file tools. Preserve pre-existing files and other tasks' outputs.

For batches import `hbs_artifact` from `helpersDirectory` in one managed Python script. Read `references/artifacts.md` via `skills_read` (same id and scope, set `resource`) for the API. Use `outline()` and `tables([1])` to locate paragraphs, `find` and `edit` for text. Use `add_chart`, `edit_chart` and `check_charts` for embedded charts. Check `compare` for lost fields, bookmarks or links. Inspect heading hierarchy and page breaks. On Windows x64 or Linux `doc.native()` provides page positions, tables and field/index refresh to a separate copy. Use `checkpoint()` and `art.resume(path, token)` between calls. `review_changes` identifies pages to inspect. CLI shortcuts include `inspect --summary` and `render --pages 1,3-5 --summary`.

Use the user's document/template as the authority. Inspect before editing and preserve sections, styles, headers, links, comments and revisions outside the requested change.

For research reports, distinguish source statements, observed behavior and your inference. Verify consequential pricing, licensing and platform-implementation claims against the relevant primary source before making them conclusions. Platform availability does not establish that every platform uses the same implementation, and an open repository does not establish that all product features are free. State the remaining uncertainty when the needed source was not read. Record observation dates with a time zone: web tool UTC timestamps can fall on the preceding local calendar day; use their labeled local time for a local date.

- Use python-docx for ordinary creation and paragraph/table/style edits. Whole-paragraph text replacement removes run formatting; change only the intended runs.
- For precise or unsupported features, edit relevant OOXML parts with zipfile and lxml. Preserve unknown ZIP members, relationships and namespace declarations, including prefixes used only in mc:Ignorable or mc:Choice Requires values. ElementTree rewriting can lose those declarations.
- Check the source and output with `inspect()` or `office.py inspect <file.docx>`. Repair invalid compatibility namespace declarations in a separate copy when requested, retaining compatibility attributes. Structure checks do not certify layout.
- Inspection keeps main-document paragraphs and counts separate from `headers` and `footers`. `fieldInstructions` covers all `inspectedParts`, including simple and complex fields, and identifies each field's part and paragraph. Header/footer XML and cached field text do not establish which pages display them or whether the page numbers evaluate correctly; render to verify those facts.
- Save to an explicit output, preserve the source, and compare text and important document features before delivery.

For mixed Chinese and Latin text, keep the language settings separate. In OOXML, `w:lang/@w:val` describes the Latin text language (for example `en-US` for English), while `w:lang/@w:eastAsia` can be `zh-CN` for Simplified Chinese. Preserve a template's appropriate settings; do not mark every run as Chinese just to select a Chinese font. Font selection belongs to `w:rFonts`, not the language attributes.

Keep the template/default line-breaking and mixed-script spacing rules unless the requested layout needs a specific change. Do not globally disable `w:autoSpaceDE` / `w:autoSpaceDN` or change `w:kinsoku` just to remove apparent gaps. After changing language, spacing or line-breaking properties, render again and check line endings containing English words, versions and grouped numbers such as `Node`, `22.12.0` and `28,597`. A break inside a word or number is a layout problem to inspect in the page image, not evidence that the saved text was changed. Change one setting at a time when identifying the cause; do not insert spaces or rewrite numbers to compensate. These checks supplement the existing render-and-review workflow.

The app's docx-preview view displays the saved DOCX without launching Word. It does not guarantee Word pagination. For PDF export, pagination or layout validation, run `office.py render <file.docx>`. HBS uses Collabora Office on Windows and the system LibreOffice on Linux and macOS and returns the PDF, page PNG paths and source hash. Use `view_image` to inspect pages for font substitution, clipping, tables and pagination; revise and render again as needed. Successful rendering is not visual approval. Describe any unverified part explicitly.

## Tables and page fields

Keep table grid widths and cell widths consistent, within the section's available width. `autofit = False` sets fixed layout; update the existing width properties instead of appending duplicate `tblW` or `tblLayout` nodes. Repeat the header row across pages. Apply `keep_with_next` to a heading or short introduction, not every row of an entire table, which can move a large block to the next page. For example, with an existing `doc`:

```python
from docx.shared import Cm
from docx.oxml import OxmlElement
from docx.oxml.ns import qn

heading = doc.add_heading('Comparison', level=1)
heading.paragraph_format.keep_with_next = True
table = doc.add_table(rows=1, cols=2)
table.autofit = False
widths = [Cm(4), Cm(10)]  # Fit these to the actual section/template.
for column, width in zip(table.columns, widths):
    column.width = width
table.cell(0, 0).text = 'Feature'
table.cell(0, 1).text = 'Evidence'
table.add_row().cells[0].text = 'Example'
table.cell(1, 1).text = 'Verified source statement'
for row in table.rows:
    for cell, width in zip(row.cells, widths):
        cell.width = width
table_width = table._tbl.tblPr.find(qn('w:tblW'))
table_width.set(qn('w:type'), 'dxa')
table_width.set(qn('w:w'), str(sum(width.twips for width in widths)))
header = OxmlElement('w:tblHeader')
table.rows[0]._tr.get_or_add_trPr().append(header)
```

A complex PAGE field is valid when its field characters, instruction and cached result are inside runs (`w:r`). Appending them directly to a paragraph (`w:p`) is malformed and can produce a missing page number; that does not establish an engine limitation. This example creates a complete complex field, while `w:fldSimple` is also valid:

```python
from docx.oxml import OxmlElement
from docx.oxml.ns import qn

footer = doc.sections[0].footer.paragraphs[0]
footer.add_run('Page ')
field_run = footer.add_run()._r
for tag, value in [('fldChar', 'begin'), ('instrText', ' PAGE '),
                   ('fldChar', 'separate'), ('t', '1'), ('fldChar', 'end')]:
    node = OxmlElement('w:' + tag)
    if tag == 'fldChar':
        node.set(qn('w:fldCharType'), value)
    else:
        node.text = value
        if tag == 'instrText':
            node.set(qn('xml:space'), 'preserve')
    field_run.append(node)
```

Render the saved document and inspect table boundaries, heading placement and actual page numbers. ZIP/XML validity alone does not verify field placement or pagination. Keep helper output as JSON or use `Select-Object -ExpandProperty` for paths; PowerShell `Format-Table` can abbreviate paths with `...`, which is display formatting rather than a tool-output truncation.
