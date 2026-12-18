# SPDX-License-Identifier: MPL-2.0
"""Transfer calculated formula caches only; never replace the user's workbook package."""
import copy
from bisect import bisect_left
from zipfile import ZipFile, ZIP_DEFLATED
from lxml import etree as ET
from openpyxl.utils.cell import coordinate_to_tuple
from workbook_ooxml import NS, CellRanges, SheetCells, addresses, clear_value, dynamic_metadata, formula_ranges, parse_workbook_xml, parse_worksheet, overlaps, rectangle, sheet_bytes, sheets
from workbook_value_metadata import ValueMetadataTransfer


def ambiguous_value_errors(sheet):
    return sheet.xpath('s:sheetData/s:row/s:c[@t="e" and not(@vm) and s:v="#VALUE!"]/@r',
                       namespaces=NS, smart_strings=False)


def needs_spill_probe(calculated):
    """Collabora exports both #SPILL! and #VALUE! as #VALUE! without a rich error record."""
    with ZipFile(calculated) as archive:
        for part in sheets(archive).values():
            xml = archive.read(part)
            if b'#VALUE!' in xml and ambiguous_value_errors(parse_worksheet(xml)):
                return True
    return False


def collabora_spill_errors(probe, candidates):
    """Consult the engine's ODS error display only at ambiguous XLSX coordinates.

    Both actual VALUE errors and spilled formulas can have coext:spill="true".
    Do not infer the error from formulas or manufacture missing OOXML spill offsets.
    """
    table = '{urn:oasis:names:tc:opendocument:xmlns:table:1.0}'
    office = '{urn:oasis:names:tc:opendocument:xmlns:office:1.0}'
    text = '{urn:oasis:names:tc:opendocument:xmlns:text:1.0}'
    calc = '{urn:org:documentfoundation:names:experimental:calc:xmlns:calcext:1.0}'

    def rows(parent):
        for child in parent:
            if child.tag == table + 'table-row':
                yield child
            elif child.tag in (table + 'table-rows', table + 'table-header-rows', table + 'table-row-group'):
                yield from rows(child)

    with ZipFile(probe) as archive:
        root = parse_workbook_xml(archive.read('content.xml'))
    found = set()
    for sheet in root.findall(f'{office}body/{office}spreadsheet/{table}table'):
        name = sheet.get(table + 'name')
        if name not in candidates:
            continue
        # ODS compresses runs of empty cells and rows. Visit only the XLSX error
        # coordinates, even when a single XML node covers an entire column.
        targets = sorted((*coordinate_to_tuple(address), address) for address in candidates[name])
        first, row_number = 0, 1
        for row in rows(sheet):
            end = row_number + int(row.get(table + 'number-rows-repeated', '1'))
            last = bisect_left(targets, (end,), first)
            row_number = end
            if last == first:
                continue
            column, ends, cells = 0, [], []
            for cell in row.iterchildren(table + 'table-cell', table + 'covered-table-cell'):
                column += int(cell.get(table + 'number-columns-repeated', '1'))
                ends.append(column)
                cells.append(cell)
            for _, col, address in targets[first:last]:
                index = bisect_left(ends, col)
                if index == len(cells):
                    continue
                cell = cells[index]
                paragraph = cell.find(text + 'p')
                if (cell.get(calc + 'value-type') == 'error' and paragraph is not None
                        and ''.join(paragraph.itertext()) == '#SPILL!'):
                    found.add((name, address))
            first = last
            if first == len(targets):
                break
    return found


