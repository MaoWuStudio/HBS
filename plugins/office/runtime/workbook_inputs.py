# SPDX-License-Identifier: MPL-2.0
"""Edit workbook input values without a library round trip of its OOXML package."""
import hashlib
import math
import os
from pathlib import Path
from zipfile import ZipFile
from lxml import etree as ET
from openpyxl.formula.translate import Translator
from openpyxl.utils.cell import get_column_letter
from document_files import create_output_directory, write_parts
from workbook_ooxml import NS, TAG, CellRanges, SheetCells, clear_value, dynamic_metadata, error_value_metadata, excel_property_parts, formula_ranges, parse_workbook_xml, parse_worksheet, rectangle, sheet_bytes, sheets


def digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def edit_inputs(source, output, updates):
    return edit_cells(source, output, updates, inputs_only=True)


def _expand(update):
    if 'cell' in update:
        yield update
        return
    left, top, right, bottom = rectangle(update['range'])
    if 'formula' in update:
        origin = f'{get_column_letter(left)}{top}'
        formula = Translator(update['formula'], origin=origin)
    else:
        values = update['values']
        if not isinstance(values, list) or len(values) != bottom - top + 1 or any(
            not isinstance(row, list) or len(row) != right - left + 1 for row in values
        ):
            raise ValueError('The values matrix must match the target range exactly.')
    for row in range(top, bottom + 1):
        for col in range(left, right + 1):
            address = f'{get_column_letter(col)}{row}'
            if 'formula' in update:
                yield {'cell': address, 'formula': formula.translate_formula(address)}
            else:
                yield {'cell': address, 'value': values[row - top][col - left]}


def _writes(updates, root):
    # Capture template styles before any edits. Looking up a missing source
    # must not materialize an extra cell in the original worksheet.
    sources = {u['styleFrom'].upper() for u in updates if 'styleFrom' in u}
    styles = {c.get('r'): c.get('s') for c in root.iter(TAG + 'c') if c.get('r') in sources} if sources else {}
    for update in updates:
        source = update.get('styleFrom')
        if source is not None and source.upper() not in styles:
            raise ValueError(f'Unknown style source cell: {source}')
        for item in _expand(update):
            if 'value' in item:
                value = item['value']
                if value is not None and (type(value) not in {str, int, float, bool}
                                          or isinstance(value, float) and not math.isfinite(value)):
                    raise ValueError('输入值只支持文本、有限数值、布尔值和 null。')
            yield item, source is not None, styles[source.upper()] if source is not None else None


