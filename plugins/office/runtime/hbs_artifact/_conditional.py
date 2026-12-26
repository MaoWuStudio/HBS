# SPDX-License-Identifier: MPL-2.0
"""Conservative Excel conditional-format review using stored cells and formula caches only."""
import operator
import re

from openpyxl.formula.translate import Translator, TranslatorError
from openpyxl.utils.cell import coordinate_to_tuple, range_boundaries

from office_features import contrast, low_contrast
from workbook_ooxml import TAG

_OPERATORS = {'greaterThan': operator.gt, 'greaterThanOrEqual': operator.ge, 'lessThan': operator.lt,
              'lessThanOrEqual': operator.le, 'equal': operator.eq, 'notEqual': operator.ne}
_SYMBOLS = {'>': 'greaterThan', '>=': 'greaterThanOrEqual', '<': 'lessThan', '<=': 'lessThanOrEqual',
            '=': 'equal', '<>': 'notEqual'}
_REF = re.compile(r'\$?[A-Za-z]{1,3}\$?[1-9][0-9]*')
_NUM = re.compile(r'[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?')
_COMPARISON = re.compile(r'(\$?[A-Za-z]{1,3}\$?[1-9][0-9]*)\s*(>=|<=|<>|>|<|=)\s*(.+)')


def _operand(text, origin, address, values):
    text = text.strip().removeprefix('=')
    if _NUM.fullmatch(text):
        return float(text)
    if re.fullmatch(r'"(?:[^"]|"")*"', text):
        return text[1:-1].replace('""', '"')
    if _REF.fullmatch(text):
        ref = Translator('=' + text.upper(), origin=origin).translate_formula(address)
        return values.get(ref[1:].replace('$', ''))
    return None


def _compare(op, value, args):
    if value is None or None in args:
        return None
    if all(isinstance(item, str) for item in [value, *args]):
        value = value.casefold()
        args = [text.casefold() for text in args]
        if op not in ('equal', 'notEqual'):
            return None
    elif not all(type(item) in (int, float) for item in [value, *args]):
        return None
    if op in ('between', 'notBetween') and len(args) == 2:
        return (min(args) <= value <= max(args)) == (op == 'between')
    if op in _OPERATORS and len(args) == 1:
        return _OPERATORS[op](value, args[0])
    return None


def _test(rule, origin, address, values):
    kind = rule.get('type')
    expressions = [node.text or '' for node in rule.iterchildren(TAG + 'formula')]
    value = values.get(address)
    if kind == 'cellIs':
        args = [_operand(text, origin, address, values) for text in expressions]
        return _compare(rule.get('operator'), value, args)
    if kind == 'expression' and len(expressions) == 1:
        match = _COMPARISON.fullmatch(expressions[0].strip().removeprefix('='))
        if match:
            a, op, b = match.groups()
            return _compare(_SYMBOLS[op], _operand(a, origin, address, values),
                            [_operand(b, origin, address, values)])
    if kind in ('containsText', 'notContainsText', 'beginsWith', 'endsWith') and isinstance(value, str):
        needle = rule.get('text')
        if needle is None or any(c in needle for c in '*?~'):
            return None
        needle, text = needle.casefold(), value.casefold()
        return {'containsText': needle in text, 'notContainsText': needle not in text,
                'beginsWith': text.startswith(needle), 'endsWith': text.endswith(needle)}[kind]
    return None


def _differential(rule, formats, color):
    index = rule.get('dxfId')
    if index is None:
        return {}
    if not index.isdecimal() or int(index) >= len(formats):
        return None
    style, changes = formats[int(index)], {}
    font = style.find(TAG + 'font')
    if font is not None:
        if (item := font.find(TAG + 'color')) is not None:
            changes['foreground'] = color(item)
        if (item := font.find(TAG + 'b')) is not None:
            changes['bold'] = item.get('val') not in ('0', 'false')
        if (item := font.find(TAG + 'sz')) is not None:
            changes['fontPt'] = float(item.get('val'))
    fill = style.find(TAG + 'fill')
    if fill is not None:
        pattern = fill.find(TAG + 'patternFill')
        if pattern is None or pattern.get('patternType') not in (None, 'solid'):
            return None
        background = pattern.find(TAG + 'bgColor')
        foreground = pattern.find(TAG + 'fgColor')
        changes['background'] = color(background if background is not None else foreground)
    return changes if None not in changes.values() else None


def _areas(refs):
    for ref in refs.split():
        left, top, right, bottom = range_boundaries(ref)
        yield left or 1, top or 1, right or 16384, bottom or 1048576


