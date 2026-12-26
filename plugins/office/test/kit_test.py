# SPDX-License-Identifier: MPL-2.0
"""Opt-in native integration tests. Use the packaged Python with the system or managed engine."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from zipfile import ZipFile

sys.dont_write_bytecode = True
SCRIPTS = Path(__file__).resolve().parents[3] / 'build/plugins/office/skills/word/scripts'
if __name__ == '__main__' and len(sys.argv) > 1 and sys.argv[1] == '--scripts':
    SCRIPTS = Path(sys.argv[2]).resolve(strict=True)
    del sys.argv[1:3]
sys.path.insert(0, str(SCRIPTS))


@unittest.skipUnless(sys.platform in ('win32', 'linux'), 'Native sessions require Windows x64 or Linux.')
class NativeKitTest(unittest.TestCase):
    def setUp(self):
        from PIL import Image
        import hbs_artifact as art
        self.art = art
        self.image = Image
        folder = tempfile.TemporaryDirectory(prefix='文档会话 ')
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(self.root)

    def assert_image(self, item):
        self.assertEqual(item['operation'], 'paintTile')
        self.assertEqual(item['visualReview'], 'pending')
        self.assertEqual(len(item['pages']), 1)
        page = item['pages'][0]
        with self.image.open(page['image']) as image:
            self.assertEqual(image.size, (page['width'], page['height']))
            self.assertTrue(any(start < end for start, end in image.getextrema()))

    def test_three_documents_share_one_child_without_pdf_export_or_leaking_edits(self):
        from pptx.util import Inches
        with self.art.create('文稿.docx') as doc:
            doc.add_heading('Annual results', 1)
            doc.add_paragraph('Assets and liabilities')
            doc.add_page_break()
            doc.add_heading('Closing remarks', 1)
            doc.add_table(1, 1).cell(0, 0).text = 'Approved'
        with self.art.create('Deck.pptx') as deck:
            for title in ('Overview', 'Five year plan'):
                page = deck.slides.add_slide(deck.slide_layouts[6])
                page.shapes.add_textbox(Inches(1), Inches(1), Inches(5), Inches(1)).text = title
        with self.art.create('表格.xlsx') as book:
            book.active['A1'] = 'Revenue'
            book.active['B1'] = 75
        sources = [self.art.open(f) for f in ('文稿.docx', 'Deck.pptx', '表格.xlsx')]
        before = {s.path: s.path.read_bytes() for s in sources}
        with sources[0].native() as live:
            pid = live.pid
            process = live._process
            profile = live._profile
            self.assertEqual(live.locate('Closing remarks')[0]['start'], 2)
            self.assertEqual(live.writer_layout()['tables'][0]['pages'], [2])
            self.assert_image(live.render([2], region=(0, 0, 400, 250), dpi=96))
            live.load(sources[1])
            self.assertEqual(live.pid, pid)
            self.assertEqual(live.slide(2)['shapes'][0]['text'], 'Five year plan')
            self.assert_image(live.render_shape(2, 1))
            live.load(sources[2])
            self.assertEqual(live.pid, pid)
            self.assert_image(live.render_range('Sheet', 'A1:B1'))
            self.assertFalse(list(self.root.rglob('*.pdf')))
        self.assertEqual(process.poll(), 0)
        self.assertFalse(profile.exists())
        with self.assertRaisesRegex(RuntimeError, 'with block'):
            live.info()
        self.assertEqual(before, {s.path: s.path.read_bytes() for s in sources})

    def test_compiled_cross_sheet_tokens_scenarios_and_audited_results(self):
        from openpyxl.workbook.defined_name import DefinedName
        with self.art.create('跨表.xlsx') as book:
            sheet = book.active
            sheet.title = "Quarter's data"
            sheet['F2'], sheet['G2'] = 15, 6
            second = book.create_sheet('Summary')
            second['B1'] = "=SUM('Quarter''s data'!F2:G2)"
            final = book.create_sheet('Main table')
            final['C7'] = '=Summary!$B$1'
            final['C8'] = "=100/'Quarter''s data'!$F$2"
            book.defined_names.add(DefinedName('Amounts', attr_text="'Quarter''s data'!$F$2:$G$2"))
            final['D4'] = '=SUM(Amounts)'
        original = self.art.open('跨表.xlsx')
        with original.native() as live:
            single = live.trace('Main table', 'C7', direction='precedents', recursive=False)
            self.assertEqual(single['references'], ["'Summary'!B1"])
            self.assertEqual(single['scope'], 'calc_native_tokens')
            all_cells = live.trace('Main table', 'C7', direction='precedents')
            self.assertEqual(all_cells['references'], ["'Summary'!B1", "'Quarter''s data'!F2:G2"])
            downstream = live.trace("Quarter's data", 'F2')
            self.assertEqual(set(downstream['references']), {"'Main table'!C7", "'Main table'!C8", "'Main table'!D4", "'Summary'!B1"})
            self.assertEqual(live.trace('Main table', 'D4', direction='precedents')['references'], ["'Quarter''s data'!F2:G2"])
            evidence = live.trace('Main table', 'C7', direction='precedents', details=True)
            self.assertEqual(evidence['valueSource'], 'engine')
            self.assertEqual(evidence['steps']["'Summary'!B1"], ["'Quarter''s data'!F2:G2"])
            self.assertEqual(evidence['cells']["'Quarter''s data'!F2"]['value'], 15)
            self.assertEqual(evidence['cells']["'Main table'!C7"]['value'], 21)
            results = live.simulate({
                'base': [], 'more': [dict(sheet="Quarter's data", cell='F2', value=20)],
                'zero': [dict(sheet="Quarter's data", cell='F2', value=0)],
                'bad': [dict(sheet='Summary', cell='B1', value=0)], 'restored': [],
            }, [('Main table', 'C7'), ('Main table', 'C8')])
            self.assertEqual(results['base'], results['restored'])
            self.assertEqual(results['more']['cells']["'Main table'!C7"]['value'], 26)
            self.assertEqual(results['zero']['status'], 'errors_found')
            self.assertEqual(results['bad']['status'], 'failed')
            updated = live.recalculate(output='verified.xlsx')
            self.assertEqual(updated.cells('Main table', 'C7')['C7'], 21)
            self.assertEqual(updated.inspect()['status'], 'success')
            self.assertEqual(updated.formulas('Main table', 'C7')[0]['formula'], '=Summary!$B$1')
            self.assertEqual(original.cells("Quarter's data", 'F2')['F2'], 15)

    def test_trial_images_use_file_ids_and_restore_the_loaded_document(self):
        with self.art.create('标题.pptx') as deck:
            deck.slides.add_slide(deck.slide_layouts[6])
            slide = deck.slides.add_slide(deck.slide_layouts[1])
            title = slide.shapes.title
            title.text = 'Original'
            slide.placeholders[1].text = 'Unchanged'
        pres = self.art.open('标题.pptx')
        with pres.native() as live:
            original = live.slide(2)
            pid = live.pid
            sample = live.title_trials(2, title.shape_id, 'Trial title', [18, 24])
            self.assertEqual(sample['visualReview'], 'pending')
            self.assertTrue(sample['trials'][0]['template'])
            for trial in sample['trials']:
                self.assertTrue(trial['inkBands'])
                self.assertGreater(trial['inkHeightEm'], 0)
                self.assertTrue(Path(trial['image']).is_file())
            self.assertEqual(live.slide(2), original)
            with self.assertRaises(ValueError):
                live.title_trials(2, title.shape_id, 'Invalid size', [-1])
            self.assertEqual(live.pid, pid)
            self.assertEqual(live.slide(2), original)
            self.assertEqual(live.source.revision, pres.revision)
            self.assertFalse(list(self.root.rglob('*.pdf')))
            self.assertEqual(list(self.root.rglob('*.pptx')), [pres.path])

    def test_writer_updates_a_real_toc_and_preserves_existing_word_references(self):
        from docx.oxml import OxmlElement
        from docx.oxml.ns import qn

        def element(tag, **attrs):
            node = OxmlElement('w:' + tag)
            for key, value in attrs.items():
                node.set(qn('w:' + key), value)
            return node

        def marker(parent, value):
            run = element('r')
            run.append(element('fldChar', fldCharType=value))
            parent.append(run)

        def code(parent, text):
            marker(parent, 'begin')
            run = element('r')
            command = element('instrText')
            command.text = text
            run.append(command)
            parent.append(run)
            marker(parent, 'separate')

        def label(parent, text):
            run = element('r')
            value = element('t')
            value.text = text
            run.append(value)
            parent.append(run)

        with self.art.create('目录.docx') as doc:
            doc.sections[0]._sectPr.append(element('pgNumType', start='21'))
            first = doc.add_paragraph()._p
            code(first, ' TOC \\o "1-3" \\h \\z \\u ')
            link = element('hyperlink', anchor='_Toc400458847')
            first.append(link)
            label(link, 'Old chapter')
            tab = element('r')
            tab.append(element('tab'))
            link.append(tab)
            code(link, ' PAGEREF _Toc400458847 \\h ')
            label(link, '99')
            marker(link, 'end')
            marker(first, 'end')
            doc.add_page_break()
            p = doc.add_heading('', 1)
            p._p.append(element('bookmarkStart', id='1', name='_Toc400458847'))
            p.add_run('Chapter revised')
            p._p.append(element('bookmarkEnd', id='1'))
            doc.add_paragraph('Detail')
        original = self.art.open('目录.docx')
        with original.native() as live:
            self.assertEqual(live.locate('Chapter revised')[-1]['start'], 2)
            change = live.refresh_references(output='preserved.docx')
            self.assertEqual(change['skipped'], [])
            self.assertEqual({c['field'] for c in change['changes']}, {'TOC', 'PAGEREF'})
            self.assertEqual(self.art.open('preserved.docx').paragraphs([1])[0]['text'], 'Chapter revised\t22')
            with ZipFile('目录.docx') as before, ZipFile('preserved.docx') as after:
                self.assertEqual([p for p in before.namelist() if before.read(p) != after.read(p)], ['word/document.xml'])
            exported = live.refresh_fields(output='rebuilt.docx')
            self.assertIn('Chapter revised', live.fields()['indexes'][0]['text'])
            self.assertIn('Chapter revised', exported.paragraphs()[0]['text'])
            self.assertIn('Old chapter', original.paragraphs()[0]['text'])

    def test_revision_changes_and_failed_audits_do_not_overwrite(self):
        with self.art.create('error.xlsx') as book:
            book.active['D4'] = '=1/0'
        output = Path('existing.xlsx')
        output.write_bytes(b'original')
        original = self.art.open('error.xlsx')
        with original.native() as live:
            with self.assertRaises(self.art.CalculationError):
                live.recalculate(output=output)
            self.assertEqual(output.read_bytes(), b'original')
            shutil.copyfile(output, original.path)
            with self.assertRaisesRegex(RuntimeError, 'changed'):
                live.values([('Sheet', 'D4')])

    def test_signed_columns_render_on_opposite_sides_without_altering_the_workbook(self):
        from openpyxl.chart import BarChart, Reference
        with self.art.create('signed.xlsx') as book:
            sheet = book.active
            sheet.append(['Gain', 7])
            sheet.append(['Loss', -7])
            chart = BarChart()
            chart.type = 'col'
            chart.grouping = 'clustered'
            chart.add_data(Reference(sheet, min_col=2, min_row=1, max_row=2))
            chart.set_categories(Reference(sheet, min_col=1, min_row=1, max_row=2))
            chart.series[0].graphicalProperties.solidFill = 'CC1199'
            chart.legend = None
            chart.x_axis.tickLblPos = 'low'
            chart.width, chart.height = 10, 6
            sheet.add_chart(chart, 'A4')
        doc = self.art.open('signed.xlsx')

        def assert_direction(path):
            with self.image.open(path) as page:
                pixels = page.convert('RGB')
                # Two equally sized columns on opposite sides of zero.
                # If both heights become absolute, their top/bottom rows coincide.
                points = [(x, y) for (n, (r, g, b)) in enumerate(pixels.get_flattened_data())
                          if r > 165 and g < 70 and b > 100 for y, x in [divmod(n, pixels.width)]]
                self.assertTrue(points)
                mid = (min(x for x, _ in points) + max(x for x, _ in points)) / 2
                self.assertLessEqual(max(y for x, y in points if x < mid),
                                     min(y for x, y in points if x > mid) + 1)

        before = doc.path.read_bytes()
        with doc.native() as live:
            result = live.render_range('Sheet', 'A3:J18', dpi=96)
            assert_direction(result['pages'][0]['image'])
            self.assertEqual(live.values([('Sheet', 'B2')])["'Sheet'!B2"]['value'], -7)
            recalculated = live.recalculate(output='calculated.xlsx')
        assert_direction(doc.render([1], dpi=96)['pages'][0]['image'])
        self.assertEqual(doc.path.read_bytes(), before)
        with ZipFile(doc.path) as original, ZipFile(recalculated.path) as copy:
            self.assertEqual(original.read('xl/charts/chart1.xml'), copy.read('xl/charts/chart1.xml'))

    def test_command_session_is_bound_to_one_source_until_explicit_reload(self):
        with self.art.create('units.xlsx') as book:
            book.active['B2'] = 10
        source = self.art.open('units.xlsx')
        with subprocess.Popen([sys.executable, '-B', '-X', 'utf8', '-u', SCRIPTS / 'office.py', 'session', source.path],
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE, encoding='utf-8') as cli:
            def send(request):
                print(json.dumps(request), flush=True, file=cli.stdin)
                return json.loads(cli.stdout.readline())

            ready = json.loads(cli.stdout.readline())
            self.assertTrue(ready['ok'])
            self.assertIn('region', ready['result']['operations']['render_range'])
            self.assertNotIn('title_trials', ready['result']['operations'])
            query = dict(op='values', outputs=[['Sheet', 'B2']])
            result = send(query)
            self.assertEqual(ready['pid'], result['pid'])
            self.assertEqual(result['result']["'Sheet'!B2"]['value'], 10)
            # The line protocol exposes neither file creation nor code evaluation.
            self.assertFalse(send(dict(op='load', file='another.xlsx'))['ok'])
            self.assertFalse(send(dict(op='edit', output='changed.xlsx'))['ok'])
            self.assertFalse(Path('changed.xlsx').exists())
            source.edit([dict(sheet='Sheet', cell='B2', value=45)], output=source.path)
            self.assertFalse(send(query)['ok'])
            self.assertNotEqual(send(dict(op='reload'))['revision'], ready['revision'])
            self.assertEqual(send(query)['result']["'Sheet'!B2"]['value'], 45)
            image = send(dict(op='render_range', sheet='Sheet', region='B2'))
            self.assertEqual(image['pid'], ready['pid'])
            self.assert_image(image['result'])
            self.assertEqual(send(dict(op='close'))['result']['status'], 'closing')
            self.assertEqual(cli.wait(), 0)

    def test_distant_sheet_ranges_align_with_the_same_grid_from_the_origin(self):
        with self.art.create('grid.xlsx') as book:
            sheet = book.active
            sheet.column_dimensions['F'].hidden = True
            sheet.row_dimensions[5].hidden = True
            sheet.row_dimensions[35].height = 19.75
            for i in range(1, 40):
                sheet.cell(i, 19).value = i
                sheet.cell(i, 20).value = 10 * i
        with self.art.open('grid.xlsx').native() as live:
            for dpi in (72, 144, 150):
                with self.subTest(dpi=dpi):
                    all_rows = live.render_range('Sheet', 'A1:T39', dpi=dpi)['pages'][0]
                    bottom = live.render_range('Sheet', 'S35:T39', dpi=dpi)['pages'][0]
                    with self.image.open(all_rows['image']) as whole, self.image.open(bottom['image']) as end:
                        with whole.crop((whole.width - end.width, whole.height - end.height,
                                         whole.width, whole.height)) as expected:
                            # Glyph antialiasing varies with the tile origin. Verify
                            # exact grid coordinates and nonempty cells independently.
                            def grid(image):
                                white = (255, 255, 255, 255)
                                pixels = image.load()
                                rows = [y for y in range(image.height)
                                        if all(pixels[x, y] != white for x in range(image.width))]
                                cols = [x for x in range(image.width)
                                        if all(pixels[x, y] != white for y in range(image.height))]
                                return rows, cols
                            rows, cols = grid(end)
                            self.assertEqual((rows, cols), grid(expected))
                            # Calc may omit the outer line at a tile boundary. The
                            # four internal row separators and one column must match.
                            if rows[-1] != end.height - 1:
                                rows.append(end.height)
                            if cols[-1] != end.width - 1:
                                cols.append(end.width)
                            self.assertEqual((len(rows), len(cols)), (5, 2))
                            for top, bottom in zip([-1, *rows], rows):
                                for left, right in zip([-1, *cols], cols):
                                    with end.crop((left + 1, top + 1, right, bottom)) as cell:
                                        self.assertLess(cell.getextrema()[0][0], cell.getextrema()[0][1])
            with self.assertRaisesRegex(ValueError, 'hidden'):
                live.render_range('Sheet', 'F1:F6')


if __name__ == '__main__':
    result = unittest.main(exit=False).result
    print(json.dumps({'passed': result.wasSuccessful(), 'tests': result.testsRun, 'skipped': len(result.skipped)}))
    sys.exit(0 if result.wasSuccessful() else 1)
