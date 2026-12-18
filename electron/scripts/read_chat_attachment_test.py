# SPDX-License-Identifier: MPL-2.0
import contextlib
import importlib.util
import io
import json
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import patch
import zipfile
import subprocess


SCRIPT = Path(__file__).with_name('read_chat_attachment.py')
SPEC = importlib.util.spec_from_file_location('attachment_reader', SCRIPT)
READER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(READER)
ARTIFACTS = SCRIPT.parents[2] / '.tmp' / 'test-artifacts'


def run_reader(*arguments, pages=None, extracted_pages=None):
    output = io.StringIO()
    fake_pdf = types.ModuleType('pypdf')
    def extract(index, value):
        if extracted_pages is not None:
            extracted_pages.append(index + 1)
        if isinstance(value, Exception):
            raise value
        return value
    fake_pdf.PdfReader = lambda _: types.SimpleNamespace(pages=[
        types.SimpleNamespace(extract_text=lambda index=index, value=value: extract(index, value)) for index, value in enumerate(pages or [])
    ])
    with patch.object(sys, 'argv', [str(SCRIPT), *arguments]), contextlib.redirect_stdout(output):
        with patch.dict(sys.modules, {'pypdf': fake_pdf}):
            READER.main()
    return json.loads(output.getvalue())


