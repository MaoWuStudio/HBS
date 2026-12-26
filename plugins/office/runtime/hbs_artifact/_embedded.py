# SPDX-License-Identifier: MPL-2.0
"""Inline Word and slide charts backed by a private, editable XLSX part."""
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import BadZipFile, ZipFile

from lxml import etree as ET
from openpyxl import Workbook
from openpyxl.chart import BarChart
from openpyxl.utils.cell import get_column_letter

from document_files import write_parts
from workbook_inputs import edit_cells
from workbook_ooxml import parse_workbook_xml
from ._chart_audit import check_changes, check_chart, report_status
from ._chart_data import Sources
from ._chart_package import connect, new_part, serialize
from ._chart_xml import configure, new_chart
from ._drawings import _C, _links
from ._files import check_package, staged_output
from ._text import A, BODY, P, RID, W, _parts

_WP = '{http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing}'
_XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'


def _owners(package, word, slide):
    if word:
        if slide is not None:
            raise ValueError('Use after=paragraph in Word.')
        return [(BODY, None)]
    result = [(path, i) for path, i in _parts(package, False) if slide is None or i == slide]
    if slide is not None and (type(slide) is not int or not result):
        raise ValueError('Expected a one-based slide number.')
    return result


def _targets(package, word, slide, name):
    for owner, number in _owners(package, word, slide):
        root = parse_workbook_xml(package.read(owner))
        links = _links(package, owner, 'chart')
        for node in root.iter(_C + 'chart'):
            frame = next(node.iterancestors(_WP + 'inline', _WP + 'anchor', P + 'graphicFrame'), None)
            if frame is None:
                continue
            props = frame.find(_WP + 'docPr' if word else P + 'nvGraphicFramePr/' + P + 'cNvPr')
            label = props.get('name') if props is not None else None
            if name is None or name == label:
                yield {'name': label, 'part': links.get(node.get(RID)), 'owner': owner, 'slide': number,
                       'id': props.get('id') if props is not None else None}


def _workbook(package, part, chart):
    ref = chart.find(_C + 'externalData')
    return None if ref is None else _links(package, part, 'package').get(ref.get(RID))


def _inspect(package, entry, types):
    part = entry['part']
    if part not in package.namelist():
        return {**entry, 'issues': [{'type': 'unresolved_chart'}]}
    chart = parse_workbook_xml(package.read(part))
    target = _workbook(package, part, chart)
    if target not in package.namelist() or not target.lower().endswith('.xlsx'):
        return {**entry, 'issues': [{'type': 'unverified_source', 'reason': 'No local XLSX binding.'}]}
    with ZipFile(BytesIO(package.read(target))) as archive:
        sources = Sources(archive)
        report = check_chart(chart, sources, next(iter(sources.parts), ''), entry['name'], part)
    if types.get('/' + part) != BarChart.mime_type:
        report['issues'].append({'type': 'invalid_chart_content_type'})
    title = chart.find(_C + 'chart/' + _C + 'title')
    return {**entry, **report, 'workbook': target, 'sheets': list(sources.parts),
            'title': ''.join(t.text or '' for t in title.iter(A + 't')) if title is not None else ''}


def audit(source, name=None, slide=None):
    source._check()
    results = []
    with ZipFile(source.path) as package:
        types = {item.get('PartName'): item.get('ContentType')
                 for item in parse_workbook_xml(package.read('[Content_Types].xml'))}
        for entry in _targets(package, source.kind == 'document', slide, name):
            try:
                results.append(_inspect(package, entry, types))
            except (BadZipFile, ValueError, KeyError, ET.XMLSyntaxError) as error:
                results.append({**entry, 'issues': [{'type': 'invalid_chart_part', 'reason': str(error)}]})
    source._check()
    if name is not None and len(results) != 1:
        raise ValueError('Select one drawing by name and, in a presentation, slide number.')
    return {'status': report_status(results), 'charts': results, 'valueSource': 'embedded_file_cache',
            'visualReview': 'pending'}


def _matrix(data):
    if not isinstance(data, (list, tuple)) or len(data) < 2 or not isinstance(data[0], (list, tuple)):
        raise ValueError('Use a rectangular matrix with a header and at least one data row.')
    columns = len(data[0])
    if columns < 2 or not all(isinstance(row, (list, tuple)) and len(row) == columns for row in data):
        raise ValueError('Expected categories and one or more series in a rectangular matrix.')
    book = Workbook()
    sheet = book.active
    sheet.title = 'Data'
    content = BytesIO()
    try:
        for y, row in enumerate(data, 1):
            for x, value in enumerate(row, 1):
                cell = sheet.cell(y, x, value)
                if isinstance(value, str):
                    cell.data_type = 's'  # Even a heading starting with "=" is a literal.
        book.save(content)
    finally:
        book.close()
    return content.getvalue(), [
        {'name_ref': f'{col}1', 'categories': f'A2:A{len(data)}', 'values': f'{col}2:{col}{len(data)}'}
        for col in map(get_column_letter, range(2, columns + 1))]


