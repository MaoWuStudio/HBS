# SPDX-License-Identifier: MPL-2.0
"""Common DrawingML chart types. Existing charts are patched in place, never reconstructed."""
import re
from lxml import etree as ET

from ._drawings import _A, _C, _node, _set

_KINDS = {'column': 'bar', 'bar': 'bar', 'line': 'line', 'area': 'area', 'scatter': 'scatter',
          'pie': 'pie', 'doughnut': 'doughnut'}
_LEGENDS = {'bottom': 'b', 'top': 't', 'left': 'l', 'right': 'r'}
_AXIS = ('axId', 'scaling', 'delete', 'axPos', 'majorGridlines', 'minorGridlines')
_SERIES = ('idx', 'order', 'tx', 'spPr', 'invertIfNegative', 'pictureOptions', 'marker', 'explosion', 'dPt',
           'dLbls', 'trendline', 'errBars', 'cat', 'val', 'xVal', 'yVal')


def _item(parent, key, val):
    return ET.SubElement(parent, _C + key, val=str(val))


def _axis(plot, kind, index, cross, position, category, *, hidden=False):
    axis = ET.SubElement(plot, _C + ('catAx' if category else 'valAx'))
    _item(axis, 'axId', index)
    scaling = ET.SubElement(axis, _C + 'scaling')
    _item(scaling, 'orientation', 'minMax')
    _item(axis, 'delete', int(hidden))
    _item(axis, 'axPos', position)
    if index == 2:
        props = ET.SubElement(ET.SubElement(axis, _C + 'majorGridlines'), _C + 'spPr')
        line = ET.SubElement(props, _A + 'ln', w='9525')
        fill = ET.SubElement(line, _A + 'solidFill')
        color = ET.SubElement(fill, _A + 'schemeClr', val='tx1')
        ET.SubElement(color, _A + 'lumMod', val='15000')
        ET.SubElement(color, _A + 'lumOff', val='85000')
    _item(axis, 'majorTickMark', 'none')
    _item(axis, 'minorTickMark', 'none')
    _item(axis, 'tickLblPos', 'none' if hidden else 'low' if category or kind == 'scatter' else 'nextTo')
    _item(axis, 'crossAx', cross)
    _item(axis, 'crosses', 'max' if position == 'r' else 'autoZero')
    if category:
        _item(axis, 'auto', 1)
        _item(axis, 'lblAlgn', 'ctr')
        _item(axis, 'lblOffset', 100)
    elif kind != 'scatter':
        _item(axis, 'crossBetween', 'between')


def _group(plot, kind, axes):
    group = ET.SubElement(plot, _C + _KINDS[kind] + 'Chart')
    if kind in ('bar', 'column'):
        _item(group, 'barDir', 'col' if kind == 'column' else 'bar')
        _item(group, 'grouping', 'clustered')
    elif kind in ('line', 'area'):
        _item(group, 'grouping', 'standard')
    elif kind == 'scatter':
        _item(group, 'scatterStyle', 'marker')
    circular = kind in ('pie', 'doughnut')
    _item(group, 'varyColors', int(circular))
    if kind == 'doughnut':
        _item(group, 'holeSize', 50)
    if not circular:
        for axis_id in axes:
            _item(group, 'axId', axis_id)


def new_chart(kind, *, secondary_axis=None):
    combo = kind == 'combo'
    if not combo and kind not in _KINDS:
        raise ValueError(f'Chart kind must be one of {(*_KINDS, "combo")}.')
    if secondary_axis is not None and (not combo or not isinstance(secondary_axis, bool)):
        raise ValueError('secondary_axis is a boolean for a new column and line combo chart.')
    root = ET.Element(_C + 'chartSpace', nsmap={'c': _C[1:-1], 'a': _A[1:-1]})
    _item(root, 'roundedCorners', 0)
    chart = ET.SubElement(root, _C + 'chart')
    plot = ET.SubElement(chart, _C + 'plotArea')
    _group(plot, 'column' if combo else kind, (1, 2))
    if combo:
        _group(plot, 'line', (1, 2) if secondary_axis is False else (3, 4))
    if kind not in ('pie', 'doughnut'):
        _axis(plot, kind, 1, 2, 'l' if kind == 'bar' else 'b', kind != 'scatter')
        _axis(plot, kind, 2, 1, 'b' if kind == 'bar' else 'l', False)
    if combo and secondary_axis is not False:
        # Keep category positions aligned without drawing a duplicate set of labels.
        _axis(plot, kind, 3, 4, 'b', True, hidden=True)
        _axis(plot, kind, 4, 3, 'r', False)
    _item(chart, 'plotVisOnly', 1)
    _item(chart, 'dispBlanksAs', 'gap')
    return root


