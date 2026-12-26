# SPDX-License-Identifier: MPL-2.0
"""Read back chart structure, local A1 bindings and cached points from the saved package."""
from zipfile import ZipFile

from openpyxl.chart import BarChart
from openpyxl.utils.cell import coordinate_to_tuple
from workbook_ooxml import parse_workbook_xml, rectangle
from ._chart_data import Sources, Unverified
from ._drawings import _A, _C, _flag, drawings


def _levels(sources, sheet, ref, context, issues):
    formula = ref.findtext(_C + 'f', '')
    context = {**context, 'formula': formula}
    cache = ref.find(_C + 'multiLvlStrCache')
    if cache is None:
        issues.append({**context, 'type': 'missing_cache'})
        return None
    items = cache.findall(_C + 'lvl')
    try:
        size = int(_attr(cache, 'ptCount') or '0')
        levels = sources.levels(formula, sheet, size, len(items))
    except ValueError as error:
        kind = 'unverified_source' if isinstance(error, Unverified) else 'invalid_source'
        issues.append({**context, 'type': kind, 'reason': str(error)})
        return None
    matches = True
    for i, (binding, item) in enumerate(zip(levels, items), 1):
        if problem := binding.compare(item):
            issues.append({**context, 'level': i, **problem})
            matches = False
    return {**context, 'length': size, 'levels': len(levels),
            'storedPoints': sum(len(level.points) for level in levels), 'matchesCache': matches}, levels


def _field(sources, sheet, field, context, issues):
    role = context['role']
    if role == 'tx' and field.find(_C + 'v') is not None:
        return None
    if role == 'cat' and (multi := field.find(_C + 'multiLvlStrRef')) is not None:
        return _levels(sources, sheet, multi, context, issues)
    refs = list(field.iterchildren(_C + 'numRef', _C + 'strRef'))
    if len(refs) != 1:
        issues.append({**context, 'type': 'unverified_source', 'reason': 'Expected a single linked A1 source.'})
        return None
    ref, = refs
    numeric = ref.tag == _C + 'numRef'
    formula = ref.findtext(_C + 'f')
    context = {**context, 'formula': formula}
    if role in ('val', 'xVal', 'yVal', 'bubbleSize') and not numeric:
        issues.append({**context, 'type': 'non_numeric_reference'})
    try:
        binding = sources.binding(formula, sheet, role, numeric)
    except Unverified as error:
        issues.append({**context, 'type': 'unverified_source', 'reason': str(error)})
        return None
    except ValueError as error:
        issues.append({**context, 'type': 'invalid_source', 'reason': str(error)})
        return None
    cache = ref.find(_C + ('numCache' if numeric else 'strCache'))
    problem = binding.compare(cache)
    if problem:
        issues.append({**context, **problem})
    result = {**context, 'length': binding.length, 'storedPoints': len(binding.points),
              'matchesCache': problem is None}
    if binding.resolved:
        result['resolvedRange'] = binding.resolved
    if numeric and role in ('val', 'yVal'):
        result['maxAbsSource'] = binding.max_abs_source()
    return result, [binding]


def _category_problem(reference, current):
    """A hidden secondary category axis can silently align different labels by position."""
    if len(reference) != len(current):
        return {'type': 'category_level_mismatch', 'expected': len(reference), 'actual': len(current)}
    for level, (expected, actual) in enumerate(zip(reference, current), 1):
        if expected.length != actual.length:
            return {'type': 'category_length_mismatch', 'expected': expected.length, 'actual': actual.length}
        difference = expected.first_difference(actual.points, numeric=expected.numeric and actual.numeric)
        if difference:
            return {'type': 'category_order_mismatch', 'level': level, **difference}
    return None


def _attr(item, tag):
    node = item.find(_C + tag)
    return None if node is None else node.get('val')


def _paint(item, kind):
    path = _C + 'spPr'
    if kind == 'scatterChart' or (kind == 'lineChart' and item.tag == _C + 'dPt'):
        path = _C + 'marker/' + path
    elif kind == 'lineChart':
        path += '/' + _A + 'ln'
    node = item.find(path + '/' + _A + 'solidFill')
    if node is None or len(node) != 1:
        return None
    color = node[0]
    if not isinstance(color.tag, str):
        return None
    if color.tag == _A + 'srgbClr' and not len(color):
        return color.get('val')
    return {'kind': color.tag.removeprefix(_A), 'value': color.get('val'),
            'transforms': [{op.tag.removeprefix(_A): op.get('val')} for op in color if isinstance(op.tag, str)]}


