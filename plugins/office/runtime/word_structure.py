# SPDX-License-Identifier: MPL-2.0
"""Document outline and table coordinates in the same paragraph space as Word edits."""
from xml.etree import ElementTree as ET

from office_features import contrast, low_contrast
from office_colors import file_theme, word_color

W = '{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'


def _val(parent, name, default=None):
    child = parent.find(W + name) if parent is not None else None
    return child.get(W + 'val', default) if child is not None else default


def _styles(archive):
    if 'word/styles.xml' not in archive.namelist():
        return {}
    root = ET.fromstring(archive.read('word/styles.xml'))
    return {item.get(W + 'styleId'): item for item in root.findall(W + 'style') if item.get(W + 'type') == 'paragraph'}


def _level(properties, styles):
    level = _val(properties, 'outlineLvl')
    name = _val(properties, 'pStyle')
    seen = set()
    while level is None and name in styles and name not in seen:
        seen.add(name)
        style = styles[name]
        level = _val(style.find(W + 'pPr'), 'outlineLvl')
        name = _val(style, 'basedOn')
    if level and level.isdecimal() and int(level) < 9:
        return int(level) + 1
    return None


def _children(root, name):
    # Table rows, cells and paragraphs can sit inside content controls.
    # Do not fold the paragraphs of a nested table into its parent cell.
    for child in root:
        if child.tag == W + name:
            yield child
        elif child.tag in (W + 'sdt', W + 'sdtContent', W + 'customXml', W + 'ins', W + 'moveTo'):
            yield from _children(child, name)


def _table(table, number, ids):
    rows = []
    for row_index, row in enumerate(_children(table, 'tr'), 1):
        props = row.find(W + 'trPr')
        col = int(_val(props, 'gridBefore', '0')) + 1
        cells = []
        for cell in _children(row, 'tc'):
            fmt = cell.find(W + 'tcPr')
            span = int(_val(fmt, 'gridSpan', '1'))
            entry = {'column': col, 'span': span, 'paragraphs': [ids[p] for p in _children(cell, 'p')]}
            if fmt is not None and fmt.find(W + 'vMerge') is not None:
                entry['verticalMerge'] = _val(fmt, 'vMerge', 'continue')
            cells.append(entry)
            col += span
        header = props.find(W + 'tblHeader') if props is not None else None
        rows.append({'row': row_index, 'cells': cells,
                     'header': header is not None and header.get(W + 'val') not in ('0', 'false', 'off')})
    return {'table': number, 'rows': rows, 'style': _val(table.find(W + 'tblPr'), 'tblStyle')}


def _contrast(paragraph, index, theme):
    for run in paragraph.findall(W + 'r'):
        props = run.find(W + 'rPr')
        if props is None or not (run.findtext(W + 't') or '').strip():
            continue
        shading = props.find(W + 'shd')
        if shading is None:
            shading = paragraph.find(W + 'pPr/' + W + 'shd')
        if shading is None or shading.get(W + 'val') != 'clear' or props.find(W + 'highlight') is not None:
            continue
        foreground = word_color(props.find(W + 'color'), theme)
        background = word_color(shading, theme, fill=True)
        ratio = contrast(foreground, background)
        size = _val(props, 'sz') or ''
        points = int(size) / 2 if size.isdecimal() else None
        bold = props.find(W + 'b') is not None and _val(props, 'b') not in ('0', 'false', 'off')
        if low_contrast(ratio, points, bold):
            return {'type': 'possible_low_contrast', 'paragraph': index, 'ratio': ratio,
                    'foreground': foreground, 'background': background}
    return None


def describe(archive, root, paragraphs, texts):
    styles = _styles(archive)
    theme = file_theme(archive, word=True)
    ids = {item: i for i, item in enumerate(paragraphs, 1)}
    outline, issues = [], []
    for item, index in ids.items():
        props = item.find(W + 'pPr')
        level = _level(props, styles)
        if level and texts[index - 1].strip():
            if outline and level > outline[-1]['level'] + 1:
                issues.append({'type': 'outline_level_jump', 'paragraph': index, 'level': level,
                               'previous': outline[-1]['level']})
            outline.append({'paragraph': index, 'level': level, 'style': _val(props, 'pStyle'),
                            'text': texts[index - 1],
                            'bookmarks': [mark.get(W + 'name') for mark in item.findall(W + 'bookmarkStart')]})
        warning = _contrast(item, index, theme)
        if warning:
            issues.append(warning)
    tables = [_table(tbl, i, ids) for i, tbl in enumerate(root.iter(W + 'tbl'), 1)]
    return {'outline': outline, 'tableIndex': tables, 'designIssues': issues}
