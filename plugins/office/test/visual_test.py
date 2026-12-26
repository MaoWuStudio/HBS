# SPDX-License-Identifier: MPL-2.0
"""Theme, conditional style and nested-group evidence independent of a local renderer."""
import os
from pathlib import Path
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'runtime'))

from docx.oxml import OxmlElement
from docx.oxml.ns import qn as word_name
from lxml import etree as ET
from openpyxl.formatting.rule import CellIsRule, ColorScaleRule, FormulaRule, IconSetRule
from openpyxl.styles import Color, Font, PatternFill
from pptx.enum.dml import MSO_THEME_COLOR
from pptx.enum.shapes import MSO_SHAPE
from pptx.oxml.ns import qn
from pptx.util import Pt

import hbs_artifact as art


class VisualTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(temp.name)

    def test_theme_index_and_tint_keep_authored_style_distinct(self):
        with art.create('theme.xlsx') as book:
            cell = book.active['B2']
            cell.value = 0
            cell.font = Font(color=Color(theme=1, tint=.95), size=11)
            cell.fill = PatternFill('solid', fgColor=Color(theme=0))
            cell = book.active['B3']
            cell.value = 10
            cell.font = Font(color=Color(indexed=8), size=11)
            cell.fill = PatternFill('solid', fgColor=Color(theme=0))
        report = art.open('theme.xlsx').region('Sheet', 'B2:B3')
        style = report['styles'][report['cellStyles']['B2']]
        self.assertEqual(style['color'], {'theme': '1', 'tint': '0.95'})
        self.assertEqual(style['foreground'], 'F2F2F2')
        self.assertEqual(style['background'], 'FFFFFF')
        issue, = report['issues']
        self.assertEqual(issue['cell'], 'B2')
        self.assertFalse(issue['conditional'])

    def test_condition_wins_per_attribute_and_stop_skips_lower_priorities(self):
        with art.create('rules.xlsx') as book:
            sheet = book.active
            for row in [('A', 2), ('B', 6), ('C', 12), ('D', 18)]:
                sheet.append(row)
            for cell in sheet['B']:
                cell.font = Font(color='FFFFFF', size=11)
                cell.fill = PatternFill('solid', fgColor='FFFFFF')
            sheet['E1'] = 10
            add = sheet.conditional_formatting.add
            add('B1:B4', FormulaRule(formula=['$B1>$E$1'], font=Font(color=Color(theme=1)), stopIfTrue=True))
            add('B1:B4', CellIsRule(operator='lessThan', formula=['5'], font=Font(color='FAFAFA')))
            add('B1:B4', CellIsRule(operator='between', formula=['0', '10'], font=Font(color='222222'),
                                    fill=PatternFill('solid', bgColor='EFEFEF')))
        query = art.open('rules.xlsx').region('Sheet', 'B1:B3')
        self.assertEqual(query['conditionalCells']['B1']['priorities'], ['2', '3'])
        self.assertEqual(query['conditionalCells']['B1']['foreground'], 'FAFAFA')
        self.assertEqual(query['conditionalCells']['B1']['background'], 'EFEFEF')
        self.assertEqual(query['conditionalCells']['B3']['priorities'], ['1'])
        self.assertNotIn('B4', query['conditionalCells'])
        self.assertEqual([i['cell'] for i in query['issues']], ['B1'])
        self.assertEqual(query['unverifiedConditionalFormats'], [])

    def test_unresolved_condition_is_distinct_from_a_pass(self):
        with art.create('custom.xlsx') as book:
            sheet = book.active
            sheet['A1'] = 'Flag'
            sheet['A1'].font = Font(color='FFFFFF')
            sheet['A1'].fill = PatternFill('solid', fgColor='FFFFFF')
            sheet['B2'] = 2
            sheet.conditional_formatting.add('A1', FormulaRule(formula=['INDIRECT("B2")=2'], font=Font(color='002266')))
            sheet.conditional_formatting.add('B2:B12', IconSetRule('3Arrows', 'percent', [0, 33, 66]))
        query = art.open('custom.xlsx').region('Sheet', 'A1:B4')
        self.assertEqual(query['conditionalCells'], {})
        self.assertEqual(query['issues'], [])
        self.assertEqual([i['type'] for i in query['unverifiedConditionalFormats']], ['expression', 'iconSet'])

    def test_scale_uses_all_cells_in_its_own_ranges(self):
        with art.create('scale.xlsx') as book:
            sheet = book.active
            for index, value in enumerate([0, 20, 100, 1000], 1):
                sheet.cell(index, 1).value = value
            sheet.conditional_formatting.add('A1:A3', ColorScaleRule(start_type='min', start_color='000000',
                mid_type='percentile', mid_value=50, mid_color='8044ED', end_type='max', end_color='FFFFFF'))
        query = art.open('scale.xlsx').region('Sheet', 'A2')
        self.assertEqual(query['conditionalCells']['A2']['background'], '8044ED')
        self.assertEqual(query['unverifiedConditionalFormats'], [])

    def test_word_theme_beats_fallback_rgb_and_uses_paragraph_shading(self):
        with art.create('colors.docx') as doc:
            paragraph = doc.add_paragraph()
            props = paragraph.add_run('Theme color')._r.get_or_add_rPr()
            color = OxmlElement('w:color')
            color.set(word_name('w:val'), '000000')
            color.set(word_name('w:themeColor'), 'text1')
            color.set(word_name('w:themeTint'), '0A')
            props.append(color)
            shade = OxmlElement('w:shd')
            shade.set(word_name('w:val'), 'clear')
            shade.set(word_name('w:themeFill'), 'background1')
            shade.set(word_name('w:fill'), 'FFFFFF')
            paragraph._p.get_or_add_pPr().append(shade)
        issue, = art.open('colors.docx').inspect()['designIssues']
        self.assertEqual(issue['foreground'], 'F5F5F5')
        self.assertEqual(issue['background'], 'FFFFFF')

    def test_theme_and_luminance_in_ppt_and_transparency_unknown(self):
        with art.create('colors.pptx') as ppt:
            slide = ppt.slides.add_slide(ppt.slide_layouts[6])
            for i in range(2):
                shape = slide.shapes.add_textbox(0, 1000000 * i, 3000000, 1000000)
                shape.fill.solid()
                shape.fill.fore_color.theme_color = MSO_THEME_COLOR.ACCENT_1
                shape.text = 'Review me'
                run = shape.text_frame.paragraphs[0].runs[0]
                run.font.size = Pt(12)
                run.font.color.theme_color = MSO_THEME_COLOR.ACCENT_1
                run.font.color.brightness = .1
                if i:
                    clr = shape.element.xpath('./p:spPr/a:solidFill/a:schemeClr')[0]
                    ET.SubElement(clr, qn('a:alpha'), val='30000')
        slide, = art.open('colors.pptx').slides()
        issue, = slide['typographyIssues']
        self.assertEqual(issue['shape'], slide['shapes'][0]['id'])
        self.assertLess(issue['ratio'], 2)
        self.assertNotIn('minContrastRatio', slide['shapes'][1])

    def test_nested_frame_maps_local_coordinates_and_respects_z_order(self):
        with art.create('groups.pptx') as ppt:
            slide = ppt.slides.add_slide(ppt.slide_layouts[6])
            group = slide.shapes.add_group_shape()
            nested = group.shapes.add_group_shape()
            rect = nested.shapes.add_shape(MSO_SHAPE.RECTANGLE, 100, 200, 300, 200)
            rect.fill.solid()
            rect.fill.fore_color.theme_color = MSO_THEME_COLOR.ACCENT_2
            label = nested.shapes.add_textbox(150, 220, 100, 30)
            label.text = 'Covered'
            group.left, group.top, group.width, group.height = 1000, 2000, 600, 400
            group.element.find(qn('p:grpSpPr') + '/' + qn('a:xfrm')).set('flipH', '1')
            cover = slide.shapes.add_shape(MSO_SHAPE.RECTANGLE, 1290, 2030, 220, 100)
            cover.fill.solid()
            cover.fill.fore_color.theme_color = MSO_THEME_COLOR.ACCENT_2
        doc = art.open('groups.pptx')
        slide, = doc.slides()
        self.assertEqual(doc.summary()['shapeCount'], 2)
        self.assertEqual(doc.summary()['groupMemberCount'], 2)
        member = slide['groupMembers'][1]
        self.assertEqual(member['groupPath'], [group.shape_id, nested.shape_id])
        self.assertEqual([member[k] for k in ('left', 'top', 'width', 'height')], [1300, 2040, 200, 60])
        issue, = slide['groupIssues']
        self.assertEqual(issue['type'], 'possible_group_occlusion')
        self.assertEqual(issue['coveredBy'], cover.shape_id)
        after = doc.edit([dict(slide=1, shape=label.shape_id, old='Covered', new='Hidden')], output='updated.pptx')
        self.assertEqual(after.slides()[0]['groupMembers'][1]['text'], 'Hidden')

    def test_rotated_group_and_zero_extent_report_bounds_separately(self):
        with art.create('rotated.pptx') as ppt:
            slide = ppt.slides.add_slide(ppt.slide_layouts[6])
            group = slide.shapes.add_group_shape()
            group.shapes.add_textbox(0, 0, 400, 100).text = 'Rotated'
            group.rotation = 90
            other = slide.shapes.add_group_shape()
            other.shapes.add_textbox(0, 200, 300, 200).text = 'No bounds'
            other.element.find(qn('p:grpSpPr') + '/' + qn('a:xfrm') + '/' + qn('a:chExt')).set('cy', '0')
        slide, = art.open('rotated.pptx').slides()
        rotated, unknown = slide['groupMembers']
        self.assertEqual([rotated[k] for k in ('left', 'top', 'width', 'height')], [150, -150, 100, 400])
        self.assertIsNone(unknown['outsideSlide'])
        self.assertEqual([i['type'] for i in slide['groupIssues']], ['group_member_outside_slide', 'unknown_group_bounds'])


if __name__ == '__main__':
    unittest.main()