class AttachmentReaderTests(unittest.TestCase):
    def test_zip_option_like_entry_names_remain_literal_data(self):
        ARTIFACTS.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix='attachment-arguments-', dir=ARTIFACTS) as directory:
            root = Path(directory)
            archive = root / 'original.zip'
            names = ['-report.txt', '--entry-output=elsewhere', 'word/中文 report.xml']
            with zipfile.ZipFile(archive, 'w') as output:
                for name in names:
                    output.writestr(name, b'exact original')
            original = archive.read_bytes()
            for index, name in enumerate(names):
                with self.subTest(entry=name):
                    args = ['--input', str(archive), '--entry=' + name, '--offset', '0', '--length', '100']
                    binary_target = root / f'bytes-{index}.bin'
                    result = run_reader(*args, '--format', 'zip_entry_bytes', '--entry-output', str(binary_target))
                    self.assertEqual(result['entry'], name)
                    self.assertEqual(binary_target.read_bytes(), b'exact original')
                    target = root / f'entry-{index}.bin'
                    run_reader(*args, '--format', 'zip_entry_text', '--entry-output', str(target))
                    self.assertEqual(target.read_bytes(), b'exact original')
            self.assertEqual(archive.read_bytes(), original)

    def test_pdf_reports_empty_text_without_claiming_blank_pages(self):
        result = run_reader('--input', 'retained.pdf', '--format', 'pdf_text', '--offset', '0', '--length', '8000', pages=[None])
        self.assertEqual(result['text'], '\n')
        self.assertEqual(result['textLayer'], {'scannedPages': 1, 'complete': True, 'pagesWithoutText': [1]})
        self.assertTrue(result['textLayerOnly'])
        self.assertIn('render', result['guidance'])
        self.assertIn('OCR', result['guidance'])

    def test_pdf_pages_by_code_points_and_reports_the_inspected_scope(self):
        arguments = ['--input', 'retained.pdf', '--format', 'pdf_text', '--length', '2']
        first = run_reader(*arguments, '--offset', '0', pages=['ab😀', None])
        self.assertEqual(first['text'], 'ab')
        self.assertEqual(first['nextOffset'], 2)
        self.assertEqual(first['textLayer'], {'scannedPages': 1, 'complete': False, 'pagesWithoutText': []})
        second = run_reader(*arguments, '--offset', '2', pages=['ab😀', None])
        self.assertEqual(second['text'], '😀\n')
        self.assertEqual(second['textLayer']['pagesWithoutText'], [2])
        last_page = run_reader(*arguments, '--offset', '0', pages=['long page'])
        self.assertEqual(last_page['nextOffset'], 2)
        self.assertTrue(last_page['textLayer']['complete'])

    def test_zip_spools_only_to_the_host_path_and_binary_pages_are_exact(self):
        ARTIFACTS.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix='attachment-reader-', dir=ARTIFACTS) as directory:
            root = Path(directory)
            archive = root / 'original.zip'
            original = '<w:t>中文😀</w:t>'.encode('utf-8')
            entry = '../never-extract-this.xml'
            with zipfile.ZipFile(archive, 'w') as output:
                output.writestr(entry, original)
            args = ['--input', str(archive), '--entry', entry, '--offset', '0', '--length', '7']
            metadata = run_reader(*args, '--format', 'zip_entry_text', '--entry-output', str(root / 'entry.bin'))
            self.assertEqual((root / 'entry.bin').read_bytes(), original)
            self.assertEqual(metadata['byteLength'], len(original))
            self.assertEqual(sorted(item.name for item in root.iterdir()), ['entry.bin', 'original.zip'])
            binary_target = root / 'bytes.bin'
            binary = run_reader(*args, '--format', 'zip_entry_bytes', '--entry-output', str(binary_target))
            self.assertEqual(binary_target.read_bytes(), original[:7])
            self.assertEqual(binary['nextOffset'], 7)

    def test_pdf_batch_resumes_physical_pages_and_stops_after_window_lookahead(self):
        ARTIFACTS.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix='attachment-pdf-batch-', dir=ARTIFACTS) as directory:
            root = Path(directory)
            extracted = []
            result = run_reader('--input', 'retained.pdf', '--format', 'pdf_text', '--offset', '0', '--length', '4',
                                '--pdf-output-directory', str(root), '--pdf-start-page', '1',
                                pages=[RuntimeError('previous page must not be extracted again'), 'a😀b', None, RuntimeError('later page must remain lazy')],
                                extracted_pages=extracted)
            self.assertEqual(extracted, [2, 3])
            self.assertEqual(result['pageCount'], 4)
            self.assertEqual(result['pages'], [
                {'number': 2, 'characters': 4, 'withoutText': False},
                {'number': 3, 'characters': 1, 'withoutText': True},
            ])
            self.assertEqual((root / 'page-2.txt').read_bytes(), 'a😀b\n'.encode('utf-8'))
            self.assertEqual((root / 'page-3.txt').read_bytes(), b'\n')
            self.assertEqual(sorted(item.name for item in root.iterdir()), ['page-2.txt', 'page-3.txt'])

    def test_real_pdf_helper_batches_match_original_text_projection(self):
        from pypdf import PdfWriter
        from pypdf.generic import DictionaryObject, NameObject, DecodedStreamObject
        ARTIFACTS.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix='attachment-real-pdf-', dir=ARTIFACTS) as directory:
            root = Path(directory)
            source = root / 'original.pdf'
            writer = PdfWriter()
            for value in ['PAGE ONE', '', 'PAGE THREE']:
                page = writer.add_blank_page(width=612, height=792)
                font = DictionaryObject({NameObject('/Type'): NameObject('/Font'), NameObject('/Subtype'): NameObject('/Type1'), NameObject('/BaseFont'): NameObject('/Helvetica')})
                page[NameObject('/Resources')] = DictionaryObject({NameObject('/Font'): DictionaryObject({NameObject('/F1'): writer._add_object(font)})})
                contents = DecodedStreamObject()
                contents.set_data(('BT /F1 12 Tf 50 750 Td (' + value + ') Tj ET').encode('ascii'))
                page[NameObject('/Contents')] = writer._add_object(contents)
            writer.write(source)
            before = source.read_bytes()
            base = [sys.executable, '-I', '-X', 'utf8', str(SCRIPT), '--input', str(source), '--format', 'pdf_text', '--offset', '0']
            full = json.loads(subprocess.check_output([*base, '--length', '1000'], encoding='utf-8'))
            first = root / 'first'; first.mkdir()
            second = root / 'second'; second.mkdir()
            one = json.loads(subprocess.check_output([*base, '--length', '2', '--pdf-output-directory', str(first)], encoding='utf-8'))
            rest = json.loads(subprocess.check_output([*base, '--length', '1000', '--pdf-start-page', '1', '--pdf-output-directory', str(second)], encoding='utf-8'))
            self.assertEqual([page['number'] for page in one['pages']], [1])
            self.assertEqual([page['number'] for page in rest['pages']], [2, 3])
            self.assertTrue(rest['pages'][0]['withoutText'])
            combined = (first / 'page-1.txt').read_text(encoding='utf-8') + ''.join((second / f'page-{index}.txt').read_text(encoding='utf-8') for index in [2, 3])
            self.assertEqual(combined, full['text'])
            self.assertEqual(source.read_bytes(), before)


if __name__ == '__main__':
    unittest.main()
