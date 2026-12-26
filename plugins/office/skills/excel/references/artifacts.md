# Spreadsheet operations

For repeated Windows x64 or Linux inspections across tool calls, start `<python> -B -X utf8 -u <helpersDirectory>/office.py session <file>` via `exec_command` with `tty: true`. Use `control_command` on its session ID. The ready response lists parameter names. For interactive replies try `yield_time_ms: 1000` on `control_command`. The process stays alive, so a long yield can wait long after the reply. Poll the same session until the response arrives before sending another operation. For a known sequence prefer one Python script using `with book.native() as live:`. Send a JSON line ending in Enter, such as `{"op":"values","outputs":[["Budget","D4"]]}`. Each response identifies its process and revision. Operations use the native method names and keyword arguments below. The session only inspects one file. Use `{"op":"reload"}` after replacing that file and `{"op":"close"}` to finish. Keep edits in the builder. Linux native sessions require the full system LibreOffice component and its matching Python UNO bridge (`python3-uno` on Debian/Ubuntu). Report missing dependencies. Use file operations directly for tasks that only need them.

Run `<python> -B -X utf8 builder.py "<helpersDirectory>"` in the workspace using the paths from this skill. Use actual filenames and selectors. Save edits to a new copy.

Keep the same object for repeated queries. File objects from `art.open` need no `close()` call. Across commands in the same working directory, use `token = before.checkpoint()` and `print(token)` and restore using `before = art.resume(path, token)`. This reuses saved results, PDF and images, never live processes. If the inputs changed, open the current version again. For incremental checks run `before.check_layout()` before checkpointing and `before.review_changes(after)` after editing. The latter returns change counts, issues and `reviewPages` image paths. Check actual images.

For Windows x64 or Linux, open `with book.native() as live:` for one isolated Calc process. Use `live.trace("Budget", "D4", direction="precedents")` or the default dependents for the engine's token graph, `live.values([("Budget", "D4")])` for values and display text, and `live.render_range("Budget", "A1:D4")` for direct images. The session JSON for a range is `{"op":"render_range","sheet":"Budget","region":"A1:D4"}`. `live.simulate(scenarios, outputs)` uses numeric/text inputs and verifies only the requested output cells. Check each result's status and unresolved references. For an audited full workbook use `live.recalculate(output="verified.xlsx")` or the file edits below.

```python
import sys
sys.path.insert(0, sys.argv[1])
import hbs_artifact as art

book = art.open("budget.xlsx")
print(book.summary())
print(book.cells("Budget", "A1:D4"))
print(book.formulas("Budget", "D2:D4"))
print(book.trace("Budget", "B2"))
updated = book.edit([
    {"sheet": "Budget", "cell": "B2", "value": 15},
    {"sheet": "Budget", "cell": "D4", "formula": "=SUM(D2:D3)"},
], output="revised.xlsx", recalc=True)
print(updated.cells("Budget", "D4"))
print(book.compare(updated))  # add details=True for all changed cells and package parts
print([p["image"] for p in updated.render_range("Budget", "A1:D4")["pages"]])
```

