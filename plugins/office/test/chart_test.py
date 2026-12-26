# SPDX-License-Identifier: MPL-2.0
"""Exercise chart XML, relationships, data integrity, and preservation independently of native Office."""
from io import BytesIO
import os
from pathlib import Path
import sys
import tempfile
import unittest
from zipfile import ZipFile

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'runtime'))

from docx import Document
from lxml import etree as ET
from openpyxl import load_workbook
from openpyxl.chart import BarChart, Reference
from openpyxl.workbook.defined_name import DefinedName
from openpyxl.worksheet.datavalidation import DataValidation
from pptx import Presentation
from pptx.chart.data import CategoryChartData
from pptx.enum.chart import XL_CHART_TYPE
from pptx.util import Inches

from document_files import write_parts
import hbs_artifact as art
from office import sha256


def changed(left, right):
    with ZipFile(left.path) as a, ZipFile(right.path) as b:
        return {name for name in set(a.namelist()) | set(b.namelist())
                if name not in a.namelist() or name not in b.namelist() or a.read(name) != b.read(name)}


class ChartTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(temp.name)
        with art.create('source.xlsx') as book:
            sheet = book.active
            sheet.title = "Team's data "
            for row in [['Month', 'Past', 'Future'], ['Jan', 1, 1.5], ['Feb', 2, 0], ['Mar', 5, -8]]:
                sheet.append(row)
            sheet['C7'] = '=SUM(C2:C4)'
            sheet.add_data_validation(DataValidation(type='whole', sqref='D3:D9'))
            sheet['D7'].hyperlink = 'https://example.com'
            book.create_sheet('View')
        with ZipFile('source.xlsx', 'a') as package:
            package.writestr('customXml/other.bin', b'unknown')
        self.original = art.open('source.xlsx')
        self.sheet = "Team's data "
        self.series = [dict(name_ref='B1', categories='A2:A4', values='B2:B4')]

    def make(self, **options):
        params = dict(kind='column', anchor='F1:O20', series=self.series, title='By month', output='made.xlsx')
        return self.original.add_chart(self.sheet, 'monthly', **{**params, **options})

    def test_seven_kinds_keep_native_binding_and_chart_mime(self):
        doc = self.original
        for i, (kind, xml) in enumerate([('column', 'bar'), ('bar', 'bar'), ('line', 'line'), ('area', 'area'),
                                         ('scatter', 'scatter'), ('pie', 'pie'), ('doughnut', 'doughnut')]):
            with self.subTest(kind=kind):
                data = dict(self.series[0])
                data.update(color='143B67', point_colors={2: '11AACC'})
                if kind == 'scatter':
                    data.update(categories='B2:B4', values='C2:C4')
                doc = doc.add_chart(self.sheet, kind, kind=kind, anchor=f'F{20*i+1}:O{20*i+20}',
                                    series=[data], labels=True, title='A & B', output=kind + '.xlsx')
                entry = doc.drawings(self.sheet)[i]['charts'][0]
                self.assertEqual(entry['title'], 'A & B')
                self.assertEqual(entry['groups'][0]['type'], xml + 'Chart')
                self.assertEqual(entry['groups'][0]['series'][0]['tx'], ["'Team''s data '!$B$1"])
                report = doc.check_charts(self.sheet, kind)
                self.assertEqual(report['status'], 'ok')
                style, = report['charts'][0]['seriesStyles']
                self.assertEqual(style['color'], '143B67')
                self.assertEqual(style['pointColors'], {2: '11AACC'})
                if kind in ('column', 'bar'):
                    self.assertIs(style['invertIfNegative'], False)
                    self.assertEqual(style['pointInvertIfNegative'], {2: False})
        with ZipFile(doc.path) as archive:
            self.assertEqual(archive.read('customXml/other.bin'), b'unknown')
            self.assertEqual(archive.read('[Content_Types].xml').count(b'drawingml.chart+xml'), 7)
            self.assertIn(b'https://example.com', archive.read('xl/worksheets/_rels/sheet1.xml.rels'))
        saved = load_workbook(doc.path)
        self.assertEqual(len(saved.active._charts), 7)
        self.assertEqual(saved.active['C7'].value, '=SUM(C2:C4)')
        self.assertEqual(saved.active.data_validations.count, 1)
        self.assertEqual(saved.active._charts[0].series[0].cat.strRef.strCache.pt[2].v, 'Mar')
        self.assertEqual(saved.active._charts[4].series[0].yVal.numRef.numCache.pt[2].v, -8)
        saved.close()
        self.assertEqual(self.original.compare(doc)['counts']['cells'], 0)

    def test_combo_uses_distinct_axes_and_global_series_positions(self):
        line = {'name_ref': 'C1', 'categories': 'A2:A4', 'values': 'C2:C4', 'color': '113355'}
        book = self.make(kind='combo', series=[*self.series, line], labels=True, y_title='Sales',
                         secondary_y_title='Rate', value_format='#,##0', secondary_value_format='0%')
        report, = book.check_charts(self.sheet)['charts']
        self.assertEqual(report['issues'], [])
        self.assertEqual([(s['type'], s['editIndex']) for s in report['seriesStyles']],
                         [('barChart', 1), ('lineChart', 2)])
        updated = book.edit([{'sheet': self.sheet, 'cell': 'C4', 'value': 0.25}], output='update.xlsx')
        issue, = updated.check_charts(self.sheet)['charts'][0]['issues']
        self.assertEqual((issue['type'], issue['group'], issue['editIndex']), ('stale_cache', 2, 2))
        done = updated.edit_chart(self.sheet, 'monthly', output='final.xlsx', refresh=True,
                                  secondary_value_format='0.0%', series={2: {'color': 'D25820'}})
        self.assertEqual(changed(updated, done), {'xl/charts/chart1.xml'})
        self.assertEqual(done.check_charts(self.sheet)['status'], 'ok')
        with ZipFile(done.path) as archive:
            plot = ET.fromstring(archive.read('xl/charts/chart1.xml')).find('.//{*}plotArea')
            self.assertEqual([x.get('val') for x in plot.findall('{*}barChart/{*}axId')], ['1', '2'])
            self.assertEqual([x.get('val') for x in plot.findall('{*}lineChart/{*}axId')], ['3', '4'])
            self.assertEqual([x.get('val') for x in plot.findall('{*}catAx/{*}delete')], ['0', '1'])
            self.assertEqual([x.get('val') for x in plot.findall('{*}valAx/{*}axPos')], ['l', 'r'])
            self.assertEqual([x.get('formatCode') for x in plot.findall('{*}valAx/{*}numFmt')], ['#,##0', '0.0%'])
            self.assertEqual([x.text for x in plot.findall('{*}valAx/{*}title//{*}t')], ['Sales', 'Rate'])
            self.assertEqual(len(plot.findall('{*}*/{*}dLbls/{*}showVal[@val="1"]')), 2)
            self.assertEqual(plot.findtext('{*}lineChart/{*}ser/{*}val//{*}pt[@idx="2"]/{*}v'), '0.25')
            self.assertEqual(plot.find('{*}lineChart/{*}ser/{*}smooth').get('val'), '0')
            markers = plot.findall('{*}lineChart/{*}ser/{*}marker//{*}srgbClr')
            self.assertEqual([x.get('val') for x in markers], ['D25820', 'D25820'])
        saved = load_workbook(done.path)
        self.addCleanup(saved.close)
        bar, trend = saved.active._charts[0]._charts
        self.assertEqual([bar.series[0].idx, trend.series[0].idx], [0, 1])
        self.assertEqual(trend.series[0].spPr.ln.solidFill.srgbClr, 'D25820')

    def test_imported_combo_edits_in_file_order_and_locates_axes_by_id(self):
        line = {'categories': 'A2:A4', 'values': 'C2:C4'}
        base = self.make(kind='combo', series=[*self.series, line])
        part = 'xl/charts/chart1.xml'
        with ZipFile(base.path) as archive:
            root = ET.fromstring(archive.read(part))
            plot = root.find('.//{*}plotArea')
            plot.find('{*}barChart').addprevious(plot.find('{*}lineChart'))
            for ref in plot.findall('.//{*}axId') + plot.findall('.//{*}crossAx'):
                ref.set('val', str(100 + int(ref.get('val'))))
            write_parts(archive, 'imported.xlsx', {part: ET.tostring(root)})
        source = art.open('imported.xlsx')
        chart, = source.check_charts(self.sheet)['charts']
        trend, bars = chart['seriesStyles']
        self.assertEqual((trend['type'], bars['type']), ('lineChart', 'barChart'))
        revised = source.edit_chart(self.sheet, 'monthly', series={trend['editIndex']: {'name': 'Trend'}},
                                    y_title='Primary', secondary_y_title='Secondary', output='revised.xlsx')
        self.assertEqual(changed(source, revised), {part})
        with ZipFile(revised.path) as archive:
            plot = ET.fromstring(archive.read(part)).find('.//{*}plotArea')
            self.assertEqual(plot.findtext('{*}lineChart/{*}ser/{*}tx/{*}v'), 'Trend')
            self.assertEqual([x.text for x in plot.findall('{*}valAx/{*}title//{*}t')], ['Primary', 'Secondary'])
            self.assertEqual([x.get('val') for x in plot.findall('{*}lineChart/{*}axId')], ['103', '104'])

    def test_combo_shared_scale_and_invalid_options(self):
        series = self.series * 3
        doc = self.make(kind='combo', series=series, secondary_axis=False, line_count=2)
        self.assertEqual(len(doc.drawings(self.sheet)[0]['charts'][0]['axes']), 2)
        result = doc.edit_chart(self.sheet, 'monthly', series={3: {'name': 'Last'}}, output='shared.xlsx')
        self.assertEqual(result.check_charts(self.sheet)['status'], 'ok')
        with ZipFile(result.path) as archive:
            plot = ET.fromstring(archive.read('xl/charts/chart1.xml')).find('.//{*}plotArea')
            self.assertEqual([x.get('val') for x in plot.findall('{*}lineChart/{*}axId')], ['1', '2'])
            self.assertEqual([x.get('val') for x in plot.findall('{*}lineChart/{*}ser/{*}order')], ['1', '2'])
            self.assertEqual(plot.findtext('{*}lineChart/{*}ser[2]/{*}tx/{*}v'), 'Last')
        with self.assertRaisesRegex(ValueError, 'secondary value axis'):
            doc.edit_chart(self.sheet, 'monthly', secondary_y_title='No scale', output='source.xlsx')
        for options in [{'series': self.series}, {'line_count': 0}, {'line_count': 3},
                        {'line_count': True}, {'secondary_axis': 'no'}, {'kind': 'column', 'line_count': 1}]:
            with self.subTest(options=options), self.assertRaises(ValueError):
                self.make(**{'series': series, 'kind': 'combo', 'output': 'source.xlsx', **options})
        self.assertEqual(sha256(self.original.path), self.original.revision)

    def test_combo_checks_source_order_even_when_each_cache_is_current(self):
        data = self.original.edit([{'sheet': self.sheet, 'range': 'D2:D4', 'values': [['Jan'], ['Feb'], ['Mar']]}],
                                  output='data.xlsx')
        lines = [{'categories': key, 'values': 'C2:C4'} for key in ('A2:A4', 'D2:D4')]
        good = data.add_chart(self.sheet, 'trend', kind='combo', line_count=2, anchor='F1:P20',
                              series=[*self.series, *lines], output='aligned.xlsx')
        self.assertEqual(good.check_charts(self.sheet)['status'], 'ok')
        swapped = good.edit([{'sheet': self.sheet, 'range': 'D3:D4', 'values': [['Mar'], ['Feb']]}],
                            output='swapped.xlsx')
        with self.assertRaisesRegex(ValueError, 'category_order_mismatch'):
            swapped.edit_chart(self.sheet, 'trend', refresh=True, output='source.xlsx')
        self.assertEqual(sha256(self.original.path), self.original.revision)

        # Simulate an imported chart whose own caches agree with two differently ordered columns.
        part = 'xl/charts/chart1.xml'
        with ZipFile(swapped.path) as archive:
            root = ET.fromstring(archive.read(part))
            points = root.findall('.//{*}lineChart/{*}ser[2]/{*}cat//{*}pt/{*}v')
            points[1].text, points[2].text = points[2].text, points[1].text
            write_parts(archive, 'imported.xlsx', {part: ET.tostring(root)})
        imported = art.open('imported.xlsx')
        report = imported.check_charts(self.sheet)
        self.assertEqual(report['status'], 'issues')
        chart, = report['charts']
        self.assertTrue(all(b['matchesCache'] for b in chart['bindings']))
        issue, = chart['issues']
        self.assertEqual(issue['type'], 'category_order_mismatch')
        self.assertEqual((issue['referenceEditIndex'], issue['editIndex'], issue['point']), (1, 3, 2))
        self.assertEqual((issue['expected'], issue['actual']), ('Feb', 'Mar'))
        titled = imported.edit_chart(self.sheet, 'trend', title='Review', output='titled.xlsx')
        self.assertEqual(titled.check_charts(self.sheet)['charts'][0]['issues'], [issue])
        repaired = imported.edit_chart(self.sheet, 'trend', series={3: {'categories': 'A2:A4'}}, output='fixed.xlsx')
        self.assertEqual(changed(imported, repaired), {part})
        self.assertEqual(repaired.check_charts(self.sheet)['status'], 'ok')

    def test_combo_detects_unequal_lengths_and_moved_gaps_on_shared_scale(self):
        data = self.original.edit([{'sheet': self.sheet, 'range': 'A9:D10',
                                    'values': [['A', None, 'A', 'B'], ['A', 'A', None, 'B']]}], output='gaps.xlsx')
        for other, problem in [('A10:D10', 'category_order_mismatch'), ('A9:C9', 'category_length_mismatch')]:
            with self.subTest(other=other), self.assertRaisesRegex(ValueError, problem):
                data.add_chart(self.sheet, 'combo', kind='combo', anchor='F1:P20', secondary_axis=False,
                               series=[{'categories': 'A9:D9', 'values': 'B2:B5'},
                                       {'categories': other, 'values': 'C2:C5' if other == 'A10:D10' else 'C2:C4'}],
                               output='source.xlsx')
            self.assertEqual(sha256(self.original.path), self.original.revision)

    def test_combo_preserves_counted_local_names_on_growth_and_shrink(self):
        with art.create('named.xlsx') as book:
            data = book.active
            data.title = self.sheet
            data.append(['Jan', 10, 0.01])
            data.append(['Feb', 20, 0.02])
            for name, col in [('Months', 'A'), ('Revenue', 'B'), ('Rate', 'C')]:
                formula = f"OFFSET('Team''s data '!${col}$1,0,0,COUNT('Team''s data '!$B$1:$B$50),1)"
                data.defined_names.add(DefinedName(name, attr_text=formula))
            book.create_sheet('View')
        scope = "'Team''s data '!"
        doc = art.open('named.xlsx').add_chart(
            'View', 'trend', kind='combo', anchor='A1:K20', output='named-chart.xlsx',
            series=[{'categories': scope + 'Months', 'values': scope + name} for name in ('Revenue', 'Rate')])
        for i, row in enumerate([['Mar', 30, 0.03], [None, None, None]]):
            size = 3 - i
            changed_data = doc.edit([{'sheet': self.sheet, 'range': 'A3:C3', 'values': [row]}],
                                    output=f'append{i}.xlsx')
            issue = changed_data.check_charts('View')['charts'][0]['issues'][0]
            self.assertEqual((issue['type'], issue['expected']), ('wrong_cache_length', size))
            doc = changed_data.edit_chart('View', 'trend', refresh=True, output=f'fresh{i}.xlsx')
            self.assertEqual(changed(changed_data, doc), {'xl/charts/chart1.xml'})
            chart, = doc.check_charts('View')['charts']
            self.assertEqual(chart['issues'], [])
            rate = chart['bindings'][-1]
            self.assertEqual(rate['formula'], scope + 'Rate')
            self.assertEqual(rate['resolvedRange'], scope + f'$C$1:$C${size}')
            self.assertEqual(rate['maxAbsSource']['address'], scope + f'$C${size}')
        with ZipFile(doc.path) as archive:
            part = 'xl/workbook.xml'
            write_parts(archive, 'indirect.xlsx', {part: archive.read(part).replace(b'COUNT(', b'COUNTA(')})
        indirect = art.open('indirect.xlsx')
        self.assertEqual(indirect.check_charts('View')['status'], 'unverified')
        with self.assertRaisesRegex(ValueError, 'Cannot resolve'):
            indirect.edit_chart('View', 'trend', refresh=True, output='source.xlsx')
        self.assertEqual(sha256(self.original.path), self.original.revision)

    def test_targeted_changes_keep_other_series_chart_and_worksheet(self):
        first = self.make(series=[*self.series, dict(name='Current', categories='A2:A4', values='C2:C4')])
        second = first.add_chart(self.sheet, 'trend', kind='line', anchor='F22:O41', series=self.series,
                                 output='two.xlsx')
        final = second.edit_chart(self.sheet, 'monthly', title='New title', x_title='Month', y_title='Units',
                                  value_format='#,##0.0', legend='right', labels=True,
                                  series={2: dict(name='Forecast', color='AC310E', point_colors={2: 'AA22DE'},
                                                  values='B2:B4')}, output='checked.xlsx')
        self.assertEqual(changed(second, final), {'xl/charts/chart1.xml'})
        report, = final.check_charts(self.sheet, 'monthly')['charts']
        self.assertEqual(report['legend'], 'r')
        self.assertEqual(report['seriesStyles'][1]['color'], 'AC310E')
        self.assertEqual(report['seriesStyles'][1]['pointColors'], {2: 'AA22DE'})
        chart = load_workbook(final.path)
        a, b = chart.active._charts[0].series
        self.assertEqual(a.tx.strRef.f, "'Team''s data '!$B$1")
        self.assertEqual(b.tx.v, 'Forecast')
        self.assertEqual(a.val.numRef.f, b.val.numRef.f)
        self.assertEqual(b.spPr.solidFill.srgbClr, 'AC310E')
        self.assertEqual(b.dPt[0].idx, 1)
        self.assertEqual(b.dPt[0].spPr.solidFill.srgbClr, 'AA22DE')
        self.assertEqual(chart.active._charts[0].y_axis.numFmt.formatCode, '#,##0.0')
        chart.close()
        moved = final.edit_chart(self.sheet, 'trend', anchor='A25:P56', legend=False, output='moved.xlsx',
                                 print_area='A1:P59')
        self.assertEqual(moved.drawings(self.sheet)[1]['from']['cell'], 'A25')
        self.assertEqual(moved.check_charts(self.sheet)['status'], 'ok')

    def test_print_page_matches_observed_breaks_and_anchor_only_edit_keeps_chart_bytes(self):
        doc = self.make(anchor='F2:P23')
        report, = doc.check_charts(self.sheet, page_area='F1:N40')['charts']
        self.assertEqual(report['pageFit']['outsideEdges'], ['right'])
        fixed = doc.edit_chart(self.sheet, 'monthly', anchor='F2:O23', output='fixed.xlsx')
        self.assertEqual(changed(doc, fixed), {'xl/drawings/drawing1.xml'})
        self.assertEqual(fixed.check_charts(self.sheet, page_area='F1:N40')['status'], 'ok')
        result, = fixed.check_charts(self.sheet, page_area='G4:Q20')['charts']
        self.assertEqual(result['pageFit']['outsideEdges'], ['left', 'top', 'bottom'])

    def test_cross_sheet_horizontal_sources_do_not_expand_gaps(self):
        sheet = "'Team''s data '!"
        doc = self.original.add_chart('View', 'plan', kind='line', anchor='A1:O20', series=[
            dict(name='Jan', categories=sheet + 'B1:D1', values=sheet + 'B2:D2')], output='row.xlsx')
        x, y = doc.check_charts('View')['charts'][0]['bindings']
        self.assertEqual((x['length'], y['length'], y['storedPoints']), (3, 3, 2))
        self.assertEqual(doc.check_charts(self.sheet)['status'], 'no_charts')
        with ZipFile(doc.path) as archive:
            self.assertIn(b'ptCount val="3"', archive.read('xl/charts/chart1.xml'))

    def test_data_change_reports_stale_cache_and_refresh_only_patches_chart(self):
        before = self.make()
        edited = before.edit([dict(sheet=self.sheet, cell='B3', value=-10)], output='edited.xlsx')
        report = edited.check_charts(self.sheet)
        failure, = report['charts'][0]['issues']
        self.assertEqual((report['status'], failure['type'], failure['point']), ('issues', 'stale_cache', 2))
        self.assertEqual((failure['expected'], failure['actual']), ('-10', '2'))
        self.assertEqual(report['charts'][0]['bindings'][-1]['maxAbsSource'],
                         dict(address="'Team''s data '!$B$3", point=2, value='-10', ties=1))
        refreshed = edited.edit_chart(self.sheet, 'monthly', refresh=True, output='refreshed.xlsx')
        self.assertEqual(changed(edited, refreshed), {'xl/charts/chart1.xml'})
        self.assertEqual(refreshed.check_charts(self.sheet)['status'], 'ok')

    def test_largest_magnitude_is_signed_and_counts_blanks_and_ties(self):
        data = self.original.edit([dict(sheet=self.sheet, range='A8:D9',
                                       values=[['A', 'B', 'C', 'D'], [43000, -22000, None, -33000]])],
                                  output='rows.xlsx')
        book = data.add_chart(self.sheet, 'delta', kind='column', anchor='F1:N20', output='deltas.xlsx',
                              series=[dict(categories='A8:D8', values='A9:D9')])

        def largest(artifact):
            report = artifact.check_charts(self.sheet)
            return report['charts'][0]['bindings'][1]['maxAbsSource']

        self.assertEqual(largest(book), dict(address="'Team''s data '!$A$9", point=1, value='43000', ties=1))
        changed = book.edit([dict(sheet=self.sheet, cell='A9', value=0)], output='shift.xlsx')
        self.assertEqual(largest(changed), dict(address="'Team''s data '!$D$9", point=4, value='-33000', ties=1))
        tied = changed.edit([dict(sheet=self.sheet, cell='B9', value=33000)], output='tie.xlsx')
        self.assertEqual(largest(tied), dict(address="'Team''s data '!$B$9", point=2, value='33000', ties=2))

    def test_refresh_retains_cached_formats_and_converts_text_categories(self):
        with art.create('other.xlsx') as book:
            sheet = book.active
            sheet.append(['East', 10])
            sheet.append(['West', 12])
            chart = BarChart()
            chart.add_data(Reference(sheet, min_col=2, min_row=1, max_row=2))
            chart.set_categories(Reference(sheet, min_col=1, min_row=1, max_row=2))
            sheet.add_chart(chart, 'D3')
        current = art.open('other.xlsx').edit_chart('Sheet', 'Chart 1', refresh=True, output='fresh.xlsx')
        self.assertEqual(current.check_charts('Sheet')['status'], 'ok')
        part = 'xl/charts/chart1.xml'
        with ZipFile(current.path) as archive:
            root = ET.fromstring(archive.read(part))
            cache = root.find('.//{*}val/{*}numRef/{*}numCache')
            cache.find('{*}formatCode').text = '0.00'
            cache.find('{*}pt').set('formatCode', '0.000')
            self.assertEqual(root.findtext('.//{*}cat/{*}strRef/{*}strCache/{*}pt/{*}v'), 'East')
            write_parts(archive, 'styled.xlsx', {part: ET.tostring(root)})
        edited = art.open('styled.xlsx').edit([dict(sheet='Sheet', cell='B1', value=15)], output='revised.xlsx')
        final = edited.edit_chart('Sheet', 'Chart 1', refresh=True, output='final.xlsx')
        with ZipFile(final.path) as archive:
            cache = ET.fromstring(archive.read(part)).find('.//{*}val/{*}numRef/{*}numCache')
            self.assertEqual(cache.findtext('{*}formatCode'), '0.00')
            self.assertEqual(cache.find('{*}pt').get('formatCode'), '0.000')
            self.assertEqual(cache.findtext('{*}pt/{*}v'), '15')

    def test_invalid_edits_never_replace_target(self):
        doc = self.make()
        for spec in [dict(series={1: dict(values='B2:B3')}), dict(series={1: dict(values='A2:A4')}),
                     dict(series={2: dict(name='No series')}), dict(series={1: dict(values='C7')}),
                     dict(series={1: dict(values='[file.xlsx]Data!A1:A3')}), dict(legend='invalid'),
                     dict(series={1: dict(point_colors={4: 'EE0077'})}), dict(anchor='A2:A3'),
                     dict(series={1: dict(values='B4:B2')}), dict(series={1: dict(values='Unknown!B2:B4')})]:
            with self.subTest(spec=spec), self.assertRaises(ValueError):
                doc.edit_chart(self.sheet, 'monthly', output='source.xlsx', **spec)
            self.assertEqual(sha256(self.original.path), self.original.revision)
        with self.assertRaises(ValueError):
            doc.add_chart(self.sheet, 'MONTHLY', kind='bar', anchor='D2:F8', series=self.series, output='source.xlsx')
        self.assertEqual(sha256(self.original.path), self.original.revision)

    def test_broken_relationship_cache_and_axis_are_located(self):
        doc = self.make()
        with ZipFile(doc.path) as original:
            for part, old, new, issue in [
                ('xl/charts/chart1.xml', b'crossAx val="1"', b'crossAx val="3"', 'broken_cross_axis'),
                ('xl/charts/chart1.xml', b'$B$2:$B$4', b'#REF!', 'invalid_source'),
                ('xl/charts/chart1.xml', b'ptCount val="3"', b'ptCount val="7"', 'wrong_cache_length'),
                ('xl/charts/chart1.xml', b'$B$2:$B$4', b'NamedSeries', 'unverified_source'),
                ('[Content_Types].xml', b'drawingml.chart+xml', b'drawing.chart+xml', 'invalid_chart_content_type'),
                ('xl/drawings/_rels/drawing1.xml.rels', b'chart1.xml', b'missing.xml', 'unresolved_chart'),
                ('xl/drawings/_rels/drawing1.xml.rels', b'relationships/chart', b'relationships/image', 'unresolved_chart'),
                ('xl/drawings/drawing1.xml', b'<xdr:col>5</xdr:col>', b'<xdr:col>27</xdr:col>', 'invalid_anchor'),
            ]:
                with self.subTest(issue=issue):
                    write_parts(original, 'broken.xlsx', {part: original.read(part).replace(old, new)})
                    report = art.open('broken.xlsx').check_charts(self.sheet)
                    self.assertIn(issue, [item['type'] for item in report['charts'][0]['issues']])

    def test_one_unreadable_chart_does_not_hide_its_sibling(self):
        doc = self.make().add_chart(self.sheet, 'other', kind='area', series=self.series,
                                    anchor='F22:O41', output='two.xlsx')
        with ZipFile(doc.path) as original:
            write_parts(original, 'broken.xlsx', {'xl/charts/chart1.xml': b'<invalid>'})
        report = art.open('broken.xlsx').check_charts(self.sheet)
        self.assertEqual(report['status'], 'issues')
        first, second = report['charts']
        self.assertEqual(first['issues'][0]['type'], 'invalid_chart_part')
        self.assertEqual(second['issues'], [])
        self.assertEqual(len(second['bindings']), 3)

    def test_patch_existing_one_cell_chart_only_touches_chart_and_anchor(self):
        with art.create('existing.xlsx') as book:
            sheet = book.active
            sheet.append([1, 2, 3])
            chart = BarChart()
            chart.add_data(Reference(sheet, min_col=1, max_col=3, min_row=1), from_rows=True)
            sheet.add_chart(chart, 'A3')
        doc = art.open('existing.xlsx')
        self.assertEqual(doc.check_charts('Sheet')['status'], 'unverified')
        after = doc.edit_chart('Sheet', 'Chart 1', refresh=True, title='One', anchor='B2:H19', output='after.xlsx')
        self.assertEqual(after.check_charts('Sheet')['status'], 'ok')
        self.assertEqual(after.drawings('Sheet')[0]['anchor'], 'twoCellAnchor')
        self.assertEqual(changed(doc, after), {'xl/charts/chart1.xml', 'xl/drawings/drawing1.xml'})


class EmbeddedTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(temp.name)
        with art.create('base.pptx') as deck:
            deck.slides.add_slide(deck.slide_layouts[6])
            deck.slides.add_slide(deck.slide_layouts[6])
        with art.create('base.docx') as doc:
            doc.add_paragraph('Introduction')
            doc.add_paragraph('Source')
        self.matrix = [['Month', '=Label', 'Output'], ['Jan', 12, 18], ['Feb', 17, 14]]

    def test_edited_charts_keep_embedded_cells_and_cached_points_in_sync(self):
        for ext, where in [('docx', dict(after=1, box=(Inches(5), Inches(3)))),
                           ('pptx', dict(slide=2, box=(Inches(1), Inches(1), Inches(7), Inches(4))))]:
            with self.subTest(ext=ext):
                before = art.open('base.' + ext)
                first = before.add_chart('monthly', data=self.matrix, title='Month', kind='line',
                                         output='first.' + ext, **where)
                self.assertEqual(first.check_charts()['status'], 'ok')
                after = first.edit_chart('monthly', title='Forecast', inputs=[dict(sheet='Data', cell='C3', value=24)],
                                         output='after.' + ext)
                report, = after.check_charts()['charts']
                self.assertEqual(report['title'], 'Forecast')
                self.assertEqual(report['issues'], [])
                self.assertEqual(changed(first, after), {report['part'], report['workbook']})
                with ZipFile(after.path) as archive:
                    book = load_workbook(BytesIO(archive.read(report['workbook'])))
                    self.assertEqual(book.active['C3'].value, 24)
                    self.assertEqual(book.active['B1'].data_type, 's')
                    book.close()
                if ext == 'pptx':
                    self.assertEqual(after.check_charts(slide=1)['status'], 'no_charts')
                    ppt = Presentation(after.path)
                    self.assertEqual(list(ppt.slides[1].shapes[0].chart.series[1].values), [18, 24])
                else:
                    doc = Document(after.path)
                    self.assertEqual(len(doc.inline_shapes), 1)
                    self.assertEqual([p.text for p in doc.paragraphs], ['Introduction', '', 'Source'])

    def test_combo_keeps_embedded_series_and_secondary_axis_after_edits(self):
        for ext, where in [('docx', {'after': 1, 'box': (Inches(5), Inches(3))}),
                           ('pptx', {'slide': 1, 'box': (0, 0, Inches(8), Inches(4))})]:
            with self.subTest(ext=ext):
                added = art.open('base.' + ext).add_chart('metrics', data=self.matrix, kind='combo',
                                                          output='combo.' + ext, **where)
                edited = added.edit_chart('metrics', title='Metrics', secondary_y_title='Margin',
                                          secondary_value_format='0%', series={2: {'color': '226655'}},
                                          inputs=[{'sheet': 'Data', 'cell': 'C3', 'value': 0.25}], output='done.' + ext)
                report, = edited.check_charts()['charts']
                self.assertEqual(report['issues'], [])
                self.assertEqual(changed(added, edited), {report['part'], report['workbook']})
                self.assertEqual(report['seriesStyles'][1]['color'], '226655')
                self.assertEqual(report['title'], 'Metrics')
                with ZipFile(edited.path) as archive:
                    root = ET.fromstring(archive.read(report['part']))
                    self.assertEqual(len(root.findall('.//{*}valAx')), 2)
                    self.assertEqual(root.findtext('.//{*}lineChart/{*}ser/{*}val//{*}pt[@idx="1"]/{*}v'), '0.25')
                if ext == 'pptx':
                    chart = Presentation(edited.path).slides[0].shapes[0].chart
                    self.assertEqual(len(chart.plots), 2)
                    self.assertEqual(list(chart.series[1].values), [18, 0.25])

    def test_embedded_combo_preserves_target_on_category_mismatch(self):
        for ext, where in [('docx', {'after': 1, 'box': (Inches(5), Inches(3))}),
                           ('pptx', {'slide': 1, 'box': (0, 0, Inches(8), Inches(4))})]:
            with self.subTest(ext=ext):
                source = art.open('base.' + ext)
                data = [['Period', 'Units', 'Rate', 'Other'], ['Q1', 12, 0.1, 'Q2'], ['Q2', 17, 0.2, 'Q1']]
                with self.assertRaisesRegex(ValueError, 'category_order_mismatch'):
                    source.add_chart('metrics', kind='combo', data=data, output=source.path, **where,
                                     series=[{'categories': 'A2:A3', 'values': 'B2:B3'},
                                             {'categories': 'D2:D3', 'values': 'C2:C3'}])
                self.assertEqual(sha256(source.path), source.revision)

    def test_office_resave_fraction_keeps_exact_double_and_reports_a_changed_value(self):
        doc = art.open('base.docx').add_chart('rate', data=[['Month', 'Rate'], ['Jan', 0.28]],
                                              kind='column', after=1, box=(Inches(5), Inches(3)), output='rate.docx')
        part = doc.check_charts()['charts'][0]['part']
        with ZipFile(doc.path) as archive:
            for value, expected in [('0.28000000000000003', 'ok'), ('0.2800000000000001', 'issues')]:
                with self.subTest(value=value):
                    root = ET.fromstring(archive.read(part))
                    root.find('.//{*}val/{*}numRef/{*}numCache/{*}pt/{*}v').text = value
                    write_parts(archive, 'saved.docx', {part: ET.tostring(root)})
                    self.assertEqual(art.open('saved.docx').check_charts()['status'], expected)

    def test_existing_presentation_chart_and_external_source(self):
        data = CategoryChartData()
        data.categories = ['North', 'South']
        data.add_series('Units', (7, 12))
        deck = Presentation('base.pptx')
        shape = deck.slides[0].shapes.add_chart(XL_CHART_TYPE.COLUMN_CLUSTERED, 0, 0, Inches(4), Inches(3), data)
        deck.save('native.pptx')
        doc = art.open('native.pptx')
        updated = doc.edit_chart(shape.name, slide=1, title='Units sold', output='renamed.pptx')
        self.assertEqual(changed(doc, updated), {'ppt/charts/chart1.xml'})
        with ZipFile(updated.path) as z:
            links = 'ppt/charts/_rels/chart1.xml.rels'
            root = ET.fromstring(z.read(links))
            root[0].set('TargetMode', 'External')
            root[0].set('Target', 'https://example.com/external.xlsx')
            write_parts(z, 'external.pptx', {links: ET.tostring(root)})
        external = art.open('external.pptx')
        self.assertEqual(external.check_charts()['status'], 'unverified')
        with self.assertRaisesRegex(ValueError, 'embedded XLSX'):
            external.edit_chart(shape.name, title='External', output='renamed.pptx')
        self.assertEqual(sha256(updated.path), updated.revision)


if __name__ == '__main__':
    unittest.main()