def _inside(address, areas):
    row, col = coordinate_to_tuple(address)
    return any(l <= col <= r and top <= row <= bottom for l, top, r, bottom in areas)


def _scale(rule, color, values, areas):
    scale = rule.find(TAG + 'colorScale')
    if scale is None:
        return None
    colors = [color(node) for node in scale.iterchildren(TAG + 'color')]
    numbers = sorted(value for address, value in values.items()
                     if type(value) in (int, float) and _inside(address, areas))
    if None in colors or not numbers:
        return None
    limits = []
    for point in scale.iterchildren(TAG + 'cfvo'):
        kind = point.get('type')
        if kind == 'min':
            value = numbers[0]
        elif kind == 'max':
            value = numbers[-1]
        elif kind in ('num', 'percent', 'percentile'):
            value = float(point.get('val', ''))
            if kind == 'percent':
                value = numbers[0] + (numbers[-1] - numbers[0]) * value / 100
            elif kind == 'percentile':
                if not 0 <= value <= 100:
                    return None
                pos = (len(numbers) - 1) * value / 100
                lo = int(pos)
                value = numbers[lo] + (numbers[min(len(numbers) - 1, lo + 1)] - numbers[lo]) * (pos - lo)
        else:
            return None
        limits.append(value)
    if len(limits) != len(colors) or len(colors) not in (2, 3) or sorted(set(limits)) != limits:
        return None
    return limits, colors


def _interpolate(value, scale):
    limits, colors = scale
    if value <= limits[0]:
        return colors[0]
    for i, high in enumerate(limits[1:], 1):
        if value < high:
            low = limits[i - 1]
            amount = (value - low) / (high - low)
            start, end = bytes.fromhex(colors[i - 1]), bytes.fromhex(colors[i])
            return bytes(round(a + (b - a) * amount) for a, b in zip(start, end)).hex().upper()
    return colors[-1]


def review(values, cells, styles, formats, color, rules):
    """Higher-priority rules win per property. Never report a stale direct ratio as the result of an unknown rule."""
    from openpyxl.utils.cell import get_column_letter
    overrides, matched, deferred, stopped, issues = {}, {}, [], set(), []
    for refs, rule in sorted(rules, key=lambda pair: int(pair[1].get('priority', '0'))):
        record = {'range': refs, 'type': rule.get('type'), 'priority': rule.get('priority')}
        try:
            areas = list(_areas(refs))
            origin = get_column_letter(areas[0][0]) + str(areas[0][1])
            scale_rule = rule.get('type') == 'colorScale'
            scale = _scale(rule, color, values, areas) if scale_rule else None
            change = _differential(rule, formats, color)
        except (ValueError, IndexError):
            deferred.append(record)
            continue
        unresolved = 0
        for address in cells:
            value = values.get(address)
            if address in stopped or value in (None, '') or not _inside(address, areas):
                continue
            if scale_rule:
                applies = True if scale and type(value) in (int, float) else None
                if applies:
                    change = {'background': _interpolate(value, scale)}
            else:
                try:
                    applies = _test(rule, origin, address, values) if rule.tag == TAG + 'cfRule' else None
                except (TranslatorError, ValueError):
                    applies = None
            if applies is False:
                continue
            if applies is None or change is None:
                unresolved += 1
                stopped.add(address)
                overrides[address] = None
                continue
            attr = overrides.setdefault(address, {})
            for key, setting in change.items():
                attr.setdefault(key, setting)
            matched.setdefault(address, []).append(record['priority'])
            if rule.get('stopIfTrue') in ('true', '1'):
                stopped.add(address)
        if unresolved:
            deferred.append({**record, 'unverifiedCells': unresolved})
    effective = {}
    for address, index in cells.items():
        if values.get(address) in (None, '') or overrides.get(address, {}) is None:
            continue
        base = styles.get(index, {})
        fmt = {**{key: base.get(key) for key in ('foreground', 'background', 'fontPt', 'bold')},
               **overrides.get(address, {})}
        ratio = contrast(fmt['foreground'], fmt['background'])
        if address in matched:
            effective[address] = {**fmt, 'priorities': matched[address], 'contrastRatio': ratio}
        if low_contrast(ratio, fmt.get('fontPt'), fmt.get('bold')):
            issues.append({'type': 'possible_low_contrast', 'cell': address, 'ratio': ratio,
                           'foreground': fmt['foreground'], 'background': fmt['background'],
                           'conditional': address in matched})
    return {'issues': issues, 'conditionalCells': effective, 'unverifiedConditionalFormats': deferred}
