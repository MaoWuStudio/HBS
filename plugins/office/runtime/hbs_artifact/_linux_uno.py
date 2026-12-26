# SPDX-License-Identifier: MPL-2.0
"""Typed operations on the current in-process LibreOfficeKit component."""
import re

import uno
from com.sun.star.sheet import CellFlags, ReferenceFlags as Flags
from com.sun.star.text import ReferenceFieldPart, ReferenceFieldSource


def services():
    context = uno.getComponentContext()
    create = context.ServiceManager.createInstanceWithContext
    office = create('com.sun.star.frame.Desktop', context)
    toolkit = create('com.sun.star.awt.Toolkit', context)
    return office, toolkit if hasattr(toolkit, 'startTrackingFontMappingUse') else None


def font_mappings(toolkit, mappings):
    # Skip normal style variants of the requested family. Several fallback
    # fonts can contribute glyphs for different scripts within the same run.
    for item in toolkit.finishTrackingFontMappingUse():
        requested = item.originalFont
        for name in item.usedFonts:
            family = name.rsplit('/', 1)[0]
            if family and family.casefold() != requested.casefold():
                mappings.setdefault(requested, set()).add(family)


def _items(collection):
    items = collection.createEnumeration()
    while items.hasMoreElements():
        yield items.nextElement()


def _fields(doc, refresh=False):
    indexes = doc.getDocumentIndexes()
    if refresh:
        doc.getTextFields().refresh()
        for i in range(indexes.getCount()):
            indexes.getByIndex(i).update()
        doc.getTextFields().refresh()
    fields = [{'command': f.getPresentation(True), 'display': f.getPresentation(False)}
              for f in _items(doc.getTextFields())]
    contents = [{'type': item.getServiceName(), 'text': item.getAnchor().getString()}
                for item in (indexes.getByIndex(i) for i in range(indexes.getCount()))]
    return {'fields': fields, 'indexes': contents}


def _bookmarks(doc, names):
    bookmarks = doc.getBookmarks()
    text = doc.getText()
    probe = doc.createInstance('com.sun.star.text.textfield.GetReference')
    text.insertTextContent(text.getEnd(), probe, False)
    answers = []
    try:
        probe.ReferenceFieldSource = ReferenceFieldSource.BOOKMARK
        probe.ReferenceFieldPart = ReferenceFieldPart.PAGE_DESC
        for name in names:
            if not bookmarks.hasByName(name):
                answers.append({'name': name, 'missing': True})
                continue
            caption = bookmarks.getByName(name).getAnchor().getString()
            probe.SourceName = name
            doc.getTextFields().refresh()
            probe.update()
            answers.append({'name': name, 'caption': caption, 'label': probe.getPresentation(False)})
    finally:
        probe.dispose()
    return answers


def _range(cursor, text):
    cursor.gotoRange(text.getStart(), False)
    page, point = cursor.getPage(), cursor.getPosition()
    cursor.gotoRange(text.getEnd(), False)
    return {'start': page, 'end': cursor.getPage(), 'position': {'X': point.X, 'Y': point.Y}}


def _writer(doc):
    cursor = doc.getCurrentController().getViewCursor()
    paragraphs, tables, issues = [], [], []
    previous = None
    for item in _items(doc.getText()):
        if item.supportsService('com.sun.star.text.Paragraph'):
            entry = dict(paragraph=len(paragraphs) + 1, text=item.getString(), level=item.OutlineLevel,
                         style=item.ParaStyleName, **_range(cursor, item))
            paragraphs.append(entry)
            if not entry['text'].strip():
                continue
            start = entry['start']
        elif item.supportsService('com.sun.star.text.TextTable'):
            pages = set()
            for name in item.getCellNames():
                region = _range(cursor, item.getCellByName(name))
                pages.update((region['start'], region['end']))
            table = {'name': item.getName(), 'pages': sorted(pages)}
            tables.append(table)
            if len(pages) > 1:
                issues.append({'type': 'table_across_pages', **table})
            if not pages:
                continue
            start, entry = min(pages), None
        else:
            continue
        if previous and previous['level'] > 0 and previous['end'] < start:
            issues.append({'type': 'possible_orphan_heading', 'paragraph': previous['paragraph'], 'page': previous['end']})
        previous = entry
    return dict(paragraphs=paragraphs, tables=tables, issues=issues, scope='main_text_excluding_table_paragraphs')


def _slide(doc, number):
    page = doc.getDrawPages().getByIndex(number - 1)
    shapes = []
    for i in range(page.getCount()):
        item = page.getByIndex(i)
        pos, size = item.getPosition(), item.getSize()
        shapes.append(dict(number=i + 1, name=item.getName(), type=item.getShapeType(),
                           bounds=[pos.X, pos.Y, size.Width, size.Height],
                           text=item.getString() if hasattr(item, 'getString') else ''))
    return {'shapes': shapes, 'unit': '1/100 mm'}