def _title(parent, text, preceding):
    if text is None:
        return
    title = _node(parent, 'title', preceding)
    if text == '':
        parent.remove(title)
        return
    tx = _node(title, 'tx', ())
    rich = tx.find(_C + 'rich')
    if rich is None:
        tx.clear()
        rich = ET.SubElement(tx, _C + 'rich')
        ET.SubElement(rich, _A + 'bodyPr')
    paragraphs = rich.findall(_A + 'p')
    first = paragraphs[0] if paragraphs else ET.SubElement(rich, _A + 'p')
    for extra in paragraphs[1:]:
        rich.remove(extra)
    run = first.find(_A + 'r')
    for item in list(first):
        if item is not run and item.tag in (_A + 'r', _A + 'br', _A + 'fld'):
            first.remove(item)
    if run is None:
        run = ET.Element(_A + 'r')
        first.insert(int(first.find(_A + 'pPr') is not None), run)
    node = run.find(_A + 't')
    if node is None:
        node = ET.SubElement(run, _A + 't')
    node.text = text
    _set(title, 'overlay', '0', ('tx', 'layout'))


def _paint(props, color):
    for child in list(props):
        if child.tag in {_A + tag for tag in ('solidFill', 'noFill', 'gradFill', 'pattFill', 'blipFill', 'grpFill')}:
            props.remove(child)
    fill = ET.Element(_A + 'solidFill')
    ET.SubElement(fill, _A + 'srgbClr', val=color)
    props.insert(0, fill)


def _match_marker(series, line, color):
    """Keep markers linked to the line color, preserving deliberately different styles."""
    marker = series.find(_C + 'marker')
    if marker is None:
        return
    props = marker.find(_C + 'spPr')
    if props is None:
        props = _node(marker, 'spPr', ('symbol', 'size'))
        _paint(props, color)
        _paint(ET.SubElement(props, _A + 'ln'), color)
        return
    rgb = _A + 'solidFill/' + _A + 'srgbClr'
    old = line.find(rgb)
    colors = [props.find(rgb), props.find(_A + 'ln/' + rgb)]
    if old is not None and all(item is not None and item.get('val') == old.get('val') for item in colors):
        for item in colors:
            item.set('val', color)


def _color(series, kind, color, point=False):
    if not isinstance(color, str):
        raise ValueError('Expected an RGB color string.')
    color = color.removeprefix('#').upper()
    if not re.fullmatch('[A-F0-9]{6}', color):
        raise ValueError('Series color must be six hexadecimal RGB digits.')
    if kind == 'scatter' or (kind == 'line' and point):
        marker = _node(series, 'marker', _SERIES[:4])
        if marker.find(_C + 'symbol') is None:
            _set(marker, 'symbol', 'circle', ())
        props = _node(marker, 'spPr', ('symbol', 'size'))
    else:
        preceding = ('idx', 'invertIfNegative', 'marker', 'bubble3D', 'explosion') if point else _SERIES[:3]
        props = _node(series, 'spPr', preceding)
    if kind in ('line', 'scatter'):
        line = props.find(_A + 'ln')
        if line is None:
            line = ET.SubElement(props, _A + 'ln')
        if kind == 'line' and not point:
            _match_marker(series, line, color)
        _paint(line, color)
    if kind != 'line' or point:
        _paint(props, color)


