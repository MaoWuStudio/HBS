# PowerPoint file operations

For repeated Windows x64 or Linux inspections across tool calls, start `<python> -B -X utf8 -u <helpersDirectory>/office.py session <file>` via `exec_command` with `tty: true`. Use `control_command` on its session ID. The ready response lists parameter names. For interactive replies try `yield_time_ms: 1000` on `control_command`. The process stays alive, so a long yield can wait long after the reply. Poll the same session until the response arrives before sending another operation. For a known sequence prefer one Python script using `with deck.native() as live:`. Send a JSON line ending in Enter, such as `{"op":"render","pages":[3],"dpi":96}`. Each response identifies its process and revision. Operations use the native method names and keyword arguments below. The session only inspects one file. Use `{"op":"reload"}` after replacing that file and `{"op":"close"}` to finish. Keep edits in the builder. Linux native sessions require the full system LibreOffice component and its matching Python UNO bridge (`python3-uno` on Debian/Ubuntu). Report missing dependencies. Use file operations directly for tasks that only need them.

Run `<python> -B -X utf8 builder.py "<helpersDirectory>"` in the workspace using the paths from this skill. Use actual filenames and selectors. Save edits to a new copy.

Keep the same object for repeated queries. File objects from `art.open` need no `close()` call. Across commands in the same working directory, use `token = before.checkpoint()` and `print(token)` and restore using `before = art.resume(path, token)`. This reuses saved results, PDF and images, never live processes. If the inputs changed, open the current version again. For incremental checks run `before.check_layout()` before checkpointing and `before.review_changes(after)` after editing. The latter returns change counts, issues and `reviewPages` image paths. Check actual images.

For Windows x64 or Linux, open `with deck.native() as live:` to keep one isolated engine active. Use `live.info()` for missing fonts, `live.render([2])` for direct slide images, and `live.render_shape(2, number)` for the native shape number from `live.slide(2)`. Native numbering can differ from the OOXML shape ID used by `edit`. `live.load(updated)` reuses the engine for another document. Static images cannot verify transitions or audio.

For a targeted edit, compare `deck.compare(updated, details=True)` with the requested changes. Inspect native images before and after. `compare_layout`, `check_layout` and `review_changes` need a full printed PDF. Use these for full-deck checks or when reflow may affect other pages.

## Review a title without converting the deck

Use `updated.slides([2])[0]["typographyIssues"]` for one slide, or `deck.compare(updated)["newTypographyIssues"]` for new or changed warnings. A `title_smaller_than_body` hint gives both shape IDs and point sizes. Compare with the source at the same zoom. On title and body placeholders, `dominantFontPt` estimates the size used by a majority of visible characters from run, paragraph, layout and master styles plus saved autofit scaling. It can be unknown. Free text boxes, emphasis, font substitutions and live reflow still need visual review.

Check whether the wording, line count or frame can change. Where allowed, try a concise title or two balanced lines. If only the size may change, include the actual body size as a candidate and compare nearby sizes. Preserve the exact wording. A deliberate template choice can stay.

Use `live.title_trials(slide, shape, text, sizes, dpi=96)` on the original deck for a plain, unrotated, single-paragraph title. Pass the **file shape ID** from `slides`, the new literal text and a list of sizes in points. In `trials` the template comes first, then each requested size. Each has an `image` path and `fontPt`. Check `outsideFrame` for possible overrun. An `inkHeightEm` near 2 can indicate wrapping even when lines touch. `inkBands` are separate pixel bands, which may include accents or effects. Inspect the images. The original is restored, with no saved changes.

Apply the chosen text and size as separate edits to the original deck. Check `featureChanges` and `newTypographyIssues`. Use `live.load(updated)` and `live.render([slide])` to verify the final line count, margins, divider and body. Isolated trials can differ in numbering and dynamic fields. Font substitutions can change wrapping. Mention any remaining readability cost.

## Visual review

Look at the full slide at its intended viewing size. The audience should be able to find the subject, then the evidence that explains it. On a chart slide, keep the comparison, units and labels legible. On a text slide, use alignment, spacing and emphasis to show which points belong together. Remove redundant labels and decoration where the brief allows. Check adjacent slides for consistent margins, repeated elements and the relative weight of headings. Use a close-up to diagnose a problem, then zoom back out to judge the result.

For a single-line title, leave room for differences in font metrics. If the target viewer is available, verify the final slide there. Otherwise identify the preview engine when reporting line fit.

## Edit and verify

