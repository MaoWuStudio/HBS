# SPDX-License-Identifier: MPL-2.0
"""Static A1 query index. Keep ranges compact, and expose gaps in the analysis."""
from bisect import bisect_left, bisect_right
from collections import defaultdict, deque
from dataclasses import dataclass

from openpyxl.formula.tokenizer import Tokenizer, TokenizerError
from openpyxl.utils.cell import get_column_letter, range_boundaries


@dataclass(frozen=True)
class _Area:
    sheet: str
    ref: str
    left: int
    top: int
    right: int
    bottom: int

    @property
    def address(self):
        return "'" + self.sheet.replace("'", "''") + "'!" + self.ref

    def contains(self, other):
        return self.left <= other.left <= self.right and self.top <= other.top <= self.bottom


def _area(sheet, reference):
    ref = reference.replace('$', '').upper()
    left, top, right, bottom = range_boundaries(ref)
    if not left and not top or ':' not in ref and (not left or not top):
        raise ValueError(reference)
    left, top = left or 1, top or 1
    right, bottom = right or 16384, bottom or 1048576
    if not (left <= right <= 16384 and top <= bottom <= 1048576):
        raise ValueError(reference)
    if left == right and top == bottom:
        ref = f'{get_column_letter(left)}{top}'
    return _Area(sheet, ref, left, top, right, bottom)


class References:
    def __init__(self, report, *, native=False):
        self.scope = 'calc_native_tokens' if native else 'static_a1'
        names = report['sheets'] if native else [s['name'] for s in report['sheets']]
        self.sheets = {name.casefold(): name for name in names}
        self.forward = {}
        self.reverse = defaultdict(list)
        self.ranges = defaultdict(list)
        self.formula_rows = defaultdict(list)
        self.unresolved = {}
        for formula in report['formulas']:
            if native:
                self._native_formula(names, formula)
                continue
            sheet, address = formula['address'].rsplit('!', 1)
            origin = _area(sheet[1:-1].replace("''", "'"), address)
            self.forward[origin] = []
            self.formula_rows[origin.sheet].append(origin)
            for token in self._tokens(origin, formula['formula']):
                try:
                    prefix, separator, ref = token.rpartition('!')
                    name = prefix[1:-1].replace("''", "'") if prefix.startswith("'") and prefix.endswith("'") else prefix
                    target = self.sheets[name.casefold()] if separator else origin.sheet
                    area = _area(target, ref)
                except (KeyError, ValueError):
                    self._gap(origin, token)
                    continue
                self._add(origin, area)
        for items in self.formula_rows.values():
            items.sort(key=lambda item: item.top)

    def _gap(self, origin, token):
        self.unresolved.setdefault(origin, []).append(token)

    def _add(self, origin, area):
        self.forward[origin].append(area)
        if ':' in area.ref:
            self.ranges[area.sheet].append((area, origin))
        else:
            self.reverse[area].append(origin)

    def _native_formula(self, names, formula):
        sheet, column, row = formula['address']
        origin = _area(names[sheet], f'{get_column_letter(column + 1)}{row + 1}')
        self.forward[origin] = []
        self.formula_rows[origin.sheet].append(origin)
        for reason in formula['gaps']:
            self._gap(origin, reason)
        for s1, c1, r1, s2, c2, r2 in formula['refs']:
            if (min(s1, c1, r1, s2, c2, r2) < 0 or max(s1, s2) >= len(names)
                    or max(c1, c2) >= 16384 or max(r1, r2) >= 1048576):
                self._gap(origin, 'out_of_range')
                continue
            first = f'{get_column_letter(min(c1, c2) + 1)}{min(r1, r2) + 1}'
            last = f'{get_column_letter(max(c1, c2) + 1)}{max(r1, r2) + 1}'
            for target in range(min(s1, s2), max(s1, s2) + 1):
                self._add(origin, _area(names[target], first if first == last else first + ':' + last))

    def _tokens(self, origin, formula):
        if not isinstance(formula, str) or not formula.startswith('='):
            self._gap(origin, 'unsupported_formula')
            return
        try:
            tokens = Tokenizer(formula).items
        except (TokenizerError, IndexError, ValueError):
            self._gap(origin, formula)
            return
        for token in tokens:
            if token.subtype == 'RANGE':
                yield token.value
            elif (token.subtype == 'ERROR' or token.type == 'FUNC' and token.subtype == 'OPEN'
                  and token.value.upper().endswith(('INDIRECT(', 'OFFSET(', 'ANCHORARRAY('))):
                self._gap(origin, token.value)

    def _formula_cells(self, area):
        if ':' not in area.ref:
            if area in self.forward:
                yield area
            return
        rows = self.formula_rows[area.sheet]
        start = bisect_left(rows, area.top, key=lambda item: item.top)
        end = bisect_right(rows, area.bottom, key=lambda item: item.top)
        for index in range(start, end):
            if area.contains(rows[index]):
                yield rows[index]

    def trace(self, sheet, cell, direction, recursive, details=None):
        if direction not in ('precedents', 'dependents'):
            raise ValueError('Use precedents or dependents.')
        start = _area(self.sheets[sheet.casefold()], cell)
        if ':' in start.ref:
            raise ValueError('Start at one cell.')
        pending = deque([start])
        seen, found = {start}, {}
        steps = {}
        while pending:
            current = pending.popleft()
            if direction == 'dependents':
                adjacent = [*self.reverse.get(current, ())]
                adjacent.extend(origin for area, origin in self.ranges[current.sheet] if area.contains(current))
            else:
                adjacent = self.forward.get(current, ())
            if details and adjacent:
                steps[current.address] = [area.address for area in adjacent]
            for area in adjacent:
                if area in found:
                    continue
                found[area] = None
                if recursive:
                    for origin in self._formula_cells(area):
                        if origin not in seen:
                            seen.add(origin)
                            pending.append(origin)
        gaps = {origin.address: list(tokens) for origin, tokens in self.unresolved.items()
                if direction == 'dependents' or origin in seen}
        report = {'scope': self.scope, 'direction': direction, 'recursive': recursive,
                  'references': [area.address for area in found], 'unresolved': gaps}
        if details:
            report.update(steps=steps, **details(start, found))
        return report
