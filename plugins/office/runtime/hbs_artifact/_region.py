# SPDX-License-Identifier: MPL-2.0
"""Sparse Excel range evidence. Read metadata from the original XML, including x14 rules."""
import re
from zipfile import ZipFile

from openpyxl.styles.colors import COLOR_INDEX
from openpyxl.styles.numbers import BUILTIN_FORMATS
from openpyxl.utils.cell import coordinate_to_tuple, range_boundaries

from office_colors import excel_color, file_theme
from office_features import contrast
from workbook_ooxml import NS, TAG, parse_workbook_xml, parse_worksheet, sheets
from ._conditional import review


def _matches(refs, bounds):
    left, top, right, bottom = bounds
    for area in refs.split():
        try:
            x, y, r, b = range_boundaries(area)
        except ValueError:
            continue
        if (x or 1) <= right and (y or 1) <= bottom and (r or 16384) >= left and (b or 1048576) >= top:
            return True
    return False


def _validations(root, bounds):
    for item in root.iter('{*}dataValidation'):
        region = item.get('sqref') or item.findtext('{*}sqref') or ''
        if _matches(region, bounds):
            rules = {}
            for key in ('formula1', 'formula2'):
                node = item.find('{*}' + key)
                if node is not None:
                    rules[key] = ''.join(node.itertext())
            yield {'range': region, 'type': item.get('type', 'none'), 'operator': item.get('operator', 'between'),
                   'allowBlank': item.get('allowBlank') in ('1', 'true'), **rules}


def list_sources(book, sheet, rules):
    """Resolve literal lists and unambiguous absolute references without evaluating formulas."""
    names = {s.casefold(): s for s in book._values}
    for rule in rules:
        if rule['type'] != 'list':
            continue
        source = rule.get('formula1', '').removeprefix('=')
        if re.fullmatch(r'"(?:[^"]|"")*"', source):
            rule['options'] = {'source': 'literal', 'values': source[1:-1].replace('""', '"').split(',')}
            continue
        prefix, bang, ref = source.rpartition('!')
        if prefix.startswith("'") and prefix.endswith("'"):
            prefix = prefix[1:-1].replace("''", "'")
        name = names.get(prefix.casefold()) if bang else sheet
        if name is None or not re.fullmatch(r'\$[A-Za-z]+\$[1-9]\d*(?::\$[A-Za-z]+\$[1-9]\d*)?', ref):
            rule['options'] = {'source': 'unresolved'}
            continue
        try:
            rule['options'] = {'source': 'file_cache', 'sheet': name, 'range': ref, 'values': book.cells(name, ref)}
        except ValueError:
            rule['options'] = {'source': 'unresolved'}


def _color(node):
    if node is None:
        return None
    if 'rgb' in node.attrib:
        return node.get('rgb')[-6:]
    return dict(node.attrib)


def _style(xf, fonts, fills, codes, color):
    fmt = int(xf.get('numFmtId', '0'))
    style = {'format': codes.get(fmt, BUILTIN_FORMATS.get(fmt)), 'formatId': fmt}
    alignment = xf.find(TAG + 'alignment')
    if alignment is not None:
        style['alignment'] = dict(alignment.attrib)
    font_id = int(xf.get('fontId', '0'))
    if 0 <= font_id < len(fonts):
        font = fonts[font_id]
        for key, field in (('name', 'font'), ('sz', 'fontPt')):
            node = font.find(TAG + key)
            if node is not None and node.get('val'):
                style[field] = float(node.get('val')) if key == 'sz' else node.get('val')
        bold = font.find(TAG + 'b')
        style['bold'] = bold is not None and bold.get('val') not in ('0', 'false')
        style['color'] = _color(font.find(TAG + 'color'))
        style['foreground'] = color(font.find(TAG + 'color'))
    fill_id = int(xf.get('fillId', '0'))
    if 0 <= fill_id < len(fills):
        solid = fills[fill_id].find('s:patternFill[@patternType="solid"]/s:fgColor', NS)
        if solid is not None:
            style['fill'] = _color(solid)
            style['background'] = color(solid)
            ratio = contrast(style.get('foreground'), style['background'])
            if ratio is not None:
                style['contrastRatio'] = ratio
    return style


def _styles(archive, indices):
    if 'xl/styles.xml' not in archive.namelist():
        return {}, [], lambda node: None
    root = parse_workbook_xml(archive.read('xl/styles.xml'))
    theme = file_theme(archive)
    palette = [n.get('rgb', '') for n in root.findall('s:colors/s:indexedColors/s:rgbColor', NS)] or COLOR_INDEX

    def color(node):
        return excel_color(node, theme, palette)

    codes = {int(n.get('numFmtId')): n.get('formatCode') for n in root.findall('s:numFmts/s:numFmt', NS)}
    fonts = root.findall('s:fonts/s:font', NS)
    fills = root.findall('s:fills/s:fill', NS)
    styles = {str(i): _style(xf, fonts, fills, codes, color) for i, xf in enumerate(root.findall('s:cellXfs/s:xf', NS))
              if str(i) in indices}
    return styles, root.findall('s:dxfs/s:dxf', NS), color


def inspect_region(path, sheet, region, bounds, values, formulas, sheet_values):
    left, top, right, bottom = bounds
    with ZipFile(path) as archive:
        root = parse_worksheet(archive.read(sheets(archive)[sheet]))
        cell_styles = {}
        for cell in root.iterfind('s:sheetData/s:row/s:c', NS):
            address = cell.get('r')
            row, col = coordinate_to_tuple(address)
            if left <= col <= right and top <= row <= bottom:
                cell_styles[address] = cell.get('s', '0')
        styles, formats, color = _styles(archive, set(cell_styles.values()))
    blocks = [(refs, c) for c in root.iter('{*}conditionalFormatting')
              if (refs := c.get('sqref') or c.findtext('{*}sqref')) and _matches(refs, bounds)]
    rules = [(refs, rule) for refs, block in blocks for rule in block.iterchildren('{*}cfRule')]
    display = review(sheet_values, cell_styles, styles, formats, color, rules)
    columns = [dict(c.attrib) for c in root.findall('s:cols/s:col', NS)
               if int(c.get('min')) <= right and int(c.get('max')) >= left]
    rows = [dict(row.attrib) for row in root.findall('s:sheetData/s:row', NS)
            if top <= int(row.get('r')) <= bottom and ('ht' in row.attrib or 'hidden' in row.attrib)]
    return {'sheet': sheet, 'range': region, 'values': values, 'formulas': formulas, 'styles': styles,
            'cellStyles': cell_styles, 'columns': columns, 'rows': rows, **display,
            'merged': [c.get('ref') for c in root.findall('s:mergeCells/s:mergeCell', NS)
                       if _matches(c.get('ref'), bounds)],
            'conditionalFormats': [refs for refs, _ in blocks],
            'validations': list(_validations(root, bounds)),
            'scope': 'stored_cells_and_direct_styles', 'conditionalSource': 'file_cache', 'visualReview': 'pending'}