```python
import sys
sys.path.insert(0, sys.argv[1])
import hbs_artifact as art

deck = art.open("draft.pptx")
print(deck.summary())
print(deck.slides([2]))
print(deck.find("Draft revenue"))
updated = deck.edit([
    {"slide": 2, "shape": 4, "old": "Draft revenue", "new": "Net revenue"},
    {"slide": 2, "shape": 5, "bounds": {"left": 914400, "width": 3657600}},
], output="review.pptx")
print(updated.check_layout())
print(deck.compare(updated, details=True))
print(deck.compare_layout(updated))
print(updated.render_shape(2, 4)["pages"][0]["image"])
print([p["image"] for p in updated.render()["pages"]])
```

- Use actual one-based slide numbers and numeric shape IDs from `slides` or `find`. Text may span styled runs, table cells are searchable, and grouped text is addressed by child shape ID. Each literal edit matches once unless you request `"all": True` in its scope. Use the optional one-based `paragraph` from a match for duplicates. Unchanged prefixes and suffixes retain their runs. The changed portion inherits the first affected run’s style.
- Bounds are absolute EMU (914400 per inch). Change only the desired `left`, `top`, `width` or `height` of a top-level shape with explicit geometry. A separate edit such as `{"slide": 2, "shape": 4, "fontSize": 24}` sets all ordinary text runs in the shape in points, keeping the template and other run properties. Verify the result visually. For advanced group geometry and animations, use the underlying library or precise OOXML.
- For many groups call `deck.group_review([2, 3], shape=17)` for issue lists, member counts, affected children and an optional selected ID. Use `slides([2])[0]["groupMembers"]` for nested child IDs, `groupPath` and slide-space bounds. Check `groupIssues` and `compare(...)["newGroupIssues"]` for possible full coverage, unknown geometry or bleed. `render_shape` also accepts a child ID. Theme contrast and coverage are hints. Look at actual images for partial overlap, rotations and transparency. Preserve intentional background bleed.
- `render_shape` shows the on-slide rectangle with any overlapping objects. It requires one PDF page per slide and known in-slide geometry. Alternatively use `render(pages=[2], region=(x, y, width, height), dpi=192)` in points from the top left.
- `check_layout` flags geometry and possible missing text. Decorative bleed, alternate text flow and converted graphics can cause warnings. `compare_layout` compares pixels by page position at the given DPI. Both still need visual review.
- For new decks, `with art.create("deck.pptx") as deck:` yields a python-pptx Presentation that saves atomically on successful exit.

## Editable charts

Use `deck.check_charts(slide=2)` to identify an existing chart by its drawing name. Check the embedded workbook, sheets, series bindings and issues. Preserve external links and complex chart groups.

```python
from pptx.util import Inches
draft = deck.add_chart("Regions", slide=2, box=(Inches(1), Inches(1.5), Inches(8), Inches(4)),
    data=[["Region", "Units"], ["North", 12], ["South", 10]],
    kind="column", title="Units by region", output="draft.pptx")
final = draft.edit_chart("Regions", slide=2, title="Quarterly units",
    inputs=[dict(sheet="Data", cell="B3", value=14)], series={1: dict(color="126296")},
    output="final.pptx")
print(final.check_charts("Regions", slide=2))
```

Use a one-based slide number and an (x, y, width, height) box in EMU. Check the slide for occlusion. Use only the requested data. The chart embeds a new XLSX with a sheet called Data. The first row names series, the first column supplies categories or numeric X values for scatter. Each remaining column supplies one series. Choose `column`, `bar`, `line`, `area`, `scatter`, `pie` (one series) or `doughnut`. Use nonnegative shares for circular charts.

For `kind="combo"`, put the column series before the lines in the matrix. The last series uses a line on the right axis. Use `line_count` for multiple lines and `secondary_axis=False` for a shared scale. Label both scales when units differ, e.g. `y_title="Units", secondary_y_title="Margin", secondary_value_format="0%"` for fractions. Use `seriesStyles[].editIndex` to edit a series across groups. On `category_order_mismatch`, compare `referenceEditIndex` and `editIndex` at the one-based `point`. Keep each label paired with its values when correcting the source or binding. Refresh after alignment.

Optional chart settings include `legend="bottom"` (or top/left/right/False), `labels=True`, `x_title`, `y_title` and `value_format` for charts with axes. Creation accepts an optional explicit `series=[dict(name_ref="B1", categories="A2:A3", values="B2:B3", color="126296")]` list. Edit specific series by one-based position. Supply local A1 ranges or quoted sheet references. Only use `inputs` to change literal cells of a local embedded XLSX. Verify saved values and chart caches, compare the package and inspect rendered pages. Report unsupported or unverified bindings.
