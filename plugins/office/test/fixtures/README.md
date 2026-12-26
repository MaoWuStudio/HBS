# Office regression fixtures

`spill-rich-error.xlsx` is the unmodified `sc/qa/unit/data/xlsx/Spill.xlsx` fixture from [LibreOffice core at 9d375606275c5e71391d905e68d2e59a51d9833f](https://github.com/LibreOffice/core/blob/9d375606275c5e71391d905e68d2e59a51d9833f/sc/qa/unit/data/xlsx/Spill.xlsx), under the project's [MPL-2.0 license](https://github.com/LibreOffice/core/blob/9d375606275c5e71391d905e68d2e59a51d9833f/COPYING.MPL).

It exercises real Excel value metadata for `#SPILL!`. Helper tests use separate synthetic calculation candidates to check package merging and stale metadata removal; those tests do not establish calculation-engine correctness.

`spill-propagation-blocked.xlsx` and `spill-propagation-unblocked.xlsx` were created for HBS regression tests from XlsxWriter formulas (`SEQUENCE(3,2)`, spill references, `SUM`, and a genuine `VALUE` error) and recalculated/saved by an isolated Microsoft Excel process on 2026-10-17. They contain no user document data. They distinguish direct spill metadata, propagated spill metadata, genuine `#VALUE!`, and removal of stale error metadata after unblocking. The input construction is in `helpers_test.py`.

## Public Office regressions

[The sample manifest](public-documents.json) pins eight public Word, Excel and PowerPoint inputs by their original URL and SHA-256. The repository stores the manifest only. The examples cover an EPA workshop agenda, a grouped slide deck and a registration template, Australian budget data and bookmarks, UK energy formulas, and two Microsoft Office Scripts workbooks. The conditional-format case applies a known low-contrast rule to a disposable copy of the sample data.

Run `<managed-python> -B plugins/office/test/public_documents_test.py --sources <directory>` using local copies with the listed filenames. Add `--fetch-missing` to download missing public files explicitly. Keep the directory outside source control. When a publisher replaces a document, retain the recorded input and review sample changes and expectations together before updating its digest. The checks do not invoke a model or transfer document previews.
