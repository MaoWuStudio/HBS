# SPDX-License-Identifier: MPL-2.0
"""Read retained attachments; ZIP names never become filesystem paths."""
import argparse
import json
import zipfile
import shutil
from pathlib import Path


PDF_GUIDANCE = ('Text extraction does not establish page appearance or reading order. '
                'textLayer.complete describes inspected page coverage; follow nextRead to finish text pagination. '
                'Pages without extractable text may be blank, scanned, or image-based. '
                'Use the PDF skill to render those pages and inspect them; use OCR when needed.')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--input', required=True)
    parser.add_argument('--format', required=True, choices=['pdf_text', 'zip_entries', 'zip_entry_text', 'zip_entry_bytes'])
    parser.add_argument('--offset', required=True, type=int)
    parser.add_argument('--length', required=True, type=int)
    parser.add_argument('--entry')
    parser.add_argument('--entry-output')
    parser.add_argument('--pdf-output-directory')
    parser.add_argument('--pdf-start-page', type=int, default=0)
    args = parser.parse_args()
    if args.offset < 0 or args.length < 1:
        raise ValueError('invalid projection window')
    if args.format == 'pdf_text':
        # Keep the process isolated from the working directory and PYTHONPATH,
        # while allowing the user's ordinary installed PDF library. Do not run
        # sitecustomize or .pth files from the user package directory.
        import site
        import sys
        sys.path.append(site.getusersitepackages())
        from pypdf import PdfReader
        reader = PdfReader(args.input)
        if args.pdf_output_directory:
            if args.pdf_start_page < 0 or args.pdf_start_page > len(reader.pages) or args.offset != 0:
                raise ValueError('invalid PDF cache page window')
            # The Host owns this fresh staging directory. Only complete pages are
            # described; the Host publishes the batch after successful completion.
            pages = []
            characters = 0
            for index in range(args.pdf_start_page, len(reader.pages)):
                extracted = reader.pages[index].extract_text() or ''
                value = extracted + '\n'
                with (Path(args.pdf_output_directory) / f'page-{index + 1}.txt').open('x', encoding='utf-8', newline='') as output:
                    output.write(value)
                pages.append({'number': index + 1, 'characters': len(value), 'withoutText': not extracted.strip()})
                characters += len(value)
                if characters > args.length:
                    break
            print(json.dumps({'pageCount': len(reader.pages), 'pages': pages, 'guidance': PDF_GUIDANCE}))
            return
        remaining = args.offset
        text = ''
        scanned_all = True
        pages_without_text = []
        scanned_pages = 0
        for page_number, page in enumerate(reader.pages, 1):
            extracted = page.extract_text() or ''
            scanned_pages = page_number
            if not extracted.strip():
                pages_without_text.append(page_number)
            value = extracted + '\n'
            if remaining >= len(value):
                remaining -= len(value)
                continue
            text += value[remaining:]
            remaining = 0
            if len(text) > args.length:
                scanned_all = False
                break
        print(json.dumps({'text': text[:args.length], 'offset': args.offset,
                          'nextOffset': None if scanned_all and len(text) <= args.length else args.offset + args.length,
                          'pageCount': len(reader.pages), 'textLayerOnly': True,
                          'textLayer': {'scannedPages': scanned_pages, 'complete': scanned_pages == len(reader.pages),
                                        'pagesWithoutText': pages_without_text},
                          'guidance': PDF_GUIDANCE}, ensure_ascii=False))
        return
    with zipfile.ZipFile(args.input) as archive:
        entries = archive.infolist()
        if args.format == 'zip_entries':
            selected = entries[args.offset:args.offset + args.length]
            print(json.dumps({'entries': [{'name': entry.filename, 'byteLength': entry.file_size,
                                          'compressedByteLength': entry.compress_size, 'directory': entry.is_dir(),
                                          'encrypted': bool(entry.flag_bits & 1)} for entry in selected],
                              'totalEntries': len(entries), 'offset': args.offset,
                              'nextOffset': args.offset + len(selected) if args.offset + len(selected) < len(entries) else None}, ensure_ascii=False))
            return
        if not args.entry:
            raise ValueError('ZIP entry reads require an exact entry name')
        matches = [entry for entry in entries if entry.filename == args.entry]
        if len(matches) != 1:
            raise ValueError('ZIP entry is missing or ambiguous')
        if args.format == 'zip_entry_text':
            if not args.entry_output:
                raise ValueError('ZIP text requires a Host-owned private output path')
            # The Host supplies a fixed name inside its disposable private directory.
            # Spool rather than retaining an unbounded decompressed entry in memory.
            with archive.open(matches[0]) as source, open(args.entry_output, 'xb') as target:
                shutil.copyfileobj(source, target)
            print(json.dumps({'entry': args.entry, 'byteLength': matches[0].file_size}))
            return
        # Binary pages use the same private output owner as text. Keep stdout
        # small and copy only the requested byte window, without Base64 inflation.
        if not args.entry_output:
            raise ValueError('ZIP bytes require a Host-owned private output path')
        remaining = min(args.length, max(0, matches[0].file_size - args.offset))
        with archive.open(matches[0]) as source, open(args.entry_output, 'xb') as target:
            source.seek(args.offset)
            while remaining:
                data = source.read(min(remaining, 64 * 1024))
                if not data:
                    raise ValueError('ZIP entry ended before its declared size')
                target.write(data)
                remaining -= len(data)
        print(json.dumps({'entry': args.entry, 'byteLength': matches[0].file_size,
                          'offset': args.offset, 'nextOffset': args.offset + args.length if args.offset + args.length < matches[0].file_size else None}))


if __name__ == '__main__':
    main()