def _point(ref, origin):
    return [origin.Sheet + ref.RelativeSheet if ref.Flags & Flags.SHEET_RELATIVE else ref.Sheet,
            origin.Column + ref.RelativeColumn if ref.Flags & Flags.COLUMN_RELATIVE else ref.Column,
            origin.Row + ref.RelativeRow if ref.Flags & Flags.ROW_RELATIVE else ref.Row]


def _references(doc):
    sheets = doc.getSheets()
    names = sheets.getElementNames()
    broken = Flags.SHEET_DELETED | Flags.COLUMN_DELETED | Flags.ROW_DELETED
    relative = Flags.SHEET_RELATIVE | Flags.COLUMN_RELATIVE | Flags.ROW_RELATIVE
    scopes, formulas = {}, []

    def named(scope, key):
        if scope not in scopes:
            owner = doc if scope < 0 else sheets.getByIndex(scope)
            collection = owner.NamedRanges
            entries = (collection.getByName(name) for name in collection.getElementNames())
            scopes[scope] = {e.TokenIndex: e for e in entries}
        return scopes[scope].get(key)

    for index in range(len(names)):
        cells = sheets.getByIndex(index).queryContentCells(CellFlags.FORMULA).getCells()
        for cell in _items(cells):
            origin = cell.getCellAddress()
            refs, gaps = [], []
            for token in cell.getTokens():
                value = token.Data
                if value is None or isinstance(value, (str, float, int)):
                    continue
                name = None
                if hasattr(value, 'Index') and hasattr(value, 'Sheet'):
                    name = named(value.Sheet, value.Index)
                    tokens = name.getTokens() if name is not None else ()
                    value = tokens[0].Data if len(tokens) == 1 else None
                first = getattr(value, 'Reference1', value)
                last = getattr(value, 'Reference2', value)
                if not hasattr(first, 'Flags') or not hasattr(last, 'Flags'):
                    gaps.append(name.getName() if name is not None else 'named_or_external_reference')
                elif (first.Flags | last.Flags) & broken:
                    gaps.append('deleted_reference')
                elif name is not None and (first.Flags | last.Flags) & relative:
                    gaps.append(name.getName())
                else:
                    refs.append(_point(first, origin) + _point(last, origin))
            if re.search(r'\b(?:INDIRECT|OFFSET|ANCHORARRAY)\s*\(|#REF!', cell.getFormula(), re.I):
                gaps.append('dynamic_or_invalid')
            formulas.append({'address': [origin.Sheet, origin.Column, origin.Row], 'refs': refs, 'gaps': gaps})
    return {'sheets': names, 'formulas': formulas}


def _cell(doc, request, key='cell'):
    return doc.getSheets().getByName(request['sheet']).getCellRangeByName(request[key])


def _values(doc, targets, formulas=False):
    result = []
    for target in targets:
        cell = _cell(doc, target)
        value = dict(value=cell.getDataArray()[0][0], display=cell.getString(), error=cell.getError())
        if formulas:
            value['formula'] = cell.getFormula()
        result.append(value)
    return result


def _scenario(doc, request):
    undo = []
    try:
        for edit in request['inputs']:
            cell = _cell(doc, edit)
            kind = cell.getType().value
            if kind == 'FORMULA' or cell.getArrayFormula():
                raise ValueError('Expected an input cell.')
            undo.append((cell.setValue, cell.getValue()) if kind == 'VALUE' else (cell.setString, cell.getString()))
            value = edit['value']
            if isinstance(value, str):
                cell.setString(value)
            else:
                cell.setValue(value)
        doc.calculateAll()
        return _values(doc, request['targets'])
    finally:
        for restore, value in reversed(undo):
            restore(value)
        doc.calculateAll()


def query(doc, request):
    op = request['op']
    if op == 'fields' or op == 'refresh':
        return _fields(doc, op == 'refresh')
    if op == 'bookmarks':
        return _bookmarks(doc, request['names'])
    if op == 'find':
        cursor = doc.getCurrentController().getViewCursor()
        descriptor = doc.createSearchDescriptor()
        descriptor.setSearchString(request['text'])
        descriptor.SearchCaseSensitive = True
        hits = doc.findAll(descriptor)
        return [_range(cursor, hits.getByIndex(i)) for i in range(hits.getCount())]
    if op == 'writerLayout':
        return _writer(doc)
    if op == 'slide':
        return _slide(doc, request['slide'])
    if op == 'sheetRegion':
        area = _cell(doc, request, 'range').getRangeAddress()
        return dict(Sheet=area.Sheet, StartColumn=area.StartColumn, EndColumn=area.EndColumn,
                    StartRow=area.StartRow, EndRow=area.EndRow)
    if op == 'references':
        return _references(doc)
    if op == 'calculate':
        doc.calculateAll()
        return True
    if op == 'values':
        return _values(doc, request['targets'], formulas=True)
    if op == 'scenario':
        return _scenario(doc, request)
    raise ValueError('Unknown Office operation.')
