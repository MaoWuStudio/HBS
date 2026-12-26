# SPDX-License-Identifier: MPL-2.0
"""Object-level document quality and preservation tests, without an installed renderer."""
import os
from pathlib import Path
import sys
import tempfile
import unittest
import warnings
from zipfile import ZipFile

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'runtime'))

from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from openpyxl import load_workbook
from openpyxl.styles import Font, PatternFill
from openpyxl.worksheet.datavalidation import DataValidation
from openpyxl.workbook.defined_name import DefinedName
from pptx.dml.color import RGBColor
from pptx.util import Inches
from lxml import etree as ET

from document_files import write_parts
import hbs_artifact as art
import office


class QualityTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(folder.name)

    def test_full_phrase_edits_keep_unchanged_runs_in_both_file_types(self):
        from docx import Document
        from pptx import Presentation
        with art.create('phrase.docx') as doc:
            p = doc.add_paragraph()
            for _ in range(2):
                p.add_run('2026 ').bold = True
                p.add_run('Example')
                p.add_run(' Agenda').italic = True
        change = dict(old='2026 Example Agenda', new='2026 Training Agenda')
        updated = art.open('phrase.docx').edit([{**change, 'all': True}], output='revised.docx')
        runs = Document(updated.path).paragraphs[0].runs
        self.assertEqual([r.text for r in runs], ['2026 ', 'Training', ' Agenda'] * 2)
        self.assertTrue(runs[-1].italic)
        self.assertTrue(runs[0].bold)
        with art.create('phrase.pptx') as deck:
            s = deck.slides.add_slide(deck.slide_layouts[1])
            p = s.shapes.title.text_frame.paragraphs[0]
            p.add_run().text = '2026 Example'
            r = p.add_run()
            r.text = ' Agenda'
            r.font.italic = True
        ppt = art.open('phrase.pptx').edit([{**change, 'slide': 1}], output='revised.pptx')
        title = Presentation(ppt.path).slides[0].shapes.title
        self.assertEqual([r.text for r in title.text_frame.paragraphs[0].runs], ['2026 Training', ' Agenda'])
        for old, new in [('ABC', 'ABXC'), ('ABC', 'AB'), ('ABC', 'XABC'), ('ABC', 'ABCX'), ('A', ''), ('A', 'A')]:
            with self.subTest(old=old, new=new), art.create('other.docx') as doc:
                p = doc.add_paragraph('A')
                p.add_run('BCA')
                p.add_run('BC')
            out = art.open('other.docx').edit([dict(old=old, new=new, all=True)], output='answer.docx')
            self.assertEqual(out.paragraphs()[0]['text'], 'ABCABC'.replace(old, new))

    def test_outline_and_nested_table_coordinates_match_actual_edit_targets(self):
        from docx.enum.style import WD_STYLE_TYPE
        with art.create('training.docx') as doc:
            doc.add_heading('Schedule', 1)
            style = doc.styles.add_style('活动', WD_STYLE_TYPE.PARAGRAPH)
            style.base_style = doc.styles['Heading 3']
            title = doc.add_paragraph('Morning', style=style)
            anchor = OxmlElement('w:bookmarkStart')
            anchor.set(qn('w:name'), 'section')
            anchor.set(qn('w:id'), '3')
            title._p.insert(1, anchor)
            end = OxmlElement('w:bookmarkEnd')
            end.set(qn('w:id'), '3')
            title._p.append(end)
            table = doc.add_table(2, 2)
            table.cell(0, 0).merge(table.cell(0, 1)).text = 'Agenda'
            table.rows[0]._tr.get_or_add_trPr().append(OxmlElement('w:tblHeader'))
            table.cell(1, 0).text = 'Break'
            nested = table.cell(1, 1).add_table(1, 1)
            nested.cell(0, 0).text = 'Break'
        source = art.open('training.docx')
        self.assertEqual([i['level'] for i in source.outline()], [1, 3])
        self.assertEqual(source.outline()[1]['bookmarks'], ['section'])
        self.assertEqual(source.inspect()['designIssues'][0]['type'], 'outline_level_jump')
        first, second = source.tables()
        self.assertTrue(first['rows'][0]['header'])
        self.assertEqual(first['rows'][0]['cells'][0]['span'], 2)
        self.assertNotIn('Break', first['rows'][1]['cells'][1]['text'])
        cell = second['rows'][0]['cells'][0]
        self.assertEqual(cell['text'], 'Break')
        p, = cell['paragraphs']
        updated = source.edit([dict(paragraph=p, old='Break', new='Afternoon break')], output='new.docx')
        self.assertEqual(updated.tables([2])[0]['rows'][0]['cells'][0]['text'], 'Afternoon break')
        self.assertEqual(source.compare(updated)['featureChanges'], {})
        self.assertEqual(len(updated.find('Break')), 1)
        self.assertEqual(art.resume(source.path, source.checkpoint()).tables(), source.tables())

    def test_range_values_and_mixed_absolute_formula_fill_preserve_sibling_metadata(self):
        with art.create('source.xlsx') as book:
            sheet = book.active
            sheet.title = 'Data '
            sheet['A1'] = 'Input'
            sheet['A1'].font = Font(bold=True)
            sheet['C1'] = 2
            sheet['C1'].number_format = '#,##0.0'
            sheet.freeze_panes = 'B2'
            sheet.merge_cells('G1:I1')
            sheet.auto_filter.ref = 'A1:C3'
            sheet.add_data_validation(DataValidation(type='whole', formula1='0', sqref='B2:B9'))
            sheet.column_dimensions['B'].width = 24
            sheet.row_dimensions[3].height = 19
            book.defined_names.add(DefinedName('Missing', attr_text='#REF!'))
        original = art.open('source.xlsx')
        changes = [
            dict(sheet='Data ', range='B2:C3', values=[[0, 3], ['=literal', False]]),
            dict(sheet='Data ', range='D2:E3', formula='=B2*$C$1+B$2+$B2', styleFrom='C1'),
            dict(sheet='Data ', cell='D1', value='Total', styleFrom='A1'),
        ]
        updated = original.edit(changes, output='after.xlsx')
        self.assertEqual(updated.summary()['invalidDefinedNameCount'], 1)
        self.assertEqual(updated.summary()['sheets'][0]['frozen'], dict(rows=1, columns=1))
        self.assertEqual(updated.region('Data ', 'H1:J4')['merged'], ['G1:I1'])
        query = updated.region('Data ', 'B2:E4')
        self.assertEqual(query['validations'][0]['formula1'], '0')
        self.assertEqual(query['columns'][0]['width'], '24')
        self.assertEqual(query['rows'][0]['ht'], '19')
        self.assertEqual(query['values']['B3'], '=literal')
        self.assertIs(query['values']['C3'], False)
        self.assertEqual(query['styles'][query['cellStyles']['D2']]['format'], '#,##0.0')
        self.assertEqual(query['formulas'][-1]['formula'], '=C3*$C$1+C$2+$B3')
        checked = load_workbook(updated.path)
        self.assertTrue(checked.active['D1'].font.bold)
        checked.close()
        result = original.compare(updated)
        self.assertEqual(result['cellChanges'], dict(inputs=5, formulas=4, caches=0))
        self.assertEqual(result['featureChanges'], {})
        for invalid in [
            dict(range='A2:C3', values=[[1, 2], [3, 4]]), dict(range='A1:A2', values=[[1], [float('inf')]]),
            dict(cell='C4', value=1, styleFrom='XFD1048576'), dict(range='G1:H1', values=[['ok', 'merged']]),
            dict(cell='B2', formula='=1+2', value=1), dict(range='A2:A3', formula='A1'),
        ]:
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                original.edit([dict(sheet='Data ', **invalid)], output='after.xlsx')
            self.assertEqual(office.sha256(updated.path), updated.revision)

    def test_x14_list_and_original_sheet_name_survive_block_write(self):
        with art.create('tracker.xlsx') as book:
            book.active.title = 'Tracker '
            book.active['A1'] = 'Group'
            book.create_sheet('Options')['A1'] = 'Employee'
        part = 'xl/worksheets/sheet1.xml'
        with ZipFile('tracker.xlsx') as z:
            root = ET.fromstring(z.read(part))
            root.append(ET.fromstring(b'''<extLst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
              <ext uri="{CCE6A557-97BC-4b89-ADB6-D9C93CAAB3DF}">
              <x:dataValidations xmlns:x="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main"
                 xmlns:m="http://schemas.microsoft.com/office/excel/2006/main" count="1">
              <x:dataValidation type="list"><x:formula1><m:f>Options!$A$1:$A$3</m:f></x:formula1>
              <m:sqref>A2:A9 A12</m:sqref></x:dataValidation></x:dataValidations></ext></extLst>'''))
            write_parts(z, 'template.xlsx', {part: ET.tostring(root)})
        original = art.open('template.xlsx')
        with warnings.catch_warnings():
            warnings.filterwarnings('ignore', 'Data Validation extension is not supported')
            changed = original.edit([dict(sheet='Tracker ', range='A2:A3', values=[['Employee'], [None]])],
                                    output='new.xlsx')
            self.assertEqual(changed.summary()['package']['features']['validations'], 1)
            self.assertEqual(changed.region('Tracker ', 'A12')['validations'][0]['formula1'], 'Options!$A$1:$A$3')
            rules = changed.region('Tracker ', 'A12', resolve_lists=True)['validations']
            self.assertEqual(rules[0]['options'], dict(source='file_cache', sheet='Options',
                                                        range='$A$1:$A$3', values={'A1': 'Employee'}))
            self.assertEqual(changed.region('Tracker ', 'B1:C9')['validations'], [])
            self.assertEqual(original.compare(art.open('tracker.xlsx'))['featureChanges']['validations'],
                             {'before': 1, 'after': 0})

    def test_broken_export_pinpoints_the_empty_part_and_leaves_source_alone(self):
        with art.create('roundtrip.docx') as doc:
            doc.add_paragraph('Read only')
        with ZipFile('roundtrip.docx', 'a') as package:
            package.writestr('word/footnotes.xml', b'')
        broken = art.open('roundtrip.docx')
        with self.assertRaisesRegex(ValueError, 'word/footnotes.xml'):
            broken.inspect()
        self.assertEqual(office.sha256(broken.path), broken.revision)

    def test_excel_core_property_compatibility_preserves_spaces_and_opaque_data(self):
        from openpyxl import Workbook
        from workbook_cache import transfer_formula_caches
        title, value = ' Economic outlook ', '  input  '
        raw = Workbook()
        raw.properties.title = title
        raw.active['A1'] = value
        raw.save('draft.xlsx')
        raw.close()
        with ZipFile('draft.xlsx', 'a') as package:
            package.writestr('customXml/untouched.bin', b'unchanged')
        original = art.open('draft.xlsx')
        warning, = original.summary()['package']['compatibilityWarnings']
        self.assertEqual(warning['part'], 'docProps/core.xml')
        parts = transfer_formula_caches('draft.xlsx', 'draft.xlsx', 'checked.xlsx')
        self.assertEqual(parts, ['docProps/core.xml'])
        with ZipFile('draft.xlsx') as source, ZipFile('checked.xlsx') as edited:
            self.assertEqual([n for n in source.namelist() if source.read(n) != edited.read(n)], parts)
        original.edit([dict(sheet='Sheet', cell='B1', value=1)], output='edited.xlsx')
        with art.create('created.xlsx') as book:
            book.properties.title = title
            book.active['A1'] = value
        for path in ('checked.xlsx', 'edited.xlsx', 'created.xlsx'):
            with self.subTest(path=path), ZipFile(path) as z:
                self.assertNotIn(b'xml:space', z.read('docProps/core.xml'))
                self.assertIn(b'xml:space="preserve"', z.read('xl/worksheets/sheet1.xml'))
                check = load_workbook(path)
                self.assertEqual(check.properties.title, title)
                self.assertEqual(check.active['A1'].value, value)
                check.close()
                self.assertNotIn('compatibilityWarnings', art.open(path).summary()['package'])
        self.assertEqual(office.sha256(original.path), original.revision)

    def test_chart_anchors_and_series_are_checked_against_the_saved_package(self):
        from openpyxl.chart import BarChart, Reference
        with art.create('chart.xlsx') as book:
            sheet = book.active
            sheet.title = "This year's data"
            sheet.append(['Group', 'Total'])
            sheet.append(['A', 7])
            sheet.append(['B', 11])
            chart = BarChart()
            chart.type = 'col'
            chart.title = 'Units by group'
            chart.add_data(Reference(sheet, min_col=2, min_row=1, max_row=3), titles_from_data=True)
            chart.set_categories(Reference(sheet, min_col=1, min_row=2, max_row=3))
            sheet.add_chart(chart, 'D2')
        doc = art.open('chart.xlsx')
        item, = doc.drawings("This year's data")
        self.assertEqual(item['from']['cell'], 'D2')
        self.assertEqual(item['charts'][0]['title'], 'Units by group')
        group, = item['charts'][0]['groups']
        self.assertEqual(group['direction'], 'col')
        self.assertEqual(group['grouping'], 'clustered')
        self.assertTrue(item['charts'][0]['plotVisibleOnly'])
        self.assertEqual(group['series'][0]['val'], ["'This year''s data'!$B$2:$B$3"])
        self.assertEqual(group['series'][0]['cat'], ["'This year''s data'!$A$2:$A$3"])
        self.assertEqual(doc.summary()['package']['features']['charts'], 1)
        self.assertIn('implicit_axis_visibility', item['charts'][0]['issues'])
        result = doc.format_column_chart("This year's data", item['name'], output='print.xlsx', print_area='A1:Q42')
        chart = result.drawings("This year's data")[0]['charts'][0]
        self.assertEqual(chart['issues'], [])
        self.assertFalse(chart['legendOverlay'])
        self.assertEqual(chart['groups'], item['charts'][0]['groups'])
        self.assertEqual(chart['axes'], [{'type': 'catAx', 'delete': False, 'tickLabels': 'low'},
                                         {'type': 'valAx', 'delete': False, 'tickLabels': 'nextTo'}])
        self.assertEqual(result.summary()['sheets'][0]['printArea'], "'This year''s data'!$A$1:$Q$42")
        self.assertEqual(doc.compare(result)['counts']['cells'], 0)
        with ZipFile(doc.path) as before, ZipFile(result.path) as after:
            self.assertEqual({k for k in before.namelist() if before.read(k) != after.read(k)},
                             {'xl/charts/chart1.xml', 'xl/workbook.xml'})
        with self.assertRaises(ValueError):
            doc.format_column_chart("This year's data", 'missing', output='print.xlsx')
        self.assertEqual(office.sha256(result.path), result.revision)

    def test_invert_negative_compatibility_is_private_and_only_for_bar_charts(self):
        from chart_preview import preview_source
        from openpyxl.chart import BarChart, LineChart, Reference
        from openpyxl.chart.series import DataPoint
        with art.create('signed.xlsx') as book:
            sheet = book.active
            sheet.append([2, -1])
            for chart, cell in [(BarChart(), 'A3'), (LineChart(), 'A20')]:
                chart.add_data(Reference(sheet, min_col=1, max_col=2, min_row=1), from_rows=True)
                if isinstance(chart, BarChart):
                    chart.series[0].invertIfNegative = True
                    chart.series[0].dPt = [DataPoint(idx=1)]
                sheet.add_chart(chart, cell)
        source = art.open('signed.xlsx')
        version = '26.04.6.4-hbs.1'
        with tempfile.TemporaryDirectory() as temp:
            self.assertEqual(preview_source(source.path, 'LibreOffice 7.4.7.2', temp), (source.path, None))
            view, info = preview_source(source.path, version, temp)
            self.assertEqual(info['parts'], ['xl/charts/chart1.xml'])
            self.assertTrue(view.is_relative_to(temp))
            self.assertEqual(preview_source(view, version, temp), (view, None))
            with ZipFile(view) as updated, ZipFile(source.path) as original:
                part = info['parts'][0]
                self.assertEqual([k for k in original.namelist() if updated.read(k) != original.read(k)], [part])
                chart = ET.fromstring(updated.read(part))
                self.assertEqual([e.get('val') for e in chart.iter('{*}invertIfNegative')], ['0', '0'])
                self.assertEqual([e.text for e in chart.iter('{*}f')],
                                 [e.text for e in ET.fromstring(original.read(part)).iter('{*}f')])
        self.assertEqual(office.sha256(source.path), source.revision)

    def test_trace_reports_edges_and_sparse_evidence_for_whole_columns_and_cycles(self):
        with art.create('model.xlsx') as book:
            sheet = book.active
            sheet['A1'] = 10
            sheet['A1048576'] = 20
            sheet['F1'] = '=SUM(A:A)'
            sheet['F2'] = '=F1+F3'
            sheet['F3'] = '=F2'
        model = art.open('model.xlsx')
        result = model.trace('Sheet', 'F2', direction='precedents', details=True)
        self.assertEqual(result['valueSource'], 'file_cache')
        self.assertEqual(result['steps']["'Sheet'!F3"], ["'Sheet'!F2"])
        self.assertEqual(len(result['cells']), 5)
        self.assertEqual(result['cells']["'Sheet'!A1048576"]['value'], 20)
        self.assertEqual(result['cells']["'Sheet'!F1"]['formula'], '=SUM(A:A)')
        self.assertIsNone(result['cells']["'Sheet'!F1"]['value'])
        self.assertNotIn('steps', model.trace('Sheet', 'F2'))
        self.assertEqual(len(model.region('Sheet', 'A1:XFD1048576')['values']), 5)

    def test_direct_color_warnings_are_local_review_hints(self):
        with art.create('light.pptx') as deck:
            slide = deck.slides.add_slide(deck.slide_layouts[6])
            shape = slide.shapes.add_textbox(0, 0, Inches(2), Inches(1))
            shape.fill.solid()
            shape.fill.fore_color.rgb = RGBColor(255, 255, 255)
            shape.text = 'Read this'
            shape.text_frame.paragraphs[0].runs[0].font.color.rgb = RGBColor(250, 250, 250)
        hint, = art.open('light.pptx').slides()[0]['typographyIssues']
        self.assertEqual(hint['type'], 'possible_low_contrast')
        self.assertLess(hint['ratio'], 1.1)
        with art.create('light.xlsx') as book:
            cell = book.active['B3']
            cell.value = 0
            cell.font = Font(color='FFFFFF')
            cell.fill = PatternFill('solid', fgColor='FAFAFA')
        sheet = art.open('light.xlsx')
        self.assertEqual(sheet.region('Sheet', 'A1:B4')['issues'][0]['cell'], 'B3')
        self.assertFalse(sheet.region('Sheet', 'A1:A2')['issues'])
        with art.create('light.docx') as doc:
            from docx.shared import RGBColor as WordColor
            run = doc.add_paragraph().add_run('Read this too')
            run.font.color.rgb = WordColor(240, 240, 240)
            shade = OxmlElement('w:shd')
            shade.set(qn('w:val'), 'clear')
            shade.set(qn('w:fill'), 'FFFFFF')
            run._r.get_or_add_rPr().append(shade)
        self.assertEqual(art.open('light.docx').inspect()['designIssues'][0]['type'], 'possible_low_contrast')


if __name__ == '__main__':
    unittest.main()