def _insert(root, name, rel, word, slide, after, box):
    props = list(root.iter(_WP + 'docPr' if word else P + 'cNvPr'))
    if any(item.get('name', '').casefold() == name.casefold() for item in props):
        raise ValueError('Drawing name already in use.')
    item_id = str(max((int(item.get('id')) for item in props), default=0) + 1)
    if not isinstance(box, (list, tuple)) or len(box) != (2 if word else 4) or not all(
            isinstance(n, int) and not isinstance(n, bool) for n in box) or min(box[-2:]) <= 0:
        raise ValueError('Use EMU (width, height) in Word or (x, y, width, height) in slides.')
    size = {'cx': str(box[-2]), 'cy': str(box[-1])}
    if word:
        paragraphs = list(root.iter(W + 'p'))
        if type(after) is not int or not 1 <= after <= len(paragraphs):
            raise ValueError('Use after= with a one-based body paragraph number.')
        paragraph = paragraphs[after - 1]
        if paragraph.getparent().tag != W + 'body':
            raise ValueError('Insert after a paragraph directly in the document body.')
        line = ET.Element(W + 'p')
        paragraph.addnext(line)
        drawing = ET.SubElement(ET.SubElement(line, W + 'r'), W + 'drawing')
        frame = ET.SubElement(drawing, _WP + 'inline')
        ET.SubElement(frame, _WP + 'extent', size)
        ET.SubElement(frame, _WP + 'docPr', id=item_id, name=name)
    else:
        if slide is None or after is not None:
            raise ValueError('Use slide= with a one-based slide number.')
        tree = root.find(P + 'cSld/' + P + 'spTree')
        frame = ET.Element(P + 'graphicFrame')
        ext = tree.find(P + 'extLst')
        if ext is not None:
            ext.addprevious(frame)
        else:
            tree.append(frame)
        info = ET.SubElement(frame, P + 'nvGraphicFramePr')
        ET.SubElement(info, P + 'cNvPr', id=item_id, name=name)
        ET.SubElement(info, P + 'cNvGraphicFramePr')
        ET.SubElement(info, P + 'nvPr')
        transform = ET.SubElement(frame, P + 'xfrm')
        ET.SubElement(transform, A + 'off', x=str(box[0]), y=str(box[1]))
        ET.SubElement(transform, A + 'ext', size)
    graphic = ET.SubElement(frame, A + 'graphic')
    data = ET.SubElement(graphic, A + 'graphicData', uri=_C[1:-1])
    ET.SubElement(data, _C + 'chart', {RID: rel}, nsmap={'c': _C[1:-1]})


def _add(package, changes, word, name, slide, options, *, kind, after, box, data):
    if not word and slide is None:
        raise ValueError('Select a slide.')
    (owner, _), = _owners(package, word, slide)
    root = parse_workbook_xml(package.read(owner))
    types = parse_workbook_xml(package.read('[Content_Types].xml'))
    base = 'word' if word else 'ppt'
    part = new_part(package, types, base + '/charts/chart', 'xml', BarChart.mime_type)
    target = new_part(package, types, base + '/embeddings/Workbook', 'xlsx', _XLSX)
    _insert(root, name, connect(package, changes, owner, part, 'chart'), word, slide, after, box)
    changes[owner] = serialize(root)
    changes['[Content_Types].xml'] = serialize(types)
    changes[target], defaults = _matrix(data)
    options.setdefault('series', defaults)
    chart = new_chart(kind, secondary_axis=options.pop('secondary_axis', None))
    rel = connect(package, changes, part, target, 'package')
    link = ET.SubElement(chart, _C + 'externalData', {RID: rel})
    ET.SubElement(link, _C + 'autoUpdate', val='0')
    return part, chart, changes[target]


def _edit(package, changes, word, name, slide, options, inputs, folder):
    targets = list(_targets(package, word, slide, name))
    if len(targets) != 1 or targets[0]['part'] not in package.namelist():
        raise ValueError('Select one local chart by name and slide.')
    part = targets[0]['part']
    chart = parse_workbook_xml(package.read(part))
    target = _workbook(package, part, chart)
    if target not in package.namelist() or not target.lower().endswith('.xlsx'):
        raise ValueError('Editing requires an embedded XLSX. External data is not fetched or replaced.')
    content = package.read(target)
    if inputs is not None:
        with TemporaryDirectory(dir=folder) as work:
            before, after = Path(work) / 'source.xlsx', Path(work) / 'changed.xlsx'
            before.write_bytes(content)
            edit_cells(before, after, inputs, inputs_only=True)
            changes[target] = content = after.read_bytes()
        options['refresh'] = True
    return part, chart, content


def write(source, name, output, slide, options, *, create=None, inputs=None):
    if not isinstance(name, str) or not name.strip():
        raise ValueError('Specify a drawing name.')
    word = source.kind == 'document'
    with staged_output(output, source) as candidate:
        changes = {}
        with ZipFile(source.path) as package:
            if create is not None:
                part, chart, content = _add(package, changes, word, name, slide, options, **create)
            else:
                part, chart, content = _edit(package, changes, word, name, slide, options, inputs, candidate.parent)
            with ZipFile(BytesIO(content)) as archive:
                sources = Sources(archive)
                configure(chart, sources, next(iter(sources.parts)), create=create is not None, **options)
            changes[part] = serialize(chart)
            write_parts(package, candidate, changes)
        check_package(candidate)
        result, = audit(type(source)(candidate), name, slide)['charts']
        if result['issues']:
            existing = [] if create is not None or inputs is not None else audit(source, name, slide)['charts'][0]['issues']
            check_changes(result['issues'], existing, refresh=options.get('refresh', False))
    return type(source)(output)
