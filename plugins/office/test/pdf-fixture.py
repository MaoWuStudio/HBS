# SPDX-License-Identifier: MPL-2.0
"""Synthetic PDF acceptance documents; no user documents or paid model calls."""
from contextlib import closing
import json
from pathlib import Path
import sys

from pypdf import PdfReader, PdfWriter
import pypdfium2 as pdfium
from reportlab.pdfgen import canvas
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.lib.utils import ImageReader


def create(root, font):
    root = Path(root)
    root.mkdir(parents=True, exist_ok=True)
    pdfmetrics.registerFont(TTFont('AcceptanceCjk', str(font)))
    source = root / 'source 中文.pdf'
    c = canvas.Canvas(str(source), pagesize=(595, 842))
    c.setTitle('PDF acceptance report')
    c.setFillColorRGB(0.1, 0.2, 0.35)
    c.setFont('AcceptanceCjk', 28)
    c.drawString(48, 770, '鸿宝书 PDF 验证')
    c.setFont('AcceptanceCjk', 18)
    c.drawString(48, 720, '中文字体、分页与表格检查')
    c.setFont('Helvetica', 20)
    c.drawString(48, 670, 'INVOICE TOTAL 90')
    c.setFont('AcceptanceCjk', 17)
    for index, row in enumerate([('项目', '数量', '金额'), ('测试文档', '2', '30'), ('图表检查', '3', '60'), ('合计', '5', '90')]):
        y = 590 - index * 48
        for x, text in zip([60, 300, 440], row):
            c.drawString(x, y, text)
        c.line(48, y - 15, 548, y - 15)
    c.setFont('Helvetica', 10)
    c.drawString(48, 45, 'Page 1 / 2')
    c.showPage()
    c.setFont('AcceptanceCjk', 25)
    c.drawString(48, 770, '第二页：页面顺序验证')
    c.setFont('Helvetica', 20)
    c.drawString(48, 700, 'SECOND PAGE - PRESERVED')
    c.save()

    original = PdfReader(source)
    merged = PdfWriter()
    merged.append(original)
    merged.append(original, pages=[0])
    merged.write(root / 'merged.pdf')
    split = PdfWriter()
    split.append(PdfReader(root / 'merged.pdf'), pages=[1])
    split.write(root / 'selected-page.pdf')

    form_path = root / 'form.pdf'
    c = canvas.Canvas(str(form_path), pagesize=(595, 842))
    c.setFont('Helvetica-Bold', 24)
    c.drawString(48, 770, 'Acceptance form')
    c.setFont('Helvetica', 12)
    c.drawString(48, 710, 'Name')
    c.acroForm.textfield(name='name', x=120, y=695, width=300, height=30, value='Before')
    c.drawString(48, 650, 'Approved')
    c.acroForm.checkbox(name='approved', x=120, y=645, checked=False, buttonStyle='check')
    c.showPage()
    c.save()
    writer = PdfWriter()
    writer.clone_document_from_reader(PdfReader(form_path))
    writer.update_page_form_field_values(None, {'name': 'HBS Verified', 'approved': '/Yes'}, auto_regenerate=False)
    writer.write(root / 'filled-form.pdf')

    encrypted = PdfWriter()
    encrypted.clone_document_from_reader(original)
    encrypted.encrypt('acceptance-secret', algorithm='AES-256')
    encrypted.write(root / 'encrypted.pdf')
    (root / 'password.txt').write_text('acceptance-secret', encoding='utf-8')

    with pdfium.PdfDocument(source) as document:
        with closing(document[0]) as page, closing(page.render(scale=2)) as bitmap, bitmap.to_pil() as image:
            c = canvas.Canvas(str(root / 'scan.pdf'), pagesize=(595, 842))
            c.drawImage(ImageReader(image), 0, 0, width=595, height=842)
            c.save()
    return {'source': str(source), 'pageCount': 2, 'total': 90, 'font': str(font)}


if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    print(json.dumps(create(sys.argv[1], sys.argv[2]), ensure_ascii=False))
