# SPDX-License-Identifier: MPL-2.0
"""End-user library and CLI tests; render fixtures run without a system Office installation."""
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from zipfile import ZipFile

sys.dont_write_bytecode = True
RUNTIME = Path(__file__).resolve().parents[1] / 'runtime'
sys.path.insert(0, str(RUNTIME))
from docx import Document
from docx.oxml import parse_xml
from lxml import etree as ET
from openpyxl import load_workbook
from pptx import Presentation
from pptx.util import Inches, Pt
from reportlab.pdfgen import canvas

import hbs_artifact as art
import office


class ArtifactTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(self.root)

    def cli(self, *args, status=0):
        process = subprocess.run([sys.executable, '-B', '-X', 'utf8', str(RUNTIME / 'office.py'), *args],
                                 encoding='utf-8', capture_output=True)
        self.assertEqual(process.returncode, status, process.stderr + process.stdout)
        return json.loads(process.stdout)

    def assert_other_parts_preserved(self, source, output, changed):
        with ZipFile(source) as old, ZipFile(output) as new:
            self.assertEqual(old.namelist(), new.namelist())
            self.assertEqual(old.comment, new.comment)
            self.assertEqual({name for name in old.namelist() if old.read(name) != new.read(name)}, changed)

    def test_create_has_no_partial_writes_or_overwrite_after_a_concurrent_change(self):
        file = Path('out.docx')
        file.write_bytes(b'before')
        with self.assertRaisesRegex(RuntimeError, 'aborted'):
            with art.create(file) as doc:
                doc.add_paragraph('draft')
                raise RuntimeError('aborted')
        self.assertEqual(file.read_bytes(), b'before')
        with self.assertRaisesRegex(RuntimeError, 'Output changed'):
            with art.create(file) as doc:
                doc.add_paragraph('another draft')
                file.write_bytes(b'changed')
        self.assertEqual(file.read_bytes(), b'changed')
        with self.assertRaisesRegex(ValueError, 'macro-enabled'):
            with art.create('new.xlsm'):
                self.fail('macro creation was never requested')

    def test_docx_styled_split_runs_table_header_and_opaque_parts(self):
        with art.create('before.docx') as doc:
            p = doc.add_paragraph()
            p.add_run('before A').bold = True
            p.add_run('B').underline = True
            p.add_run('C after ABC.').italic = True
            doc.add_table(1, 1).cell(0, 0).text = 'ABC'
            doc.sections[0].header.paragraphs[0].text = 'ABC'
            doc.sections[0].footer.paragraphs[0].text = 'keep'
        with ZipFile('before.docx', 'a') as archive:
            archive.writestr('customXml/opaque.bin', b'\0vendor')
            archive.comment = b'preserve'
        before = Path('before.docx').read_bytes()
        doc = art.open('before.docx')
        self.assertEqual([hit['count'] for hit in doc.find('ABC')], [2, 1, 1])
        edited = doc.edit([
            dict(paragraph=1, old='ABC', new=' replacement ', all=True),
            dict(paragraph=2, old='ABC', new='表格'),
            dict(part='word/header1.xml', paragraph=1, old='ABC', new='标题')
        ], output='after.docx')
        paragraph = Document(edited.path).paragraphs[0]
        self.assertEqual(paragraph.text, 'before  replacement  after  replacement .')
        self.assertTrue(paragraph.runs[0].bold)
        self.assertTrue(paragraph.runs[-1].italic)
        self.assertEqual(edited.inspect()['paragraphs'][1], '表格')
        self.assertEqual(edited.inspect()['headers'][0]['paragraphs'], ['标题'])
        self.assertEqual(edited.inspect()['footers'][0]['paragraphs'], ['keep'])
        diff = doc.compare(edited, details=True)
        self.assertEqual(diff['counts'], {'paragraphs': 3, 'parts': 2})
        self.assertEqual(diff['changes']['paragraphs'][2]['part'], 'word/header1.xml')
        self.assertEqual(Path('before.docx').read_bytes(), before)
        self.assert_other_parts_preserved('before.docx', edited.path, {'word/document.xml', 'word/header1.xml'})

    def test_edits_exclude_fields_deletions_and_separators(self):
        with art.create('fields.docx') as doc:
            p = doc.add_paragraph('left\tright')
            ns = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
            p._p.append(parse_xml(f'<w:fldSimple {ns} w:instr="PAGE"><w:r><w:t>secret</w:t></w:r></w:fldSimple>'))
            p._p.append(parse_xml(f'<w:del {ns}><w:r><w:delText>secret</w:delText></w:r></w:del>'))
            p._p.append(parse_xml(f'<w:r {ns}><w:fldChar w:fldCharType="begin"/><w:instrText> DATE </w:instrText></w:r>'))
            p = doc.add_paragraph('secret')
            p._p.append(parse_xml(f'<w:r {ns}><w:fldChar w:fldCharType="end"/></w:r>'))
            p.add_run('last')
        f = art.open('fields.docx')
        self.assertEqual(f.find('leftright'), [])
        self.assertEqual(f.find('secret'), [])
        self.assertEqual(f.find('last')[0]['paragraph'], 2)
        with self.assertRaisesRegex(ValueError, 'Found 0'):
            f.edit([dict(old='last', new='edited'), dict(old='secret', new='X')], output='fields.docx')
        self.assertEqual(office.sha256(f.path), f.revision)

    def test_revision_check_ambiguity_and_no_overwrite(self):
        with art.create('repeated.docx') as doc:
            doc.add_paragraph('A A')
        original = art.open('repeated.docx')
        summary = original.summary()
        summary['package'].clear()
        self.assertTrue(original.summary()['package'])
        with self.assertRaisesRegex(ValueError, 'Found 2'):
            original.edit([dict(old='A', new='B')], output='repeated.docx')
        with self.assertRaisesRegex(ValueError, 'extension'):
            original.edit([dict(old='A', new='B')], output='out.pptx')
        original.edit([dict(old='A', new='B', all=True)], output=original.path)
        with self.assertRaisesRegex(RuntimeError, 'changed'):
            original.inspect()
        with self.assertRaisesRegex(RuntimeError, 'changed'):
            original.edit([dict(old='B', new='C')], output=original.path)
        self.assertEqual(art.open(original.path).inspect()['paragraphs'], ['B B'])

    def test_pptx_resolves_actual_slide_order_table_groups_and_bounds(self):
        with art.create('slides.pptx') as deck:
            first = deck.slides.add_slide(deck.slide_layouts[6])
            first.shapes.add_textbox(0, 0, Inches(2), Inches(1)).text = 'other'
            slide = deck.slides.add_slide(deck.slide_layouts[6])
            box = slide.shapes.add_textbox(0, 0, Inches(2), Inches(1))
            p = box.text_frame.paragraphs[0]
            p.add_run().text = 'Pro'
            run = p.add_run()
            run.text = 'ject'
            run.font.bold = True
            table = slide.shapes.add_table(1, 1, 0, Inches(1), Inches(2), Inches(1))
            table.table.cell(0, 0).text = 'Project'
            group = slide.shapes.add_group_shape()
            child = group.shapes.add_textbox(0, 0, Inches(2), Inches(1))
            child.text = 'Nested'
            slide.notes_slide.notes_text_frame.text = 'keep notes'
            ids = deck.slides._sldIdLst
            ids.insert(0, ids[1])
        presentation = art.open('slides.pptx')
        self.assertEqual([m['slide'] for m in presentation.find('Project')], [1, 1])
        changed = presentation.edit([
            dict(slide=1, shape=box.shape_id, old='Project', new='Launch'),
            dict(slide=1, shape=box.shape_id, fontSize=22.5),
            dict(slide=1, shape=box.shape_id, bounds={'left': -100, 'width': 1000000}),
            dict(slide=1, shape=table.shape_id, old='Project', new='表格'),
            dict(slide=1, shape=child.shape_id, old='Nested', new='Group')
        ], output='after.pptx')
        edited = Presentation(changed.path)
        self.assertTrue(edited.slides[0].shapes[0].text_frame.paragraphs[0].runs[1].font.bold)
        self.assertEqual(changed.slides([1])[0]['shapes'][0]['explicitFontSizes'], [22.5])
        with self.assertRaises(ValueError):
            changed.edit([dict(slide=1, shape=box.shape_id, fontSize=0)], output='bad.pptx')
        self.assertEqual(edited.slides[0].shapes[0].text, 'Launch')
        self.assertEqual(edited.slides[0].shapes[1].table.cell(0, 0).text, '表格')
        self.assertEqual(edited.slides[0].notes_slide.notes_text_frame.text, 'keep notes')
        self.assertEqual(changed.find('Group')[0]['shape'], child.shape_id)
        self.assertEqual(changed.summary()['outsideSlideCount'], 1)
        self.assertEqual(presentation.compare(changed)['counts'], {'shapes': 3, 'notes': 0, 'parts': 1})
        self.assert_other_parts_preserved('slides.pptx', changed.path, {'ppt/slides/slide2.xml'})
        self.assertEqual(self.cli('inspect', 'slides.pptx', '--summary')['slideCount'], 2)

    def test_title_hierarchy_without_rendering_and_changed_warnings_only(self):
        with art.create('source.pptx') as deck:
            for label in ('Overview', 'Original exception'):
                slide = deck.slides.add_slide(deck.slide_layouts[1])
                title, body = slide.placeholders[0], slide.placeholders[1]
                title.name = 'Custom name'
                title.text = label
                body.text = 'The main paragraph inherits its size from the paragraph style.'
                paragraph = body.text_frame.paragraphs[0]
                paragraph.font.size = Pt(18)
                accent = paragraph.add_run()
                accent.text = ' 2026'
                accent.font.size = Pt(48)
            title.text_frame.paragraphs[0].runs[0].font.size = Pt(12)

        with patch.object(office, 'engine_convert', side_effect=AssertionError('unexpected conversion')):
            source = art.open('source.pptx')
            first, second = source.slides()
            self.assertEqual(first['shapes'][0]['explicitFontSizes'], [])
            self.assertEqual(first['shapes'][0]['dominantFontPt'], 44)
            self.assertEqual(first['shapes'][1]['dominantFontPt'], 18)
            self.assertEqual(first['typographyIssues'], [])
            self.assertEqual(second['typographyIssues'][0]['titlePt'], 12)
            title_id, body_id = (s['id'] for s in first['shapes'])
            changed = source.edit([dict(slide=1, shape=title_id, fontSize=13.5)], output='small.pptx')
            warning = dict(type='title_smaller_than_body', slide=1, shape=title_id,
                           bodyShape=body_id, titlePt=13.5, bodyPt=18)
            self.assertEqual(changed.slides([1])[0]['typographyIssues'], [warning])
            self.assertEqual(source.compare(changed)['newTypographyIssues'], [warning])
            self.assertEqual(changed.compare(source)['newTypographyIssues'], [])
            self.assertEqual(self.cli('inspect', 'small.pptx', '--summary')['typographyIssueCount'], 2)
            revised = changed.edit([dict(slide=1, shape=title_id, fontSize=18)], output='same-size.pptx')
            self.assertEqual(revised.slides([1])[0]['typographyIssues'], [])
            self.assertEqual(revised.compare(changed)['newTypographyIssues'], [warning])

    def test_placeholder_typography_accounts_for_autofit_layout_and_non_body_text(self):
        from pptx.oxml import parse_xml as parse_pptx
        from pptx.oxml.ns import nsdecls
        with art.create('scaled.pptx') as deck:
            layout = deck.slide_layouts[1]
            defaults = layout.placeholders.get(0).element.xpath('./p:txBody/a:lstStyle')[0]
            defaults.append(parse_pptx(f'<a:lvl1pPr {nsdecls("a")}><a:defRPr sz="3600"/></a:lvl1pPr>'))
            slide = deck.slides.add_slide(layout)
            slide.shapes.title.text = 'Advantages'
            body = slide.placeholders[1]
            body.text = 'Body'
            body.text_frame.paragraphs[0].runs[0].font.size = Pt(72)
            body.element.xpath('./p:txBody/a:bodyPr')[0].append(
                parse_pptx(f'<a:normAutofit {nsdecls("a")} fontScale="25000"/>'))
            extra = slide.shapes.add_textbox(0, 0, Inches(1), Inches(1))
            extra.name, extra.text = 'Title 1', 'Label'
            extra.text_frame.paragraphs[0].runs[0].font.size = Pt(8)
            cover = deck.slides.add_slide(deck.slide_layouts[0])
            cover.shapes.title.text = 'Cover'
            cover.placeholders[1].text = 'Subtitle'
            cover.placeholders[1].text_frame.paragraphs[0].runs[0].font.size = Pt(90)
            mixed = deck.slides.add_slide(layout)
            mixed.shapes.title.text = 'Mixed'
            paragraph = mixed.placeholders[1].text_frame.paragraphs[0]
            for text, size in (('AB', 12), ('CD', 48)):
                run = paragraph.add_run()
                run.text, run.font.size = text, Pt(size)

        report, cover, mixed = art.open('scaled.pptx').slides()
        self.assertEqual([s.get('dominantFontPt') for s in report['shapes']], [36, 18, None])
        self.assertEqual(report['typographyIssues'], [])
        self.assertEqual(cover['typographyIssues'], [])
        self.assertIsNone(mixed['shapes'][1]['dominantFontPt'])
        self.assertEqual(mixed['typographyIssues'], [])

    def test_sparse_workbook_queries_and_compact_cli(self):
        with art.create('sparse.xlsx') as book:
            sheet = book.active
            sheet.title = "O'Brien"
            sheet['A1'] = 3
            sheet['XFD1048576'] = '=A1+2'
        book = art.open('sparse.xlsx')
        self.assertEqual(book.cells("O'Brien", 'A1:C3'), {'A1': 3})
        self.assertEqual(book.formulas("O'Brien", 'A1:C3'), [])
        self.assertEqual(book.formulas()[0]['address'], "'O''Brien'!XFD1048576")
        self.assertEqual(book.errors()['uncachedFormulaCells'], ["'O''Brien'!XFD1048576"])
        result = self.cli('inspect', 'sparse.xlsx', '--summary', status=2)
        self.assertNotIn('formulas', result)
        self.assertEqual(result['uncachedFormulaCount'], 1)
        self.assertEqual(result['status'], 'unverified')
        result = self.cli('inspect', 'sparse.xlsx', '--output', 'reports/detail.json', status=2)
        self.assertEqual(json.loads(Path(result['report']).read_text(encoding='utf-8'))['formulas'], book.formulas())
        self.cli('inspect', 'sparse.xlsx', '--output', 'sparse.xlsx', status=1)
        self.assertEqual(office.sha256(book.path), book.revision)

    def test_cell_edit_batch_preserves_styles_clears_caches_and_protects_formulas(self):
        import xlsxwriter
        with xlsxwriter.Workbook('source.xlsx') as book:
            sheet = book.add_worksheet('Budget')
            sheet.write('A1', 7)
            sheet.write_formula('B1', '=2*A1', book.add_format({'bold': True}), 14)
            sheet.merge_range('A2:B2', 'Merged')
            sheet.write_dynamic_array_formula('D1:D3', '=SEQUENCE(3)')
        with ZipFile('source.xlsx', 'a') as archive:
            archive.writestr('xl/vbaProject.bin', b'opaque-macro')
        book = art.open('source.xlsx')
        target = book.edit([dict(sheet='Budget', cell='A1', value=5),
                            dict(sheet='Budget', cell='B1', formula='=3*A1'),
                            dict(sheet='Budget', cell='C1', formula='=B1+1'),
                            dict(sheet='Budget', cell='A2', value='=A1')], output='out.xlsx')
        values = load_workbook(target.path)
        self.assertEqual(values.active['B1'].value, '=3*A1')
        self.assertTrue(values.active['B1'].font.bold)
        self.assertEqual(values.active['C1'].value, '=B1+1')
        self.assertEqual(values.active['A2'].data_type, 's')
        values.close()
        self.assertIsNone(target.cells('Budget')['B1'])
        self.assertEqual(book.cells('Budget')['B1'], 14)
        diff = book.compare(target, details=True)
        by_cell = {item['cell']: item for item in diff['changes']['cells']}
        self.assertEqual(by_cell['C1']['change'], 'added')
        self.assertEqual(by_cell['B1']['before'], {'formula': '=2*A1', 'value': 14})
        self.assertEqual(by_cell['B1']['after'], {'formula': '=3*A1', 'value': None})
        self.assertEqual(by_cell['B1']['category'], 'formulas')
        input_edit = book.edit([dict(sheet='Budget', cell='A1', value=6)], output='new-input.xlsx')
        edits = book.compare(input_edit, details='edits')
        self.assertEqual(edits['counts'], book.compare(input_edit, details=True)['counts'])
        self.assertEqual(edits['omittedCacheChanges'], 4)  # B1 and the entire dynamic array D1:D3
        self.assertEqual(edits['cellChanges'], {'inputs': 1, 'formulas': 0, 'caches': 4})
        self.assertEqual([item['cell'] for item in edits['changes']['cells']], ['A1'])
        self.assertNotIn('changes', book.compare(target))
        self.assert_other_parts_preserved(book.path, target.path, {'xl/worksheets/sheet1.xml', 'xl/workbook.xml'})
        for edit in [dict(cell='B1', value=12), dict(cell='D3', formula='=A1'), dict(cell='D1', value=1),
                     dict(cell='B2', value='wrong'), dict(cell='A1', formula='bad'), dict(cell='Z0', value=1)]:
            with self.subTest(edit=edit), self.assertRaises(ValueError):
                book.edit([{'sheet': 'Budget', **edit}], output='out.xlsx')
            self.assertEqual(office.sha256(target.path), target.revision)

    def test_dependency_index_tracks_ranges_quoted_names_cycles_and_gaps(self):
        with art.create('refs.xlsx') as book:
            sheet = book.active
            sheet.title = "O'Brien"
            sheet['A1'] = 4
            sheet['B1'] = '=$A$1+1'
            summary = book.create_sheet('Summary')
            summary['A1'] = "=SUM('O''Brien'!B:B)"
            summary['C1'] = '=A1+D1'
            summary['D1'] = '=C1+1'
            summary['E1'] = '=INDIRECT("C1")'
            summary['F1'] = '=SUM(MyTable[Sales])'
        book = art.open('refs.xlsx')
        dependents = book.trace("O'Brien", 'a1')
        self.assertEqual(dependents['references'], ["'O''Brien'!B1", "'Summary'!A1", "'Summary'!C1", "'Summary'!D1"])
        self.assertEqual(set(dependents['unresolved']), {"'Summary'!E1", "'Summary'!F1"})
        self.assertEqual(book.trace('Summary', 'A1', direction='precedents')['references'],
                         ["'O''Brien'!B:B", "'O''Brien'!A1"])
        self.assertEqual(book.trace("O'Brien", 'A1', recursive=False)['references'], ["'O''Brien'!B1"])


