# SPDX-License-Identifier: MPL-2.0
"""One-dimensional local chart bindings, resolved from stored cells without external access."""
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
from functools import cached_property
import math
import re

from lxml import etree as ET
from openpyxl.utils.cell import absolute_coordinate, coordinate_to_tuple, get_column_letter, quote_sheetname

from workbook_ooxml import NS, TAG, parse_workbook_xml, parse_worksheet, rectangle, sheets
from ._drawings import _C, _links

_A1 = re.compile(r"\$?[A-Za-z]{1,3}\$?[1-9][0-9]*(?::\$?[A-Za-z]{1,3}\$?[1-9][0-9]*)?")
_CELL = r"\$[A-Za-z]{1,3}\$[1-9][0-9]*"
_QUALIFIED = rf"(?:'(?:[^']|'')+'|[\w.]+)!{_CELL}"
_ABSOLUTE = re.compile(rf"{_QUALIFIED}(?::{_CELL})?")
_COUNTED = re.compile(rf"OFFSET\(\s*({_QUALIFIED})\s*,\s*0\s*,\s*0\s*,\s*"
                      rf"COUNT\(\s*({_QUALIFIED}:{_CELL})\s*\)\s*,\s*1\s*\)", re.IGNORECASE)


class Unverified(ValueError):
    """An indirect source or missing calculation needs separate verification."""


@dataclass
class Binding:
    formula: str
    length: int
    points: dict
    numeric: bool
    format_code: str
    resolved: str | None = None

    def max_abs_source(self):
        """First maximum magnitude among stored numeric source points, retaining sign and gaps."""
        magnitude, selected, ties = None, None, 0
        for index, text in self.points.items():
            absolute = Decimal(text).copy_abs()
            if magnitude is None or absolute > magnitude:
                magnitude, selected, ties = absolute, index, 1
            elif absolute == magnitude:
                selected = min(index, selected)
                ties += 1
        sheet, _, area = (self.resolved or self.formula).rpartition('!')
        left, top, right, _ = rectangle(area)
        row, col = (top + selected, left) if left == right else (top, left + selected)
        return {'point': selected + 1, 'value': self.points[selected],
                'address': f'{sheet}!${get_column_letter(col)}${row}', 'ties': ties}

    def write(self, field):
        kind = 'num' if self.numeric else 'str'
        ref = ET.SubElement(field, _C + kind + 'Ref')
        ET.SubElement(ref, _C + 'f').text = self.formula
        self.refresh(ref)

    def refresh(self, ref):
        """Preserve the range formula, extension records and existing number formats."""
        kind = 'num' if self.numeric else 'str'
        ref.tag = _C + kind + 'Ref'
        cache = next(ref.iterchildren(_C + 'numCache', _C + 'strCache'), None)
        if cache is None:
            cache = ET.Element(_C + kind + 'Cache')
            ref.find(_C + 'f').addnext(cache)
        elif cache.tag == _C + kind + 'Cache' and self.compare(cache) is None:
            return
        cache.tag = _C + kind + 'Cache'
        code = cache.find(_C + 'formatCode')
        if self.numeric and code is None:
            code = ET.Element(_C + 'formatCode')
            code.text = self.format_code
            cache.insert(0, code)
        if not self.numeric and code is not None:
            cache.remove(code)
        old = {pt.get('idx'): pt for pt in cache.iterchildren(_C + 'pt')}
        for child in list(cache.iterchildren(_C + 'ptCount', _C + 'pt')):
            cache.remove(child)
        count = ET.Element(_C + 'ptCount', val=str(self.length))
        cache.insert(int(self.numeric), count)
        last = count
        for index, value in sorted(self.points.items()):
            point = old.get(str(index))
            if point is None:
                point = ET.Element(_C + 'pt', idx=str(index))
            if not self.numeric:
                point.attrib.pop('formatCode', None)
            text = point.find(_C + 'v')
            if text is None:
                text = ET.SubElement(point, _C + 'v')
            text.text = value
            last.addnext(point)
            last = point

    def compare(self, cache):
        if cache is None:
            return {'type': 'missing_cache'}
        size = cache.find(_C + 'ptCount')
        if size is not None and size.get('val') != str(self.length):
            return {'type': 'wrong_cache_length', 'expected': self.length, 'actual': size.get('val')}
        actual = {}
        for point in cache.iterchildren(_C + 'pt'):
            key = point.get('idx', '')
            if not key.isdecimal() or int(key) in actual or int(key) >= self.length:
                return {'type': 'invalid_cache_index', 'index': key}
            value = point.findtext(_C + 'v')
            if value not in ('', None):
                actual[int(key)] = value
        mismatch = self.first_difference(actual, numeric=self.numeric)
        return {'type': 'stale_cache', **mismatch} if mismatch else None

    def first_difference(self, actual, *, numeric):
        """Compare sparse points by position, retaining blanks and repeated labels."""
        if actual == self.points:
            return None
        for index in sorted(actual.keys() | self.points.keys()):
            expected, found = self.points.get(index), actual.get(index)
            if expected == found:
                continue
            if numeric and expected is not None and found is not None:
                try:
                    if Decimal(expected) == Decimal(found):
                        continue
                    # Word and PowerPoint can serialize the same binary64 fraction
                    # as 0.28000000000000003 while the workbook stores 0.28.
                    number = float(expected)
                    if math.isfinite(number) and not number.is_integer() and number == float(found):
                        continue
                except (InvalidOperation, ValueError):
                    pass
            return {'point': index + 1, 'expected': expected, 'actual': found}
        return None


