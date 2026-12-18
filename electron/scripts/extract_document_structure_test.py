# SPDX-License-Identifier: MPL-2.0
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from pptx import Presentation
from pptx.util import Inches


SCRIPT = Path(__file__).with_name('extract_document_structure.py')
ARTIFACTS = SCRIPT.parents[2] / '.tmp' / 'test-artifacts'


class DocumentStructureTests(unittest.TestCase):
    def test_pptx_cli_keeps_first_shape_body_groups_tables_notes_and_original(self):
        ARTIFACTS.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix='document-structure-', dir=ARTIFACTS) as directory:
            root = Path(directory)
            source = root / 'source.pptx'
            presentation = Presentation()
            slide = presentation.slides.add_slide(presentation.slide_layouts[6])
            slide.shapes.add_textbox(Inches(1), Inches(1), Inches(4), Inches(1)).text = 'TITLE\nIMPORTANT BODY\vSoft line'
            group = slide.shapes.add_group_shape()
            nested = group.shapes.add_group_shape()
            nested.shapes.add_textbox(Inches(1), Inches(2), Inches(4), Inches(1)).text = 'GROUP TEXT'
            table_shape = slide.shapes.add_table(2, 2, Inches(1), Inches(3), Inches(4), Inches(1))
            group.shapes.add_group_shape([table_shape])
            table = table_shape.table
            for row, texts in zip(table.rows, [('Name', 'Value'), ('Budget', '100')]):
                for cell, text in zip(row.cells, texts):
                    cell.text = text
            slide.notes_slide.notes_text_frame.text = 'Presenter notes'
            presentation.save(source)
            original = source.read_bytes()
            output_json, output_md = root / 'result.json', root / 'result.md'
            subprocess.run([sys.executable, '-B', str(SCRIPT), '--input', str(source), '--json-output', str(output_json), '--md-output', str(output_md)], check=True, capture_output=True)
            result = json.loads(output_json.read_text(encoding='utf-8'))
            slide_result = result['slides'][0]
            self.assertEqual(slide_result['title'], 'TITLE')
            self.assertEqual(slide_result['textBlocks'], ['TITLE\nIMPORTANT BODY\nSoft line', 'GROUP TEXT\n\nName\tValue\nBudget\t100'])
            self.assertEqual(slide_result['bodyText'], 'IMPORTANT BODY\nSoft line\n\nGROUP TEXT\n\nName\tValue\nBudget\t100')
            markdown = output_md.read_text(encoding='utf-8')
            for value in ['IMPORTANT BODY', 'Soft line', 'GROUP TEXT', 'Name\tValue', 'Budget\t100', 'Presenter notes']:
                self.assertIn(value, markdown)
                self.assertIn(' '.join(value.split()), result['excerpt'])
            self.assertEqual(source.read_bytes(), original)


if __name__ == '__main__':
    unittest.main()
