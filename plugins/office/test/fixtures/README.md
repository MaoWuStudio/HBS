# Office regression fixtures

`spill-rich-error.xlsx` is the unmodified `sc/qa/unit/data/xlsx/Spill.xlsx` fixture from [LibreOffice core at 9d375606275c5e71391d905e68d2e59a51d9833f](https://github.com/LibreOffice/core/blob/9d375606275c5e71391d905e68d2e59a51d9833f/sc/qa/unit/data/xlsx/Spill.xlsx), under the project's [MPL-2.0 license](https://github.com/LibreOffice/core/blob/9d375606275c5e71391d905e68d2e59a51d9833f/COPYING.MPL).

It exercises real Excel value metadata for `#SPILL!`. Helper tests use separate synthetic calculation candidates to check package merging and stale metadata removal; those tests do not establish calculation-engine correctness.

`spill-propagation-blocked.xlsx` and `spill-propagation-unblocked.xlsx` were created for HBS regression tests from XlsxWriter formulas (`SEQUENCE(3,2)`, spill references, `SUM`, and a genuine `VALUE` error) and recalculated/saved by an isolated Microsoft Excel process on 2026-10-17. They contain no user document data. They distinguish direct spill metadata, propagated spill metadata, genuine `#VALUE!`, and removal of stale error metadata after unblocking. The input construction is in `helpers_test.py`.
