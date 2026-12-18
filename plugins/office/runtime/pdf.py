# SPDX-License-Identifier: MPL-2.0
"""Inspect, render and OCR PDF files using the current command permissions."""
import argparse
from contextlib import closing
import hashlib
import importlib.metadata
import io
import json
import math
import os
from pathlib import Path
import subprocess
import sys
import time
sys.path.insert(0, str(Path(__file__).resolve().parent))
from document_files import create_output_directory


def run_ocr(operation, request=None, timeout=None):
    if sys.platform in ('linux', 'darwin'):
        return tesseract_ocr(operation, request, timeout)
    if os.name != 'nt':
        raise RuntimeError('Windows.Media.Ocr requires Windows. No alternate engine was selected.')
    powershell = Path(os.environ['SystemRoot']) / 'System32/WindowsPowerShell/v1.0/powershell.exe'
    command = [str(powershell), '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
               str(Path(__file__).with_name('pdf_windows_ocr.ps1')), '-Operation', operation]
    if request:
        command += ['-RequestFile', str(request)]
    try:
        result = subprocess.run(command, capture_output=True, encoding='utf-8', timeout=timeout,
                                creationflags=subprocess.CREATE_NO_WINDOW)
    except subprocess.TimeoutExpired as error:
        raise RuntimeError('Windows OCR timed out. Retained outputs are incomplete; no automatic retry occurred.') from error
    if result.returncode:
        raise RuntimeError(result.stderr.strip() or result.stdout.strip() or 'Windows OCR failed')
    return json.loads(result.stdout)


def parse_tesseract_page(number, tsv):
    groups = {}
    for row in tsv.splitlines()[1:]:
        cells = row.split('\t', 11)
        if len(cells) != 12 or cells[0] != '5' or not cells[11]:
            continue
        key = tuple(cells[1:5])
        groups.setdefault(key, []).append({
            'text': cells[11], 'x': int(cells[6]), 'y': int(cells[7]),
            'width': int(cells[8]), 'height': int(cells[9]),
        })
    lines = [{'words': words, 'text': ' '.join(word['text'] for word in words)} for words in groups.values()]
    return {'number': number, 'textAngle': None, 'lines': lines, 'text': '\n'.join(line['text'] for line in lines)}


def tesseract_ocr(operation, request, timeout):
    if sys.platform == 'darwin':
        locations = ['/opt/homebrew/bin/tesseract', '/usr/local/bin/tesseract']
    else:
        locations = ['/usr/bin/tesseract']
    program = next((name for name in locations if os.access(name, os.X_OK)), None)
    if not program:
        raise RuntimeError('Tesseract OCR is unavailable. Install Tesseract and the required language data.')
    start = time.monotonic()

    def run(*args):
        remaining = None if timeout is None else timeout - (time.monotonic() - start)
        try:
            result = subprocess.run([program, *args], timeout=remaining, capture_output=True, encoding='utf-8')
        except subprocess.TimeoutExpired as error:
            raise RuntimeError('Tesseract OCR timed out. Retained outputs are incomplete.') from error
        if result.returncode:
            raise RuntimeError(result.stderr.strip() or f'Tesseract exited with {result.returncode}')
        return result.stdout

    languages = [name for name in run('--list-langs').splitlines()[1:] if name and name != 'osd']
    info = {'engine': 'Tesseract', 'version': run('--version').splitlines()[0]}
    if operation == 'doctor':
        return {**info, 'available': bool(languages), 'languages': languages, 'maxImageDimension': None}
    data = json.loads(request.read_text(encoding='utf-8'))
    language = data.get('language') or 'eng'
    if any(code not in languages for code in language.split('+')):
        raise RuntimeError(f'Tesseract language {language!r} is unavailable. Installed: {", ".join(languages)}')
    pages = [parse_tesseract_page(page['number'], run(page['image'], 'stdout', '-l', language, 'tsv'))
             for page in data['pages']]
    return {**info, 'language': language, 'pages': pages,
            'coordinateSpace': 'pixels in the corresponding rendered page image, origin top-left'}