def _page_fit(entry, area):
    """Compare cell boundaries to an observed print page. Never infer a printer's column metrics."""
    left, top, right, bottom = rectangle(area)
    result = {'area': area, 'status': 'unknown'}
    if 'from' not in entry or 'to' not in entry:
        return result
    start, end = entry['from'], entry['to']
    row, col = coordinate_to_tuple(start['cell'])
    last_row, last_col = coordinate_to_tuple(end['cell'])
    outside = []
    for edge, cell, offset, bound in [('left', col, start['xEmu'], left), ('top', row, start['yEmu'], top),
                                      ('right', last_col, end['xEmu'], right + 1),
                                      ('bottom', last_row, end['yEmu'], bottom + 1)]:
        if offset < 0:
            return result
        if (cell < bound if edge in ('left', 'top') else (cell, offset) > (bound, 0)):
            outside.append(edge)
    return {**result, 'status': 'outside' if outside else 'inside', 'outsideEdges': outside}


def _valid_anchor(entry):
    if 'anchorIssue' in entry:
        return False
    if entry['anchor'] == 'twoCellAnchor':
        if 'from' not in entry or 'to' not in entry:
            return False
        start, end = entry['from'], entry['to']
        top, left = coordinate_to_tuple(start['cell'])
        bottom, right = coordinate_to_tuple(end['cell'])
        return ((top, start['yEmu']) < (bottom, end['yEmu'])
                and (left, start['xEmu']) < (right, end['xEmu']))
    size = entry.get('ext', {})
    position = 'pos' if entry['anchor'] == 'absoluteAnchor' else 'from'
    return position in entry and all(size.get(key, '').isdecimal() and int(size[key]) > 0 for key in ('cx', 'cy'))


def _check_axes(plot, groups, issues):
    axes = list(plot.iterchildren(_C + 'catAx', _C + 'dateAx', _C + 'valAx', _C + 'serAx'))
    ids = {_attr(node, 'axId') for node in axes}
    if None in ids or len(ids) != len(axes):
        issues.append({'type': 'invalid_axis_id'})
    for node in axes:
        cross = _attr(node, 'crossAx')
        if cross not in ids or cross == _attr(node, 'axId'):
            issues.append({'type': 'broken_cross_axis', 'id': _attr(node, 'axId'), 'target': cross})
    for group in groups:
        wanted = [node.get('val') for node in group.iterchildren(_C + 'axId')]
        if group.tag in (_C + 'pieChart', _C + 'doughnutChart', _C + 'ofPieChart', _C + 'pie3DChart'):
            continue
        if len(set(wanted)) < 2 or not set(wanted) <= ids:
            issues.append({'type': 'broken_axis_binding', 'axes': wanted})