def _strings(item):
    # Do not include the phonetic strings stored in rPh.
    return ''.join(t.text or '' for t in item.findall('s:t', NS) + item.findall('s:r/s:t', NS))


class Sources:
    def __init__(self, archive):
        self.archive = archive
        self.parts = sheets(archive)
        self.names = {name.casefold(): name for name in self.parts}
        self.cells = {}

    @cached_property
    def local_ranges(self):
        root = parse_workbook_xml(self.archive.read('xl/workbook.xml'))
        scopes = {str(i): name for i, name in enumerate(self.parts)}
        result = {}
        for node in root.findall('s:definedNames/s:definedName', NS):
            scope = scopes.get(node.get('localSheetId'))
            if scope is not None and node.get('name'):
                key = (scope, node.get('name').casefold())
                result[key] = node.text if key not in result else None
        return result

    def _named_area(self, sheet, name):
        # Support sheet-scoped, absolute names. Never freeze a live chart
        # reference to the range that happens to be populated today.
        value = self.local_ranges.get((sheet, name.casefold()))
        if value and _ABSOLUTE.fullmatch(value):
            return value
        match = _COUNTED.fullmatch(value or '')
        if not match:
            raise Unverified(f'Cannot resolve local chart range {sheet!r}!{name}.')
        start, count_range = match.groups()
        _, _, items = self._lookup(count_range, sheet)
        height = 0
        for cell in items.values():
            stored = cell.findtext(TAG + 'v')
            kind = cell.get('t', 'n')
            if not stored and cell.find(TAG + 'f') is not None and not (kind == 'str' and stored == ''):
                raise Unverified(f'Recalculate the COUNT range first: {count_range}.')
            if kind == 'n' and stored:
                try:
                    if not Decimal(stored).is_finite():
                        raise ValueError(f'Non-finite number in {count_range}.')
                except InvalidOperation as error:
                    raise ValueError(f'Invalid number in {count_range}.') from error
                height += 1
        if not height:
            raise ValueError(f'Empty OFFSET range: {name}.')
        column, _, row = start.rpartition('!')[2].rpartition('$')
        return f'{start}:{column}${int(row) + height - 1}'

    @cached_property
    def shared(self):
        part = 'xl/workbook.xml'
        links = _links(self.archive, part)
        rels = parse_workbook_xml(self.archive.read('xl/_rels/workbook.xml.rels'))
        for rel in rels:
            if rel.get('Type', '').endswith('/sharedStrings') and rel.get('Id') in links:
                root = parse_workbook_xml(self.archive.read(links[rel.get('Id')]))
                return [_strings(item) for item in root.iterchildren(TAG + 'si')]
        return []

    @cached_property
    def formats(self):
        if 'xl/styles.xml' not in self.archive.namelist():
            return {}
        from openpyxl.styles.numbers import BUILTIN_FORMATS
        root = parse_workbook_xml(self.archive.read('xl/styles.xml'))
        codes = {**BUILTIN_FORMATS, **{int(n.get('numFmtId')): n.get('formatCode')
                                     for n in root.findall('s:numFmts/s:numFmt', NS)}}
        return {str(i): codes.get(int(xf.get('numFmtId', '0')), 'General')
                for i, xf in enumerate(root.findall('s:cellXfs/s:xf', NS))}

    def _lookup(self, formula, default):
        if not isinstance(formula, str) or not formula:
            raise ValueError('Specify an A1 range.')
        formula = formula.removeprefix('=')
        prefix, bang, region = formula.rpartition('!')
        if '#REF!' in re.sub(r"^'(?:[^']|'')*'!", '', formula).upper():
            raise ValueError(f'Broken chart reference: {formula}')
        if prefix.startswith("'") and prefix.endswith("'"):
            prefix = prefix[1:-1].replace("''", "'")
        if '[' in prefix or ':' in prefix or not _A1.fullmatch(region):
            raise Unverified(f'Expected a local A1 reference, got {formula!r}.')
        name = self.names.get((prefix if bang else default).casefold())
        if name is None:
            raise ValueError(f'Unknown worksheet in chart source: {formula}')
        left, top, right, bottom = rectangle(region)
        if left != right and top != bottom:
            raise ValueError(f'Expected one row or column: {formula}')
        if name not in self.cells:
            root = parse_worksheet(self.archive.read(self.parts[name]))
            self.cells[name] = [(coordinate_to_tuple(cell.get('r')), cell)
                                for cell in root.iterfind('s:sheetData/s:row/s:c', NS)]
        items = {row - top + col - left: cell for (row, col), cell in self.cells[name]
                 if left <= col <= right and top <= row <= bottom}
        address = quote_sheetname(name) + '!' + absolute_coordinate(region.upper())
        return address, 1 + right - left + bottom - top, items

    def levels(self, formula, default, count, level_count):
        """Excel caches the innermost (rightmost or bottom) category level first."""
        prefix, bang, area = formula.rpartition('!')
        if not _A1.fullmatch(area):
            raise Unverified('Expected a rectangular A1 category range.')
        left, top, right, bottom = rectangle(area)
        columns, rows = right - left + 1, bottom - top + 1
        if columns == rows == count == level_count:
            raise Unverified('Ambiguous multi-level category orientation.')
        if (columns, rows) == (level_count, count):
            ranges = [f'{letter}{top}:{letter}{bottom}' for letter in
                      map(get_column_letter, range(right, left - 1, -1))]
        elif (rows, columns) == (level_count, count):
            ranges = [f'{get_column_letter(left)}{i}:{get_column_letter(right)}{i}'
                      for i in range(bottom, top - 1, -1)]
        else:
            raise ValueError('Multi-level category dimensions do not match the cache.')
        return [self.binding(prefix + bang + area, default, 'cat', False) for area in ranges]

    def binding(self, formula, default, role, numeric=None):
        reference = formula
        if isinstance(formula, str):
            prefix, bang, region = formula.removeprefix('=').rpartition('!')
            if bang and not _A1.fullmatch(region) and re.fullmatch(r'[\w.]+', region):
                if prefix.startswith("'") and prefix.endswith("'"):
                    prefix = prefix[1:-1].replace("''", "'")
                scope = self.names.get(prefix.casefold())
                if scope:
                    reference = self._named_area(scope, region)
        address, length, items = self._lookup(reference, default)
        if role == 'tx' and length != 1:
            raise ValueError('A series name must refer to one cell.')
        points, formats = {}, set()
        numbers = True
        for index, cell in items.items():
            kind = cell.get('t', 'n')
            value = cell.findtext(TAG + 'v')
            if kind == 'inlineStr' and (inline := cell.find(TAG + 'is')) is not None:
                value = _strings(inline)
            elif kind == 's' and value is not None:
                if not value.isdecimal() or int(value) >= len(self.shared):
                    raise ValueError(f'Broken shared string in {address} at {cell.get("r")}')
                value = self.shared[int(value)]
            elif kind == 'e':
                raise ValueError(f'Error {value} in {address} at {cell.get("r")}')
            elif value in (None, '') and cell.find(TAG + 'f') is not None and not (kind == 'str' and value == ''):
                raise Unverified(f'Recalculate the workbook first: no formula cache at {address} {cell.get("r")}.')
            if value in (None, ''):
                continue
            if kind == 'n':
                try:
                    if not Decimal(value).is_finite():
                        raise ValueError(f'Non-finite chart data in {address}')
                except InvalidOperation as error:
                    raise ValueError(f'Invalid number in {address}') from error
                formats.add(self.formats.get(cell.get('s', '0'), 'General'))
            else:
                numbers = False
            points[index] = value
        if numeric is None:
            numeric = role != 'tx' and (role != 'cat' or numbers)
        if not points:
            raise ValueError(f'Empty chart source: {address}')
        if numeric and not numbers:
            raise ValueError(f'Expected numeric data in {address}. Use a string category reference for text.')
        code = formats.pop() if len(formats) == 1 else 'General'
        if reference != formula:
            return Binding(formula.removeprefix('='), length, points, numeric, code, resolved=address)
        return Binding(address, length, points, numeric, code)