def doctor():
    libraries = {}
    for name in ['pypdf', 'pypdfium2', 'reportlab', 'Pillow', 'fonttools', 'pycryptodome']:
        try:
            libraries[name] = importlib.metadata.version(name)
        except importlib.metadata.PackageNotFoundError:
            libraries[name] = None
    font = Path(sys.prefix) / 'fonts/NotoSansSC-Regular.ttf'
    try:
        ocr = run_ocr('doctor')
    except Exception as error:
        ocr = {'available': False, 'error': str(error)}
    return {'python': sys.executable, 'libraries': libraries, 'font': str(font) if font.is_file() else None,
            'ocr': ocr, 'note': 'PDF authoring and rendering do not require Office. OCR uses locally installed language packs.'}


def page_indices(selection, count):
    if not selection:
        return list(range(count))
    indices = []
    for part in selection.split(','):
        bounds = part.strip().split('-')
        if len(bounds) > 2 or not all(value.isdigit() for value in bounds):
            raise ValueError('Pages must be one-based numbers or ascending ranges, for example 1,3-5.')
        first, last = int(bounds[0]), int(bounds[-1])
        if first < 1 or last < first or last > count:
            raise ValueError(f'Page range {part!r} is outside this {count}-page PDF.')
        indices.extend(range(first - 1, last))
    return list(dict.fromkeys(indices))


def object_identity(obj):
    ref = getattr(obj, 'indirect_reference', None)
    return (ref.idnum, ref.generation) if ref is not None else id(obj)


def pdf_object(value):
    return value.get_object() if hasattr(value, 'get_object') else value


def field_value(value):
    if value is None:
        return None
    if isinstance(value, list):
        return [field_value(item) for item in value]
    return str(value)


def form_inventory(reader):
    form = reader.trailer['/Root'].get('/AcroForm')
    form = form.get_object() if form else {}
    canonical, warnings, visited = {}, [], set()

    def walk(ref, prefix=''):
        node = ref.get_object()
        identity = object_identity(node)
        if identity in visited:
            return
        visited.add(identity)
        name = '.'.join(filter(None, [prefix, str(node.get('/T', ''))]))
        if '/T' in node:
            if name in canonical:
                warnings.append(f'Duplicate canonical field name: {name}')
            canonical.setdefault(name, []).append(identity)
        for child in pdf_object(node.get('/Kids', [])):
            walk(child, name)

    for ref in pdf_object(form.get('/Fields', [])):
        walk(ref)
    fields = {name: {'type': str(field.get('/FT', '')), 'value': field_value(field.get('/V')),
                     'hasValue': '/V' in field} for name, field in (reader.get_fields() or {}).items()}
    widgets = []
    for index, page in enumerate(reader.pages):
        for ref in pdf_object(page.get('/Annots', [])):
            widget = ref.get_object()
            if widget.get('/Subtype') != '/Widget':
                continue
            node, names, lineage, value, kind = widget, [], set(), None, None
            while node is not None and object_identity(node) not in lineage:
                lineage.add(object_identity(node))
                if '/T' in node:
                    names.insert(0, str(node['/T']))
                if value is None and '/V' in node:
                    value = field_value(node['/V'])
                if kind is None:
                    kind = node.get('/FT')
                parent = node.get('/Parent')
                node = parent.get_object() if parent else None
            name = '.'.join(names)
            linked = bool(lineage.intersection(canonical.get(name, [])))
            appearance = pdf_object(pdf_object(widget.get('/AP', {})).get('/N'))
            state = widget.get('/AS')
            if appearance is not None and not hasattr(appearance, 'get_data'):
                appearance = appearance.get(state)
                appearance = pdf_object(appearance)
            has_appearance = bool(appearance is not None and hasattr(appearance, 'get_data') and appearance.get_data())
            widgets.append({'page': index + 1, 'name': name, 'type': str(kind or ''), 'value': value,
                            'canonical': linked, 'hasAppearance': has_appearance,
                            'appearanceState': str(state) if state else None})
            if not linked:
                warnings.append(f'Page {index + 1}: widget {name!r} is not linked to its canonical field.')
            elif name in fields and fields[name]['value'] != value:
                warnings.append(f'Page {index + 1}: widget {name!r} differs from its canonical value.')
            if value not in (None, '', '/Off') and not has_appearance:
                warnings.append(f'Page {index + 1}: populated widget {name!r} has no usable appearance.')
    return {'fields': fields, 'widgets': widgets, 'warnings': warnings, 'hasXfa': '/XFA' in form,
            'hasSignatureFields': any(field['type'] == '/Sig' for field in fields.values())}


