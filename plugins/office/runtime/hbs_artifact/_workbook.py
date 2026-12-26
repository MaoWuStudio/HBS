# SPDX-License-Identifier: MPL-2.0
"""Spreadsheet queries, non-destructive edits and isolated what-if calculations."""
from copy import deepcopy
from pathlib import Path
from types import SimpleNamespace
from zipfile import ZipFile

from lxml import etree as ET
from openpyxl.utils.cell import absolute_coordinate, coordinate_to_tuple, get_column_letter, quote_sheetname, range_boundaries

import office
from document_files import create_output_directory, write_parts
from workbook_inputs import edit_cells
from workbook_ooxml import NS, TAG, CellRanges, excel_property_parts, parse_workbook_xml

from ._artifact import Artifact, changes_list
from ._files import check_package, staged_output


class CalculationError(RuntimeError):
    def __init__(self, result):
        self.result = result
        audit = result['audit']
        super().__init__(f"Recalculation {result['status']}: {len(audit['errors'])} errors, "
                         f"{len(audit['uncachedFormulaCells'])} uncached formulas, "
                         f"{len(audit['valueMetadataIssues'])} metadata issues. Candidate: {result['output']}")


def _bounds(region):
    left, top, right, bottom = range_boundaries(region)
    if not (left and top and right and bottom and left <= right <= 16384 and top <= bottom <= 1048576):
        raise ValueError(f'Expected an Excel cell or rectangular range: {region!r}')
    return left, top, right, bottom


def _reference(sheet, cell):
    return quote_sheetname(sheet) + '!' + cell


def _print_area(archive, sheet, region, *, isolate=False):
    """Keep other sheet settings unless printing a region from a disposable copy."""
    part = 'xl/workbook.xml'
    root = parse_workbook_xml(archive.read(part))
    sheets = root.findall('s:sheets/s:sheet', NS)
    names = [item.get('name') for item in sheets]
    if sheet not in names:
        raise KeyError(sheet)
    index = str(names.index(sheet))
    if isolate:
        for item in sheets:
            item.set('state', 'visible' if item.get('name') == sheet else 'hidden')
        for view in root.findall('s:bookViews/s:workbookView', NS):
            view.set('activeTab', index)
            view.set('firstSheet', index)
    definitions = root.find('s:definedNames', NS)
    if definitions is None:
        definitions = ET.Element(TAG + 'definedNames')
        anchor = root.find('s:externalReferences', NS)
        if anchor is None:
            anchor = root.find('s:functionGroups', NS)
        if anchor is None:
            anchor = root.find('s:sheets', NS)
        anchor.addnext(definitions)
    area = None
    for item in list(definitions):
        if item.get('localSheetId') != index:
            continue
        if item.get('name') == '_xlnm.Print_Area':
            area = item
        elif isolate and item.get('name') == '_xlnm.Print_Titles':
            definitions.remove(item)
    if area is None:
        area = ET.SubElement(definitions, TAG + 'definedName', name='_xlnm.Print_Area', localSheetId=index)
    area.text = _reference(sheet, absolute_coordinate(region))
    return {part: ET.tostring(root, encoding='UTF-8', xml_declaration=True)}


def _print_copy(source, destination, sheet, region):
    with ZipFile(source) as archive:
        write_parts(archive, destination, _print_area(archive, sheet, region, isolate=True))


def _recalculate(path, target, timeout, *, converter=None):
    args = SimpleNamespace(command='recalc', file=path, output=target, timeout=timeout)
    values = {}
    result = office.convert(args, cell_values=values, converter=converter)
    if not result['committed']:
        raise CalculationError(result)
    evidence = {key: result[key] for key in ('sourceSha256', 'engine', 'cleanupWarning', 'normalizedPropertyParts') if key in result}
    return {**result['audit'], 'calculation': evidence}, values


