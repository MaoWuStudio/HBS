# SPDX-License-Identifier: MPL-2.0
"""Connect one chart to an existing worksheet without re-exporting any workbook objects."""
import posixpath

from lxml import etree as ET

from openpyxl.chart import BarChart
from openpyxl.drawing.spreadsheet_drawing import SpreadsheetDrawing
from workbook_ooxml import REL, TAG, parse_workbook_xml, rectangle, sheets
from ._drawings import _A, _C, _X, _links

_R = REL.removesuffix('id')
_RELS = '{http://schemas.openxmlformats.org/package/2006/relationships}'
_TYPES = '{http://schemas.openxmlformats.org/package/2006/content-types}'


def serialize(root):
    return ET.tostring(root, encoding='UTF-8', xml_declaration=True, standalone=True)


def new_part(archive, types, prefix, suffix, content_type):
    reserved = {name.casefold() for name in archive.namelist()}
    reserved.update(item.get('PartName', '').lstrip('/').casefold() for item in types)
    i = 1
    while True:
        path = f'{prefix}{i}.{suffix}'
        if path.casefold() not in reserved and _rels(path).casefold() not in reserved:
            break
        i += 1
    ET.SubElement(types, _TYPES + 'Override', PartName='/' + path, ContentType=content_type)
    return path


def _rels(path):
    folder, name = posixpath.split(path)
    return posixpath.join(folder, '_rels', name + '.rels')


def connect(archive, changes, source, dest, kind):
    path = _rels(source)
    if path in archive.namelist():
        root = parse_workbook_xml(archive.read(path))
    else:
        root = ET.Element(_RELS + 'Relationships', nsmap={None: _RELS[1:-1]})
    used = {rel.get('Id') for rel in root}
    i = 1
    while 'rId' + str(i) in used:
        i += 1
    key = 'rId' + str(i)
    ET.SubElement(root, _RELS + 'Relationship', Id=key, Type=_R[1:-1] + '/' + kind,
                  Target=posixpath.relpath(dest, posixpath.dirname(source)))
    changes[path] = serialize(root)
    return key


def _drawing(archive, sheet, changes, types):
    worksheet = sheets(archive)[sheet]
    root = parse_workbook_xml(archive.read(worksheet))
    drawing = root.find(TAG + 'drawing')
    if drawing is not None:
        path = _links(archive, worksheet, 'drawing').get(drawing.get(REL))
        if path not in archive.namelist():
            raise ValueError('Unresolved drawing relationship.')
        result = parse_workbook_xml(archive.read(path))
        if result.tag != _X + 'wsDr':
            raise ValueError('Expected a worksheet drawing part.')
        return path, result
    path = new_part(archive, types, 'xl/drawings/drawing', 'xml', SpreadsheetDrawing.mime_type)
    rid = connect(archive, changes, worksheet, path, 'drawing')
    drawing = ET.Element(TAG + 'drawing', {REL: rid}, nsmap={'r': _R[1:-1]})
    following = ('legacyDrawing', 'legacyDrawingHF', 'picture', 'oleObjects', 'controls',
                 'webPublishItems', 'tableParts', 'extLst')
    for child in root:
        if child.tag in {TAG + key for key in following}:
            child.addprevious(drawing)
            break
    else:
        root.append(drawing)
    changes[worksheet] = serialize(root)
    return path, ET.Element(_X + 'wsDr', nsmap={'xdr': _X[1:-1], 'a': _A[1:-1], 'r': _R[1:-1], 'c': _C[1:-1]})


def _place(anchor, area):
    x, y, right, bottom = rectangle(area)
    if x == right or y == bottom:
        raise ValueError('Chart anchor needs two distinct corner positions, e.g. D2:M22.')
    for item in list(anchor):
        if item.tag in (_X + 'from', _X + 'to', _X + 'pos', _X + 'ext'):
            anchor.remove(item)
    anchor.tag = _X + 'twoCellAnchor'
    for i, (key, col, row) in enumerate((('from', x, y), ('to', right, bottom))):
        marker = ET.Element(_X + key)
        anchor.insert(i, marker)
        for prop, value in (('col', col - 1), ('colOff', 0), ('row', row - 1), ('rowOff', 0)):
            ET.SubElement(marker, _X + prop).text = str(value)


def attach(archive, sheet, name, area, changes):
    types = parse_workbook_xml(archive.read('[Content_Types].xml'))
    path, drawing = _drawing(archive, sheet, changes, types)
    chart = new_part(archive, types, 'xl/charts/chart', 'xml', BarChart.mime_type)
    rid = connect(archive, changes, path, chart, 'chart')
    ids = set()
    for props in drawing.iter(_X + 'cNvPr'):
        if props.get('name', '').casefold() == name.casefold():
            raise ValueError(f'Drawing name already in use on {sheet!r}: {name}')
        ids.add(int(props.get('id')))
    anchor = ET.SubElement(drawing, _X + 'twoCellAnchor')
    _place(anchor, area)
    frame = ET.SubElement(anchor, _X + 'graphicFrame', macro='')
    info = ET.SubElement(frame, _X + 'nvGraphicFramePr')
    ET.SubElement(info, _X + 'cNvPr', id=str(max(ids, default=0) + 1), name=name)
    ET.SubElement(info, _X + 'cNvGraphicFramePr')
    transform = ET.SubElement(frame, _X + 'xfrm')
    ET.SubElement(transform, _A + 'off', x='0', y='0')
    ET.SubElement(transform, _A + 'ext', cx='0', cy='0')
    graphic = ET.SubElement(frame, _A + 'graphic')
    data = ET.SubElement(graphic, _A + 'graphicData', uri=_C[1:-1])
    ET.SubElement(data, _C + 'chart', {REL: rid})
    ET.SubElement(anchor, _X + 'clientData')
    changes[path] = serialize(drawing)
    changes['[Content_Types].xml'] = serialize(types)
    return chart


def select(archive, sheet, name, area, changes):
    worksheet = sheets(archive)[sheet]
    drawing = parse_workbook_xml(archive.read(worksheet)).find(TAG + 'drawing')
    path = _links(archive, worksheet, 'drawing').get(drawing.get(REL)) if drawing is not None else None
    if path not in archive.namelist():
        raise ValueError('Expected a worksheet with a drawing.')
    root = parse_workbook_xml(archive.read(path))
    targets = [a for a in root if (p := a.find(_X + 'graphicFrame/' + _X + 'nvGraphicFramePr/' + _X + 'cNvPr'))
               is not None and p.get('name') == name]
    if len(targets) != 1:
        raise ValueError('Select a single chart by the drawing name from drawings(sheet).')
    anchor, = targets
    refs = list(anchor.iter(_C + 'chart'))
    links = _links(archive, path, 'chart')
    chart = links.get(refs[0].get(REL)) if len(refs) == 1 else None
    if chart not in archive.namelist():
        raise ValueError('Expected a single local chart relationship.')
    if sum(links.get(node.get(REL)) == chart for node in root.iter(_C + 'chart')) != 1:
        raise ValueError('The chart is shared by multiple drawings.')
    if area is not None:
        _place(anchor, area)
        changes[path] = serialize(root)
    return chart