def _update_series(node, fields, sources, sheet, kind, refresh):
    keys = {'name', 'name_ref', 'categories', 'values', 'color', 'point_colors'}
    if not isinstance(fields, dict) or fields.keys() - keys or {'name', 'name_ref'} <= fields.keys():
        raise ValueError('Use name or name_ref, categories, values and color in each series.')
    if 'color' in fields:
        _color(node, kind, fields['color'])
    if 'point_colors' in fields:
        points = fields['point_colors']
        if not isinstance(points, dict) or any(type(key) is not int or key < 1 for key in points):
            raise ValueError('Use point_colors={1: "RRGGBB", ...} with one-based point numbers.')
        previous = set(_C + key for key in _SERIES[:_SERIES.index('dLbls')])
        for index, color in points.items():
            item = node.find(_C + 'dPt/' + _C + f'idx[@val="{index - 1}"]')
            if item is None:
                point = ET.Element(_C + 'dPt')
                node.insert(max((i + 1 for i, child in enumerate(node) if child.tag in previous), default=0), point)
                _item(point, 'idx', index - 1)
            else:
                point = item.getparent()
            if kind in ('column', 'bar'):
                # Excel can invert an individually colored negative bar even when
                # the parent series explicitly disables inversion.
                _set(point, 'invertIfNegative', '0', ('idx',))
            _color(point, kind, color, point=True)
    if 'name' in fields:
        name = _node(node, 'tx', _SERIES[:2])
        name.clear()
        ET.SubElement(name, _C + 'v').text = fields['name']
    x, y = ('xVal', 'yVal') if kind == 'scatter' else ('cat', 'val')
    for key, role in (('name_ref', 'tx'), ('categories', x), ('values', y)):
        field = node.find(_C + role)
        if key in fields:
            binding = sources.binding(fields[key], sheet, role)
            field = _node(node, role, _SERIES[:_SERIES.index(role)])
            field.clear()
            binding.write(field)
        elif refresh and field is not None:
            ref = field.find('*/' + _C + 'f')
            if ref is not None:
                parent = ref.getparent()
                if parent.tag not in (_C + 'numRef', _C + 'strRef'):
                    raise ValueError('Cannot refresh this reference type.')
                # Some producers use an uncached numRef even for text categories.
                numeric = parent.tag == _C + 'numRef'
                binding = sources.binding(ref.text, sheet, role, None if role == 'cat' and numeric else numeric)
                binding.refresh(parent)


def _append_series(group, kind, count, offset=0):
    anchor = group.find(_C + 'varyColors')
    for index in range(offset, offset + count):
        node = ET.Element(_C + 'ser')
        anchor.addnext(node)
        anchor = node
        _item(node, 'idx', index)
        _item(node, 'order', index)
        if kind in ('column', 'bar'):
            _item(node, 'invertIfNegative', 0)
        if kind == 'scatter':
            props = ET.SubElement(node, _C + 'spPr')
            ET.SubElement(ET.SubElement(props, _A + 'ln'), _A + 'noFill')
        combo_line = kind == 'line' and offset > 0
        if kind == 'scatter' or combo_line:
            marker = ET.SubElement(node, _C + 'marker')
            _item(marker, 'symbol', 'circle')
            _item(marker, 'size', 6)
        if combo_line:
            _item(node, 'smooth', 0)


def _series(groups, kinds, series, sources, sheet, refresh, create, line_count):
    if line_count is not None and (not create or len(groups) != 2):
        raise ValueError('Use line_count only when creating a combo chart.')
    if create:
        if not isinstance(series, (list, tuple)) or not series or (kinds == ['pie'] and len(series) != 1):
            raise ValueError('Specify a list of series (one for a pie chart).')
        if any(not isinstance(item, dict) or not {'categories', 'values'} <= item.keys() for item in series):
            raise ValueError('Each series needs categories and values. For scatter these are X and Y.')
        if len(groups) == 2:
            lines = 1 if line_count is None else line_count
            if type(lines) is not int or not 1 <= lines < len(series):
                raise ValueError('A combo chart needs at least one column series followed by at least one line.')
            columns = len(series) - lines
            _append_series(groups[0], 'column', columns)
            _append_series(groups[1], 'line', lines, columns)
        else:
            _append_series(groups[0], kinds[0], len(series))
        series = dict(enumerate(series, 1))
    current = [(node, kind) for group, kind in zip(groups, kinds) for node in group.iterchildren(_C + 'ser')]
    if series is None:
        series = {}
    if not isinstance(series, dict) or any(type(i) is not int or not 1 <= i <= len(current) for i in series):
        raise ValueError('Edit series with {1: {...}, 2: {...}} in existing XML order.')
    for position, (node, kind) in enumerate(current, 1):
        if position in series or refresh:
            _update_series(node, series.get(position, {}), sources, sheet, kind, refresh)