class Workbook(Artifact):
    kind = 'workbook'

    def __init__(self, path, calculated=None):
        super().__init__(path)
        self._values = {}
        self._dependencies = None
        self._print_areas = {}
        if calculated is not None:
            audit, self._values = calculated
            if audit['sha256'] != self.revision:
                raise RuntimeError('The calculated file changed after publication. Reopen and inspect it.')
            self._report = {**audit, 'file': str(self.path)}

    def _read_report(self):
        return office.inspect(self.path, cell_values=self._values)

    def cells(self, sheet, region=None):
        """Sparse address -> cached value mapping. Missing caches remain None until recalculated."""
        self._inspection()
        values = self._values[sheet]
        if region is None:
            return dict(values)
        left, top, right, bottom = _bounds(region)
        if left == right and top == bottom:
            address = f'{get_column_letter(left)}{top}'
            return {address: values[address]} if address in values else {}
        result = {}
        for address, value in values.items():
            row, col = coordinate_to_tuple(address)
            if top <= row <= bottom and left <= col <= right:
                result[address] = value
        return result

    def formulas(self, sheet=None, region=None):
        """Get formula text and caches in a range, preserving array anchors."""
        report = self._inspection()
        if sheet is not None and not any(s['name'] == sheet for s in report['sheets']):
            raise KeyError(sheet)
        bounds = _bounds(region) if region is not None else None
        result = []
        for record in report['formulas']:
            name, cell = record['address'].rsplit('!', 1)
            if sheet is not None and name != quote_sheetname(sheet):
                continue
            if bounds is not None:
                left, top, right, bottom = bounds
                row, col = coordinate_to_tuple(cell)
                if not (top <= row <= bottom and left <= col <= right):
                    continue
            result.append(dict(record))
        return result

    def errors(self):
        audit = self._inspection()
        return deepcopy({k: audit[k] for k in ('status', 'errors', 'uncachedFormulaCells', 'valueMetadataIssues')})

    def region(self, sheet, region, *, resolve_lists=False):
        """Return stored values, formulas, direct styles and controls. Never expand missing cells."""
        from ._region import inspect_region, list_sources
        report = inspect_region(self.path, sheet, region, _bounds(region), self.cells(sheet, region),
                                self.formulas(sheet, region), self._values[sheet])
        if resolve_lists:
            list_sources(self, sheet, report['validations'])
        self._check()
        return report

    def drawings(self, sheet):
        """Spreadsheet drawing anchors and chart series references, without following external links."""
        from ._drawings import drawings
        self._check()
        result = drawings(self.path, sheet)
        self._check()
        return result

    def check_charts(self, sheet, name=None, *, page_area=None):
        """Verify drawing links, series, axes and saved chart caches against local worksheet cells."""
        from ._chart_audit import audit
        self._check()
        report = audit(self.path, sheet, name, page_area=page_area)
        self._check()
        return report

    def add_chart(self, sheet, name, *, kind, anchor, series, output, print_area=None, **options):
        """Attach a named 2D chart. Anchor uses two corner cells, series is a list of bindings."""
        return self._write_chart(sheet, name, output, anchor, print_area, True, kind, series=series, **options)

    def edit_chart(self, sheet, name, *, output, anchor=None, print_area=None, **options):
        """Patch one chart. Pass series={1: {...}} for a partial change or refresh=True for caches."""
        return self._write_chart(sheet, name, output, anchor, print_area, False, None, **options)

    def _write_chart(self, sheet, name, output, anchor, print_area, create, kind, **options):
        from ._chart_audit import audit, check_changes
        from ._chart_data import Sources
        from ._chart_package import attach, select, serialize
        from ._chart_xml import configure, new_chart
        if not isinstance(name, str) or not name.strip():
            raise ValueError('Specify a drawing name.')
        with staged_output(output, self) as candidate:
            with ZipFile(self.path) as archive:
                changes = excel_property_parts(archive)
                part = (attach if create else select)(archive, sheet, name, anchor, changes)
                if create or options:
                    if create:
                        root = new_chart(kind, secondary_axis=options.pop('secondary_axis', None))
                    else:
                        root = parse_workbook_xml(archive.read(part))
                    configure(root, Sources(archive), sheet, create=create, **options)
                    changes[part] = serialize(root)
                if print_area is not None:
                    _bounds(print_area)
                    changes.update(_print_area(archive, sheet, print_area))
                write_parts(archive, candidate, changes)
            check_package(candidate)
            result, = audit(candidate, sheet, name)['charts']
            if result.get('part') != part:
                raise ValueError('The output chart relationship does not resolve to the edited part.')
            if result['issues']:
                existing = [] if create else self.check_charts(sheet, name)['charts'][0]['issues']
                check_changes(result['issues'], existing, refresh=options.get('refresh', False))
        return Workbook(output)

    def format_column_chart(self, sheet, name, *, output, print_area=None):
        """Show both axes, put categories below the bars and reserve legend/title space."""
        from ._drawings import column_layout
        targets = [chart['part'] for obj in self.drawings(sheet) if obj.get('name') == name
                   for chart in obj.get('charts', []) if chart.get('part') and 'issue' not in chart]
        if len(targets) != 1:
            raise ValueError('Select a single chart by the drawing name from drawings(sheet).')
        with staged_output(output, self) as candidate:
            with ZipFile(self.path) as archive:
                changes = {targets[0]: column_layout(archive, targets[0]), **excel_property_parts(archive)}
                if print_area is not None:
                    _bounds(print_area)
                    changes.update(_print_area(archive, sheet, print_area))
                write_parts(archive, candidate, changes)
            check_package(candidate)
        return Workbook(output)

    def render_range(self, sheet, region, *, pages=None, dpi=144, refresh=False, timeout=None):
        """Print a selected rectangle with its workbook's formatting and scaling."""
        self._check()
        _bounds(region)
        key = sheet, absolute_coordinate(region.upper())
        layout = self._print_areas.get(key)
        reuse = not refresh and layout is not None and layout.intact()
        if not reuse:
            parent = Path.cwd() / '.tmp' / 'document-previews'
            parent.mkdir(parents=True, exist_ok=True)
            work = create_output_directory(parent, 'hbs-area-')
            copy = work / self.path.name
            try:
                _print_copy(self.path, copy, sheet, key[1])
                layout = Workbook(copy)._preview(parent, timeout)
                self._check()
                layout.result.update(source=str(self.path), sourceSha256=self.revision, sheet=sheet, range=key[1],
                                     printCopySha256=layout.result['sourceSha256'])
                self._print_areas[key] = layout
            finally:
                copy.unlink(missing_ok=True)
                work.rmdir()
        return layout.render(pages, dpi, None, reuse)

    def _trace_details(self, start, found, live_values=None):
        """Expand ranges only over cells present in this revision, even for A:A."""
        report = self._inspection()
        targets = {(start.sheet, start.ref): None}
        ranges = {}
        for area in found:
            if ':' in area.ref:
                first = get_column_letter(area.left) + str(area.top)
                last = get_column_letter(area.right) + str(area.bottom)
                ranges.setdefault(area.sheet, []).append(first + ':' + last)
            else:
                targets[area.sheet, area.ref] = None
        for sheet, blocks in ranges.items():
            index = CellRanges(blocks)
            for address in self._values[sheet]:
                if address in index:
                    targets[sheet, address] = None
        formulas = {f['address']: f['formula'] for f in report['formulas']}
        if live_values:
            cells = live_values(targets)
            for address, item in cells.items():
                # XCell.getFormula also returns a textual serialization of
                # literals. Only actual formula cells should look calculated.
                if address not in formulas:
                    item['formula'] = None
            return {'valueSource': 'engine', 'cells': cells}
        cells = {}
        for name, address in targets:
            key = _reference(name, address)
            cells[key] = {'formula': formulas.get(key), 'value': self._values[name].get(address)}
        return {'valueSource': 'file_cache', 'cells': cells}

    def trace(self, sheet, cell, *, direction='dependents', recursive=True, details=False):
        """Trace literal A1 references. Dynamic/unsupported references are reported explicitly."""
        from ._references import References
        report = self._inspection()
        if self._dependencies is None:
            self._dependencies = References(report)
        return self._dependencies.trace(sheet, cell, direction, recursive, self._trace_details if details else None)

    def edit(self, changes, *, output, recalc=False, timeout=None):
        """Commit one batch. With recalc=True nothing is published until the audit succeeds."""
        with staged_output(output, self) as candidate:
            edit_cells(self.path, candidate, changes_list(changes))
            if recalc:
                audit = _recalculate(candidate, candidate, timeout)
            else:
                check_package(candidate)
                audit = None
        return Workbook(output, audit)

    def recalculate(self, *, output, timeout=None):
        with staged_output(output, self) as candidate:
            audit = _recalculate(self.path, candidate, timeout)
        return Workbook(output, audit)

    def simulate(self, scenarios, outputs, *, timeout=None):
        """Calculate independent scenarios from the same revision, retaining individual failures."""
        self._check()
        targets = []
        for sheet, cell in outputs:
            address = cell.upper().replace('$', '')
            if ':' in address:
                raise ValueError('Each scenario output must be one cell.')
            col, row, _, _ = _bounds(address)
            targets.append((sheet, f'{get_column_letter(col)}{row}'))
        if not targets:
            raise ValueError('Specify the output cells to observe.')
        parent = Path.cwd() / '.tmp' / 'document-previews'
        parent.mkdir(parents=True, exist_ok=True)
        results = {}
        for name, changes in scenarios.items():
            work = create_output_directory(parent, 'hbs-scenario-')
            candidate = work / self.path.name
            try:
                if changes:
                    edited = self.edit(changes, output=candidate, recalc=True, timeout=timeout)
                else:
                    edited = self.recalculate(output=candidate, timeout=timeout)
                edited._check()
                values = {_reference(sheet, cell): edited._values[sheet].get(cell) for sheet, cell in targets}
                results[name] = {'status': 'success', 'values': values,
                                 'calculation': deepcopy(edited._report['calculation'])}
            except CalculationError as error:
                results[name] = {'status': error.result['status'], 'error': str(error),
                                 'errors': error.result['audit']['errors'], 'candidate': error.result['output']}
            except Exception as error:
                results[name] = {'status': 'failed', 'error': str(error)}
            finally:
                candidate.unlink(missing_ok=True)
                if not any(work.iterdir()):
                    work.rmdir()
        return results
