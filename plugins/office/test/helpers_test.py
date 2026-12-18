# SPDX-License-Identifier: MPL-2.0
import argparse
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
import subprocess
from unittest.mock import patch
from zipfile import ZipFile, ZIP_DEFLATED

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'runtime'))
import office
from openpyxl import Workbook


class OfficeHelpersTest(unittest.TestCase):
    def setUp(self):
        parent = Path(__file__).resolve().parents[3] / '.tmp/test-artifacts'
        parent.mkdir(parents=True, exist_ok=True)
        self.root = Path(tempfile.mkdtemp(prefix='office-helper-', dir=parent))

    def tearDown(self):
        shutil.rmtree(self.root)

    @unittest.skipUnless(sys.platform == 'win32', 'Windows conversion component')
    def test_collabora_runs_only_in_an_isolated_profile_and_cleans_up_on_missing_output(self):
        import office_renderer
        source = self.root / '预算 & 表格.xlsx'
        source.write_bytes(b'private copy')
        renderer = {'executable': str(self.root / 'program' / 'COConvert.exe'), 'version': 'test'}
        with patch.object(office_renderer, 'managed_renderer', return_value=renderer), \
                patch.object(tempfile, 'gettempdir', return_value=str(self.root)), \
                patch.dict(os.environ, {'KIT_DOCUMENT_HOST': 'inherited', 'UserInstallation': 'inherited'}), \
                patch.object(subprocess, 'Popen') as spawn:
            spawn.return_value.returncode = 0
            spawn.return_value.pid = 123
            spawn.return_value.communicate.return_value = (b'', b'')
            with self.assertRaisesRegex(RuntimeError, '未生成输出'):
                office_renderer.convert(source, self.root / 'result.pdf', 'render', self.root, None)
            argv, options = spawn.call_args
            self.assertEqual(argv[0], [renderer['executable'], 'pdf', '--outdir', str(self.root / 'converted'), str(source)])
            profile = Path(options['env']['APPDATA'])
            self.assertEqual(profile.parent, self.root)
            self.assertEqual(options['env']['UserInstallation'], profile.as_uri())
            self.assertNotIn('KIT_DOCUMENT_HOST', options['env'])
            self.assertEqual(os.environ['UserInstallation'], 'inherited')
            self.assertFalse(profile.exists())
            self.assertFalse((self.root / 'result.pdf').exists())
            self.assertEqual(source.read_bytes(), b'private copy')

    def workbook(self, name='source.xlsx'):
        file = self.root / name
        book = Workbook()
        book.active['A1'] = '=IF(TRUE,"",1)'
        book.save(file)
        return file

    def test_word_skill_examples_create_consistent_widths_and_valid_page_fields(self):
        import re
        from docx import Document
        from lxml import etree
        skill = Path(__file__).resolve().parents[1] / 'skills/word/SKILL.md'
        document = Document()
        namespace = {'doc': document}
        for example in re.findall(r'```python\n(.*?)```', skill.read_text(encoding='utf-8'), re.S):
            exec(compile(example, str(skill), 'exec'), namespace)
        file = self.root / 'word-layout-examples.docx'
        document.save(file)
        self.assertEqual(office.inspect(file)['package']['validation']['status'], 'passed')
        ns = {'w': 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'}
        with ZipFile(file) as archive:
            root = etree.fromstring(archive.read('word/document.xml'))
            grid = root.xpath('//w:tblGrid/w:gridCol/@w:w', namespaces=ns)
            self.assertEqual(len(grid), 2)
            self.assertNotEqual(grid[0], grid[1])
            for row in root.xpath('//w:tbl/w:tr', namespaces=ns):
                self.assertEqual(row.xpath('w:tc/w:tcPr/w:tcW/@w:w', namespaces=ns), grid)
            self.assertEqual(len(root.xpath('//w:tblPr/w:tblLayout', namespaces=ns)), 1)
            self.assertEqual(len(root.xpath('//w:tblPr/w:tblW', namespaces=ns)), 1)
            self.assertEqual(len(root.xpath('//w:trPr/w:tblHeader', namespaces=ns)), 1)
            footer = etree.fromstring(archive.read('word/footer1.xml'))
            self.assertEqual(footer.xpath('//w:r/w:fldChar/@w:fldCharType', namespaces=ns), ['begin', 'separate', 'end'])
            self.assertEqual(footer.xpath('//w:r/w:instrText/text()', namespaces=ns), [' PAGE '])
            self.assertFalse(footer.xpath('//w:p/w:fldChar | //w:p/w:instrText', namespaces=ns))

    def test_docx_inspection_preserves_run_separators_fields_and_revision_evidence(self):
        from docx import Document
        from docx.oxml import parse_xml
        file = self.root / 'fields-and-revisions.docx'
        document = Document()
        paragraph = document.add_paragraph()
        ns = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
        # A formatting tab stop is not paragraph content; field source is not its displayed value.
        paragraph._p.append(parse_xml(f'<w:pPr {ns}><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr>'))
        paragraph.add_run('Amount').add_tab()
        paragraph._p.append(parse_xml(f'<w:r {ns}><w:fldChar w:fldCharType="begin"/><w:instrText> MERGEFIELD Amount </w:instrText><w:fldChar w:fldCharType="separate"/><w:t>100</w:t><w:fldChar w:fldCharType="end"/><w:br/><w:t>Due tomorrow</w:t><w:cr/><w:t>End</w:t></w:r>'))
        paragraph._p.append(parse_xml(f'<w:del {ns} w:id="1"><w:r><w:delText> old</w:delText><w:delInstrText> OLD_FIELD </w:delInstrText></w:r></w:del>'))
        paragraph._p.append(parse_xml(f'<w:ins {ns} w:id="2"><w:r><w:t> new</w:t></w:r></w:ins>'))
        paragraph._p.append(parse_xml(f'<w:r {ns}><w:pict><v:shape xmlns:v="urn:schemas-microsoft-com:vml"><v:textbox><w:txbxContent><w:p><w:r><w:instrText> PAGE </w:instrText><w:t>Text box value</w:t></w:r></w:p></w:txbxContent></v:textbox></v:shape></w:pict></w:r>'))
        document.save(file)
        before = file.read_bytes()
        result = office.inspect(file)
        self.assertEqual(result['paragraphs'], ['Amount\t100\nDue tomorrow\nEnd old new', 'Text box value'])
        self.assertEqual(result['fieldInstructions'], [
            {'part': 'word/document.xml', 'paragraph': 1, 'text': ' MERGEFIELD Amount ', 'deleted': False},
            {'part': 'word/document.xml', 'paragraph': 1, 'text': ' OLD_FIELD ', 'deleted': True},
            {'part': 'word/document.xml', 'paragraph': 2, 'text': ' PAGE ', 'deleted': False},
        ])
        self.assertEqual((result['insertions'], result['deletions']), (1, 1))
        self.assertEqual(file.read_bytes(), before)

    def test_docx_inspection_reads_headers_footers_and_simple_fields_without_rewriting(self):
        from docx import Document
        from docx.oxml import parse_xml
        from docx.enum.section import WD_SECTION_START
        file = self.root / 'header-footer-fields.docx'
        document = Document()
        document.add_paragraph('Body text')
        ns = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
        document.sections[0].header.paragraphs[0]._p.append(parse_xml(
            f'<w:fldSimple {ns} w:instr=" TITLE "><w:r><w:t>Research title</w:t></w:r></w:fldSimple>'))
        document.sections[0].footer.paragraphs[0]._p.append(parse_xml(
            f'<w:r {ns}><w:fldChar w:fldCharType="begin"/><w:instrText> PAGE </w:instrText>'
            '<w:fldChar w:fldCharType="separate"/><w:t>1</w:t><w:fldChar w:fldCharType="end"/></w:r>'))
        document.sections[0].different_first_page_header_footer = True
        document.sections[0].first_page_footer.paragraphs[0].add_run('First-page footer')
        document.add_section(WD_SECTION_START.NEW_PAGE)  # Linked parts must be inspected once.
        document.save(file)
        before = file.read_bytes()
        result = json.loads(subprocess.run([sys.executable, '-X', 'utf8', str(Path(office.__file__)), 'inspect', str(file)],
                                          check=True, capture_output=True, encoding='utf-8').stdout)
        self.assertEqual(result['status'], 'structure_checked')
        self.assertEqual(result['fieldInstructions'], [
            {'part': 'word/header1.xml', 'paragraph': 1, 'text': ' TITLE ', 'deleted': False},
            {'part': 'word/footer1.xml', 'paragraph': 1, 'text': ' PAGE ', 'deleted': False},
        ])
        self.assertEqual(result['headers'][0]['paragraphs'], ['Research title'])
        self.assertEqual([part['paragraphs'] for part in result['footers']], [['1'], ['First-page footer']])
        self.assertEqual(len(result['inspectedParts']), 4)
        self.assertNotIn('Research title', result['paragraphs'])
        self.assertEqual(file.read_bytes(), before)

    def test_presentation_inspection_reads_nested_group_text_and_table_cells(self):
        from pptx import Presentation
        from pptx.util import Inches
        file = self.root / 'groups-and-tables.pptx'
        presentation = Presentation()
        slide = presentation.slides.add_slide(presentation.slide_layouts[6])
        slide.shapes.add_textbox(Inches(1), Inches(1), Inches(4), Inches(1)).text = 'Title\nBody'
        group = slide.shapes.add_group_shape()
        nested = group.shapes.add_group_shape()
        nested.shapes.add_textbox(Inches(1), Inches(2), Inches(4), Inches(1)).text = 'Grouped text'
        table_shape = slide.shapes.add_table(2, 2, Inches(1), Inches(3), Inches(4), Inches(1))
        group.shapes.add_group_shape([table_shape])
        table = table_shape.table
        for row, texts in zip(table.rows, [('Name', 'Value'), ('Budget', '100')]):
            for cell, text in zip(row.cells, texts):
                cell.text = text
        presentation.save(file)
        before = file.read_bytes()
        result = office.inspect(file)
        self.assertEqual([shape['text'] for shape in result['slides'][0]['shapes']], ['Title\nBody', 'Grouped text\n\nName\tValue\nBudget\t100'])
        self.assertEqual(file.read_bytes(), before)

    def test_default_render_previews_use_one_workspace_temporary_parent_and_unique_children(self):
        from docx import Document
        source = self.root / 'report.docx'
        Document().save(source)
        before = source.read_bytes()
        args = argparse.Namespace(file=str(source), command='render', output_dir=None, timeout=10, dpi=144, pdf_only=False)

        def engine(copied, output, *_):
            output.write_bytes(b'fixture PDF')
            return {'name': 'fixture'}

        with patch.object(Path, 'cwd', return_value=self.root), patch.object(office, 'engine_convert', side_effect=engine), patch.object(office, 'rasterize', return_value=[]):
            first = office.convert(args)
            second = office.convert(args)
        first_work = Path(first['manifest']).parent
        second_work = Path(second['manifest']).parent
        self.assertEqual(first_work.parent, self.root / '.tmp' / 'document-previews')
        self.assertEqual(second_work.parent, first_work.parent)
        self.assertNotEqual(first_work, second_work)
        self.assertTrue(first_work.is_dir() and second_work.is_dir())
        self.assertEqual(source.read_bytes(), before)

    def test_docx_validation_detects_namespace_loss_before_launching_office(self):
        from docx import Document
        file = self.root / 'namespace-loss.docx'
        doc = Document()
        doc.add_paragraph('Original content remains readable')
        doc.save(file)
        with ZipFile(file) as archive:
            parts = {name: archive.read(name) for name in archive.namelist()}
        parts['word/document.xml'] = parts['word/document.xml'].replace(b'mc:Ignorable="w14 wp14"', b'mc:Ignorable="missingWordExtension"')
        with ZipFile(file, 'w', ZIP_DEFLATED) as archive:
            for name, value in parts.items():
                archive.writestr(name, value)
        before = file.read_bytes()
        audit = office.inspect(file)
        self.assertEqual(audit['status'], 'invalid')
        self.assertEqual(audit['package']['validation']['issues'], [{'code': 'undeclared_compatibility_prefix', 'part': 'word/document.xml', 'attribute': 'Ignorable', 'prefix': 'missingWordExtension'}])
        self.assertIn('Original content remains readable', audit['paragraphs'])
        args = argparse.Namespace(file=str(file), output_dir=str(self.root / 'preview'), command='render', timeout=10)
        with patch.object(office, 'engine_convert') as convert:
            with self.assertRaises(office.OfficeOperationError) as failed:
                office.convert(args)
            self.assertEqual(failed.exception.facts['reasonCode'], 'docx_format_invalid')
            convert.assert_not_called()
        self.assertEqual(file.read_bytes(), before)

    def test_docx_validation_preserves_valid_extension_declarations_and_checks_choice_requires(self):
        from docx_validation import validate_docx
        file = self.root / 'markup.docx'
        xml = b'<root xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:future="urn:future" mc:Ignorable="future" mc:PreserveElements="future:item"><mc:AlternateContent><mc:Choice Requires="future"/></mc:AlternateContent></root>'
        with ZipFile(file, 'w') as archive:
            archive.writestr('word/document.xml', xml)
        with ZipFile(file) as archive:
            self.assertEqual(validate_docx(archive)['status'], 'passed')
        with ZipFile(file, 'w') as archive:
            archive.writestr('word/document.xml', xml.replace(b'Requires="future"', b'Requires="unbound"'))
        with ZipFile(file) as archive:
            self.assertEqual(validate_docx(archive)['issues'][0]['attribute'], 'Requires')

    def test_empty_string_cache_is_not_a_missing_calculation(self):
        file = self.workbook()
        self.assertEqual(office.inspect_workbook(file)['status'], 'unverified')
        with ZipFile(file) as archive:
            parts = {name: archive.read(name) for name in archive.namelist()}
        parts['xl/worksheets/sheet1.xml'] = parts['xl/worksheets/sheet1.xml'].replace(b'<c r="A1">', b'<c r="A1" t="str">')
        with ZipFile(file, 'w', ZIP_DEFLATED) as archive:
            for name, value in parts.items():
                archive.writestr(name, value)
        audit = office.inspect_workbook(file)
        self.assertEqual(audit['status'], 'success')
        self.assertEqual(audit['formulas'][0]['value'], '')

    def test_source_change_during_calculation_is_not_overwritten(self):
        file = self.workbook()
        args = argparse.Namespace(file=str(file), output=str(file), command='recalc', timeout=10)

        def concurrent_edit(copied, candidate, *_):
            shutil.copyfile(copied, candidate)
            file.write_bytes(b'newer user edit')
            return {'name': 'fixture'}

        with patch.object(office, 'engine_convert', concurrent_edit):
            with self.assertRaisesRegex(RuntimeError, 'source changed'):
                office.convert(args)
        self.assertEqual(file.read_bytes(), b'newer user edit')

    def test_engine_failure_keeps_input_and_reports_work_path(self):
        file = self.workbook()
        before = file.read_bytes()
        args = argparse.Namespace(file=str(file), output=str(self.root / 'output.xlsx'), command='recalc', timeout=10)
        with patch.object(office, 'engine_convert', side_effect=RuntimeError('engine unavailable')):
            with self.assertRaisesRegex(RuntimeError, 'Work retained at'):
                office.convert(args)
        self.assertEqual(file.read_bytes(), before)
        self.assertFalse(Path(args.output).exists())

    def test_calculation_transfers_only_caches_and_keeps_formulas_and_workbook_features(self):
        import xlsxwriter
        from openpyxl import load_workbook
        from workbook_cache import transfer_formula_caches
        source, calculated, output = [self.root / name for name in ('features.xlsx', 'calculated.xlsx', 'output.xlsx')]
        with xlsxwriter.Workbook(source) as book:
            sheet = book.add_worksheet('预算')
            sheet.write('B1', 3)
            sheet.write_formula('A1', '=B1*2', None, 0)
            sheet.write_formula('A2', '=IF(TRUE,"",1)', None, '')
            sheet.add_table('D1:E3', {'data': [['甲', 1], ['乙', 2]], 'columns': [{'header': '项目'}, {'header': '金额'}]})
            sheet.data_validation('B1', {'validate': 'integer', 'criteria': 'between', 'minimum': 0, 'maximum': 100})
            sheet.freeze_panes(1, 0)
            sheet.print_area('A1:E6')
            book.define_name('数量', "='预算'!$B$1")
        with ZipFile(source) as archive:
            parts = {name: archive.read(name) for name in archive.namelist()}
        with ZipFile(calculated, 'w', ZIP_DEFLATED) as archive:
            for name, data in parts.items():
                if name == 'xl/worksheets/sheet1.xml':
                    data = data.replace(b'<f>B1*2</f><v>0</v>', b'<f>B1*2</f><v>6</v>')
                archive.writestr(name, data)
        transfer_formula_caches(source, calculated, output)
        with ZipFile(output) as archive:
            for name, data in parts.items():
                if name != 'xl/worksheets/sheet1.xml':
                    self.assertEqual(archive.read(name), data)
        formulas = load_workbook(output, data_only=False)
        values = load_workbook(output, data_only=True)
        self.assertEqual(formulas['预算']['A1'].value, '=B1*2')
        self.assertEqual(values['预算']['A1'].value, 6)
        self.assertEqual(formulas['预算'].freeze_panes, 'A2')
        self.assertEqual(len(formulas['预算'].tables), 1)
        self.assertEqual(len(formulas['预算'].data_validations.dataValidation), 1)
        self.assertIn('数量', formulas.defined_names)
        formulas.close(); values.close()

    @unittest.skipUnless(os.name == 'nt', 'Windows long paths')
    def test_cleanup_handles_long_component_profile_paths_without_system_changes(self):
        from office_renderer import remove_work
        directory = self.root / 'profile'
        nested = directory / ('a' * 90) / ('b' * 90) / ('c' * 90)
        extended = Path('\\\\?\\' + str(nested.resolve()))
        extended.mkdir(parents=True)
        (extended / 'component.tmp').write_text('owned file')
        self.assertIsNone(remove_work(directory))
        self.assertFalse(directory.exists())

    def array_workbook(self, name, values, input_value=5):
        import xlsxwriter
        file = self.root / name
        with xlsxwriter.Workbook(file) as book:
            sheet = book.add_worksheet('预算')
            sheet.write('A1', input_value)
            style = book.add_format({'num_format': '0.00', 'bg_color': '#DDEEFF'})
            sheet.write_dynamic_array_formula(f'B1:B{len(values)}', '=SEQUENCE(A1)', style, values[0])
            for row, value in enumerate(values[1:], 1):
                sheet.write(row, 1, value, style)
            sheet.write_formula('D1', '=SUM(_xlfn.ANCHORARRAY(B1))', None, sum(values))
            sheet.write('F1', '保留中文')
            sheet.add_table('H1:I3', {'data': [['甲', 1], ['乙', 2]], 'columns': [{'header': '项目'}, {'header': '金额'}]})
            book.set_calc_mode('manual')
        return file

    def test_dynamic_cache_growth_and_shrink_preserve_formulas_metadata_and_styles(self):
        from workbook_cache import transfer_formula_caches
        from openpyxl import load_workbook
        for before, after in [([1, 2, 3], [1, 2, 3, 4, 5]), ([1, 2, 3, 4, 5], [1, 2])]:
            with self.subTest(before=before, after=after):
                source = self.array_workbook('dynamic-source.xlsx', before)
                computed = self.array_workbook('dynamic-calculated.xlsx', after)
                output = self.root / 'dynamic-output.xlsx'
                original_bytes = source.read_bytes()
                transfer_formula_caches(source, computed, output)
                self.assertEqual(source.read_bytes(), original_bytes)
                with ZipFile(source) as original, ZipFile(output) as result:
                    for part in original.namelist():
                        if part != 'xl/worksheets/sheet1.xml':
                            self.assertEqual(result.read(part), original.read(part), part)
                formulas = load_workbook(output)
                cached = load_workbook(output, data_only=True)
                self.assertEqual(formulas['预算']['B1'].value.text, '=_xlfn.SEQUENCE(A1)')
                self.assertEqual(formulas['预算']['B1'].value.ref, f'B1:B{len(after)}')
                self.assertEqual(formulas['预算']['D1'].value.text, '=SUM(_xlfn.ANCHORARRAY(B1))')
                self.assertEqual([cached['预算'].cell(row, 2).value for row in range(1, 7)], after + [None] * (6 - len(after)))
                self.assertEqual(cached['预算']['D1'].value, sum(after))
                self.assertEqual(formulas['预算']['B1'].style_id, formulas['预算'][f'B{max(len(before), len(after))}'].style_id)
                self.assertEqual(len(office.inspect_workbook(output)['dynamicArrays']), 2)
                formulas.close(); cached.close()

    def test_sparse_dynamic_result_shrinks_without_materializing_its_old_extent(self):
        from lxml import etree as ET
        from workbook_cache import transfer_formula_caches
        from workbook_ooxml import NS
        original = self.array_workbook('sparse-base.xlsx', [1, 2, 3, 4])
        source, output = self.root / 'sparse-source.xlsx', self.root / 'sparse-result.xlsx'
        with ZipFile(original) as before, ZipFile(source, 'w') as after:
            for entry in before.infolist():
                data = before.read(entry)
                if entry.filename == 'xl/worksheets/sheet1.xml':
                    root = ET.fromstring(data)
                    root.find('.//s:c[@r="B1"]/s:f', NS).set('ref', 'B1:B1048576')
                    data = ET.tostring(root, encoding='UTF-8', xml_declaration=True)
                after.writestr(entry, data)
        computed = self.array_workbook('sparse-calculated.xlsx', [1, 2])
        transfer_formula_caches(source, computed, output)
        with ZipFile(output) as result:
            root = ET.fromstring(result.read('xl/worksheets/sheet1.xml'))
            self.assertEqual(root.find('.//s:c[@r="B1"]/s:f', NS).get('ref'), 'B1:B2')
            self.assertEqual(root.findtext('.//s:c[@r="B2"]/s:v', namespaces=NS), '2')
            self.assertIsNone(root.find('.//s:c[@r="B4"]/s:v', NS))
            self.assertIsNone(root.find('.//s:c[@r="B1048576"]', NS))

    def test_dynamic_cache_does_not_overwrite_user_values_or_another_array(self):
        from workbook_cache import transfer_formula_caches
        import xlsxwriter
        source = self.array_workbook('protected-source.xlsx', [1, 2, 3])
        computed = self.array_workbook('protected-calculated.xlsx', [1, 2, 3, 4, 5])
        from workbook_inputs import edit_inputs
        protected = self.root / 'protected.xlsx'
        edit_inputs(source, protected, [{'sheet': '预算', 'cell': 'B4', 'value': '用户输入'}])
        before = protected.read_bytes()
        output = self.root / 'not-published.xlsx'
        with self.assertRaisesRegex(ValueError, '覆盖已有内容'):
            transfer_formula_caches(protected, computed, output)
        self.assertFalse(output.exists())
        self.assertEqual(protected.read_bytes(), before)
        for path, rows in [(source, 1), (computed, 3)]:
            with xlsxwriter.Workbook(path) as book:
                sheet = book.add_worksheet('交叉数组')
                sheet.write_dynamic_array_formula('A2:C2', '=SEQUENCE(1,3,10)', None, 10)
                sheet.write('B2', 11); sheet.write('C2', 12)
                sheet.write_dynamic_array_formula(f'B1:B{rows}', '=SEQUENCE(3,1,100)', None, 100)
        with self.assertRaisesRegex(ValueError, '互相覆盖|覆盖已有内容'):
            transfer_formula_caches(source, computed, output)
        self.assertFalse(output.exists())

    def test_dynamic_arrays_can_reuse_cells_released_by_another_array(self):
        import xlsxwriter
        from openpyxl import load_workbook
        from workbook_cache import transfer_formula_caches
        for before, after in [((1, 3), (3, 1)), ((3, 1), (1, 3))]:
            with self.subTest(before=before, after=after):
                source, computed, output = [self.root / name for name in ('handoff-source.xlsx', 'handoff-calculated.xlsx', 'handoff-output.xlsx')]
                for path, (rows, columns) in [(source, before), (computed, after)]:
                    with xlsxwriter.Workbook(path) as book:
                        sheet = book.add_worksheet('预算')
                        sheet.write('A1', after[0]); sheet.write('A2', after[1])
                        sheet.write_dynamic_array_formula(f'C1:C{rows}', '=SEQUENCE($A$1,1,100)', None, 100)
                        for row in range(1, rows):
                            sheet.write(row, 2, 100 + row)
                        sheet.write_dynamic_array_formula(1, 1, 1, columns, '=SEQUENCE(1,$A$2,10)', None, 10)
                        for column in range(1, columns):
                            sheet.write(1, 1 + column, 10 + column)
                        sheet.write('F1', '保留正文')
                original = source.read_bytes()
                transfer_formula_caches(source, computed, output)
                self.assertEqual(source.read_bytes(), original)
                with ZipFile(source) as old, ZipFile(output) as new:
                    self.assertEqual(old.read('xl/metadata.xml'), new.read('xl/metadata.xml'))
                cached = load_workbook(output, data_only=True)
                expected = {'C1': 100, 'B2': 10, 'C2': 101 if after[0] == 3 else 11,
                            'C3': 102 if after[0] == 3 else None, 'D2': 12 if after[1] == 3 else None}
                self.assertEqual({cell: cached['预算'][cell].value for cell in expected}, expected)
                self.assertEqual(cached['预算']['F1'].value, '保留正文')
                cached.close()

    def test_resolved_spill_drops_only_stale_error_metadata(self):
        import copy
        from lxml import etree as ET
        from workbook_ooxml import NS, TAG, cell_at, clear_value, error_value_metadata, sheet_bytes
        from workbook_cache import transfer_formula_caches
        from workbook_inputs import edit_inputs
        fixture = Path(__file__).parent / 'fixtures/spill-rich-error.xlsx'
        with ZipFile(fixture) as archive:
            parts = {info.filename: archive.read(info.filename) for info in archive.infolist()}
            errors = error_value_metadata(archive)
            self.assertIn(('errorType', 'i', '8'), errors['1'])
        part = 'xl/worksheets/sheet1.xml'
        source_tree = ET.fromstring(parts[part])
        for column in ('D', 'E', 'G'):
            clear_value(cell_at(source_tree, column + '5'))
        source, computed, output = [self.root / name for name in ('rich-source.xlsx', 'rich-calculated.xlsx', 'rich-output.xlsx')]
        candidate_tree = copy.deepcopy(source_tree)
        for column in ('D', 'E', 'G'):
            cell_at(candidate_tree, column + '2').find('s:f', NS).set('ref', f'{column}2:{column}5')
            for row in range(2, 6):
                cell = cell_at(candidate_tree, column + str(row))
                clear_value(cell)
                cell.attrib.pop('vm', None)
                ET.SubElement(cell, TAG + 'v').text = str((row - 1) * 10)
        for path, tree in [(source, source_tree), (computed, candidate_tree)]:
            with ZipFile(path, 'w', ZIP_DEFLATED) as archive:
                for name, data in parts.items():
                    archive.writestr(name, sheet_bytes(tree) if name == part else data)
        original = source.read_bytes()
        transfer_formula_caches(source, computed, output)
        self.assertEqual(source.read_bytes(), original)
        with ZipFile(output) as archive:
            result = ET.fromstring(archive.read(part))
            for column in ('D', 'E', 'G'):
                cell = cell_at(result, column + '2')
                self.assertIsNone(cell.get('vm'))
                self.assertEqual(cell.get('cm'), '1')
                self.assertEqual(cell.findtext('s:v', namespaces=NS), '10')
            for name, data in parts.items():
                if name != part:
                    self.assertEqual(archive.read(name), data, name)
        self.assertEqual(office.inspect_workbook(output)['status'], 'success')
        edited = self.root / 'rich-input-edited.xlsx'
        edit_inputs(source, edited, [{'sheet': 'Sheet1', 'cell': 'A2', 'value': 15}])
        with ZipFile(edited) as archive:
            result = ET.fromstring(archive.read(part))
            self.assertIsNone(cell_at(result, 'D2').get('vm'))
            self.assertEqual(archive.read('xl/metadata.xml'), parts['xl/metadata.xml'])

    def test_value_metadata_numbers_are_not_copied_between_workbooks(self):
        import copy
        from lxml import etree as ET
        from workbook_ooxml import NS, cell_at, sheet_bytes
        from workbook_cache import transfer_formula_caches
        fixture = Path(__file__).parent / 'fixtures/spill-rich-error.xlsx'
        with ZipFile(fixture) as archive:
            parts = {info.filename: archive.read(info.filename) for info in archive.infolist()}
        metadata = ET.fromstring(parts['xl/metadata.xml'])
        values = metadata.find('s:valueMetadata', NS)
        values.append(copy.deepcopy(values[0]))
        values.set('count', '2')
        sheet = ET.fromstring(parts['xl/worksheets/sheet1.xml'])
        cell_at(sheet, 'D2').set('vm', '2')
        calculated, output = self.root / 'renumbered.xlsx', self.root / 'mapped.xlsx'
        with ZipFile(calculated, 'w', ZIP_DEFLATED) as archive:
            for name, data in parts.items():
                if name == 'xl/metadata.xml':
                    data = ET.tostring(metadata)
                elif name == 'xl/worksheets/sheet1.xml':
                    data = sheet_bytes(sheet)
                archive.writestr(name, data)
        transfer_formula_caches(fixture, calculated, output)
        with ZipFile(output) as archive:
            sheet = ET.fromstring(archive.read('xl/worksheets/sheet1.xml'))
            self.assertEqual(cell_at(sheet, 'D2').get('vm'), '1')
            self.assertEqual(archive.read('xl/metadata.xml'), parts['xl/metadata.xml'])
            self.assertEqual(cell_at(sheet, 'D2').findtext('s:v', namespaces=NS), '#VALUE!')

    def test_new_spill_metadata_is_merged_without_changing_formulas_or_true_value_errors(self):
        import xlsxwriter
        from lxml import etree as ET
        from workbook_cache import transfer_formula_caches
        from workbook_inputs import edit_inputs
        from workbook_ooxml import NS, cell_at, error_value_metadata
        source = self.root / 'no-rich-metadata.xlsx'
        with xlsxwriter.Workbook(source) as book:
            sheet = book.add_worksheet('Errors')
            book.set_calc_mode('manual')
            sheet.write_dynamic_array_formula('B1', '=SEQUENCE(3,2)')
            sheet.write('C2', 'keep blocker')
            sheet.write_dynamic_array_formula('E1', '=_xlfn.ANCHORARRAY(B1)')
            sheet.write_formula('H1', '=SUM(_xlfn.ANCHORARRAY(B1))')
            sheet.write_dynamic_array_formula('J1', '=SEQUENCE(1)+VALUE("not a number")')
        fixture = Path(__file__).parent / 'fixtures'
        blocked = self.root / 'blocked-result.xlsx'
        before = source.read_bytes()
        transfer_formula_caches(source, fixture / 'spill-propagation-blocked.xlsx', blocked)
        self.assertEqual(source.read_bytes(), before)
        audit = office.inspect_workbook(blocked)
        self.assertEqual({error['address']: error['error'] for error in audit['errors']}, {
            "'Errors'!B1": '#SPILL!', "'Errors'!E1": '#SPILL!', "'Errors'!H1": '#SPILL!', "'Errors'!J1": '#VALUE!'})
        with ZipFile(source) as original, ZipFile(blocked) as archive:
            root = ET.fromstring(archive.read('xl/worksheets/sheet1.xml'))
            old = ET.fromstring(original.read('xl/worksheets/sheet1.xml'))
            errors = error_value_metadata(archive)
            for address in ('B1', 'E1', 'H1', 'J1'):
                self.assertEqual(cell_at(root, address).findtext('s:f', namespaces=NS), cell_at(old, address).findtext('s:f', namespaces=NS))
            self.assertIn(('errorType', 'i', '8'), errors[cell_at(root, 'B1').get('vm')])
            self.assertIn(('colOffset', 'i', '1'), errors[cell_at(root, 'B1').get('vm')])
            self.assertIn(('rwOffset', 'i', '2'), errors[cell_at(root, 'B1').get('vm')])
            self.assertIn(('propagated', 'b', '1'), errors[cell_at(root, 'E1').get('vm')])
            self.assertEqual(cell_at(root, 'E1').get('vm'), cell_at(root, 'H1').get('vm'))
            self.assertIsNone(cell_at(root, 'J1').get('vm'))
            self.assertEqual(cell_at(root, 'J1').findtext('s:v', namespaces=NS), '#VALUE!')
            workbook = ET.fromstring(archive.read('xl/workbook.xml'))
            properties = workbook.find('s:calcPr', NS)
            self.assertEqual(properties.get('calcMode'), 'manual')
            with ZipFile(fixture / 'spill-propagation-blocked.xlsx') as calculated:
                expected = ET.fromstring(calculated.read('xl/workbook.xml')).find('s:calcPr', NS)
                self.assertEqual(properties.get('calcId'), expected.get('calcId'))
            self.assertIsNotNone(workbook.find('.//{http://schemas.microsoft.com/office/spreadsheetml/2018/calcfeatures}feature[@name="microsoft.com:RD"]'))
            self.assertEqual(archive.read('xl/styles.xml'), original.read('xl/styles.xml'))
        cleared, unblocked = self.root / 'blocker-cleared.xlsx', self.root / 'unblocked-result.xlsx'
        edit_inputs(blocked, cleared, [{'sheet': 'Errors', 'cell': 'C2', 'value': None}])
        transfer_formula_caches(cleared, fixture / 'spill-propagation-unblocked.xlsx', unblocked)
        with ZipFile(unblocked) as archive:
            root = ET.fromstring(archive.read('xl/worksheets/sheet1.xml'))
            for address in ('B1', 'E1', 'H1'):
                self.assertIsNone(cell_at(root, address).get('vm'))
            self.assertEqual(cell_at(root, 'H1').findtext('s:v', namespaces=NS), '21')
            self.assertEqual(cell_at(root, 'J1').findtext('s:v', namespaces=NS), '#VALUE!')

    def test_collabora_spill_probe_identifies_only_confirmed_errors_and_preserves_original(self):
        from lxml import etree as ET
        from workbook_cache import needs_spill_probe
        from workbook_ooxml import NS
        source = self.root / 'source.xlsx'
        shutil.copyfile(Path(__file__).parent / 'fixtures/spill-propagation-blocked.xlsx', source)
        destination = self.root / 'existing.xlsx'
        destination.write_bytes(b'existing')
        before = source.read_bytes()
        self.assertFalse(needs_spill_probe(self.workbook('normal.xlsx')))

        def engine(copied, candidate, args, work):
            # Collabora emits the Excel fallback token but omits the rich-error references.
            with ZipFile(copied) as original, ZipFile(candidate, 'w', ZIP_DEFLATED) as output:
                for name in original.namelist():
                    data = original.read(name)
                    if name == 'xl/worksheets/sheet1.xml':
                        root = ET.fromstring(data)
                        for cell in root.findall('.//s:c[@vm]', NS):
                            del cell.attrib['vm']
                        data = ET.tostring(root)
                    output.writestr(name, data)
            self.assertTrue(needs_spill_probe(candidate))
            (work / 'converted').mkdir()
            with ZipFile(work / 'converted' / copied.with_suffix('.ods').name, 'w') as probe:
                probe.writestr('content.xml', b'''<office:document-content
                    xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
                    xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"
                    xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"
                    xmlns:calcext="urn:org:documentfoundation:names:experimental:calc:xmlns:calcext:1.0">
                    <office:body><office:spreadsheet><table:table table:name="Errors">
                    <table:table-row><table:table-cell/>
                    <table:table-cell calcext:value-type="error"><text:p>#SPILL!</text:p></table:table-cell>
                    <table:table-cell table:number-columns-repeated="2"/>
                    <table:table-cell calcext:value-type="error"><text:p>#SPILL!</text:p></table:table-cell>
                    <table:table-cell table:number-columns-repeated="2"/>
                    <table:table-cell calcext:value-type="error"><text:p>#SPILL!</text:p></table:table-cell>
                    <table:table-cell/><table:table-cell calcext:value-type="error"><text:p>Err:502</text:p></table:table-cell>
                    </table:table-row></table:table></office:spreadsheet></office:body></office:document-content>''')
            return {'name': 'Collabora Office'}

        args = argparse.Namespace(file=str(source), output=str(destination), command='recalc', timeout=10)
        with patch.object(office, 'engine_convert', engine):
            result = office.convert(args)
        self.assertFalse(result['committed'])
        self.assertEqual(result['status'], 'errors_found')
        self.assertEqual(source.read_bytes(), before)
        self.assertEqual(destination.read_bytes(), b'existing')
        self.assertEqual({item['address']: item['error'] for item in result['audit']['errors']}, {
            "'Errors'!B1": '#SPILL!', "'Errors'!E1": '#SPILL!', "'Errors'!H1": '#SPILL!', "'Errors'!J1": '#VALUE!'})
        self.assertEqual([f['value'] for f in result['audit']['formulas']], ['#SPILL!', '#SPILL!', '#SPILL!', '#VALUE!'])

    def test_collabora_spill_probe_resolves_repeated_rows_and_columns_but_not_literal_strings(self):
        from workbook_cache import collabora_spill_errors
        probe = self.root / 'errors.ods'
        with ZipFile(probe, 'w') as archive:
            archive.writestr('content.xml', b'''<o:document-content
                xmlns:o="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
                xmlns:t="urn:oasis:names:tc:opendocument:xmlns:table:1.0"
                xmlns:x="urn:oasis:names:tc:opendocument:xmlns:text:1.0"
                xmlns:c="urn:org:documentfoundation:names:experimental:calc:xmlns:calcext:1.0">
                <o:body><o:spreadsheet><t:table t:name="Other"/>
                <t:table t:name="Errors"><t:table-row t:number-rows-repeated="999999"/>
                <t:table-row-group><t:table-row t:number-rows-repeated="2">
                <t:covered-table-cell/><t:table-cell t:number-columns-repeated="2" c:value-type="error">
                <x:p><x:span>#SPILL!</x:span></x:p></t:table-cell>
                <t:table-cell c:value-type="string"><x:p>#SPILL!</x:p></t:table-cell>
                </t:table-row></t:table-row-group></t:table></o:spreadsheet></o:body></o:document-content>''')
        candidates = {'Other': ['B1000000'], 'Errors': ['B999999', 'A1000000', 'B1000000', 'C1000001', 'D1000001']}
        self.assertEqual(collabora_spill_errors(probe, candidates), {('Errors', 'B1000000'), ('Errors', 'C1000001')})

    def test_sparse_range_index_matches_excel_cells_and_overlapping_merge_anchors(self):
        from workbook_ooxml import CellRanges, addresses
        refs = ['B2:F8', 'A5:D9', 'D5:D5', 'K1:M1']
        for exclude in (False, True):
            expected = set()
            for ref in refs:
                points = list(addresses(ref))
                expected.update(points[1:] if exclude else points)
            index = CellRanges(refs, exclude_anchors=exclude)
            self.assertEqual({p for p in addresses('A1:N11') if p in index}, expected)
        full = CellRanges(['B2:XFD1048576'], exclude_anchors=True)
        self.assertNotIn('B2', full)
        self.assertNotIn('A1048576', full)
        self.assertIn('C2', full)
        self.assertIn('B3', full)
        self.assertIn('XFD1048576', full)

    def test_workbook_parts_disable_external_resolution_and_reject_dtds(self):
        from lxml import etree
        from workbook_ooxml import parse_workbook_xml
        with patch('workbook_ooxml.ET.XMLParser', wraps=etree.XMLParser) as parser:
            self.assertEqual(parse_workbook_xml(b'<root/>').tag, 'root')
            parser.assert_called_once_with(resolve_entities=False, load_dtd=False, no_network=True)
        for declaration in ('<!ENTITY label "example">', '<!ENTITY label SYSTEM "urn:hbs:test:unused">'):
            with self.subTest(declaration=declaration):
                with self.assertRaisesRegex(ValueError, 'DTD'):
                    parse_workbook_xml(f'<!DOCTYPE root [{declaration}]><root>&label;</root>'.encode())
        source = self.workbook()
        candidate = self.root / 'with-dtd.xlsx'
        output = self.root / 'existing.xlsx'
        output.write_bytes(b'previous output')
        with ZipFile(source) as archive, ZipFile(candidate, 'w') as target:
            for info in archive.infolist():
                content = archive.read(info)
                if info.filename == 'xl/worksheets/sheet1.xml':
                    content = etree.tostring(parse_workbook_xml(content), doctype='<!DOCTYPE worksheet>')
                target.writestr(info, content)
        with self.assertRaisesRegex(ValueError, 'DTD'):
            office.inspect(candidate)
        with self.assertRaisesRegex(ValueError, 'DTD'):
            office.edit_inputs(candidate, output, [{'sheet': 'Sheet', 'cell': 'B1', 'value': 1}])
        self.assertEqual(output.read_bytes(), b'previous output')

    def test_implicit_coordinates_comments_and_missing_sheet_data(self):
        from lxml import etree
        from workbook_ooxml import NS, TAG, SheetCells, parse_workbook_xml, sheet_bytes
        root = parse_workbook_xml(f"""<worksheet xmlns="{NS['s']}"><dimension ref="D4"/>
            <sheetData><!--note--><row r="4"><c r="D4"/><!--cell--><c s="3"/></row>
            <row><c/></row></sheetData></worksheet>""".encode())
        cells = SheetCells(root)
        self.assertEqual(cells.at('E4').get('s'), '3')
        before = cells.at('A5')
        cells.at('B2')
        cells.at('B4')
        cells.flush()
        self.assertIs(cells.at('A5'), before)
        sheet = etree.fromstring(sheet_bytes(root))
        self.assertEqual(sheet.xpath('//s:c/@r', namespaces=NS), ['B2', 'B4', 'D4', 'E4', 'A5'])
        self.assertEqual([node.text for node in sheet.xpath('//comment()')], ['note', 'cell'])
        self.assertEqual(sheet.find(TAG + 'dimension').get('ref'), 'A2:E5')
        empty = parse_workbook_xml(f'<worksheet xmlns="{NS["s"]}"><cols/><mergeCells/></worksheet>'.encode())
        cells = SheetCells(empty)
        cells.flush()
        self.assertIsNone(empty.find(TAG + 'sheetData'))
        cells.at('A1')
        cells.flush()
        self.assertEqual([node.tag for node in empty], [TAG + name for name in ('cols', 'sheetData', 'mergeCells')])

    def test_indexed_cells_preserve_coordinate_order_original_nodes_and_extension_tail(self):
        from lxml import etree as ET
        from workbook_ooxml import NS, TAG, SheetCells
        root = ET.Element(TAG + 'worksheet')
        data = ET.SubElement(root, TAG + 'sheetData')
        first = ET.SubElement(data, TAG + 'row', r='2', customFormat='1')
        original = ET.SubElement(first, TAG + 'c', r='C2', s='3')
        extension = ET.SubElement(first, TAG + 'extLst')
        last = ET.SubElement(data, TAG + 'row', r='9')
        cells = SheetCells(root)
        self.assertIs(cells.at('C2', '7'), original)
        inserted = cells.at('J5', '11')
        self.assertIs(cells.at('J5', '12'), inserted)
        for address in ('F7', 'A1', 'A5', 'E2', 'A2', 'B6'):
            cells.at(address)
        cells.flush()
        self.assertEqual([r.get('r') for r in data], ['1', '2', '5', '6', '7', '9'])
        self.assertIs(data[-1], last)
        self.assertEqual([c.get('r') for c in first.findall('s:c', NS)], ['A2', 'C2', 'E2'])
        self.assertIs(first[-1], extension)
        self.assertEqual(first.get('customFormat'), '1')
        self.assertEqual(inserted.get('s'), '11')
        self.assertEqual(original.get('s'), '3')

    def test_input_edit_keeps_dynamic_metadata_and_clears_stale_caches(self):
        from workbook_inputs import edit_inputs
        from openpyxl import load_workbook
        source = self.array_workbook('edit-source.xlsx', [1, 2, 3], input_value=3)
        original_bytes = source.read_bytes()
        output = self.root / 'edited.xlsx'
        result = edit_inputs(source, output, [{'sheet': '预算', 'cell': 'A1', 'value': 5}, {'sheet': '预算', 'cell': 'G1', 'value': '=这只是文本'}])
        self.assertTrue(result['requiresRecalculation'])
        self.assertEqual(source.read_bytes(), original_bytes)
        with ZipFile(source) as original, ZipFile(output) as edited:
            for part in original.namelist():
                if part not in {'xl/worksheets/sheet1.xml', 'xl/workbook.xml'}:
                    self.assertEqual(edited.read(part), original.read(part), part)
        audit = office.inspect_workbook(output)
        self.assertEqual(audit['status'], 'unverified')
        self.assertEqual(audit['dynamicArrays'], [
            {'sheet': '预算', 'cell': 'B1', 'range': 'B1:B3', 'formula': '_xlfn.SEQUENCE(A1)'},
            {'sheet': '预算', 'cell': 'D1', 'range': 'D1', 'formula': 'SUM(_xlfn.ANCHORARRAY(B1))'},
        ])
        book = load_workbook(output)
        self.assertEqual(book['预算']['A1'].value, 5)
        self.assertEqual(book['预算']['G1'].value, '=这只是文本')
        self.assertEqual(book['预算']['G1'].data_type, 's')
        self.assertEqual(book.calculation.calcMode, 'manual')
        self.assertEqual(book['预算']['B1'].value.text, '=_xlfn.SEQUENCE(A1)')
        self.assertEqual(len(book['预算'].tables), 1)
        book.close()
        before = output.read_bytes()
        with self.assertRaisesRegex(ValueError, '只修改输入值'):
            edit_inputs(output, output, [{'sheet': '预算', 'cell': 'B2', 'value': 42}])
        self.assertEqual(output.read_bytes(), before)

    def test_input_edit_preserves_concurrently_changed_output(self):
        import workbook_inputs
        source = self.array_workbook('race-source.xlsx', [1, 2, 3])
        output = self.root / 'race-output.xlsx'
        output.write_bytes(b'previous')
        digest = workbook_inputs.digest
        calls = 0
        def observe(path):
            nonlocal calls
            calls += 1
            if calls == 3:
                output.write_bytes(b'newer user version')
            return digest(path)
        with patch.object(workbook_inputs, 'digest', side_effect=observe):
            with self.assertRaisesRegex(RuntimeError, '未覆盖'):
                workbook_inputs.edit_inputs(source, output, [{'sheet': '预算', 'cell': 'A1', 'value': 7}])
        self.assertEqual(output.read_bytes(), b'newer user version')

    def test_recalculation_does_not_replace_source_changed_during_cache_transfer(self):
        source = self.array_workbook('changed-during-transfer.xlsx', [1, 2, 3])
        newer = self.array_workbook('newer-user-version.xlsx', [1, 2, 3], input_value=8).read_bytes()
        output = self.root / 'stale-output.xlsx'
        args = argparse.Namespace(file=str(source), output=str(output), command='recalc', timeout=10)
        transfer = office.transfer_formula_caches
        def engine(copied, candidate, *_):
            shutil.copyfile(copied, candidate)
            return {'name': 'fixture'}
        def changed(original, calculated, preserved):
            transfer(original, calculated, preserved)
            source.write_bytes(newer)
        with patch.object(office, 'engine_convert', engine), patch.object(office, 'transfer_formula_caches', changed):
            with self.assertRaisesRegex(RuntimeError, 'changed'):
                office.convert(args)
        self.assertEqual(source.read_bytes(), newer)
        self.assertFalse(output.exists())

if __name__ == '__main__':
    unittest.main()