- `cells` returns sparse cached values. A cache can be stale or absent. `formulas` returns formula text and cached results. Use `errors()` for errors, missing caches and metadata issues. Use `inspect()` for all formulas, dynamic arrays, `definedNames` and `invalidDefinedNames`. Keep exact sheet names, including trailing spaces.
- `book.region("Budget", "A1:D4")` returns sparse `values`, `formulas`, `cellStyles` keyed by address, `styles` keyed by style ID, widths, heights, merges, conditional format ranges and `validations`, including extended lists. With `resolve_lists=True`, inspect each list's `options` for literal choices, cached values of absolute ranges or unresolved expressions. Direct styles keep the authored colors and expose resolved `foreground` and `background` when known. `conditionalCells` estimates matched colors, priorities and contrast from saved values. Recalculate formulas first. Check `issues` and `unverifiedConditionalFormats` for complex expressions, icon sets and other unresolved cases. Render the affected range to check actual formatting, table styles, contrast and clipping.
- When adding a sheet to an existing file, preserve source cells, style inheritance, widths and controls. Prefer loading the original and adding the sheet over recreating its tabs from values. If library round trips drop required features, verify or retain the relevant OOXML parts. Check `summary()["package"]` for `compatibilityWarnings`. Excel can reject `xml:space` on document properties written by openpyxl. HBS creation, targeted edits and recalculation normalize the attribute in output files while retaining the text. Deliver the checked output, not an earlier draft.
- For a block write use `{"sheet":"Budget","range":"B2:C3","values":[[10,4],[12,3]]}`. Match the rectangular size exactly. Fill relative formulas with `{"sheet":"Budget","range":"D2:D3","formula":"=B2*C2"}`. The top-left formula moves across and down with Excel anchors. Add `"styleFrom":"C2"` to reuse one existing cell's direct style on this sheet if appropriate for the new values.
- Use `trace(..., details=True)` on a file or native session for `steps` and `cells`. Check `valueSource`. File caches may differ from engine values. Ranges include only stored cells. After editing, `book.compare(updated)` splits `cellChanges` into `inputs`, `formulas` and `caches`. Use `details="edits"` to list only actual input and formula edits while still counting cache updates. Check `featureChanges` for lost validations, filters or names. Confirm the underlying rules on edited ranges.
- Make units and dates clear. Keep numeric zeros distinct from missing inputs. Check a representative input change, the first and last filled formulas, and totals separately. Apply number formats to numeric values. Preserve templates and unrelated controls.
- Align comparable numbers and use consistent precision. Emphasize the key comparison with a restrained accent. Check the whole chart at print size, including the legend and the longest labels.
## Editable charts

Prefer targeted chart changes for existing workbooks. Start from the calculated file, then check the final output.

```python
created = book.add_chart("Budget", "Spending", kind="column", anchor="E2:N22",
    title="Spending by quarter", y_title="USD", value_format="#,##0", legend="bottom",
    series=[dict(name_ref="B1", categories="A2:A5", values="B2:B5"),
            dict(name="Forecast", categories="A2:A5", values="C2:C5", color="2165A3")],
    output="draft.xlsx")
final = created.edit_chart("Budget", "Spending", title="Quarterly spending",
    series={2: dict(values="'Plan 2'!B2:B5", point_colors={4: "B24322"})}, output="final.xlsx")
print(final.check_charts("Budget", "Spending"))
print(book.compare(final, details="edits"))
```

- Choose `column`, `bar`, `line`, `area`, `pie`, `doughnut` or `scatter`. Use one series for pie. Use nonnegative parts of a whole for circular charts. Avoid one uniform series color for all slices. Bind series to a row or column of equal-length local A1 ranges. For scatter, `categories` and `values` are numeric X and Y. Use a single-cell `name_ref` or a literal `name`. Use exact sheet names and double apostrophes in quoted names.
- For `kind="combo"`, put column series first and line series last. Use `line_count` for the number of lines (default 1). Label both scales, for example `y_title="Revenue (USD)", secondary_y_title="Margin", secondary_value_format="0%"` for fractions. Use `secondary_axis=False` for a shared scale. For existing combinations use `seriesStyles[].editIndex` in `series={2: ...}`. Check the legend, axis units and point alignment in the target app when available. On `category_order_mismatch`, compare `referenceEditIndex` and `editIndex` at the one-based `point`. Keep each label paired with its values when correcting the source or binding. Refresh after alignment.
- For sheet-scoped names such as `Data!Sales`, `resolvedRange` shows the current cells for absolute A1 definitions and `OFFSET(Data!$B$2,0,0,COUNT(Data!$B$2:$B$50),1)`. Test a new row on a copy, refresh the caches and check that both categories and values grow while the names remain linked. Report other indirect sources as unverified.
- The drawing name is independent of the title. The two anchor cells give the top-left and bottom-right corner positions. Include print margins. Only pass `print_area="A1:P26"` if replacing that sheet’s print area is intended. Set `x_title` (categories), `y_title` (values), `value_format`, `labels=True` for values, and `legend` (top/bottom/left/right or False) as needed. Edits patch supplied properties. A new title replaces a linked or rich title. Use one-based series positions and one-based point keys.
- Run `check_charts(sheet)` or select one by drawing name. Inspect the status, `charts[].bindings` and `issues`. Saved caches can be stale. After changing source cells, verify formula results, then use `book.edit_chart(sheet, name, refresh=True, output=...)` for ordinary A1 bindings. Check the new copy. Keep external sources, multi-level categories and complex chart groups intact. Report unresolved sources. An `ok` status compares references and caches against stored data. Check formulas independently, plus the rendered chart and actual source controls.
- For a requested largest absolute value, read `maxAbsSource` on each `val` or `yVal` binding after recalculation. It gives the signed `value` as text, one-based `point`, source `address` and number of `ties` across the whole range, including hidden rows. Match that point to its category and the saved `seriesStyles[].pointColors`. Cross-check with `max(numeric.items(), key=lambda pair: abs(pair[1]))` on a numeric cell mapping. Replace any obsolete highlight and check the image.
- Check `seriesStyles` for direct series and point colors. Theme keys and transforms can remain symbolic. For bars, inspect `invertIfNegative` and `pointInvertIfNegative`. Excel can invert a negative point with an implicit setting even when series inversion is off. Explicit `point_colors` writes disable inversion at those points. The optional `page_area` is a known single page of cells from the target printer. For example, with page breaks before F and O and rows 1–40 on the page, use `book.check_charts(sheet, name, page_area="F1:N40")`. Inspect `pageFit`. This checks two-cell anchor bounds only. Leave extra room inside page edges. Different printers can split a chart even when the preview fits. Use `edit_chart(..., anchor="F2:N25")` to move or resize without changing data, chart XML or print settings. Check whole-sheet printing with a worksheet cell selected.

