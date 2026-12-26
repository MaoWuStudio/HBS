# SPDX-License-Identifier: MPL-2.0
"""Object-level changes for review, paired with package evidence for unmodelled parts."""
from copy import deepcopy
from hashlib import file_digest
from itertools import chain
from zipfile import ZipFile


def _parts(path):
    with ZipFile(path) as archive:
        result = {}
        for item in archive.infolist():
            with archive.open(item) as stream:
                result.setdefault(item.filename, []).append(file_digest(stream, 'sha256').digest())
        return result


def _paragraphs(report):
    stories = [{'part': 'word/document.xml', 'paragraphs': report['paragraphs']},
               *report['headers'], *report['footers']]
    return {(p['part'], i): text for p in stories for i, text in enumerate(p['paragraphs'], 1)}


def _shapes(report):
    return {(s['number'], shape['id']): {**shape, 'order': i}
            for s in report['slides'] for i, shape in enumerate(s['shapes'], 1)}


def _cells(book, report):
    cells = {(name, address): value for name, data in book._values.items() for address, value in data.items()}
    for record in report['formulas']:
        name, address = record['address'].rsplit('!', 1)
        cells[name[1:-1].replace("''", "'"), address] = {'formula': record['formula'], 'value': record['value']}
    return cells


def _cell_change(ident, before, after, arrays):
    if not isinstance(before, dict) and not isinstance(after, dict):
        # Array children have no formula node of their own. A cleared
        # or refreshed value inside an unchanged array is still a cache.
        sheet, address = ident
        if sheet in arrays and address in arrays[sheet]:
            return 'caches'
        return 'inputs'
    if isinstance(before, dict) and isinstance(after, dict) and before['formula'] == after['formula']:
        return 'caches'
    return 'formulas'


def compare(source, target, details):
    if source.kind != target.kind:
        raise ValueError('Compare files of the same kind.')
    a, b = source._inspection(), target._inspection()
    result = {'kind': source.kind, 'before': source.revision, 'after': target.revision, 'counts': {}}
    old, new = a['package']['features'], b['package']['features']
    result['featureChanges'] = {name: {'before': old.get(name, 0), 'after': new.get(name, 0)}
                                for name in sorted(old.keys() | new.keys()) if old.get(name) != new.get(name)}
    if details:
        result['changes'] = {}

    def diff(key, labels, left, right):
        count = 0
        changes = []
        for ident in chain(left, (key for key in right if key not in left)):
            if ident not in left:
                change = 'added'
            elif ident not in right:
                change = 'removed'
            elif left[ident] == right[ident] and type(left[ident]) is type(right[ident]):
                if (key != 'cells' or not isinstance(left[ident], dict)
                        or type(left[ident]['value']) is type(right[ident]['value'])):
                    continue
            else:
                change = 'modified'
            count += 1
            if key == 'cells':
                category = _cell_change(ident, left.get(ident), right.get(ident), arrays)
                result['cellChanges'][category] += 1
                if details == 'edits' and category == 'caches':
                    continue
            if details:
                fields = dict(zip(labels, ident if isinstance(ident, tuple) else (ident,)))
                if key == 'cells':
                    fields['category'] = category
                if key != 'parts':
                    fields.update(before=left.get(ident), after=right.get(ident))
                changes.append({**fields, 'change': change})
        result['counts'][key] = count
        if details:
            result['changes'][key] = deepcopy(changes)

    if source.kind == 'document':
        diff('paragraphs', ('part', 'paragraph'), _paragraphs(a), _paragraphs(b))
        result['scope'] = 'Text by part and paragraph position, including tables. Formatting can change without a text change.'
    elif source.kind == 'presentation':
        diff('shapes', ('slide', 'shape'), _shapes(a), _shapes(b))
        prior = {s['number']: s['typographyIssues'] for s in a['slides']}
        result['newTypographyIssues'] = [deepcopy(issue) for s in b['slides']
                                         for issue in s['typographyIssues'] if issue not in prior.get(s['number'], ())]
        grouped = {s['number']: s.get('groupIssues', []) for s in a['slides']}
        result['newGroupIssues'] = [deepcopy(issue) for s in b['slides'] for issue in s.get('groupIssues', [])
                                    if issue not in grouped.get(s['number'], ())]
        diff('notes', ('slide',), {s['number']: s['notes'] for s in a['slides']}, {s['number']: s['notes'] for s in b['slides']})
        result['scope'] = 'Top-level shapes by slide position and ID, including text, order, bounds and slide notes.'
    else:
        from workbook_ooxml import CellRanges
        arrays = {sheet: CellRanges(set(refs).intersection(b['arrayRanges'].get(sheet, ())))
                  for sheet, refs in a['arrayRanges'].items()}
        result['cellChanges'] = dict(inputs=0, formulas=0, caches=0)
        diff('cells', ('sheet', 'cell'), _cells(source, a), _cells(target, b))
        if details == 'edits':
            result['omittedCacheChanges'] = result['cellChanges']['caches']
        result['scope'] = 'Values, formulas and caches by sheet name and address. Recalculate before comparing results.'
    diff('parts', ('part',), _parts(source.path), _parts(target.path))
    source._check()
    target._check()
    return result
