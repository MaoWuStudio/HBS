# SPDX-License-Identifier: MPL-2.0
"""OOXML cell and dynamic-array metadata shared by editing and cache transfer."""
from bisect import bisect_right
import posixpath
import re
from lxml import etree as ET
from openpyxl.utils.cell import coordinate_to_tuple, get_column_letter, range_boundaries

NS = {'s': 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'}
TAG = '{' + NS['s'] + '}'
REL = '{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id'
DA = '{http://schemas.microsoft.com/office/spreadsheetml/2017/dynamicarray}'
RICH = '{http://schemas.microsoft.com/office/spreadsheetml/2017/richdata}'
_CORE = '{http://schemas.openxmlformats.org/package/2006/metadata/core-properties}'
_SPACE = '{http://www.w3.org/XML/1998/namespace}space'


def excel_property_parts(archive):
    """Normalize only core properties on output. Cell whitespace is significant."""
    name = 'docProps/core.xml'
    if name not in archive.namelist():
        return {}
    raw = archive.read(name)
    if b'xml:space' not in raw:
        return {}
    root = parse_workbook_xml(raw)
    if root.tag != _CORE + 'coreProperties':
        return {}
    changed = False
    # openpyxl adds xml:space to metadata such as a title ending in a
    # space. Desktop Excel rejects the file before opening any worksheet.
    # Preserve the value itself, all custom properties and all sheet XML.
    namespaces = (_CORE, '{http://purl.org/dc/elements/1.1/}', '{http://purl.org/dc/terms/}')
    for prop in root:
        if isinstance(prop.tag, str) and prop.tag.startswith(namespaces) and prop.get(_SPACE) == 'preserve':
            del prop.attrib[_SPACE]
            changed = True
    return {name: ET.tostring(root, encoding='UTF-8', xml_declaration=True)} if changed else {}


def parse_workbook_xml(content):
    parser = ET.XMLParser(resolve_entities=False, load_dtd=False, no_network=True)
    root = ET.fromstring(content, parser)
    # OPC parts prohibit DTDs. Do not pass unresolved references to downstream
    # consumers or serialize a worksheet without its entity declarations.
    if root.getroottree().docinfo.doctype:
        raise ValueError('OOXML workbook parts must not contain a DTD')
    return root


def parse_worksheet(content):
    root = parse_workbook_xml(content)
    materialize_coordinates(root.find('s:sheetData', NS))
    return root


def materialize_coordinates(data):
    if data is None or not data.xpath('boolean(s:row[not(@r) or s:c[not(@r)]])', namespaces=NS):
        return
    # An omitted coordinate follows the previous physical row/cell, including
    # when an explicit coordinate leaves a gap. Comments do not occupy a slot.
    row_number = 0
    for row in data.iterchildren(TAG + 'row'):
        if row.get('r') is None:
            row.set('r', str(row_number + 1))
        row_number = int(row.get('r'))
        column = 0
        for cell in row.iterchildren(TAG + 'c'):
            if cell.get('r') is None:
                column += 1
                cell.set('r', f'{get_column_letter(column)}{row_number}')
            else:
                _, column = coordinate_to_tuple(cell.get('r'))


def sheets(archive):
    relationships = {r.get('Id'): r.get('Target') for r in parse_workbook_xml(archive.read('xl/_rels/workbook.xml.rels')).iterchildren('{*}Relationship')}
    return {s.get('name'): relationships[s.get(REL)].lstrip('/') if relationships[s.get(REL)].startswith('/') else posixpath.normpath('xl/' + relationships[s.get(REL)])
            for s in parse_workbook_xml(archive.read('xl/workbook.xml')).findall('s:sheets/s:sheet', NS)}


def dynamic_metadata(archive):
    relationships = parse_workbook_xml(archive.read('xl/_rels/workbook.xml.rels'))
    target = next((r.get('Target') for r in relationships.iterchildren('{*}Relationship') if r.get('Type', '').endswith('/sheetMetadata')), None)
    if target is None:
        return set()
    part = target.lstrip('/') if target.startswith('/') else posixpath.normpath('xl/' + target)
    root = parse_workbook_xml(archive.read(part))
    types = root.findall('s:metadataTypes/s:metadataType', NS)
    dynamic_types = {str(i + 1) for i, item in enumerate(types) if item.get('name') == 'XLDAPR'}
    future = root.findall('s:futureMetadata[@name="XLDAPR"]/s:bk', NS)
    dynamic_records = {str(i) for i, item in enumerate(future)
                       if any(p.get('fDynamic') in {'1', 'true'} for p in item.iter(DA + 'dynamicArrayProperties'))}
    return {str(i + 1) for i, item in enumerate(root.findall('s:cellMetadata/s:bk', NS))
            if any(r.get('t') in dynamic_types and r.get('v') in dynamic_records for r in item.findall('s:rc', NS))}


def error_value_metadata(archive):
    """Identify old cached rich errors, without interpreting unknown value types.

    MS-XLSX 2.3.6.1.3: rich errors use an _error structure; a vm index is
    workbook-local and must never be copied directly from a calculated package.
    """
    relationships = parse_workbook_xml(archive.read('xl/_rels/workbook.xml.rels'))
    parts = {r.get('Type', '').rsplit('/', 1)[-1]: r.get('Target') for r in relationships.iterchildren('{*}Relationship') if r.get('TargetMode') != 'External'}
    roots = {}
    for kind in ('sheetMetadata', 'rdRichValue', 'rdRichValueStructure'):
        target = parts.get(kind)
        if target is None:
            return {}
        roots[kind] = parse_workbook_xml(archive.read(target.lstrip('/') if target.startswith('/') else posixpath.normpath('xl/' + target)))
    metadata = roots['sheetMetadata']
    types = metadata.findall('s:metadataTypes/s:metadataType', NS)
    future = metadata.findall('s:futureMetadata[@name="XLRICHVALUE"]/s:bk', NS)
    values = roots['rdRichValue'].findall(RICH + 'rv')
    structures = roots['rdRichValueStructure'].findall(RICH + 's')
    errors = {}
    for index, block in enumerate(metadata.findall('s:valueMetadata/s:bk', NS), 1):
        refs = block.findall('s:rc', NS)
        if len(refs) != 1:
            continue  # Mixed records can contain metadata unrelated to errors.
        reference = refs[0]
        try:
            kind, future_index = int(reference.get('t')) - 1, int(reference.get('v'))
            if kind < 0 or future_index < 0 or types[kind].get('name') != 'XLRICHVALUE':
                continue
            rich_refs = list(future[future_index].iter(RICH + 'rvb'))
            if len(rich_refs) != 1:
                continue
            rich_index = int(rich_refs[0].get('i'))
            if rich_index < 0:
                continue
            value = values[rich_index]
            structure_index = int(value.get('s'))
            if structure_index < 0:
                continue
            structure = structures[structure_index]
            keys, data = structure.findall(RICH + 'k'), value.findall(RICH + 'v')
            if structure.get('t') == '_error' and len(keys) == len(data) and any(key.get('n') == 'errorType' for key in keys):
                errors[str(index)] = tuple(sorted((key.get('n'), key.get('t', 'd'), item.text) for key, item in zip(keys, data)))
        except (IndexError, TypeError, ValueError):
            continue  # Unknown/malformed metadata is not silently discarded.
    return errors


def formula_ranges(root, dynamic_indices, formulas=None):
    if formulas is None:
        formulas = root.findall('.//s:sheetData/s:row/s:c[s:f]', NS)
    return {cell.get('r'): {'cell': cell, 'formula': formula,
                           'range': formula.get('ref', cell.get('r')), 'dynamic': cell.get('cm') in dynamic_indices}
            for cell in formulas
            for formula in [cell.find('s:f', NS)]
            if formula.get('t') == 'array' or cell.get('cm') in dynamic_indices}


def rectangle(reference):
    left, top, right, bottom = range_boundaries(reference)
    if not all(isinstance(value, int) for value in (left, top, right, bottom)) or not (1 <= left <= right <= 16384 and 1 <= top <= bottom <= 1048576):
        raise ValueError(f'无效的工作表结果范围：{reference}')
    return left, top, right, bottom


def addresses(reference):
    left, top, right, bottom = rectangle(reference)
    for row in range(top, bottom + 1):
        for column in range(left, right + 1):
            yield f'{get_column_letter(column)}{row}'


def overlaps(first, second):
    a, b, c, d = range_boundaries(first)
    e, f, g, h = range_boundaries(second)
    return a <= g and e <= c and b <= h and f <= d


class CellRanges:
    """Index rectangular coverage by column bands; never expand empty Excel cells."""
    def __init__(self, references, exclude_anchors=False):
        self.bands = {}
        for reference in references:
            left, top, right, bottom = rectangle(reference)
            if exclude_anchors:
                self._add(left + 1, top, right, top)
                top += 1
            self._add(left, top, right, bottom)
        for column, spans in self.bands.items():
            merged = []
            for start, end in sorted(spans):
                if merged and start <= merged[-1][1] + 1:
                    merged[-1] = (merged[-1][0], max(end, merged[-1][1]))
                else:
                    merged.append((start, end))
            self.bands[column] = merged

    def _add(self, left, top, right, bottom):
        if left > right or top > bottom:
            return
        # Leaves cover the 16,384 columns in the OOXML grid.
        left, right = 16384 + left - 1, 16384 + right
        while left < right:
            if left % 2:
                self.bands.setdefault(left, []).append((top, bottom))
                left += 1
            if right % 2:
                right -= 1
                self.bands.setdefault(right, []).append((top, bottom))
            left //= 2
            right //= 2

    def __contains__(self, address):
        if not self.bands or not isinstance(address, str) or not re.fullmatch(r'[A-Z]+[1-9][0-9]*', address):
            return False
        try:
            row, column = coordinate_to_tuple(address)
        except ValueError:
            return False
        if row > 1048576 or column > 16384:
            return False
        node = 16384 + column - 1
        while node:
            spans = self.bands.get(node)
            if spans:
                pos = bisect_right(spans, (row, 1048576)) - 1
                if pos >= 0 and row <= spans[pos][1]:
                    return True
            node //= 2
        return False


class SheetCells:
    """Reuse exact row/cell identities for a single XML edit operation."""
    def __init__(self, root):
        self.root = root
        self.data = root.find('s:sheetData', NS)
        self.rows = {}
        self.cells = {}
        self.new_rows = {}
        self.new_cells = {}
        if self.data is not None:
            materialize_coordinates(self.data)
            for row in self.data.iterchildren(TAG + 'row'):
                self.rows.setdefault(row.get('r'), row)

    def at(self, address, style=None):
        if not isinstance(address, str) or not re.fullmatch(r'[A-Z]+[1-9][0-9]*', address):
            raise ValueError(f'无效的单元格地址：{address}')
        row_number, column = coordinate_to_tuple(address)
        if row_number > 1048576 or column > 16384:
            raise ValueError(f'单元格超出 Excel 工作表范围：{address}')
        if self.data is None:
            self.data = ET.Element(TAG + 'sheetData')
            before_data = {TAG + name for name in ('sheetPr', 'dimension', 'sheetViews', 'sheetFormatPr', 'cols')}
            for child in self.root:
                if isinstance(child.tag, str) and child.tag not in before_data:
                    child.addprevious(self.data)
                    break
            else:
                self.root.append(self.data)
        row_key = str(row_number)
        row = self.rows.get(row_key)
        if row is None:
            row = ET.Element(TAG + 'row', r=row_key)
            self.new_rows[row_number] = row
            self.rows[row_key] = row
        if row_key not in self.cells:
            self.cells[row_key] = cells = {}
            for item in row.iterchildren(TAG + 'c'):
                cells.setdefault(item.get('r'), item)
        cells = self.cells[row_key]
        cell = cells.get(address)
        if cell is None:
            cell = ET.Element(TAG + 'c', r=address)
            if style is not None:
                cell.set('s', style)
            self.new_cells.setdefault(row_key, {})[column] = cell
            cells[address] = cell
        return cell

    def flush(self):
        # Insert sorted pending coordinates before their first greater original
        # sibling. This preserves original row order, duplicate IDs, and extLst.
        for row_key, cells in self.new_cells.items():
            row = self.rows[row_key]
            self._insert(row, cells, row.iterchildren(TAG + 'c'),
                         lambda item: coordinate_to_tuple(item.get('r'))[1], row.find('s:extLst', NS))
        if self.new_rows:
            self._insert(self.data, self.new_rows, self.data.iterchildren(TAG + 'row'),
                         lambda item: int(item.get('r')), None)
        self.new_rows.clear()
        self.new_cells.clear()

    @staticmethod
    def _insert(parent, pending, original, position, fallback):
        ordered = iter(sorted(pending))
        key = next(ordered, None)
        if key is None:
            return
        for existing in original:
            place = position(existing)
            while key < place:
                existing.addprevious(pending[key])
                key = next(ordered, None)
                if key is None:
                    return
        while key is not None:
            if fallback is None:
                parent.append(pending[key])
            else:
                fallback.addprevious(pending[key])
            key = next(ordered, None)


def cell_at(root, address, style=None):
    index = SheetCells(root)
    cell = index.at(address, style)
    index.flush()
    return cell


def clear_value(cell, error_metadata=()):
    for previous in cell.findall('s:v', NS) + cell.findall('s:is', NS):
        cell.remove(previous)
    cell.attrib.pop('t', None)
    if cell.get('vm') in error_metadata:
        cell.attrib.pop('vm', None)


def sheet_bytes(root):
    cells = root.findall('s:sheetData/s:row/s:c', NS)
    dimension = root.find('s:dimension', NS)
    if cells and dimension is not None:
        coordinates = [coordinate_to_tuple(c.get('r')) for c in cells]
        first = f'{get_column_letter(min(c for _, c in coordinates))}{min(r for r, _ in coordinates)}'
        last = f'{get_column_letter(max(c for _, c in coordinates))}{max(r for r, _ in coordinates)}'
        dimension.set('ref', first if first == last else f'{first}:{last}')
    for row in root.findall('s:sheetData/s:row', NS):
        row_cells = row.findall('s:c', NS)
        if 'spans' in row.attrib and row_cells:
            columns = [coordinate_to_tuple(c.get('r'))[1] for c in row_cells]
            row.set('spans', f'{min(columns)}:{max(columns)}')
    return ET.tostring(root, xml_declaration=True, encoding='UTF-8', standalone=True)
