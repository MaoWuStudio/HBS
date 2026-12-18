# SPDX-License-Identifier: MPL-2.0
import argparse
import importlib.util
import io
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'runtime'))
import pdf
from pypdf import PdfReader, PdfWriter
from pypdf.generic import ArrayObject, NameObject

fixture_spec = importlib.util.spec_from_file_location('pdf_fixture', Path(__file__).with_name('pdf-fixture.py'))
fixture = importlib.util.module_from_spec(fixture_spec)
fixture_spec.loader.exec_module(fixture)


class PdfHelpersTest(unittest.TestCase):
    def test_tesseract_words_preserve_page_order_unicode_and_pixel_geometry(self):
        page = pdf.parse_tesseract_page(3, '\n'.join([
            'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext',
            '5\t1\t1\t1\t1\t1\t12\t30\t32\t18\t96\tHello',
            '5\t1\t1\t1\t1\t2\t50\t30\t25\t18\t97\t你好',
            '5\t1\t1\t1\t2\t1\t12\t60\t18\t18\t93\tHBS',
        ]))
        self.assertEqual(page['number'], 3)
        self.assertEqual(page['text'], 'Hello 你好\nHBS')
        self.assertEqual(page['lines'][0]['words'][1], {'text': '你好', 'x': 50, 'y': 30, 'width': 25, 'height': 18})

    def setUp(self):
        parent = Path(__file__).resolve().parents[3] / '.tmp/test-artifacts'
        parent.mkdir(parents=True, exist_ok=True)
        self.root = Path(tempfile.mkdtemp(prefix='pdf-helper-', dir=parent))
        fixture.create(self.root, Path(sys.prefix) / 'fonts/NotoSansSC-Regular.ttf')

    def tearDown(self):
        shutil.rmtree(self.root)

    def test_default_render_uses_workspace_temporary_output_and_preserves_prior_runs(self):
        source = self.root / 'source 中文.pdf'
        args = argparse.Namespace(command='render', file=str(source), password_file=None, pages='1',
                                  output_dir=None, dpi=72)
        with patch.object(Path, 'cwd', return_value=self.root):
            first = pdf.process_pdf(args)
            second = pdf.process_pdf(args)
        first_work = Path(first['manifest']).parent
        second_work = Path(second['manifest']).parent
        self.assertEqual(first_work.parent, self.root / '.tmp' / 'document-previews')
        self.assertEqual(second_work.parent, first_work.parent)
        self.assertNotEqual(first_work, second_work)
        self.assertTrue(first_work.is_dir() and second_work.is_dir())

    def test_created_combined_selected_and_encrypted_documents_are_readable(self):
        source = pdf.inspect_pdf((self.root / 'source 中文.pdf').read_bytes(), None, None)
        self.assertIn('鸿宝书', source['pages'][0]['text'])
        self.assertEqual(pdf.inspect_pdf((self.root / 'merged.pdf').read_bytes(), None, None)['pageCount'], 3)
        self.assertIn('SECOND PAGE', pdf.inspect_pdf((self.root / 'selected-page.pdf').read_bytes(), None, None)['pages'][0]['text'])
        encrypted = (self.root / 'encrypted.pdf').read_bytes()
        with self.assertRaises(Exception):
            pdf.inspect_pdf(encrypted, None, None)
        self.assertEqual(pdf.inspect_pdf(encrypted, 'acceptance-secret', '2')['pages'][0]['number'], 2)

    def test_form_values_widgets_and_missing_canonical_tree_are_distinguished(self):
        content = (self.root / 'filled-form.pdf').read_bytes()
        forms = pdf.inspect_pdf(content, None, None)['forms']
        self.assertEqual(forms['fields']['name']['value'], 'HBS Verified')
        self.assertEqual(forms['fields']['approved']['value'], '/Yes')
        self.assertEqual(forms['warnings'], [])
        self.assertTrue(all(widget['canonical'] and widget['hasAppearance'] for widget in forms['widgets']))
        writer = PdfWriter()
        writer.clone_document_from_reader(PdfReader(io.BytesIO(content)))
        # PDF dictionaries and arrays may be indirect even when ReportLab emits them inline.
        for page in writer.pages:
            for ref in page['/Annots']:
                widget = ref.get_object()
                widget[NameObject('/AP')] = writer._add_object(widget['/AP'])
            page[NameObject('/Annots')] = writer._add_object(page['/Annots'])
        writer.root_object['/AcroForm'][NameObject('/Fields')] = writer._add_object(writer.root_object['/AcroForm']['/Fields'])
        indirect = io.BytesIO()
        writer.write(indirect)
        self.assertEqual(pdf.inspect_pdf(indirect.getvalue(), None, None)['forms']['warnings'], [])
        writer.root_object['/AcroForm'][NameObject('/Fields')] = ArrayObject()
        orphan = io.BytesIO()
        writer.write(orphan)
        self.assertTrue(pdf.inspect_pdf(orphan.getvalue(), None, None)['forms']['warnings'])

    def test_render_failure_and_ocr_failure_preserve_source_and_do_not_report_completion(self):
        source = self.root / 'scan.pdf'
        before = source.read_bytes()
        args = argparse.Namespace(command='ocr', file=str(source), password_file=None, pages=None,
                                  output_dir=str(self.root / 'ocr'), dpi=144, language='en-US', timeout=30)
        with patch.object(pdf, 'run_ocr', side_effect=[{'available': True, 'maxImageDimension': 10000}, RuntimeError('OCR unavailable')]):
            with self.assertRaisesRegex(RuntimeError, 'OCR unavailable'):
                pdf.process_pdf(args)
        self.assertEqual(source.read_bytes(), before)
        self.assertFalse(list((self.root / 'ocr').rglob('result.json')))
        args.command, args.pages = 'render', '99'
        with self.assertRaisesRegex(RuntimeError, 'outside'):
            pdf.process_pdf(args)

    def test_inspect_output_flags_write_complete_files_and_summarize_stdout(self):
        source = self.root / 'merged.pdf'
        json_out = self.root / 'inspect' / 'full.json'
        text_out = self.root / 'inspect' / 'full.txt'
        summary = pdf.process_pdf(argparse.Namespace(
            command='inspect',
            file=str(source),
            password_file=None,
            pages=None,
            output=str(json_out),
            text_output=str(text_out),
        ))
        self.assertEqual(summary['pageCount'], 3)
        self.assertTrue(all('text' not in page and 'charCount' in page for page in summary['pages']))
        self.assertIn('SECOND PAGE', text_out.read_text(encoding='utf-8'))
        self.assertIn('SECOND PAGE', json_out.read_text(encoding='utf-8'))

    def test_ocr_default_timeout_is_none_and_nested_line_words_are_counted(self):
        source = self.root / 'scan.pdf'
        text_out = self.root / 'ocr-summary' / 'ocr.txt'
        calls = []

        def fake_run_ocr(operation, request=None, timeout=pdf.run_ocr.__defaults__[1]):
            calls.append((operation, timeout))
            if operation == 'doctor':
                return {'available': True, 'maxImageDimension': 10000}
            return {
                'pages': [
                    {
                        'number': 1,
                        'text': 'Hello Windows OCR',
                        'lines': [
                            {'text': 'Hello Windows', 'words': [{'text': 'Hello'}, {'text': 'Windows'}]},
                            {'text': 'OCR', 'words': [{'text': 'OCR'}]},
                        ],
                    },
                    {
                        'number': 2,
                        'text': 'Top level words',
                        'words': [{'text': 'Top'}, {'text': 'level'}, {'text': 'words'}, {'text': '!'}],
                        'lines': [{'text': 'ignored fallback', 'words': [{'text': 'ignored'}]}],
                    },
                ],
            }

        self.assertIsNone(pdf.run_ocr.__defaults__[1])
        with patch.object(pdf, 'run_ocr', side_effect=fake_run_ocr):
            summary = pdf.process_pdf(argparse.Namespace(
                command='ocr',
                file=str(source),
                password_file=None,
                pages='1',
                output_dir=str(self.root / 'ocr-work'),
                dpi=72,
                language=None,
                timeout=None,
                output=None,
                text_output=str(text_out),
            ))
        self.assertEqual(calls, [('doctor', None), ('recognize', None)])
        self.assertEqual(summary['ocr']['pages'][0]['wordCount'], 3)
        self.assertEqual(summary['ocr']['pages'][1]['wordCount'], 4)
        self.assertIn('Hello Windows OCR', text_out.read_text(encoding='utf-8'))


if __name__ == '__main__':
    unittest.main()