def inspect_pdf(data, password, selection):
    from pypdf import PdfReader
    reader = PdfReader(io.BytesIO(data), password=password)
    selected = page_indices(selection, len(reader.pages))
    pages = []
    for index in selected:
        page = reader.pages[index]
        pages.append({'number': index + 1, 'width': float(page.cropbox.width), 'height': float(page.cropbox.height),
                      'rotation': page.rotation, 'text': page.extract_text() or ''})
    return {'pageCount': len(reader.pages), 'encrypted': reader.is_encrypted, 'pages': pages,
            'forms': form_inventory(reader),
            'note': 'Empty extracted text may indicate scanned pages; it does not prove a blank page. Text extraction does not verify reading order or layout.'}


def render_pdf(data, password, directory, selection, dpi, max_dimension=None):
    import pypdfium2 as pdfium
    if not math.isfinite(dpi) or dpi <= 0:
        raise ValueError('DPI must be positive and finite.')
    pages = []
    with pdfium.PdfDocument(data, password=password) as document:
        document.init_forms()
        for index in page_indices(selection, len(document)):
            with closing(document[index]) as page:
                scale = dpi / 72
                if max_dimension:
                    scale = min(scale, max_dimension / max(page.get_size()))
                with closing(page.render(scale=scale)) as bitmap:
                    with bitmap.to_pil() as image:
                        output = directory / f'page-{index + 1:03d}.png'
                        image.save(output)
                        pages.append({'number': index + 1, 'image': str(output), 'width': image.width,
                                      'height': image.height, 'effectiveDpi': scale * 72})
    if not pages:
        raise ValueError('PDF has no pages to render.')
    return pages


def write_output_file(target_path, content):
    destination = Path(target_path).resolve()
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_text(content, encoding='utf-8')
    return destination


def summarize_inspect_result(result):
    return {
        key: (
            [
                {
                    'number': page['number'],
                    'width': page['width'],
                    'height': page['height'],
                    'rotation': page['rotation'],
                    'charCount': len(page['text']),
                    'hasText': bool(page['text'].strip()),
                }
                for page in value
            ]
            if key == 'pages'
            else value
        )
        for key, value in result.items()
    }


def count_ocr_page_words(page):
    if not isinstance(page, dict):
        return 0
    words = page.get('words')
    if isinstance(words, list) and words:
        return len(words)
    lines = page.get('lines', [])
    if not isinstance(lines, list):
        return 0
    return sum(
        len(line.get('words', []))
        for line in lines
        if isinstance(line, dict) and isinstance(line.get('words'), list)
    )


def summarize_ocr_result(result):
    summary = {key: value for key, value in result.items() if key not in ('text', 'ocr')}
    if 'ocr' in result:
        ocr = result['ocr']
        summary['ocr'] = {
            key: (
                [
                    {
                        'number': page.get('number', index + 1),
                        'charCount': len(page.get('text', '')),
                        'wordCount': count_ocr_page_words(page),
                    }
                    for index, page in enumerate(value)
                ]
                if key == 'pages' and isinstance(value, list)
                else value
            )
            for key, value in ocr.items()
        }
    return summary