def check_chart(root, sources, sheet, name, part):
    issues, bindings = [], []
    legend = root.find(_C + 'chart/' + _C + 'legend')
    report = {'name': name, 'part': part, 'issues': issues, 'bindings': bindings,
              'legend': (_attr(legend, 'legendPos') or 'implicit') if legend is not None else None,
              'seriesStyles': []}
    plot = root.find(_C + 'chart/' + _C + 'plotArea')
    if plot is None:
        issues.append({'type': 'missing_plot_area'})
        return report
    groups = [item for item in plot if isinstance(item.tag, str) and item.tag.endswith('Chart')]
    if not groups:
        issues.append({'type': 'missing_chart_group'})
    _check_axes(plot, groups, issues)
    combo = {_C + 'barChart', _C + 'lineChart'} <= {group.tag for group in groups}
    reference = None
    indices, orders = set(), set()
    for number, group in enumerate(groups, 1):
        kind = group.tag.removeprefix(_C)
        align_categories = combo and kind in ('barChart', 'lineChart')
        data = group.findall(_C + 'ser')
        if not data:
            issues.append({'group': number, 'type': 'missing_series'})
        for index, series in enumerate(data, 1):
            label = {'group': number, 'series': index}
            if len(groups) > 1:
                label['editIndex'] = len(report['seriesStyles']) + 1
            style = {**label, 'type': kind, 'color': _paint(series, kind), 'pointColors': {}}
            if kind == 'barChart':
                style['invertIfNegative'] = _flag(series.find(_C + 'invertIfNegative'))
                style['pointInvertIfNegative'] = {}
            report['seriesStyles'].append(style)
            for field, seen in (('idx', indices), ('order', orders)):
                value = _attr(series, field)
                if not (value or '').isdecimal() or value in seen:
                    issues.append({**label, 'type': 'invalid_series_' + field, 'value': value})
                seen.add(value)
            required = {'xVal', 'yVal'} if kind in ('bubbleChart', 'scatterChart') else {'val'}
            if kind == 'bubbleChart':
                required.add('bubbleSize')
            lengths = {}
            for role in ('tx', 'cat', 'val', 'xVal', 'yVal', 'bubbleSize'):
                field = series.find(_C + role)
                if field is None:
                    if role in required:
                        issues.append({**label, 'type': 'missing_binding', 'role': role})
                    elif align_categories and role == 'cat':
                        issues.append({**label, 'type': 'unverified_source', 'role': role,
                                       'reason': 'Implicit categories cannot be compared across chart groups.'})
                    continue
                checked = _field(sources, sheet, field, {**label, 'role': role}, issues)
                if checked is None:
                    continue
                result, levels = checked
                bindings.append(result)
                if role != 'tx':
                    lengths[role] = result['length']
                if align_categories and role == 'cat':
                    if reference is None:
                        reference = (label['editIndex'], levels)
                    elif problem := _category_problem(reference[1], levels):
                        issues.append({**label, 'role': role, 'referenceEditIndex': reference[0], **problem})
            if len(set(lengths.values())) > 1:
                issues.append({**label, 'type': 'length_mismatch', 'lengths': lengths})
            count = lengths.get('val', lengths.get('yVal'))
            for point in series.iterchildren(_C + 'dPt'):
                key = _attr(point, 'idx') or ''
                if not key.isdecimal() or (count is not None and int(key) >= count):
                    issues.append({**label, 'type': 'invalid_point_index', 'index': key})
                    continue
                position = int(key) + 1
                style['pointColors'][position] = _paint(point, kind)
                if kind == 'barChart':
                    style['pointInvertIfNegative'][position] = _flag(point.find(_C + 'invertIfNegative'))
    return report


def report_status(results):
    problems = {issue['type'] for result in results for issue in result['issues']}
    if not problems:
        return 'ok' if results else 'no_charts'
    return 'unverified' if problems <= {'missing_cache', 'unverified_source', 'unverified_page_area'} else 'issues'


def check_changes(issues, existing, *, refresh):
    # A stale chart may already have mismatched source ranges. Refreshing would
    # publish the wrong pairings, even if the same warning existed before.
    problems = [issue for issue in issues if issue not in existing
                or (refresh and issue['type'].startswith('category_'))]
    if problems:
        raise ValueError(f'Chart check failed: {problems}')


def audit(path, sheet, name=None, *, page_area=None):
    results = []
    with ZipFile(path) as archive:
        sources = Sources(archive)
        types = parse_workbook_xml(archive.read('[Content_Types].xml'))
        content = {item.get('PartName'): item.get('ContentType') for item in types}
        for entry in drawings(path, sheet):
            if name is not None and entry.get('name') != name:
                continue
            if 'issue' in entry:
                results.append({'name': entry.get('name'), 'issues': [{'type': entry['issue']}]})
            for chart in entry.get('charts', []):
                if 'issue' in chart:
                    results.append({'name': entry['name'], 'part': chart.get('part'),
                                    'issues': [{'type': chart['issue'], 'reason': chart.get('reason')}]})
                else:
                    root = parse_workbook_xml(archive.read(chart['part']))
                    report = check_chart(root, sources, sheet, entry['name'], chart['part'])
                    if not _valid_anchor(entry):
                        report['issues'].append({'type': 'invalid_anchor'})
                    if content.get('/' + chart['part']) != BarChart.mime_type:
                        report['issues'].append({'type': 'invalid_chart_content_type'})
                    if page_area is not None:
                        report['pageFit'] = _page_fit(entry, page_area)
                        if report['pageFit']['status'] == 'outside':
                            report['issues'].append({'type': 'outside_page_area'})
                        elif report['pageFit']['status'] == 'unknown':
                            report['issues'].append({'type': 'unverified_page_area'})
                    results.append(report)
    if name is not None and len(results) != 1:
        raise ValueError('Expected one chart with this drawing name.')
    return {'sheet': sheet, 'status': report_status(results), 'charts': results, 'valueSource': 'file_cache',
            'visualReview': 'pending'}
