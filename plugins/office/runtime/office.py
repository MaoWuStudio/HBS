# SPDX-License-Identifier: MPL-2.0
"""File-oriented Office helpers. All processes inherit the caller's permissions."""
import argparse
from collections import Counter
from contextlib import closing
import hashlib
import json
import math
import os
from pathlib import Path
import shutil
import sys
from zipfile import ZipFile
import xml.etree.ElementTree as ET
from lxml.etree import XMLSyntaxError

if __name__ == '__main__':
    # Loading an installed skill must not change its package inventory.
    sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from docx_validation import validate_docx
from office_renderer import convert as render_document, remove_work
from workbook_cache import ambiguous_value_errors, collabora_spill_errors, transfer_formula_caches
from workbook_inputs import edit_inputs
from workbook_ooxml import (NS as WORKBOOK_NS, dynamic_metadata, error_value_metadata, excel_property_parts,
                            formula_ranges, parse_workbook_xml, parse_worksheet, sheets as workbook_sheets)
from document_files import create_output_directory, page_indices
from office_features import features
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
        counts = Counter()
        parse_part = parse_workbook_xml if Path(file).suffix.lower() in {'.xlsx', '.xlsm'} else ET.fromstring
        for name in parts:
            if name.endswith(('.xml', '.rels')):
                try:
                    root = parse_part(archive.read(name))
                except (ET.ParseError, XMLSyntaxError) as error:
                    raise ValueError(f'Invalid XML in Office part {name}: {error}') from error
                if name.endswith('.xml'):
                    counts.update(features(root))
                del root
        result = {'parts': len(parts), 'macros': any(name.endswith('vbaProject.bin') for name in parts),
                  'features': dict(counts),
                  'externalLinkParts': [name for name in parts if name.startswith('xl/externalLinks/') and name.endswith('.xml')]}
        if Path(file).suffix.lower() in {'.docx', '.docm'}:
            result['validation'] = validate_docx(archive)
        if Path(file).suffix.lower() in {'.xlsx', '.xlsm'} and excel_property_parts(archive):
            result['compatibilityWarnings'] = [{'type': 'excel_core_xml_space', 'part': 'docProps/core.xml',
                 'message': 'Excel may reject xml:space on document properties. Edit or recalculate a copy to normalize.'}]
        return result


