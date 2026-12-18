# SPDX-License-Identifier: MPL-2.0
"""Synthetic documents for the opt-in HBS native/Office acceptance run."""
from pathlib import Path
import sys
import json
from docx import Document
from docx.shared import Inches, Pt
from openpyxl import Workbook, load_workbook
from openpyxl.chart import BarChart, Reference
from pptx import Presentation
from pptx.util import Inches as SlideInches, Pt as SlidePt

root = Path(sys.argv[1]).resolve()
root.mkdir(parents=True, exist_ok=True)

document = Document()
document.styles['Normal'].font.name = 'Arial'
document.styles['Normal'].font.size = Pt(11)
document.add_heading('Office acceptance report', 0)
document.add_paragraph('Synthetic data for the HBS document workflow.')
paragraph = document.add_paragraph()
paragraph.add_run('Result: ').bold = True
paragraph.add_run('Draft')
table = document.add_table(rows=1, cols=2)
table.style = 'Light Shading Accent 1'
table.rows[0].cells[0].text = 'Item'
table.rows[0].cells[1].text = 'Value'
for name, value in [('Product A', '30'), ('Product B', '60'), ('Total', '90')]:
    cells = table.add_row().cells
    cells[0].text, cells[1].text = name, value
document.sections[0].header.paragraphs[0].text = 'HBS synthetic acceptance'
document.save(root / 'source.docx')
document = Document(root / 'source.docx')
document.paragraphs[2].runs[1].text = 'Verified content after editing'
document.save(root / 'report.docx')
edited = Document(root / 'report.docx')
assert edited.paragraphs[2].runs[0].bold
assert edited.paragraphs[2].runs[1].text == 'Verified content after editing'
assert edited.sections[0].header.paragraphs[0].text == 'HBS synthetic acceptance'

workbook = Workbook()
sheet = workbook.active
sheet.title = 'Budget'
for row in [['Product', 'Units', 'Price', 'Revenue'], ['A', 10, 2, '=B2*C2'], ['B', 20, 3, '=B3*C3'], ['Total', None, None, '=SUM(D2:D3)']]:
    sheet.append(row)
for column in ['A', 'B', 'C', 'D']:
    sheet.column_dimensions[column].width = 18
chart = BarChart()
chart.title = 'Revenue by product'
chart.add_data(Reference(sheet, min_col=4, min_row=1, max_row=3), titles_from_data=True)
chart.set_categories(Reference(sheet, min_col=1, min_row=2, max_row=3))
sheet.add_chart(chart, 'A7')
sheet.print_area = 'A1:H22'
sheet.sheet_properties.pageSetUpPr.fitToPage = True
sheet.page_setup.orientation = 'landscape'
sheet.page_setup.paperSize = sheet.PAPERSIZE_A4
sheet.page_setup.fitToWidth = 1
sheet.page_setup.fitToHeight = 1
workbook.save(root / 'source.xlsx')
workbook = load_workbook(root / 'source.xlsx')
workbook['Budget']['B2'] = 15
workbook.save(root / 'budget.xlsx')
workbook['Budget']['D2'] = '=1/0'
workbook.save(root / 'errors.xlsx')

presentation = Presentation()
presentation.slide_width = SlideInches(13.333)
presentation.slide_height = SlideInches(7.5)
slide = presentation.slides.add_slide(presentation.slide_layouts[0])
slide.shapes.title.text = 'Quarterly review'
slide.placeholders[1].text = 'Synthetic HBS acceptance deck'
slide = presentation.slides.add_slide(presentation.slide_layouts[1])
slide.shapes.title.text = 'Verified calculations'
slide.placeholders[1].text = 'Product A: 15 units x 2 = 30\nProduct B: 20 units x 3 = 60\nTotal revenue: 90'
slide = presentation.slides.add_slide(presentation.slide_layouts[1])
slide.shapes.title.text = 'Verification steps'
slide.placeholders[1].text = 'Read the source\nApply the requested edit\nRecalculate and render\nInspect actual output'
for slide in presentation.slides:
    for shape in slide.shapes:
        if shape.has_text_frame:
            for paragraph in shape.text_frame.paragraphs:
                for run in paragraph.runs:
                    run.font.name = 'Arial'
                    run.font.size = SlidePt(28 if shape != slide.shapes.title else 36)
presentation.save(root / 'source.pptx')
presentation = Presentation(root / 'source.pptx')
presentation.slides[0].shapes.title.text = 'Quarterly review after editing'
presentation.save(root / 'slides.pptx')
assert len(Presentation(root / 'slides.pptx').slides) == 3
print(json.dumps({'createdAndEdited': ['report.docx', 'budget.xlsx', 'slides.pptx'], 'expectedTotal': 90, 'errorFixture': 'errors.xlsx'}))

# Intentionally stale caches and manual calculation exercise the renderer's hard
# recalculation policy; source formula/calc-mode behavior must survive transfer.
import xlsxwriter
with xlsxwriter.Workbook(root / 'stale-formulas.xlsx', {'use_future_functions': True}) as book:
    book.set_calc_mode('manual')
    sheet = book.add_worksheet('Formulas')
    sheet.write('A1', 5)
    sheet.write('A2', 8)
    sheet.write_formula('B1', '=SUM(A1:A2)', None, 999)
    sheet.write_formula('B2', '=LET(_xlpm.x,2,_xlpm.x+3)', None, 0)

# Real OOXML dynamic metadata and old cached ranges must survive input edits.
with xlsxwriter.Workbook(root / 'dynamic-inputs.xlsx') as book:
    sheet = book.add_worksheet('Dynamic')
    sheet.write('A1', 3)
    sheet.write_dynamic_array_formula('B1:B3', '=SEQUENCE(A1)', None, 1)
    sheet.write('B2', 2)
    sheet.write('B3', 3)
    sheet.write_formula('D1', '=SUM(_xlfn.ANCHORARRAY(B1))', None, 6)
    sheet.write_formula('D2', '=ROWS(_xlfn.ANCHORARRAY(B1))', None, 3)
    sheet.write_dynamic_array_formula('F1:F3', '=_xlfn.ANCHORARRAY(B1)*2', None, 2)
    sheet.write('F2', 4)
    sheet.write('F3', 6)