def process_pdf(args):
    source = Path(args.file).resolve(strict=True)
    data = source.read_bytes()
    password = Path(args.password_file).read_text(encoding='utf-8').rstrip('\r\n') if args.password_file else None
    facts = {'source': str(source), 'sourceSha256': hashlib.sha256(data).hexdigest()}
    if args.command == 'inspect':
        result = {**facts, **inspect_pdf(data, password, args.pages)}
        text_output = getattr(args, 'text_output', None)
        output_file = getattr(args, 'output', None)
        if text_output:
            text = '\n\n'.join(page['text'] for page in result['pages'])
            result['textFile'] = str(write_output_file(text_output, text))
        if output_file:
            result['outputFile'] = str(write_output_file(output_file, json.dumps(result, ensure_ascii=False, indent=2)))
        return summarize_inspect_result(result) if (output_file or text_output) else result
    root = Path(args.output_dir or Path.cwd() / '.tmp' / 'document-previews').resolve()
    root.mkdir(parents=True, exist_ok=True)
    work = create_output_directory(root, 'hbs-pdf-')
    try:
        capabilities = run_ocr('doctor') if args.command == 'ocr' else None
        if capabilities and not capabilities['available']:
            raise RuntimeError('No usable OCR language pack. See pdf.py doctor.')
        pages = render_pdf(data, password, work, args.pages, args.dpi,
                           capabilities['maxImageDimension'] if capabilities else None)
        result = {**facts, 'pages': pages, 'renderer': 'pypdfium2',
                  'rendererVersion': importlib.metadata.version('pypdfium2'), 'visualReview': 'pending'}
        if capabilities:
            request = work / 'ocr-request.json'
            request.write_text(json.dumps({'pages': pages, 'language': args.language}), encoding='utf-8')
            recognized = run_ocr('recognize', request, getattr(args, 'timeout', None))
            result['ocr'] = recognized
            result['text'] = '\n\f\n'.join(page['text'] for page in recognized['pages'])
            text_file = work / 'text.txt'
            text_file.write_text(result['text'], encoding='utf-8')
            result['textFile'] = str(text_file)
            if getattr(args, 'text_output', None):
                result['textOutputFile'] = str(write_output_file(args.text_output, result['text']))
            result['note'] = 'OCR text/word boxes are derived observations, not verified transcription or a searchable PDF. The source PDF is unchanged.'
        manifest = work / 'result.json'
        result['manifest'] = str(manifest)
        manifest.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf-8')
        if getattr(args, 'output', None):
            result['outputFile'] = str(write_output_file(args.output, json.dumps(result, ensure_ascii=False, indent=2)))
        if args.command == 'ocr' and (getattr(args, 'output', None) or getattr(args, 'text_output', None)):
            return summarize_ocr_result(result)
        return result
    except Exception as error:
        raise RuntimeError(f'{error}\nIncomplete work retained at: {work}') from error


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    commands.add_parser('doctor')
    for name in ['inspect', 'render', 'ocr']:
        command = commands.add_parser(name)
        command.add_argument('file')
        command.add_argument('--pages', help='One-based pages, for example 1,3-5; omitted means all pages.')
        command.add_argument('--password-file', help='UTF-8 file containing the password; it is never included in output.')
        if name in ('inspect', 'ocr'):
            command.add_argument('--output', help='Write full JSON inspection/OCR output to this UTF-8 file and emit a compact stdout summary.')
            command.add_argument('--text-output', help='Write extracted/recognized plain UTF-8 text to this file and emit a compact stdout summary.')
        if name != 'inspect':
            command.add_argument('--output-dir', help='Preview/OCR parent; defaults to .tmp/document-previews in the current workspace. Each operation creates its own unique child.')
            command.add_argument('--dpi', type=float, default=200 if name == 'ocr' else 144)
        if name == 'ocr':
            command.add_argument('--language', help='Installed language from doctor. Defaults to the Windows profile language or Tesseract eng.')
            command.add_argument('--timeout', type=float, default=None, help='Optional OCR process timeout in seconds; omitted runs without a local wall-clock timeout.')
    args = parser.parse_args()
    try:
        print(json.dumps(doctor() if args.command == 'doctor' else process_pdf(args), ensure_ascii=False))
        return 0
    except Exception as error:
        print(json.dumps({'status': 'failed', 'error': str(error)}, ensure_ascii=False))
        return 1


if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    sys.stderr.reconfigure(encoding='utf-8')
    raise SystemExit(main())
