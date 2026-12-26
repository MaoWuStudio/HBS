# SPDX-License-Identifier: MPL-2.0
"""Opt-in public file regressions. Use --sources DIR. No connection or model required."""
import argparse
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest
from urllib.request import urlopen
from zipfile import ZipFile

from lxml import etree as ET

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / 'runtime'))
import hbs_artifact as art

FIXTURES = json.loads((HERE / 'fixtures/public-documents.json').read_text(encoding='utf-8'))


def prepare(directory, fetch):
    """Never replace a local sample. Publisher updates require a reviewed fixture change."""
    if fetch:
        directory.mkdir(exist_ok=True, parents=True)
    for name, sample in FIXTURES.items():
        path = directory / name
        if fetch and not path.exists():
            with urlopen(sample['url']) as response:
                data = response.read()
            if hashlib.sha256(data).hexdigest() != sample['sha256']:
                raise ValueError(f'Unexpected download for {name}. Keep the recorded version for this regression.')
            with path.open('xb') as output:
                output.write(data)
        if hashlib.sha256(path.read_bytes()).hexdigest() != sample['sha256']:
            raise ValueError(f'Wrong version for {name}.')


class PublicDocuments(unittest.TestCase):
    directory = None

    @classmethod
    def setUpClass(cls):
        if cls.directory is None:
            raise unittest.SkipTest('Supply --sources with the public file directory.')

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.work = Path(tmp.name)

    def source(self, name):
        doc = art.open(self.directory / name)
        self.addCleanup(lambda: self.assertEqual(hashlib.sha256(doc.path.read_bytes()).hexdigest(), FIXTURES[name]['sha256']))
        return doc

    def test_existing_multilevel_chart(self):
        doc = self.source('analyze-web-downloads.xlsx')
        result = doc.edit_chart('Summary', 'Chart 1', title='Downloads by origin', legend='bottom',
                                series={1: {'color': '19599B'}, 2: {'color': 'A7CCE5'}}, output=self.work / 'after.xlsx')
        report = result.check_charts('Summary')
        self.assertEqual(report['status'], 'ok')
        chart, = report['charts']
        self.assertEqual([b['levels'] for b in chart['bindings'] if b['role'] == 'cat'], [2, 2])
        with ZipFile(doc.path) as before, ZipFile(result.path) as after:
            self.assertEqual(set(before.namelist()), set(after.namelist()))
            self.assertEqual([n for n in before.namelist() if before.read(n) != after.read(n)], [chart['part']])
            self.assertIn(b'percentStacked', after.read(chart['part']))
            self.assertIn(b'19599B', after.read(chart['part']))

    def test_conditional_color_and_theme(self):
        from openpyxl import load_workbook
        from openpyxl.formatting.rule import CellIsRule
        from openpyxl.styles import Color, Font, PatternFill
        doc = self.source('conditional-formatting-samples.xlsx')
        book = load_workbook(doc.path)
        workbook = self.work / 'rules.xlsx'
        try:
            sheet = book['CellValue']
            sheet.conditional_formatting.add('B2:B12', CellIsRule(
                operator='lessThan', formula=['60'], stopIfTrue=True,
                font=Font(color=Color(theme=1, tint=.94)), fill=PatternFill('solid', bgColor=Color(theme=0))))
            book.save(workbook)
        finally:
            book.close()
        result = art.open(workbook).region('CellValue', 'B2:B12')
        self.assertEqual({i['cell'] for i in result['issues']}, {'B2', 'B4', 'B5', 'B7', 'B8', 'B10'})
        self.assertEqual(result['conditionalCells']['B2']['contrastRatio'], 1.14)
        self.assertFalse(result['unverifiedConditionalFormats'])

    def test_quoted_sheet_and_validation_sources(self):
        doc = self.source('registration.xlsx')
        sheet = 'Registration Tracker '
        rules = doc.region(sheet, 'K2:L3', resolve_lists=True)['validations']
        self.assertEqual([rule['range'] for rule in rules], ['K2:K37', 'L2:L37'])
        self.assertIn('Association', rules[0]['options']['values'].values())
        updated = doc.edit([dict(sheet=sheet, range='K2:L2', values=[['Association', 'Yes']])],
                           output=self.work / 'registered.xlsx')
        self.assertEqual(updated.region(sheet, 'K2:L3', resolve_lists=True)['validations'], rules)
        self.assertEqual(doc.compare(updated)['featureChanges'], {})

    def test_budget_comparison_series(self):
        doc = self.source('GDP.xlsx')
        name = 'Supplementary Data'
        result = doc.add_chart(name, 'GDP', kind='line', anchor='F2:Q23',
                               series=[dict(name_ref=f'{col}2', categories='A8:A18', values=f'{col}8:{col}18')
                                       for col in 'BC'], output=self.work / 'gdp.xlsx')
        self.assertEqual(result.check_charts(name, 'GDP')['status'], 'ok')
        self.assertEqual(result.cells(name, 'A1:C19'), doc.cells(name, 'A1:C19'))
        self.assertEqual(result.drawings(name)[0]['charts'][0]['groups'][0]['type'], 'lineChart')

    def test_revised_gdp_detects_stale_points_and_moves_the_highlight(self):
        doc = self.source('GDP.xlsx')
        sheet = 'Supplementary Data'
        before = doc.cells(sheet, 'B8:C18')
        deltas = [[before[f'B{i}'] - before[f'C{i}']] for i in range(8, 19)]
        values = doc.edit([dict(sheet=sheet, range='D8:D18', values=deltas)], output=self.work / 'values.xlsx')
        draft = values.add_chart(sheet, 'Change', kind='column', anchor='F2:N24', output=self.work / 'draft.xlsx',
                                 series=[dict(categories='A8:A18', values='D8:D18', color='225B89',
                                              point_colors={2: 'D97917'})])
        edited = draft.edit([dict(sheet=sheet, cell='D9', value=deltas[1][0] - 100000)],
                            output=self.work / 'input.xlsx')
        check, = edited.check_charts(sheet)['charts']
        issue, = check['issues']
        self.assertEqual((issue['type'], issue['point'], issue['expected'], issue['actual']),
                         ('stale_cache', 2, '-22000', '78000'))
        peak = check['bindings'][1]['maxAbsSource']
        self.assertEqual((peak['value'], peak['point']), ('43000', 1))
        result = edited.edit_chart(sheet, 'Change', series={1: dict(point_colors={2: '225B89', peak['point']: 'D97917'})},
                                   refresh=True, output=self.work / 'final.xlsx')
        report = result.check_charts(sheet, page_area='F1:N40')
        self.assertEqual(report['status'], 'ok')
        colors = report['charts'][0]['seriesStyles'][0]['pointColors']
        self.assertEqual(colors, {1: 'D97917', 2: '225B89'})
        inversion = report['charts'][0]['seriesStyles'][0]['pointInvertIfNegative']
        self.assertEqual(inversion, {1: False, 2: False})

    def test_energy_formulas_and_workbook_names(self):
        doc = self.source('energy.xlsx')
        self.assertEqual(doc.summary()['formulaCount'], 2359)
        updated = doc.add_chart('Main table', 'Q', kind='column', anchor='A55:N75',
                                series=[dict(name='Quarter', categories='Quarter!BZ7:CC7', values='Quarter!BZ8:CC8')],
                                output=self.work / 'energy.xlsx')
        self.assertEqual(updated.check_charts('Main table')['status'], 'ok')
        self.assertEqual(doc.formulas(), updated.formulas())
        with ZipFile(doc.path) as before, ZipFile(updated.path) as after:
            self.assertEqual(before.read('xl/workbook.xml'), after.read('xl/workbook.xml'))

    def test_word_chart_retains_agenda_and_refreshes_data(self):
        doc = self.source('agenda.docx')
        first = doc.add_chart('Duration', after=48, box=(5000000, 2500000), kind='column',
                              data=[['Module', 'Minutes'], ['M1', 45], ['M2', 40]], output=self.work / 'first.docx')
        final = first.edit_chart('Duration', inputs=[dict(sheet='Data', cell='B3', value=45)],
                                 output=self.work / 'final.docx')
        self.assertEqual(final.check_charts()['status'], 'ok')
        self.assertEqual(doc.tables(), final.tables())

    def test_budget_bookmarks_and_outline(self):
        doc = self.source('budget.docx')
        heading, = [h for h in doc.outline() if h['text'] == 'Domestic economic outlook']
        self.assertEqual(heading['level'], 2)
        self.assertEqual(heading['paragraph'], 144)
        self.assertEqual(heading['bookmarks'], ['_Toc229133806'])
        updated = doc.edit([dict(paragraph=144, old='Domestic', new='Australian')],
                           output=self.work / 'proof.docx')
        self.assertEqual(doc.compare(updated)['featureChanges'], {})

    def test_workshop_nested_group_and_embedded_chart(self):
        doc = self.source('workshop.pptx')
        fourth, last = doc.group_review([4, 156], shape=17)
        member, = fourth['members']
        self.assertEqual(member['groupPath'], [6, 8, 10])
        self.assertIs(member['outsideSlide'], False)
        self.assertTrue(any(i['shape'] == 67 for i in last['issues']))
        self.assertLess(len(last['members']), last['memberCount'])
        final = doc.add_chart('Funding mix', kind='column', slide=131, box=(3500000, 2000000, 4700000, 2070000),
                              data=[['Source', 'Amount'], ['Grants', 60], ['Loans', 30], ['Local', 10]],
                              output=self.work / 'funding.pptx')
        self.assertEqual(final.check_charts(slide=131)['status'], 'ok')
        with ZipFile(doc.path) as before, ZipFile(final.path) as after:
            self.assertEqual([p for p in before.namelist() if p.startswith('ppt/slides/slide')
                              and before.read(p) != after.read(p)], ['ppt/slides/slide131.xml'])
            self.assertEqual(sum(len(ET.fromstring(after.read(name)).findall('{*}timing'))
                                 for name in after.namelist() if name.startswith('ppt/slides/slide')), 14)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--sources', type=Path, required=True)
    parser.add_argument('--fetch-missing', action='store_true', help='Download missing public samples and check hashes.')
    args = parser.parse_args()
    prepare(args.sources, args.fetch_missing)
    PublicDocuments.directory = args.sources.resolve()
    unittest.main(argv=[sys.argv[0]])