- `book.drawings("Budget")` shows Excel anchors and the saved chart groups, category references and value references. Check `plotVisibleOnly` if a source is hidden. Check each chart’s `issues` for implicit axis visibility or legend overlay. In Excel, axes can disappear even when a preview displays them. Compare actual plotted direction, zeros, labels, axes and highlights against the cells. For a signed difference, a single series on a zero baseline is usually clearer than stacked columns. Keep the entire chart within the print area when printing. On affected engines a preview can disable negative-color inversion to keep signed bars on the correct side of zero. Check `engine.previewAdjustment` and confirm colors in the target viewer. For a new signed bar chart in openpyxl, set `series.invertIfNegative = False` when using a consistent fill, and put category labels below negative bars.
- To format one standard 2D column chart, use `final = book.format_column_chart("Budget", "Chart 1", output="final.xlsx", print_area="A1:H35")` on the calculated file. Use the real drawing name, not the title. It explicitly shows both axes, positions category labels below the plot and reserves space for titles and legends. Only set `print_area` when the layout permits replacing that sheet’s print area. Include extra space beyond the chart’s bottom and right edges to accommodate Excel's print scaling. The optional area uses one rectangular A1 reference without a sheet name. Reopen the result, compare cells and inspect the whole page. Keep intentionally hidden axes or overlays when required by the template.
## Calculations

- Write a literal with `value`, even when it starts with "=". Write ordinary formulas with `formula`. For shared formulas, dynamic arrays and data tables use targeted OOXML. Input edits preserve formulas and clear old caches. Without `recalc=True`, follow up with `updated.recalculate(output="calculated.xlsx")`.
- A failed calculation audit raises `art.CalculationError`. Read `exc.result["audit"]` and the retained candidate path in `exc.result["output"]`. The target stays untouched.
- `trace` follows static A1 dependents recursively. Use `direction="precedents"` for upstream ranges or `recursive=False` for direct references. Report unresolved names, external, indirect or spill references. Verify actual effects on a copy.
- Use independent scenarios for what-if analysis. An empty list recalculates the unchanged baseline.

```python
scenarios = {"base": [], "higher": [{"sheet": "Budget", "cell": "B2", "value": 25}]}
print(book.simulate(scenarios, [("Budget", "D4")]))
```

- `render_range` prints a private copy with a temporary print area. It may span several pages. Use `render()` to check the original print layout.
- The native version paints only the requested sheet rectangle. Query the edited workbook with `live.load(updated)` before taking its preview. `live.trace` uses Calc formula tokens and preserves cross-sheet addresses. Check indirect references by changing an input. Compare formula text separately from cached results, which can change at floating-point precision after recalculation.
- For new workbooks, `with art.create("book.xlsx") as book:` yields an openpyxl Workbook, published on successful exit. Recalculate after writing formulas.