def inspect_workbook(file, *, spill_probe=None, include_formulas=True, cell_values=None):
    from openpyxl import load_workbook
    dynamic_arrays = []
    array_ranges = {}
    rich_errors, metadata_issues, ambiguous, cached_empty = {}, [], {}, set()
    with ZipFile(file) as archive:
        indices = dynamic_metadata(archive)
        names = [{'name': item.get('name'), 'localSheetId': item.get('localSheetId'), 'formula': item.text or ''}
                 for item in parse_workbook_xml(archive.read('xl/workbook.xml')).findall('s:definedNames/s:definedName', WORKBOOK_NS)]
        value_metadata = error_value_metadata(archive)
        for name, part in workbook_sheets(archive).items():
            root = parse_worksheet(archive.read(part))
            # Excel can cache an empty string as <c t="str"><f>...</f><v/></c>.
            for cell in root.findall('s:sheetData/s:row/s:c[@t="str"][s:f]', WORKBOOK_NS):
                value = cell.find('s:v', WORKBOOK_NS)
                if value is not None and value.text is None:
                    cached_empty.add((name, cell.get('r')))
            if spill_probe is not None:
                candidates = ambiguous_value_errors(root)
                if candidates:
                    ambiguous[name] = candidates
            for address, array in formula_ranges(root, indices).items():
                if ':' in array['range']:
                    array_ranges.setdefault(name, []).append(array['range'])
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
    # Inspection never saves an openpyxl workbook. The OOXML transfer preserves
    # the original VBA part without a second in-memory archive.
    book = load_workbook(file, data_only=False, keep_links=True)
    cached = load_workbook(file, data_only=True, keep_links=True)
    formulas, errors, uncached, sheets = [], [], [], []
    formula_count = 0
    try:
        for sheet in book:
            values = cached[sheet.title]
            # In-process sessions keep this sparse snapshot for subsequent range
            # queries. Command-line audits never retain an extra copy of the data.
            retained = {} if cell_values is not None else None
            if retained is not None:
                cell_values[sheet.title] = retained
            panes = sheet.sheet_view.pane
            sheets.append({'name': sheet.title, 'rows': sheet.max_row, 'columns': sheet.max_column,
                           'visibility': sheet.sheet_state, 'usedRange': sheet.calculate_dimension(),
                           'frozen': {'columns': panes.xSplit or 0, 'rows': panes.ySplit or 0}
                           if panes and panes.state in ('frozen', 'frozenSplit') else None,
                           'tables': list(sheet.tables), 'charts': len(sheet._charts), 'printArea': str(sheet.print_area)})
            # Iterating the used rectangle creates missing cells. A two-cell sheet
            # can span A1:XFD1048576. Visit only materialized cells in row order.
            for key in sorted(sheet._cells):
                cell = sheet._cells[key]
                value = values._cells.get(key)
                is_error = value is not None and value.data_type == 'e'
                if cell.data_type != 'f' and not is_error:
                    if retained is not None and value is not None and value.value is not None:
                        retained[cell.coordinate] = value.value
                    continue
                cached_value = rich_errors.get((sheet.title, cell.coordinate), value.value if value is not None else None)
                if (sheet.title, cell.coordinate) in cached_empty:
                    cached_value = ''
                if retained is not None:
                    retained[cell.coordinate] = cached_value
                address = "'" + sheet.title.replace("'", "''") + "'!" + cell.coordinate
                if cell.data_type == 'f':
                    formula_count += 1
                    if include_formulas:
                        formula = cell.value if isinstance(cell.value, str) else getattr(cell.value, 'text', str(cell.value))
                        formulas.append({'address': address, 'formula': formula, 'value': cached_value})
                    if cached_value is None:
                        uncached.append(address)
                if is_error:
                    errors.append({'address': address, 'error': cached_value})
        return {'kind': 'workbook', 'sheets': sheets, 'definedNames': names,
                'invalidDefinedNames': [item for item in names if '#REF!' in item['formula'].upper()],
                **({'formulas': formulas} if include_formulas else {}),
                'formulaCount': formula_count, 'dynamicArrays': dynamic_arrays, 'arrayRanges': array_ranges,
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
    separators = {word_tag + 'tab': '\t', word_tag + 'br': '\n', word_tag + 'cr': '\n',
                  word_tag + 'noBreakHyphen': '\u2011', word_tag + 'softHyphen': '\u00ad'}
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
    texts = [docx_paragraph_text(p, word_tag) for p in paragraphs]
    structure = {}
    if part == 'word/document.xml':
        from word_structure import describe
        structure = describe(archive, root, paragraphs, texts)
    return {'part': part, 'paragraphs': texts, **structure,
            'fieldInstructions': fields, 'tables': len(root.findall('.//w:tbl', ns)),
            'insertions': len(root.findall('.//w:ins', ns)), 'deletions': len(root.findall('.//w:del', ns))}


def presentation_shape_text(shape):
    if hasattr(shape, 'shapes'):
        return '\n\n'.join(text for child in shape.shapes if (text := presentation_shape_text(child)))
    if shape.has_table:
        return '\n'.join('\t'.join(cell.text for cell in row.cells) for row in shape.table.rows)
    return shape.text if shape.has_text_frame else ''


def explicit_font_sizes(shape):
    if not shape.has_text_frame:
        return []
    # Read only explicit run properties. Accessing run.font can create missing XML.
    return sorted({int(value) / 100 for value in shape.element.xpath('./p:txBody/a:p/a:r/a:rPr/@sz')})


def _inspect_slide(deck, number, slide):
    from presentation_groups import inspect_groups
    from presentation_styles import slide_theme, text_style, typography_issues

    theme = slide_theme(slide)

    def describe_shape(shape):
        return {'id': shape.shape_id, 'name': shape.name, 'text': presentation_shape_text(shape),
                'textFrame': shape.has_text_frame, 'rotation': shape.rotation,
                'explicitFontSizes': explicit_font_sizes(shape), **text_style(slide, shape, theme),
                'left': shape.left, 'top': shape.top, 'width': shape.width, 'height': shape.height,
                'outsideSlide': outside_slide(shape, deck), **({'group': True} if hasattr(shape, 'shapes') else {})}

    shapes = [describe_shape(shape) for shape in slide.shapes]
    members, issues = inspect_groups(slide, number, deck, {s['id']: s for s in shapes}, describe_shape, theme)
    return {'number': number, 'shapes': shapes, 'groupMembers': members, 'groupIssues': issues,
            'typographyIssues': typography_issues(number, shapes + members),
            'notes': slide.notes_slide.notes_text_frame.text if slide.has_notes_slide else ''}


def inspect(file, *, spill_probe=None, include_formulas=True, cell_values=None):
    package = package_inventory(file)
    if file.suffix.lower() in {'.xlsx', '.xlsm'}:
        result = inspect_workbook(file, spill_probe=spill_probe, include_formulas=include_formulas, cell_values=cell_values)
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
        result = {'kind': 'document', **{key: body[key] for key in (
                      'paragraphs', 'tables', 'insertions', 'deletions', 'tableIndex', 'outline', 'designIssues')},
                      **stories, 'fieldInstructions': [field for part in parts for field in part['fieldInstructions']],
                      'inspectedParts': [part['part'] for part in parts],
                      'commentsPart': 'word/comments.xml' in archive.namelist(),
                      'note': 'Top-level paragraphs and table/revision counts describe the main document. Header/footer parts are separate; fieldInstructions covers all inspected parts. These are XML contents, not proof of active headers, field evaluation or page layout.'}
    else:
        from pptx import Presentation
        deck = Presentation(file)
        slides = [_inspect_slide(deck, number, slide) for number, slide in enumerate(deck.slides, 1)]
        result = {'kind': 'presentation', 'status': 'structure_checked', 'slideCount': len(slides), 'slides': slides,
                  'width': deck.slide_width, 'height': deck.slide_height, 'unit': 'EMU',
                  'note': 'Object bounds do not establish text fit. Render and inspect the slides visually.'}
    if 'validation' in package:
        result['status'] = 'invalid' if package['validation']['status'] == 'invalid' else 'structure_checked'
    return {'file': str(file), 'sha256': sha256(file), 'package': package, **result}


def outside_slide(shape, deck):
    if None in (shape.left, shape.top, shape.width, shape.height, deck.slide_width, deck.slide_height):
        return None
    return (shape.left < 0 or shape.top < 0 or shape.left + shape.width > deck.slide_width
            or shape.top + shape.height > deck.slide_height)


def inspection_summary(report):
    """Explicit projection for model context. Full inspection remains independently available."""
    result = {key: report[key] for key in ('file', 'sha256', 'kind', 'status', 'package')}
    if report['kind'] == 'workbook':
        if 'calculation' in report:
            result['calculation'] = report['calculation']
        result.update(sheets=report['sheets'], formulaCount=report['formulaCount'],
                      invalidDefinedNameCount=len(report['invalidDefinedNames']),
                      errorCount=len(report['errors']), dynamicArrayCount=len(report['dynamicArrays']),
                      uncachedFormulaCount=len(report['uncachedFormulaCells']),
                      valueMetadataIssueCount=len(report['valueMetadataIssues']))
    elif report['kind'] == 'presentation':
        shapes = [shape for slide in report['slides'] for shape in slide['shapes']]
        result.update(slideCount=report['slideCount'], shapeCount=len(shapes),
                      groupMemberCount=sum(len(s.get('groupMembers', ())) for s in report['slides']),
                      groupIssueCount=sum(len(s.get('groupIssues', ())) for s in report['slides']),
                      typographyIssueCount=sum(len(s['typographyIssues']) for s in report['slides']),
                      outsideSlideCount=sum(shape['outsideSlide'] is True for shape in shapes),
                      unknownBoundsCount=sum(shape['outsideSlide'] is None for shape in shapes))
    else:
        result.update(paragraphCount=len(report['paragraphs']), tableCount=report['tables'],
                      headingCount=len(report['outline']), designIssueCount=len(report['designIssues']),
                      fieldCount=len(report['fieldInstructions']), headerCount=len(report['headers']),
                      footerCount=len(report['footers']), insertions=report['insertions'], deletions=report['deletions'])
    return result


def engine_convert(input_file, output_file, args, work):
    return render_document(input_file, output_file, args.command, work, args.timeout)


def _page_crop(page, region):
    if region is None:
        return (0, 0, 0, 0)
    if len(region) != 4 or not all(math.isfinite(value) for value in region):
        raise ValueError('A region requires finite x, y, width and height in PDF points.')
    x, y, width, height = region
    w, h = page.get_size()
    if min(x, y) < 0 or min(width, height) <= 0 or x + width > w or y + height > h:
        raise ValueError(f'Region {region!r} is outside the {w:g} × {h:g} point page.')
    return x, h - y - height, w - x - width, y


def rasterize(pdf, directory, dpi, pages=None, region=None):
    import pypdfium2 as pdfium
    if not math.isfinite(dpi) or dpi <= 0:
        raise ValueError('DPI must be positive and finite.')
    images = []
    with pdfium.PdfDocument(pdf) as document:
        for index in page_indices(pages, len(document)):
            with closing(document[index]) as page:
                crop = _page_crop(page, region)
                with closing(page.render(scale=dpi / 72, crop=crop)) as bitmap, bitmap.to_pil() as image:
                    output = directory / f'page-{index + 1:03d}.png'
                    image.save(output)
                    item = {'number': index + 1, 'image': str(output), 'width': image.width, 'height': image.height}
                if region is None:
                    with closing(page.get_textpage()) as textpage:
                        item['text'] = textpage.get_text_range()
                else:
                    item['regionPoints'] = list(region)
                images.append(item)
    if not images:
        raise RuntimeError('Rendered PDF has no pages.')
    return images


def render_manifest(result, work, images):
    result = {**result, 'pages': images, 'visualReview': 'pending', 'manifest': str(work / 'render.json')}
    Path(result['manifest']).write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf-8')
    return result


def convert(args, *, cell_values=None, converter=None):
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
        engine = (converter or engine_convert)(copied, output, args, work)
        if not output.is_file() or not output.stat().st_size:
            raise RuntimeError('Engine output is missing or empty.')
        if sha256(source) != source_hash:
            raise RuntimeError('The source changed during processing. Results were retained but not committed.')
        result = {'operation': args.command, 'source': str(source), 'sourceSha256': source_hash, 'engine': engine}
        if args.command == 'render':
            images = [] if args.pdf_only else rasterize(output, work, args.dpi, getattr(args, 'pages', None), getattr(args, 'region', None))
            result['pdf'] = str(output)
            if not args.pdf_only:
                result['dpi'] = args.dpi
            return render_manifest(result, work, images)
        else:
            preserved = work / ('preserved' + source.suffix)
            normalized = transfer_formula_caches(source, output, preserved)
            if normalized:
                result['normalizedPropertyParts'] = normalized
            output = preserved
            probe = work / 'converted' / (copied.stem + '.ods')
            audit = inspect(output, spill_probe=probe if engine['name'] == 'Collabora Office' and probe.is_file() else None,
                            include_formulas=not getattr(args, 'summary', False), cell_values=cell_values)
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
    session = commands.add_parser('session', help='Keep a private native document open for JSON-line inspection until close or EOF.')
    session.add_argument('file')
    reader = commands.add_parser('inspect')
    reader.add_argument('file')
    reader.add_argument('--summary', action='store_true', help='Print document counts and audit status without body text or formula lists.')
    reader.add_argument('--output', help='Write the full inspection as JSON and print its summary.')
    inputs = commands.add_parser('edit-inputs', help='Edit scalar workbook inputs while preserving formulas and OOXML metadata.')
    inputs.add_argument('file')
    inputs.add_argument('--changes', required=True, help='JSON array of {sheet, cell, value}; formula edits use precise OOXML editing.')
    inputs.add_argument('--output', required=True)
    for name in ['render', 'recalc']:
        operation = commands.add_parser(name)
        operation.add_argument('file')
        operation.add_argument('--summary', action='store_true', help='Return page paths without text, or a compact calculation audit.')
        operation.add_argument('--timeout', type=float, help='Optional process timeout in seconds. Omit to wait for conversion to finish.')
        if name == 'render':
            operation.add_argument('--output-dir', help='Preview parent; defaults to .tmp/document-previews in the current workspace. Each render creates its own unique child.')
            operation.add_argument('--dpi', type=int, default=144)
            operation.add_argument('--pdf-only', action='store_true', help='Host preview only; omit page images.')
            operation.add_argument('--pages', help='Rasterize only these one-based PDF pages, e.g. 1,3-5.')
            operation.add_argument('--region', nargs=4, type=float, metavar=('X', 'Y', 'WIDTH', 'HEIGHT'),
                                   help='Crop PNGs in PDF points from the top left. Crops omit the page text.')
        else:
            operation.add_argument('--output', required=True)
    args = parser.parse_args()
    try:
        if args.command == 'session':
            from hbs_artifact._session import serve
            return serve(args.file)
        if args.command == 'inspect':
            source = Path(args.file).resolve(strict=True)
            result = inspect(source, include_formulas=not args.summary or bool(args.output))
            if args.output:
                report = Path(args.output).resolve()
                if report == source:
                    raise ValueError('A JSON report cannot replace its source document.')
                report.parent.mkdir(parents=True, exist_ok=True)
                work = create_output_directory(report.parent, 'hbs-report-')
                candidate = work / 'inspection.json'
                candidate.write_text(json.dumps(result, ensure_ascii=False, default=str), encoding='utf-8')
                os.replace(candidate, report)
                work.rmdir()
                result = {**inspection_summary(result), 'report': str(report)}
            elif args.summary:
                result = inspection_summary(result)
        elif args.command == 'edit-inputs':
            result = edit_inputs(args.file, args.output, json.loads(Path(args.changes).read_text(encoding='utf-8-sig')))
        else:
            if args.command == 'render' and args.pdf_only and (args.pages is not None or args.region is not None):
                raise ValueError('Page and region selection apply to images and cannot be combined with --pdf-only.')
            result = convert(args)
            if args.summary and args.command == 'render':
                result['pages'] = [{k: v for k, v in page.items() if k != 'text'} for page in result['pages']]
            elif args.summary and args.command == 'recalc':
                result['audit'] = inspection_summary(result['audit'])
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