def transfer_formula_caches(source, calculated, output):
    """Keep formulas, VBA, tables, charts, links, validation and unknown ZIP members.

    Calculation errors remain errors for office.inspect to report. A missing result
    is never invented. A separate calculated candidate is retained on failure.
    """
    with ZipFile(source) as original, ZipFile(calculated) as computed:
        original_sheets, computed_sheets = sheets(original), sheets(computed)
        dynamic_indices = dynamic_metadata(original)
        metadata = ValueMetadataTransfer(original, computed)
        original_errors = metadata.original_errors
        strings = []
        if 'xl/sharedStrings.xml' in computed.namelist():
            strings = [''.join(t.text or '' for t in si.xpath('./s:t | ./s:r/s:t', namespaces=NS))
                       for si in parse_workbook_xml(computed.read('xl/sharedStrings.xml')).findall('s:si', NS)]
        changes = {}
        for name, part in original_sheets.items():
            root = parse_worksheet(original.read(part))
            formulas = root.findall('.//s:sheetData/s:row/s:c[s:f]', NS)
            if not formulas:
                continue
            if name not in computed_sheets:
                raise ValueError(f'重算结果缺少工作表：{name}；原文件已保留。')
            calculated_root = parse_worksheet(computed.read(computed_sheets[name]))
            cells = {c.get('r'): c for c in calculated_root.findall('.//s:sheetData/s:row/s:c', NS)}
            cached_cells = {cell.get('r'): cell for cell in formulas}
            all_original = {c.get('r'): c for c in root.findall('.//s:sheetData/s:row/s:c', NS)}
            arrays = formula_ranges(root, dynamic_indices, formulas)
            old_results = CellRanges(array['range'] for array in arrays.values())
            new_results = set()
            result_ranges = []
            if arrays:
                source_cells = SheetCells(root)
            for address, array in arrays.items():
                anchor, formula = array['cell'], array['formula']
                calculated_anchor = cells.get(address)
                calculated_formula = calculated_anchor.find('s:f', NS) if calculated_anchor is not None else None
                if calculated_formula is None:
                    raise ValueError(f'重算结果缺少数组公式：{name}!{address}；原工作簿已保留。')
                reference = calculated_formula.get('ref', address)
                bounds = rectangle(reference)
                if not array['dynamic'] and bounds != rectangle(array['range']):
                    raise ValueError(f'固定数组公式结果区域发生变化：{name}!{address}；原工作簿已保留。')
                if next(addresses(reference)) != address:
                    raise ValueError(f'数组公式结果锚点不匹配：{name}!{address}')
                if any(overlaps(reference, other) for other in result_ranges):
                    raise ValueError(f'重算结果的数组区域互相覆盖：{name}!{address}；未写入结果。')
                result_ranges.append(reference)
                if (bounds[0] != bounds[2] or bounds[1] != bounds[3]) and any(overlaps(reference, merged.get('ref')) for merged in root.findall('s:mergeCells/s:mergeCell', NS)):
                    raise ValueError(f'数组重算结果覆盖合并单元格：{name}!{address}；未写入结果。')
                prior = CellRanges([array['range']])
                for target in addresses(reference):
                    existing = all_original.get(target)
                    if existing is not None and target not in prior:
                        value = existing.find('s:v', NS)
                        if existing.find('s:f', NS) is not None or target not in old_results and (existing.find('s:is', NS) is not None or value is not None and (value.text is not None or existing.get('t') in {'str', 'e', 'b'})):
                            raise ValueError(f'数组重算结果覆盖已有内容：{name}!{target}；未写入结果。')
                    if target not in cells:
                        raise ValueError(f'重算未提供公式缓存：{name}!{target}；不会将公式替换为常量。')
                    new_results.add(target)
                    cached_cells[target] = source_cells.at(target, anchor.get('s'))
                if array['dynamic']:
                    formula.set('t', 'array')
                    formula.set('ref', reference)
            if arrays:
                source_cells.flush()
            # Resolve all final ranges first: a shrinking array can release cells
            # to another array, regardless of their order in sheetData.
            if arrays:
                for address, cell in all_original.items():
                    if address not in new_results and address in old_results:
                        clear_value(cell, original_errors)
            for address, cell in cached_cells.items():
                result = cells.get(address)
                value = result.find('s:v', NS) if result is not None else None
                if value is None:
                    raise ValueError(f'重算未提供公式缓存：{name}!{address}；不会将公式替换为常量。')
                clear_value(cell, original_errors)
                metadata.transfer(cell, result)
                result_type = result.get('t')
                value = copy.deepcopy(value)
                if result_type == 's':
                    value.text = strings[int(value.text)]
                    result_type = 'str'
                if result_type:
                    cell.set('t', result_type)
                else:
                    cell.attrib.pop('t', None)
                # OOXML cell order is formula, value, inline string, extension list.
                formula = cell.find('s:f', NS)
                cell.insert(cell.index(formula) + 1 if formula is not None else 0, value)
            changes[part] = sheet_bytes(root)
        changes.update(metadata.parts())
        with ZipFile(output, 'w') as target:
            for info in original.infolist():
                target.writestr(info, changes.get(info.filename, original.read(info.filename)))
            for part in changes.keys() - set(original.namelist()):
                target.writestr(part, changes[part], compress_type=ZIP_DEFLATED)
