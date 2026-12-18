# SPDX-License-Identifier: MPL-2.0
"""File-oriented Office helpers. All processes inherit the caller's permissions."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import sys
from zipfile import ZipFile
import xml.etree.ElementTree as ET

sys.path.insert(0, str(Path(__file__).resolve().parent))
from docx_validation import validate_docx
from office_renderer import convert as render_document, remove_work
from workbook_cache import ambiguous_value_errors, collabora_spill_errors, transfer_formula_caches
from workbook_inputs import edit_inputs
from workbook_ooxml import NS as WORKBOOK_NS, dynamic_metadata, error_value_metadata, formula_ranges, parse_workbook_xml, parse_worksheet, sheets as workbook_sheets
from document_files import create_output_directory
SUPPORTED = {'.docx', '.docm', '.xlsx', '.xlsm', '.pptx', '.pptm'}


class OfficeOperationError(RuntimeError):
    def __init__(self, message, facts):
        super().__init__(message)
        self.facts = facts


def sha256(file):
    with open(file, 'rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def package_inventory(file):
    with ZipFile(file) as archive:
        bad = archive.testzip()
        if bad:
            raise ValueError(f'ZIP CRC check failed: {bad}')
        parts = archive.namelist()
        parse_part = parse_workbook_xml if Path(file).suffix.lower() in {'.xlsx', '.xlsm'} else ET.fromstring
        for name in parts:
            if name.endswith('.xml') or name.endswith('.rels'):
                parse_part(archive.read(name))
        result = {'parts': len(parts), 'macros': any(name.endswith('vbaProject.bin') for name in parts),
                  'externalLinkParts': [name for name in parts if name.startswith('xl/externalLinks/') and name.endswith('.xml')]}
        if Path(file).suffix.lower() in {'.docx', '.docm'}:
            result['validation'] = validate_docx(archive)
        return result


def cached_empty_strings(file):
    """Distinguish an Excel-calculated empty string from an absent formula cache."""
    ns = {'s': 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'}
    result = set()
    with ZipFile(file) as archive:
        for name, part in workbook_sheets(archive).items():
            if part not in archive.namelist():
                continue
            for cell in parse_worksheet(archive.read(part)).findall('.//s:sheetData/s:row/s:c', ns):
                value = cell.find('s:v', ns)
                if cell.attrib.get('t') == 'str' and cell.find('s:f', ns) is not None and value is not None and value.text is None:
                    result.add((name, cell.attrib['r']))
    return result


def inspect_workbook(file, *, spill_probe=None):
    from openpyxl import load_workbook
    dynamic_arrays = []
    rich_errors, metadata_issues, ambiguous = {}, [], {}
    with ZipFile(file) as archive:
        indices = dynamic_metadata(archive)
        value_metadata = error_value_metadata(archive)
        for name, part in workbook_sheets(archive).items():
            root = parse_worksheet(archive.read(part))
            if spill_probe is not None:
                candidates = ambiguous_value_errors(root)
                if candidates:
                    ambiguous[name] = candidates
            for address, array in formula_ranges(root, indices).items():
                if array['dynamic']:
                    dynamic_arrays.append({'sheet': name, 'cell': address, 'range': array['range'], 'formula': array['formula'].text})
            for cell in root.findall('s:sheetData/s:row/s:c[@vm]', WORKBOOK_NS):
                record = value_metadata.get(cell.get('vm'))
                if record and ('errorType', 'i', '8') in record:
                    address = cell.get('r')
                    if cell.get('t') == 'e' and cell.findtext('s:v', namespaces=WORKBOOK_NS) in {'#VALUE!', '#SPILL!'}:
                        rich_errors[(name, address)] = '#SPILL!'
                    else:
                        metadata_issues.append({'sheet': name, 'cell': address, 'message': '溢出错误元数据与单元格缓存不一致，需要重新检查。'})
    if ambiguous:
        for position in collabora_spill_errors(spill_probe, ambiguous):
            rich_errors[position] = '#SPILL!'
    cached_empty = cached_empty_strings(file)
    # Inspection never saves an openpyxl workbook. The OOXML transfer preserves
    # the original VBA part without a second in-memory archive.
    book = load_workbook(file, data_only=False, keep_links=True)
    cached = load_workbook(file, data_only=True, keep_links=True)
    formulas, errors, uncached, sheets = [], [], [], []
    try:
        for sheet in book:
            values = cached[sheet.title]
            sheets.append({'name': sheet.title, 'rows': sheet.max_row, 'columns': sheet.max_column,
                           'tables': list(sheet.tables), 'charts': len(sheet._charts), 'printArea': str(sheet.print_area)})
            for row in sheet:
                for cell in row:
                    value = values[cell.coordinate]
                    cached_value = rich_errors.get((sheet.title, cell.coordinate), value.value)
                    address = f"'{sheet.title}'!{cell.coordinate}"
                    if cell.data_type == 'f':
                        formula = cell.value if isinstance(cell.value, str) else getattr(cell.value, 'text', str(cell.value))
                        is_empty_string = (sheet.title, cell.coordinate) in cached_empty
                        formulas.append({'address': address, 'formula': formula, 'value': '' if is_empty_string else cached_value})
                        if value.value is None and not is_empty_string:
                            uncached.append(address)
                    if value.data_type == 'e':
                        errors.append({'address': address, 'error': cached_value})
        return {'kind': 'workbook', 'sheets': sheets, 'formulas': formulas, 'formulaCount': len(formulas), 'dynamicArrays': dynamic_arrays,
                'errors': errors, 'uncachedFormulaCells': uncached, 'valueMetadataIssues': metadata_issues,
                'status': 'errors_found' if errors else 'unverified' if uncached or metadata_issues else 'success',
                'note': 'A blank formula result can be legitimate. Uncached cells require inspection; no cached value is invented.'}
    finally:
        book.close()
        cached.close()


def docx_paragraph_nodes(paragraph, word_tag):
    def walk(node):
        if node.tag in {word_tag + 'pPr', word_tag + 'rPr'} or node is not paragraph and node.tag == word_tag + 'p':
            return
        yield node
        for child in node:
            yield from walk(child)
    return walk(paragraph)


def docx_paragraph_text(paragraph, word_tag):
    separators = {word_tag + 'tab': '\t', word_tag + 'br': '\n', word_tag + 'cr': '\n'}
    return ''.join((node.text or '') if node.tag in {word_tag + 't', word_tag + 'delText'} else separators.get(node.tag, '')
                   for node in docx_paragraph_nodes(paragraph, word_tag))


def inspect_docx_part(archive, part):
    root = ET.fromstring(archive.read(part))
    ns = {'w': 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'}
    word_tag = '{' + ns['w'] + '}'
    paragraphs = root.findall('.//w:p', ns)
    # Field instructions are source evidence, separate from their cached display text.
    fields = []
    for index, paragraph in enumerate(paragraphs):
        for node in docx_paragraph_nodes(paragraph, word_tag):
            if node.tag in {word_tag + 'instrText', word_tag + 'delInstrText', word_tag + 'fldSimple'}:
                fields.append({'part': part, 'paragraph': index + 1,
                               'text': node.get(word_tag + 'instr', '') if node.tag == word_tag + 'fldSimple' else node.text or '',
                               'deleted': node.tag == word_tag + 'delInstrText'})
    return {'part': part, 'paragraphs': [docx_paragraph_text(p, word_tag) for p in paragraphs],
            'fieldInstructions': fields, 'tables': len(root.findall('.//w:tbl', ns)),
            'insertions': len(root.findall('.//w:ins', ns)), 'deletions': len(root.findall('.//w:del', ns))}


def presentation_shape_text(shape):
    if hasattr(shape, 'shapes'):
        return '\n\n'.join(text for child in shape.shapes if (text := presentation_shape_text(child)))
    if shape.has_table:
        return '\n'.join('\t'.join(cell.text for cell in row.cells) for row in shape.table.rows)
    return shape.text if shape.has_text_frame else ''


def inspect(file, *, spill_probe=None):
    package = package_inventory(file)
    if file.suffix.lower() in {'.xlsx', '.xlsm'}:
        result = inspect_workbook(file, spill_probe=spill_probe)
    elif file.suffix.lower() in {'.docx', '.docm'}:
        with ZipFile(file) as archive:
            body = inspect_docx_part(archive, 'word/document.xml')
            stories = {'headers': [], 'footers': []}
            types = {'application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml': 'headers',
                     'application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml': 'footers'}
            # Content types identify parts even when their filenames are nonstandard.
            for entry in ET.fromstring(archive.read('[Content_Types].xml')):
                kind = types.get(entry.get('ContentType'))
                if kind:
                    stories[kind].append(inspect_docx_part(archive, entry.attrib['PartName'].lstrip('/')))
            parts = [body, *stories['headers'], *stories['footers']]
            result = {'kind': 'document', **{key: body[key] for key in ('paragraphs', 'tables', 'insertions', 'deletions')},
                      **stories, 'fieldInstructions': [field for part in parts for field in part['fieldInstructions']],
                      'inspectedParts': [part['part'] for part in parts],
                      'commentsPart': 'word/comments.xml' in archive.namelist(),
                      'note': 'Top-level paragraphs and table/revision counts describe the main document. Header/footer parts are separate; fieldInstructions covers all inspected parts. These are XML contents, not proof of active headers, field evaluation or page layout.'}
    else:
        from pptx import Presentation
        deck = Presentation(file)
        slides = []
        for number, slide in enumerate(deck.slides, 1):
            shapes = [{'name': shape.name, 'text': presentation_shape_text(shape),
                       'left': shape.left, 'top': shape.top, 'width': shape.width, 'height': shape.height,
                       'outsideSlide': shape.left < 0 or shape.top < 0 or shape.left + shape.width > deck.slide_width or shape.top + shape.height > deck.slide_height}
                      for shape in slide.shapes]
            slides.append({'number': number, 'shapes': shapes, 'notes': slide.notes_slide.notes_text_frame.text if slide.has_notes_slide else ''})
        result = {'kind': 'presentation', 'slideCount': len(slides), 'slides': slides,
                  'note': 'Object bounds do not establish text fit. Render and inspect the slides visually.'}
    if 'validation' in package:
        result['status'] = 'invalid' if package['validation']['status'] == 'invalid' else 'structure_checked'
    return {'file': str(file), 'sha256': sha256(file), 'package': package, **result}


def engine_convert(input_file, output_file, args, work):
    return render_document(input_file, output_file, args.command, work, args.timeout)


def rasterize(pdf, directory, dpi):
    import pypdfium2 as pdfium
    pages = []
    with pdfium.PdfDocument(pdf) as document:
        for index in range(len(document)):
            page = document[index]
            textpage = page.get_textpage()
            bitmap = page.render(scale=dpi / 72)
            image = bitmap.to_pil()
            output = directory / f'page-{index + 1:03d}.png'
            image.save(output)
            pages.append({'number': index + 1, 'image': str(output), 'width': image.width, 'height': image.height,
                          'text': textpage.get_text_range()})
            image.close()
            bitmap.close()
            textpage.close()
            page.close()
    if not pages:
        raise RuntimeError('Rendered PDF has no pages.')
    return pages


def convert(args):
    source = Path(args.file).resolve(strict=True)
    source_hash = sha256(source)
    if source.suffix.lower() not in SUPPORTED:
        raise ValueError('Use an OOXML DOCX/XLSX/PPTX file (or its macro-enabled equivalent). Convert legacy formats explicitly first.')
    if source.suffix.lower() in {'.docx', '.docm'}:
        validation = package_inventory(source)['validation']
        if validation['status'] == 'invalid':
            raise OfficeOperationError('DOCX 格式校验失败；原文件已保留，未启动渲染。',
                                       {'reasonCode': 'docx_format_invalid', 'validation': validation, 'nextAction': validation['nextAction']})
    if args.command == 'recalc' and source.suffix.lower() not in {'.xlsx', '.xlsm'}:
        raise ValueError('Recalculation requires an XLSX/XLSM workbook.')
    destination = Path(args.output if args.command == 'recalc' else
                       (args.output_dir or Path.cwd() / '.tmp' / 'document-previews')).resolve()
    parent = destination.parent if args.command == 'recalc' else destination
    parent.mkdir(parents=True, exist_ok=True)
    prior_output = sha256(destination) if args.command == 'recalc' and destination.exists() else None
    if args.command == 'recalc' and destination.suffix.lower() != source.suffix.lower():
        raise ValueError('Recalculation preserves the workbook format; use a matching output extension.')
    work = create_output_directory(parent, 'hbs-office-')
    copied = work / source.name
    shutil.copyfile(source, copied)
    output = work / ('rendered.pdf' if args.command == 'render' else 'recalculated' + source.suffix)
    try:
        engine = engine_convert(copied, output, args, work)
        if not output.is_file() or not output.stat().st_size:
            raise RuntimeError('Engine output is missing or empty.')
        if sha256(source) != source_hash:
            raise RuntimeError('The source changed during processing. Results were retained but not committed.')
        result = {'operation': args.command, 'source': str(source), 'sourceSha256': source_hash, 'engine': engine}
        if args.command == 'render':
            result.update({'pdf': str(output), 'pages': [] if args.pdf_only else rasterize(output, work, args.dpi), 'visualReview': 'pending'})
            result['manifest'] = str(work / 'render.json')
            Path(result['manifest']).write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf-8')
        else:
            preserved = work / ('preserved' + source.suffix)
            transfer_formula_caches(source, output, preserved)
            output = preserved
            probe = work / 'converted' / (copied.stem + '.ods')
            audit = inspect(output, spill_probe=probe if engine['name'] == 'Collabora Office' and probe.is_file() else None)
            result['audit'] = audit
            original_package = package_inventory(source)
            if original_package['macros'] and not audit['package']['macros']:
                raise RuntimeError('The calculation engine dropped VBA. Original preserved; candidate retained for inspection.')
            if original_package['externalLinkParts'] and len(audit['package']['externalLinkParts']) < len(original_package['externalLinkParts']):
                raise RuntimeError('The calculation engine dropped external link parts. Original preserved; candidate retained for inspection.')
            if audit['status'] != 'success':
                result.update({'output': str(output), 'committed': False, 'status': audit['status'], 'requestedOutput': str(destination)})
                return result
            current_output = sha256(destination) if destination.exists() else None
            if current_output != prior_output:
                raise RuntimeError('The output changed during processing; no replacement was performed.')
            if sha256(source) != source_hash:
                raise RuntimeError('The source changed while preserving calculation results; no replacement was performed.')
            os.replace(output, destination)
            result.update({'output': str(destination), 'committed': True, 'status': 'success'})
            result['audit']['file'] = str(destination)
            warning = remove_work(work)
            if warning:
                result['cleanupWarning'] = warning
        return result
    except Exception as error:
        raise RuntimeError(f'{error}\nWork retained at: {work}') from error


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    reader = commands.add_parser('inspect')
    reader.add_argument('file')
    inputs = commands.add_parser('edit-inputs', help='Edit scalar workbook inputs while preserving formulas and OOXML metadata.')
    inputs.add_argument('file')
    inputs.add_argument('--changes', required=True, help='JSON array of {sheet, cell, value}; formula edits use precise OOXML editing.')
    inputs.add_argument('--output', required=True)
    for name in ['render', 'recalc']:
        operation = commands.add_parser(name)
        operation.add_argument('file')
        operation.add_argument('--timeout', type=float, help='Optional process timeout in seconds. Omit to wait for conversion to finish.')
        if name == 'render':
            operation.add_argument('--output-dir', help='Preview parent; defaults to .tmp/document-previews in the current workspace. Each render creates its own unique child.')
            operation.add_argument('--dpi', type=int, default=144)
            operation.add_argument('--pdf-only', action='store_true', help='Host preview only; omit page images.')
        else:
            operation.add_argument('--output', required=True)
    args = parser.parse_args()
    try:
        if args.command == 'inspect':
            result = inspect(Path(args.file).resolve(strict=True))
        elif args.command == 'edit-inputs':
            result = edit_inputs(args.file, args.output, json.loads(Path(args.changes).read_text(encoding='utf-8-sig')))
        else:
            result = convert(args)
        print(json.dumps(result, ensure_ascii=False, default=str))
        return 2 if result.get('status') in {'errors_found', 'unverified', 'unavailable', 'invalid'} else 0
    except Exception as error:
        cause = error
        while cause.__cause__ is not None and not isinstance(cause, OfficeOperationError):
            cause = cause.__cause__
        facts = cause.facts if isinstance(cause, OfficeOperationError) else {}
        print(json.dumps({**facts, 'status': 'failed', 'error': str(error)}, ensure_ascii=False))
        return 1


if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    sys.stderr.reconfigure(encoding='utf-8')
    raise SystemExit(main())
