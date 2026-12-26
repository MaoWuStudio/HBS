# SPDX-License-Identifier: MPL-2.0
"""Inspect Excel anchors and bindings. Format a selected column chart without a workbook round trip."""
import posixpath
from zipfile import ZipFile

from lxml import etree as ET
from openpyxl.utils.cell import get_column_letter
from workbook_ooxml import REL, TAG, parse_workbook_xml, sheets

_X = '{http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing}'
_C = '{http://schemas.openxmlformats.org/drawingml/2006/chart}'
_A = '{http://schemas.openxmlformats.org/drawingml/2006/main}'


def _links(package, part, kind=None):
    folder, file = posixpath.split(part)
    rels = posixpath.join(folder, '_rels', file + '.rels')
    if rels not in package.namelist():
        return {}
    return {r.get('Id'): posixpath.normpath(posixpath.join(folder, r.get('Target'))).lstrip('/')
            for r in parse_workbook_xml(package.read(rels)).iterchildren('{*}Relationship')
            if r.get('TargetMode') != 'External' and r.get('Target')
            and (kind is None or r.get('Type', '').endswith('/' + kind))}


def _marker(node):
    column = int(node.findtext(_X + 'col')) + 1
    row = int(node.findtext(_X + 'row')) + 1
    if not (1 <= column <= 16384 and 1 <= row <= 1048576):
        raise ValueError('Anchor outside worksheet bounds.')
    return {'cell': get_column_letter(column) + str(row), 'xEmu': int(node.findtext(_X + 'colOff', '0')),
            'yEmu': int(node.findtext(_X + 'rowOff', '0'))}


def _flag(node):
    return None if node is None else node.get('val', '1') not in ('0', 'false')


def _chart(package, part):
    root = parse_workbook_xml(package.read(part))
    title = root.find(_C + 'chart/' + _C + 'title')
    groups = []
    for chart in root.iterfind(_C + 'chart/' + _C + 'plotArea/*'):
        data = []
        for series in chart.findall(_C + 'ser'):
            # Preserve range references as authored, including quoted sheet
            # names. A cached category list alone is not a live data source.
            sources = {role: [n.text for n in field.iter(_C + 'f')]
                       for role in ('tx', 'cat', 'val', 'xVal', 'yVal', 'bubbleSize')
                       if (field := series.find(_C + role)) is not None}
            data.append(sources)
        if data:
            kind = chart.tag.removeprefix(_C)
            options = {}
            for tag, key in (('barDir', 'direction'), ('grouping', 'grouping')):
                node = chart.find(_C + tag)
                if node is not None:
                    options[key] = node.get('val')
            groups.append({'type': kind, 'series': data, **options})
    axes = []
    for node in root.iter(_C + 'catAx', _C + 'valAx', _C + 'dateAx'):
        label = node.find(_C + 'tickLblPos')
        axes.append({'type': node.tag.removeprefix(_C), 'delete': _flag(node.find(_C + 'delete')),
                     'tickLabels': label.get('val') if label is not None else None})
    legend = root.find(_C + 'chart/' + _C + 'legend')
    issues = []
    if any(axis['delete'] is None for axis in axes):
        issues.append('implicit_axis_visibility')
    if legend is not None and _flag(legend.find(_C + 'overlay')) is None:
        issues.append('implicit_legend_overlay')
    return {'part': part, 'title': ''.join(t.text or '' for t in title.iter(_A + 't')) if title is not None else '',
            'plotVisibleOnly': _flag(root.find(_C + 'chart/' + _C + 'plotVisOnly')),
            'axes': axes, 'issues': issues, 'legendOverlay': _flag(legend.find(_C + 'overlay')) if legend is not None else None,
            'groups': groups}


def _node(parent, key, preceding):
    """Insert missing chart properties in schema order, preserving unrelated children."""
    node = parent.find(_C + key)
    if node is None:
        names = {_C + name for name in preceding}
        index = max((i + 1 for i, n in enumerate(parent) if n.tag in names), default=0)
        node = ET.Element(_C + key)
        parent.insert(index, node)
    return node


def _set(parent, key, value, preceding):
    _node(parent, key, preceding).set('val', value)


def column_layout(archive, part):
    root = parse_workbook_xml(archive.read(part))
    plot = root.find(_C + 'chart/' + _C + 'plotArea')
    if plot is None:
        raise ValueError('No plot area found in this chart.')
    groups = [n for n in plot if n.find(_C + 'ser') is not None]
    axes = list(plot.iterchildren(_C + 'catAx', _C + 'dateAx', _C + 'valAx'))
    if (len(groups) != 1 or groups[0].tag != _C + 'barChart' or len(axes) != 2
            or groups[0].find(_C + 'barDir[@val="col"]') is None):
        raise ValueError('Expected a 2D column chart with a single pair of axes.')
    for axis in axes:
        category = axis.tag != _C + 'valAx'
        _set(axis, 'delete', '0', ('axId', 'scaling'))
        _set(axis, 'axPos', 'b' if category else 'l', ('axId', 'scaling', 'delete'))
        _set(axis, 'tickLblPos', 'low' if category else 'nextTo',
             ('axId', 'scaling', 'delete', 'axPos', 'majorGridlines', 'minorGridlines',
              'title', 'numFmt', 'majorTickMark', 'minorTickMark'))
    for label in root.iter(_C + 'title', _C + 'legend'):
        _set(label, 'overlay', '0', ('tx', 'legendPos', 'legendEntry', 'layout'))
    for series in groups[0].iterchildren(_C + 'ser'):
        if series.find(_C + 'invertIfNegative') is None:
            _set(series, 'invertIfNegative', '0', ('idx', 'order', 'tx', 'spPr'))
    return ET.tostring(root, encoding='UTF-8', xml_declaration=True)


def drawings(path, sheet):
    objects = []
    with ZipFile(path) as package:
        worksheet = sheets(package)[sheet]
        links = _links(package, worksheet, 'drawing')
        for drawing in parse_workbook_xml(package.read(worksheet)).findall(TAG + 'drawing'):
            part = links.get(drawing.get(REL))
            if part not in package.namelist():
                objects.append({'issue': 'unresolved_drawing', 'id': drawing.get(REL)})
                continue
            try:
                targets = _links(package, part, 'chart')
                root = parse_workbook_xml(package.read(part))
            except (ET.XMLSyntaxError, ValueError) as error:
                objects.append({'issue': 'invalid_drawing', 'part': part, 'reason': str(error)})
                continue
            for anchor in root:
                if anchor.tag not in (_X + 'oneCellAnchor', _X + 'twoCellAnchor', _X + 'absoluteAnchor'):
                    continue
                props = anchor.find('.//' + _X + 'cNvPr')
                entry = {'anchor': anchor.tag.removeprefix(_X), 'name': props.get('name') if props is not None else None}
                for key in ('from', 'to', 'ext', 'pos'):
                    child = anchor.find(_X + key)
                    if child is not None:
                        try:
                            entry[key] = _marker(child) if key in ('from', 'to') else dict(child.attrib)
                        except (TypeError, ValueError):
                            entry['anchorIssue'] = 'invalid_anchor'
                charts = []
                for ref in anchor.iter(_C + 'chart'):
                    target = targets.get(ref.get(REL))
                    try:
                        charts.append(_chart(package, target) if target in package.namelist()
                                      else {'issue': 'unresolved_chart', 'id': ref.get(REL)})
                    except (ET.XMLSyntaxError, ValueError) as error:
                        charts.append({'issue': 'invalid_chart_part', 'part': target, 'reason': str(error)})
                entry['charts'] = charts
                objects.append(entry)
    return objects