def edit_cells(source, output, updates, *, inputs_only=False):
    """Explicit formula writes are separate from scalar inputs, even strings starting with '='."""
    source, output = Path(source).resolve(strict=True), Path(output).resolve()
    if source.suffix.lower() not in {'.xlsx', '.xlsm'} or source.suffix.lower() != output.suffix.lower():
        raise ValueError('工作簿输入编辑需要相同扩展名的 XLSX/XLSM 源文件与输出文件。')
    if not isinstance(updates, list) or not updates:
        raise ValueError('changes 需要非空数组，每项包含 sheet、cell、value。')
    for update in updates:
        if not isinstance(update, dict) or not isinstance(update.get('sheet'), str):
            raise ValueError('每项输入修改必须包含 sheet、cell、value。')
        selector = 'range' if 'range' in update else 'cell'
        if inputs_only and set(update) != {'sheet', 'cell', 'value'}:
            raise ValueError('每项输入修改必须包含 sheet、cell、value。')
        if not isinstance(update.get(selector), str) or not isinstance(update.get('styleFrom', ''), str):
            raise ValueError('Specify an A1 address or rectangular range.')
        keys = set(update) - {'sheet', selector, 'styleFrom'}
        if keys == {'formula'}:
            formula = update['formula']
            if not isinstance(formula, str) or not formula.startswith('=') or not formula[1:].strip():
                raise ValueError('公式必须以 = 开头，且包含表达式。')
            continue
        if keys != {'values' if selector == 'range' else 'value'}:
            raise ValueError('Specify cell with value, range with values, or a formula.')
    source_hash = digest(source)
    prior_output = digest(output) if output.exists() else None
    changes = {}
    inputs_changed = formulas_changed = 0
    with ZipFile(source) as original:
        sheet_parts = sheets(original)
        dynamic_indices = dynamic_metadata(original)
        error_metadata = error_value_metadata(original)
        missing = {u['sheet'] for u in updates} - sheet_parts.keys()
        if missing:
            raise ValueError('找不到工作表：' + '、'.join(sorted(missing)))
        by_sheet = {}
        for update in updates:
            by_sheet.setdefault(update['sheet'], []).append(update)
        for name, part in sheet_parts.items():
            root = parse_worksheet(original.read(part))
            formulas = root.findall('.//s:sheetData/s:row/s:c[s:f]', NS)
            arrays = formula_ranges(root, dynamic_indices, formulas)
            protected = CellRanges(array['range'] for array in arrays.values())
            selected = by_sheet.get(name, [])
            if selected:
                cells = SheetCells(root)
                merged_interiors = CellRanges((item.get('ref') for item in root.findall('s:mergeCells/s:mergeCell', NS)), exclude_anchors=True)
            for update, copy_style, style in _writes(selected, root):
                address = update['cell'].upper()
                cell = cells.at(address)
                if address in merged_interiors:
                    raise ValueError(f'{name}!{address} 不是合并区域的起始单元格。')
                if copy_style:
                    if style is None:
                        cell.attrib.pop('s', None)
                    else:
                        cell.set('s', style)
                prior = cell.find('s:f', NS)
                if 'formula' in update:
                    formulas_changed += 1
                    if address in protected or (prior is not None and prior.get('t', 'normal') != 'normal'):
                        raise ValueError(f'{name}!{address} 是数组、数据表或共享公式，不能作为普通公式改写。')
                    clear_value(cell, error_metadata)
                    cell.attrib.pop('vm', None)
                    if prior is None:
                        prior = ET.Element(TAG + 'f')
                        cell.insert(0, prior)
                    prior.text = update['formula'][1:]
                    continue
                if address in protected or prior is not None:
                    raise ValueError(f'{name}!{address} 是公式或数组结果；edit-inputs 只修改输入值，不会把公式替换为常量。')
                inputs_changed += 1
                clear_value(cell, error_metadata)
                # The caller explicitly replaces this scalar input value; its
                # old value metadata must not describe the replacement value.
                cell.attrib.pop('vm', None)
                value = update['value']
                if value is None:
                    continue
                if isinstance(value, str):
                    cell.set('t', 'inlineStr')
                    inline = ET.Element(TAG + 'is')
                    text = ET.SubElement(inline, TAG + 't')
                    text.set('{http://www.w3.org/XML/1998/namespace}space', 'preserve')
                    text.text = value
                    cell.insert(0, inline)
                else:
                    if isinstance(value, bool):
                        cell.set('t', 'b')
                    cached = ET.Element(TAG + 'v')
                    cached.text = str(int(value)) if isinstance(value, bool) else str(value)
                    cell.insert(0, cached)
            if selected:
                cells.flush()
            # Old results are no longer verified after any workbook input changes.
            for cell in formulas:
                clear_value(cell, error_metadata)
            if arrays:
                for cell in root.findall('.//s:sheetData/s:row/s:c', NS):
                    if cell.get('r') in protected:
                        clear_value(cell, error_metadata)
            if selected or formulas:
                changes[part] = sheet_bytes(root)
        workbook = parse_workbook_xml(original.read('xl/workbook.xml'))
        calculation = workbook.find('s:calcPr', NS)
        if calculation is not None:
            calculation.set('fullCalcOnLoad', '1')
            calculation.set('forceFullCalc', '1')
            # Keep the user's automatic/manual calculation choice.
            changes['xl/workbook.xml'] = ET.tostring(workbook, xml_declaration=True, encoding='UTF-8', standalone=True)
        compatibility = excel_property_parts(original)
        changes.update(compatibility)
        output.parent.mkdir(parents=True, exist_ok=True)
        work = create_output_directory(output.parent, 'hbs-workbook-')
        candidate = work / output.name
        try:
            write_parts(original, candidate, changes)
            if digest(source) != source_hash or (digest(output) if output.exists() else None) != prior_output:
                raise RuntimeError('源文件或输出在编辑期间发生变化；未覆盖，候选文件已保留。')
        except Exception as error:
            raise RuntimeError(f'{error}\n候选目录：{work}') from error
    # Close the source ZIP handle before replacing an explicitly requested source.
    if digest(source) != source_hash or (digest(output) if output.exists() else None) != prior_output:
        raise RuntimeError(f'源文件或输出在编辑期间发生变化；未覆盖，候选目录：{work}')
    os.replace(candidate, output)
    try:
        work.rmdir()
    except OSError:
        pass
    return {'status': 'edited', 'output': str(output), 'sourceSha256': source_hash,
            **({'normalizedPropertyParts': list(compatibility)} if compatibility else {}),
            'changedInputs': inputs_changed, 'requiresRecalculation': True,
            **({} if inputs_only else {'changedFormulas': formulas_changed}),
            'note': '已保留未修改的公式、动态数组元数据和其他包部件；旧公式缓存已清除，需要重算后检查。'}
