# Word file operations

For repeated Windows x64 or Linux inspections across tool calls, start `<python> -B -X utf8 -u <helpersDirectory>/office.py session <file>` via `exec_command` with `tty: true`. Use `control_command` on its session ID. The ready response lists parameter names. For interactive replies try `yield_time_ms: 1000` on `control_command`. The process stays alive, so a long yield can wait long after the reply. Poll the same session until the response arrives before sending another operation. For a known sequence prefer one Python script using `with doc.native() as live:`. Send a JSON line ending in Enter, such as `{"op":"locate","text":"Methods"}`. Each response identifies its process and revision. Operations use the native method names and keyword arguments below. The session only inspects one file. Use `{"op":"reload"}` after replacing that file and `{"op":"close"}` to finish. Keep edits in the builder. Linux native sessions require the full system LibreOffice component and its matching Python UNO bridge (`python3-uno` on Debian/Ubuntu). Report missing dependencies. Use file operations directly for tasks that only need them.

Run `<python> -B -X utf8 builder.py "<helpersDirectory>"` in the workspace using the paths from this skill. Use actual filenames and selectors. Save edits to a new copy.

Keep the same object for repeated queries. File objects from `art.open` need no `close()` call. Across commands in the same working directory, use `token = before.checkpoint()` and `print(token)` and restore using `before = art.resume(path, token)`. This reuses saved results, PDF and images, never live processes. If the inputs changed, open the current version again. For incremental checks run `before.check_layout()` before checkpointing and `before.review_changes(after)` after editing. The latter returns change counts, issues and `reviewPages` image paths. Check actual images.

Use `doc.outline()` to see inherited heading levels, paragraph numbers and bookmarks. `doc.tables([1])[0]["rows"]` reports row numbers, repeated headers and cells with their `column`, `span`, `paragraphs` and `text`. Merged cells may span columns and nested tables have separate numbers. Use the returned paragraph numbers with `find` to distinguish repeated labels before editing.

Check `doc.inspect()["designIssues"]` for heading jumps and possible low contrast, including theme colors on solid run or paragraph shading. Verify the printed colors. Compare heading weight and table spacing with the template. Keep a heading with its following text and repeat column labels when a long table continues. Avoid shrinking text to meet a page count. Compare `featureChanges` after editing, especially fields and bookmarks. Unchanged counts still need content checks.

If exact pagination matters, check the final page breaks and headings in the intended viewer when available. Name the engine used for any page count you report.

On Windows x64 or Linux, use the native engine in a `with` block. For changes to existing linked headings, use the file created by `edit` as the input.

```python
with updated.native() as live:
    print(live.writer_layout()["issues"])
    print(live.locate("Final report"))
    result = live.refresh_references(output="linked.docx")
    print(result["changes"], result["skipped"])
    live.load(art.open("linked.docx"))
    print(live.render([1])["pages"])
```

- `refresh_references` preserves the original styles, TOC levels and links while updating supported existing body REF, PAGEREF and TOC display text from Writer bookmarks and formatted page labels. Inspect any skipped references. It does not add or remove entries.
- For a full rebuild, `revised = live.refresh_fields(output="rebuilt.docx")` updates all fields and document indexes through Writer and exports a separate file. Writer can change unrelated features and TOC membership. Reopen the export and compare headings, fields, sections, media and pagination before delivery.
- `live.fields()` gives field displays and index text. `live.writer_layout()` returns physical pages of body paragraphs and tables. Use `live.locate` with `live.render`, and `doc.locate` with `doc.render`. PDF export can omit the blank pages Writer counts between sections. Printed page labels may differ from both. Use `doc.find` for editable paragraph numbers.

```python
import sys
sys.path.insert(0, sys.argv[1])
import hbs_artifact as art

doc = art.open("draft.docx")
print(doc.summary())
print(doc.find("First draft"))
print(doc.paragraphs("1,3-5"))
updated = doc.edit([
    {"paragraph": 3, "old": "First draft", "new": "Final report"},
    {"part": "word/header1.xml", "paragraph": 1, "old": "Team A", "new": "Operations"},
], output="report.docx")
print(updated.locate("Final report"))
print(doc.compare(updated, details=True))
print(doc.compare_layout(updated))
print([p["image"] for p in updated.render()["pages"]])
```

- Use the part and one-based paragraph number from `find`. Numbering includes paragraphs in tables and starts again in each header/footer. The default target is the main body.
- Every change must match one literal occurrence. For intentional repeats use `"all": True` in the selected scope. Replacements can span adjacent runs. They inherit the first matched run's style. Preserve other styles with separate changes. Field results, deleted text, breaks and hyperlink boundaries need dedicated handling.
- Use `inspect()` for fields, headers, footers and revisions. `locate(text)` searches the actual PDF text. It returns page numbers and rectangles in points (x, y, width, height from top left). For detail use `render(pages=[2], region=(20, 40, 250, 90), dpi=192)`.
- `check_layout()` flags possible blank pages. `compare_layout` compares pixels at the selected DPI by page position. Check reflow and inspect affected pages visually before claiming layout quality.
- For new files, `with art.create("report.docx") as doc:` yields a python-docx Document. It saves atomically on successful exit. For structural reformatting use the document library or targeted OOXML directly.

## Editable charts

Use `doc.check_charts()` to identify an existing chart by its drawing name. Check the embedded workbook, sheets, series bindings and issues. Preserve external links and complex chart groups.

```python
from docx.shared import Inches
draft = doc.add_chart("Regions", after=3, box=(Inches(5.8), Inches(3)),
    data=[["Region", "Units"], ["North", 12], ["South", 10]],
    kind="column", title="Units by region", output="draft.docx")
final = draft.edit_chart("Regions", title="Quarterly units",
    inputs=[dict(sheet="Data", cell="B3", value=14)], series={1: dict(color="126296")},
    output="final.docx")
print(final.check_charts("Regions"))
```

Insert after a paragraph directly in the document body. Use its one-based number and a (width, height) box. Check page flow. Use only the requested data. The chart embeds a new XLSX with a sheet called Data. The first row names series, the first column supplies categories or numeric X values for scatter. Each remaining column supplies one series. Choose `column`, `bar`, `line`, `area`, `scatter`, `pie` (one series) or `doughnut`. Use nonnegative shares for circular charts.

For `kind="combo"`, put the column series before the lines in the matrix. The last series uses a line on the right axis. Use `line_count` for multiple lines and `secondary_axis=False` for a shared scale. Label both scales when units differ, e.g. `y_title="Units", secondary_y_title="Margin", secondary_value_format="0%"` for fractions. Use `seriesStyles[].editIndex` to edit a series across groups. On `category_order_mismatch`, compare `referenceEditIndex` and `editIndex` at the one-based `point`. Keep each label paired with its values when correcting the source or binding. Refresh after alignment.

Optional chart settings include `legend="bottom"` (or top/left/right/False), `labels=True`, `x_title`, `y_title` and `value_format` for charts with axes. Creation accepts an optional explicit `series=[dict(name_ref="B1", categories="A2:A3", values="B2:B3", color="126296")]` list. Edit specific series by one-based position. Supply local A1 ranges or quoted sheet references. Only use `inputs` to change literal cells of a local embedded XLSX. Verify saved values and chart caches, compare the package and inspect rendered pages. Report unsupported or unverified bindings.