def _kind(group):
    kind = group.tag.removeprefix(_C).removesuffix('Chart')
    if kind not in _KINDS.values():
        raise ValueError(f'Cannot edit {kind} as a standard 2D chart.')
    if kind == 'bar' and group.find(_C + 'barDir[@val="col"]') is not None:
        return 'column'
    return kind


def _value_axis(axis, title, number_format):
    _title(axis, title, _AXIS)
    if number_format is not None:
        fmt = _node(axis, 'numFmt', (*_AXIS, 'title'))
        fmt.set('formatCode', number_format)
        fmt.set('sourceLinked', '0')


def _axes(plot, groups, x_title, y_title, value_format, secondary_y_title, secondary_value_format):
    axes = {node.get('val'): axis for axis in plot.iterchildren(_C + 'catAx', _C + 'dateAx', _C + 'valAx')
            for node in axis.iterchildren(_C + 'axId')}
    pairs = []
    for group in groups:
        ids = [node.get('val') for node in group.iterchildren(_C + 'axId')]
        if len(ids) != 2 or len(set(ids)) != 2 or not set(ids) <= axes.keys():
            raise ValueError('Axis titles and number format require a chart with two axes per group.')
        x, y = (axes[key] for key in ids)
        if y.tag != _C + 'valAx':
            x, y = y, x
        pairs.append((x, y))
    # Imported files can store the line group before the column group.
    if len(pairs) == 2 and pairs[0][1].find(_C + 'axPos[@val="r"]') is not None:
        pairs.reverse()
    x, y = pairs[0]
    _title(x, x_title, _AXIS)
    _value_axis(y, y_title, value_format)
    if secondary_y_title is not None or secondary_value_format is not None:
        if len(pairs) != 2 or pairs[1][1] is y:
            raise ValueError('This chart has no secondary value axis.')
        _value_axis(pairs[1][1], secondary_y_title, secondary_value_format)


def _labels(group, labels):
    fresh = group.find(_C + 'dLbls') is None
    label = _node(group, 'dLbls', ('ser',))
    if fresh:
        for flag in ('showLegendKey', 'showVal', 'showCatName', 'showSerName', 'showPercent', 'showBubbleSize'):
            _item(label, flag, int(labels and flag == 'showVal'))
    else:
        _set(label, 'showVal', str(int(labels)), ('dLbl', 'delete', 'numFmt', 'spPr', 'txPr', 'dLblPos', 'showLegendKey'))


def configure(root, sources, sheet, *, create=False, series=None, title=None, legend=None, x_title=None,
              y_title=None, value_format=None, labels=None, refresh=False, line_count=None,
              secondary_y_title=None, secondary_value_format=None):
    chart = root.find(_C + 'chart')
    plot = chart.find(_C + 'plotArea')
    groups = [node for node in plot if isinstance(node.tag, str) and node.tag.endswith('Chart')]
    kinds = [_kind(group) for group in groups]
    if len(groups) != 1 and sorted(kinds) != ['column', 'line']:
        raise ValueError('Expected a standard 2D chart or a column and line combo chart.')
    _series(groups, kinds, series, sources, sheet, refresh, create, line_count)
    _title(chart, title, ())
    if title is not None:
        _set(chart, 'autoTitleDeleted', str(int(not title)), ('title',))
    if legend is None and create:
        legend = 'bottom' if len(series) > 1 or kinds[0] in ('pie', 'doughnut') else False
    if legend is not None:
        if legend is False:
            item = chart.find(_C + 'legend')
            if item is not None:
                chart.remove(item)
        else:
            if legend not in _LEGENDS:
                raise ValueError('Use top, bottom, left, right or False for legend.')
            item = _node(chart, 'legend', ('plotArea',))
            _set(item, 'legendPos', _LEGENDS[legend], ())
            _set(item, 'overlay', '0', ('legendPos', 'legendEntry', 'layout'))
    if labels is not None:
        if not isinstance(labels, bool):
            raise ValueError('Use True or False for value labels.')
        for group in groups:
            _labels(group, labels)
    settings = (x_title, y_title, value_format, secondary_y_title, secondary_value_format)
    if any(value is not None for value in settings):
        _axes(plot, groups, *settings)