class LayoutAndCalculationTest(unittest.TestCase):
    def test_calc_geometry_accounts_for_pixel_rounding_and_hidden_filtered_spans(self):
        from hbs_artifact._grid import grid_tile
        dimension = dict(sizes='123:10 85:1048575 ', hidden='0:4 6 1048575 ', filtered='0:5 7 1048575 ')
        geometry = dict(columns=dimension, rows=dimension, part='1')
        area = dict(Sheet=1, StartColumn=8, StartRow=11, EndColumn=10, EndRow=13)
        self.assertEqual(grid_tile(geometry, area, 144), {
            'bounds': (600, 960, 360, 240), 'size': (36, 24), 'crop': (0, 0, 36, 24)})
        with self.assertRaisesRegex(ValueError, 'different'):
            grid_tile(geometry, dict(area, Sheet=2), 96)

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(self.root)
        with art.create('test.docx') as doc:
            doc.add_paragraph('Before')

    @staticmethod
    def pages(source, output, *_):
        pdf = canvas.Canvas(str(output), pagesize=(400, 300))
        for page in ['page one', Document(source).paragraphs[0].text, '']:
            if page:
                pdf.drawString(40, 240, page)
            pdf.showPage()
        pdf.save()
        return {'name': 'test'}

    def test_rasterize_selected_pages_reuse_and_refresh(self):
        doc = art.open('test.docx')
        with patch.object(office, 'engine_convert', side_effect=self.pages) as engine:
            initial = doc.render('2,1-2', dpi=72)
            self.assertEqual([p['number'] for p in initial['pages']], [2, 1])
            self.assertFalse(initial['reusedPdf'])
            self.assertEqual(initial['pageCount'], 3)
            self.assertEqual(initial['visualReview'], 'pending')
            p2 = initial['pages'][0]
            self.assertEqual((p2['width'], p2['height']), (400, 300))
            self.assertEqual(p2['text'], 'Before')
            self.assertFalse(Path(p2['image']).with_name('page-003.png').exists())
            p2['text'] = 'changed by caller'
            both = doc.render([1, 2], dpi=72)
            self.assertTrue(both['reusedPdf'])
            self.assertEqual(both['reusedPages'], [1, 2])
            self.assertEqual(both['pages'][1]['text'], 'Before')
            Path(p2['image']).write_bytes(b'corrupt')
            fixed = doc.render([2, 1], dpi=72)
            self.assertEqual(fixed['reusedPages'], [1])
            self.assertTrue(Path(fixed['pages'][0]['image']).read_bytes().startswith(b'\x89PNG'))
            self.assertEqual(engine.call_count, 1)
            Path(fixed['pdf']).write_bytes(b'changed pdf')
            self.assertFalse(doc.render([2])['reusedPdf'])
            self.assertFalse(doc.render([2], refresh=True)['reusedPdf'])
            self.assertEqual(engine.call_count, 3)
            Path('test.docx').write_bytes(b'other revision')
            with self.assertRaisesRegex(RuntimeError, 'changed'):
                doc.render([2])

    def test_cli_selection_keeps_full_result_in_manifest_and_rejects_conflicting_modes(self):
        command = ['office.py', 'render', 'test.docx', '--pages', '2', '--summary']
        with patch.object(office, 'engine_convert', side_effect=self.pages) as engine:
            with patch.object(sys, 'argv', command), patch('sys.stdout', new_callable=io.StringIO) as output:
                self.assertEqual(office.main(), 0)
                result = json.loads(output.getvalue())
                self.assertEqual([item['number'] for item in result['pages']], [2])
                self.assertNotIn('text', result['pages'][0])
                manifest = json.loads(Path(result['manifest']).read_text(encoding='utf-8'))
                self.assertEqual(manifest['pages'][0]['text'], 'Before')
            with patch.object(sys, 'argv', [*command, '--pdf-only']), patch('sys.stdout', new_callable=io.StringIO):
                self.assertEqual(office.main(), 1)
            self.assertEqual(engine.call_count, 1)

    def test_checkpoint_restores_in_an_independent_process_and_reuses_checked_pages(self):
        original = art.open('test.docx')
        update = original.edit([{'old': 'Before', 'new': 'Replacement'}], output='revised.docx')
        with patch.object(office, 'engine_convert', side_effect=self.pages), \
             patch('office_renderer.managed_renderer', return_value={'version': 'test'}):
            original.check_layout()
            original.render([1])
            original.compare_layout(update)
            summary = original.review_changes(update)
            self.assertEqual(summary['checks']['checkedPages'], [2])
            self.assertEqual(summary['checks']['reusedChecks'], [1, 3])
            self.assertEqual([page['number'] for page in summary['reviewPages']], [2])
            for instance in (original, update):
                instance._layout.result['engine']['version'] = 'test'
            token = original.checkpoint()
            other = update.checkpoint()
        code = """
from unittest.mock import patch
import sys
sys.path.insert(0, sys.argv[1])
import hbs_artifact as art
with patch('hbs_artifact._checkpoint.managed_renderer',return_value={'version': 'test'}), \
     patch('office.convert',side_effect=AssertionError('unexpected conversion')), \
     patch('office.inspect',side_effect=AssertionError('unexpected reparse')), \
     patch('office.rasterize',side_effect=AssertionError('unexpected image generation')), \
     patch('hbs_artifact._layout._pixels',side_effect=AssertionError('unexpected fingerprint')):
    before = art.resume('test.docx', sys.argv[2])
    after = art.resume('revised.docx', sys.argv[3])
    assert before.render([1])['reusedPages'] == [1]
    assert before.check_layout()['reusedChecks'] == [1, 2, 3]
    assert before.review_changes(after)['layout']['changed'] == [2]
"""
        child = subprocess.run([sys.executable, '-B', '-X', 'utf8', '-c', code, str(RUNTIME), token, other],
                               encoding='utf-8', capture_output=True)
        self.assertEqual(child.returncode, 0, child.stderr)
        path = self.root / '.tmp/document-previews' / token.split(':')[0]
        with patch('hbs_artifact._checkpoint.managed_renderer', return_value={'version': 'test'}):
            (path / 'layout/image-0.png').write_bytes(b'tampered')
            with self.assertRaisesRegex(ValueError, 'changed'):
                art.resume('test.docx', token)
            (path / 'snapshot.json').write_bytes(b'{}')
            with self.assertRaisesRegex(ValueError, 'changed'):
                art.resume('test.docx', token)

    def test_resume_preserves_cell_types_and_rejects_wrong_file_revision_or_token(self):
        from datetime import datetime
        with art.create('dates.xlsx') as book:
            book.active['B2'] = datetime(2026, 1, 3, 9, 40)
            book.active['B3'] = '=B2+1'
        source = art.open('dates.xlsx')
        token = source.checkpoint()
        with patch.object(office, 'inspect', side_effect=AssertionError('unnecessary reparse')):
            restored = art.resume('dates.xlsx', token)
            self.assertEqual(restored.cells('Sheet'), source.cells('Sheet'))
            self.assertEqual(restored.trace('Sheet', 'B2')['references'], ["'Sheet'!B3"])
        Path('other.xlsx').write_bytes(source.path.read_bytes())
        with self.assertRaisesRegex(ValueError, 'does not match'):
            art.resume('other.xlsx', token)
        with self.assertRaisesRegex(ValueError, 'token'):
            art.resume('dates.xlsx', '../' + token)
        source.edit([dict(sheet='Sheet', cell='B2', value=5)], output=source.path)
        with self.assertRaisesRegex(ValueError, 'does not match'):
            art.resume(source.path, token)

    def test_layout_diff_locate_crop_and_validation(self):
        before = art.open('test.docx')
        after = before.edit([dict(old='Before', new='After')], output='after.docx')
        with patch.object(office, 'engine_convert', side_effect=self.pages) as engine:
            self.assertEqual(before.compare_layout(after)['changed'], [2])
            with patch('hbs_artifact._layout._pixels', side_effect=AssertionError('cached drafts were rasterized again')):
                self.assertEqual(before.compare_layout(after)['changed'], [2])
            self.assertEqual(after.check_layout()['issues'], [{'page': 3, 'type': 'possibly_blank_page'}])
            self.assertEqual(after.locate('Before'), [])
            self.assertEqual(after.locate('After', pages=[1]), [])
            hit = after.locate('After')[0]
            self.assertEqual(hit['page'], 2)
            x, y, w, h = hit['regions'][0]
            self.assertLessEqual(abs(x - 40), 1)
            self.assertLessEqual(abs(y - 52), 2)
            self.assertGreater(min(w, h), 0)
            crop = after.render([2], region=(30, 40, 50, 30), dpi=144)['pages'][0]
            self.assertEqual((crop['width'], crop['height']), (100, 60))
            self.assertNotIn('text', crop)
            for pages in ([0], [4], [], '2-1', 'two'):
                with self.subTest(pages=pages), self.assertRaises(ValueError):
                    after.render(pages)
            for region in ((0, 0, 401, 10), (1, 1, float('inf'), 10), (0, 0, 1, 0), (1, -1, 1, 2)):
                with self.subTest(region=region), self.assertRaises(ValueError):
                    after.render([1], region=region)
            self.assertEqual(engine.call_count, 2)

    def test_bullets_graphics_and_missing_text(self):
        def render(_, output, *args):
            pdf = canvas.Canvas(str(output), pagesize=(400, 300))
            pdf.drawString(20, 240, '* Planning')
            pdf.drawString(20, 220, '* Delivery')
            pdf.showPage()
            pdf.rect(20, 50, 120, 180, fill=1)
            pdf.showPage()
            pdf.save()
            return {'name': 'test'}
        with art.create('deck.pptx') as deck:
            slide = deck.slides.add_slide(deck.slide_layouts[6])
            slide.shapes.add_textbox(0, 0, Inches(2), Inches(2)).text = 'Planning\nDelivery'
            slide = deck.slides.add_slide(deck.slide_layouts[6])
            slide.shapes.add_textbox(-200, 0, Inches(2), Inches(2)).text = 'Off page'
        with patch.object(office, 'engine_convert', side_effect=render):
            issues = art.open('deck.pptx').check_layout()['issues']
        self.assertEqual([issue['type'] for issue in issues], ['outside_slide', 'slide_text_not_found_in_pdf'])

    def test_visible_text_beyond_its_frame_and_crop_coordinates(self):
        def render(_, output, *args):
            pdf = canvas.Canvas(str(output), pagesize=(720, 540))
            pdf.drawString(75, 450, 'Words exceed bounds')
            pdf.showPage()
            pdf.save()
            return {'name': 'test'}
        with art.create('overflow.pptx') as deck:
            slide = deck.slides.add_slide(deck.slide_layouts[6])
            box = slide.shapes.add_textbox(Inches(1), Inches(1), Inches(1), Inches(1))
            box.text = 'Words exceed bounds'
        with patch.object(office, 'engine_convert', side_effect=render) as engine:
            deck = art.open('overflow.pptx')
            preview = deck.render_shape(1, box.shape_id, dpi=72)
            self.assertFalse(preview['reusedPdf'])
            self.assertEqual(preview['pages'][0]['regionPoints'], [72, 72, 72, 72])
            self.assertEqual(deck.render_shape(1, box.shape_id, dpi=72)['reusedPages'], [1])
            self.assertEqual(deck.check_layout()['issues'][0]['type'], 'possible_text_overflow')
            self.assertEqual(engine.call_count, 1)

    def test_layout_distinguishes_printed_overlap_from_merely_shared_frame_area(self):
        def render(_, output, *args):
            pdf = canvas.Canvas(str(output), pagesize=(720, 540))
            pdf.drawString(100, 450, 'North')
            pdf.drawString(120, 450, 'East')
            pdf.drawString(100, 380, 'West')
            pdf.showPage()
            pdf.save()
            return {'name': 'test'}
        with art.create('overlap.pptx') as deck:
            slide = deck.slides.add_slide(deck.slide_layouts[6])
            for text in ['North', 'East', 'West']:
                slide.shapes.add_textbox(0, 0, Inches(5), Inches(4)).text = text
        with patch.object(office, 'engine_convert', side_effect=render):
            issues = art.open('overlap.pptx').check_layout()['issues']
            overlaps = [i['shapes'] for i in issues if i['type'] == 'possible_text_overlap']
            self.assertEqual(overlaps, [[2, 3]])

    def test_print_area_uses_original_sheet_order_and_an_independent_cache(self):
        def render(source, output, *args):
            with ZipFile(source) as archive:
                root = ET.fromstring(archive.read('xl/workbook.xml'))
                ns = {'s': root.nsmap[None]}
                self.assertEqual(root.xpath('//s:sheet/@state', namespaces=ns), ['hidden', 'visible'])
                self.assertEqual(root.xpath('//s:workbookView/@activeTab', namespaces=ns), ['1'])
                area = root.xpath('//s:definedName[@localSheetId="1"]', namespaces=ns)
                self.assertEqual([(n.get('name'), n.text) for n in area],
                                 [('_xlnm.Print_Area', "'O''Brien'!$B$2:$C$3")])
            pdf = canvas.Canvas(str(output))
            pdf.drawString(20, 120, 'Inside')
            pdf.showPage()
            pdf.save()
            return {'name': 'test'}
        with art.create('area.xlsx') as book:
            book.active['C1'] = 99
            table = book.create_sheet("O'Brien")
            table['B2'] = '=Sheet!C1'
            table.print_area = 'A1:E7'
            table.print_title_rows = '1:1'
        book = art.open('area.xlsx')
        with patch.object(office, 'engine_convert', side_effect=render) as engine:
            first = book.render_range("O'Brien", 'b2:c3')
            second = book.render_range("O'Brien", '$B$2:$C$3')
            self.assertEqual(first['sourceSha256'], book.revision)
            self.assertEqual(first['source'], str(book.path))
            self.assertNotEqual(first['printCopySha256'], book.revision)
            self.assertEqual(first['range'], '$B$2:$C$3')
            self.assertEqual(second['reusedPages'], [1])
            self.assertEqual(engine.call_count, 1)
        self.assertEqual(office.sha256(book.path), book.revision)

    def test_recalculation_and_what_if_scenarios_publish_only_success(self):
        with art.create('base.xlsx') as builder:
            builder.active['A1'] = 10
            builder.active['A2'] = '=100/A1'

        def calculate(source, output, *_):
            import xlsxwriter
            book = load_workbook(source)
            value = book.active['A1'].value
            book.close()
            with xlsxwriter.Workbook(output) as workbook:
                sheet = workbook.add_worksheet('Sheet')
                sheet.write(0, 0, value)
                sheet.write_formula(1, 0, '=100/A1', None, 100 / value if value else '#DIV/0!')
            return {'name': 'test'}

        base = art.open('base.xlsx')
        target = Path('destination.xlsx')
        target.write_bytes(b'original target')

        def inputs(n):
            return [dict(sheet='Sheet', cell='A1', value=n)]

        with patch.object(office, 'engine_convert', side_effect=calculate):
            with self.assertRaises(art.CalculationError) as failure:
                base.edit(inputs(0), output=target, recalc=True)
            self.assertFalse(failure.exception.result['committed'])
            self.assertTrue(Path(failure.exception.result['output']).exists())
            self.assertEqual(target.read_bytes(), b'original target')
            result = base.simulate({'base': [], 'zero': inputs(0), 'good': inputs(5)}, [('Sheet', 'A2')])
            self.assertEqual(result['base']['values'], {"'Sheet'!A2": 10})
            self.assertEqual(result['zero']['status'], 'errors_found')
            self.assertEqual(result['good']['values'], {"'Sheet'!A2": 20})
            self.assertEqual(office.sha256(base.path), base.revision)
            changed = base.edit(inputs(25), output=target, recalc=True)
            self.assertEqual(changed.cells('Sheet', 'A2'), {'A2': 4})
            self.assertEqual(changed.summary()['file'], str(target.resolve()))
            self.assertEqual(changed.summary()['calculation']['engine']['name'], 'test')
            self.assertEqual(changed.errors()['status'], 'success')


if __name__ == '__main__':
    unittest.main()
