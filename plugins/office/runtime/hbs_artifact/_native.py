# SPDX-License-Identifier: MPL-2.0
"""Typed operations on a live, private copy of one Office document."""
import math
from pathlib import Path
from zipfile import ZipFile

from openpyxl.utils.cell import get_column_letter
from PIL import Image

from document_files import create_output_directory, page_indices
from workbook_cache import needs_spill_probe
from ._files import check_package, staged_output
from ._kit import Kit
from ._workbook import Workbook, _bounds, _recalculate, _reference


def _cell(address):
    if not isinstance(address, str) or ':' in address:
        raise ValueError('Expected a single A1 cell address.')
    column, row, _, _ = _bounds(address)
    return f'{get_column_letter(column)}{row}'


def _twips(rectangle):
    # UNO positions/sizes are hundredths of a millimetre.
    return tuple(round(value * 1440 / 2540) for value in rectangle)


def _region(bounds, crop):
    if crop is None:
        return bounds
    if len(crop) != 4 or not all(math.isfinite(value) for value in crop):
        raise ValueError('A region needs x, y, width and height in points.')
    left, top, width, height = bounds
    x, y, w, h = (round(value * 20) for value in crop)
    if min(x, y) < 0 or x + w > width or y + h > height:
        raise ValueError('Region outside the selected page or slide.')
    return left + x, top + y, w, h


class NativeSession(Kit):
    def _paint(self, tiles, dpi, *, grid=None):
        if not math.isfinite(dpi) or dpi <= 0:
            raise ValueError('DPI must be positive and finite.')
        self.source._check()
        parent = Path.cwd() / '.tmp' / 'document-previews'
        parent.mkdir(parents=True, exist_ok=True)
        work = create_output_directory(parent, 'hbs-tiles-')
        images = []
        for number, part, bounds in tiles:
            x, y, w, h = bounds
            columns, rows = (round(w * dpi / 1440), round(h * dpi / 1440)) if grid is None else grid['size']
            if min(x, y) < 0 or min(columns, rows, w, h) <= 0:
                raise ValueError('The selected rectangle does not have a visible area at this DPI.')
            frame = ' '.join(str(n) for n in (part, x, y, w, h, columns, rows))
            mode, pixels = self._request('paint', frame, expected='pixels')
            if len(pixels) != columns * rows * 4:
                raise RuntimeError('Incorrect native tile size.')
            path = work / f'part-{number:03d}.png'
            with Image.frombytes('RGBA', (columns, rows), pixels, 'raw', mode) as image:
                if grid is None:
                    image.save(path)
                else:
                    with image.crop(grid['crop']) as cells:
                        columns, rows = cells.size
                        cells.save(path)
            images.append({'number': number, 'image': str(path), 'width': columns, 'height': rows,
                           'boundsTwips': list(bounds), **({'cropPixels': grid['crop']} if grid else {})})
        if not images:
            raise RuntimeError('The native engine reported no pages to render.')
        return {'engine': dict(self.engine), 'operation': 'paintTile', 'sourceSha256': self.source.revision,
                'dpi': dpi, 'refreshed': self._refreshed, 'pages': images, 'visualReview': 'pending'}

    def render(self, pages, *, region=None, dpi=144):
        """Direct page/slide tiles. Writer and Impress use one-based page or slide positions."""
        info = self.info()
        if self.source.kind == 'document':
            rects = info['pageRects']
            # A section forced to an odd/even page can create a zero-sized
            # placeholder in Writer. It has a number, but no paintable canvas.
            selected = list(page_indices(pages, len(rects)))
            empty = [i + 1 for i in selected if not all(rects[i][2:])]
            tiles = [(i + 1, 0, _region(rects[i], region)) for i in selected if all(rects[i][2:])]
            if empty and tiles:
                return {**self._paint(tiles, dpi), 'unpaintablePageNumbers': empty}
            if empty:
                raise ValueError(f'Writer has no paintable canvas for pages {empty}.')
        elif self.source.kind == 'presentation':
            bounds = 0, 0, info['width'], info['height']
            tiles = [(i + 1, i, _region(bounds, region)) for i in page_indices(pages, info['parts'], 'slide')]
        else:
            raise ValueError('Use render_range(sheet, region) for a live worksheet.')
        return self._paint(tiles, dpi)

    def render_range(self, sheet, region, *, dpi=144):
        from ._grid import grid_tile
        self._require('workbook')
        _bounds(region)
        area = self._query('sheetRegion', sheet=sheet, range=region)
        index = area['Sheet']
        if index not in self._grids:
            self._grids[index] = self._request('grid', str(index))
        grid = grid_tile(self._grids[index], area, dpi)
        return {**self._paint([(index + 1, index, grid['bounds'])], dpi, grid=grid), 'sheet': sheet, 'range': region}

    def slide(self, number):
        self._require('presentation')
        return self._query('slide', slide=number)

    def title_trials(self, slide, shape, text, sizes, *, dpi=96):
        """Compare requested sizes with the template for a plain single-paragraph title by OOXML ID."""
        from ._titles import trials
        self._require('presentation')
        return trials(self, slide, shape, text, sizes, dpi)

    def render_shape(self, slide, number, *, dpi=144):
        """Use the native enumeration number from slide(), independent of OOXML shape IDs."""
        data = self.slide(slide)
        target = next((shape for shape in data['shapes'] if shape['number'] == number), None)
        if target is None:
            raise ValueError('Unknown native shape number.')
        return self._paint([(slide, slide-1, _twips(target['bounds']))], dpi)

    def trace(self, sheet, cell, *, direction='dependents', recursive=True, details=False):
        from ._references import References
        self._require('workbook')
        if direction not in ('precedents', 'dependents') or type(recursive) is not bool:
            raise ValueError('Specify dependents or precedents and a boolean recursive flag.')
        cell = _cell(cell)
        if self._references is None:
            self._references = References(self._query('references'), native=True)

        def describe(start, found):
            return self.source._trace_details(start, found, self.values)

        return self._references.trace(sheet, cell, direction, recursive, describe if details else None)

    def values(self, outputs):
        self._require('workbook')
        targets = [{'sheet': sheet, 'cell': _cell(address)} for sheet, address in outputs]
        data = self._query('values', targets=targets)
        return {_reference(t['sheet'], t['cell']): v for t, v in zip(targets, data, strict=True)}

    def simulate(self, scenarios, outputs):
        """Query observable cells without publishing any workbook. One loaded model, sequential trials."""
        self._require('workbook')
        targets = [{'sheet': sheet, 'cell': _cell(address)} for sheet, address in outputs]
        if not targets:
            raise ValueError('Specify output cells.')
        results = {}
        for name, inputs in scenarios.items():
            try:
                changes = []
                for item in inputs:
                    if set(item) != {'sheet', 'cell', 'value'} or type(item['value']) not in (str, int, float):
                        raise ValueError('Native scenarios accept numeric and text inputs. Use file edits for other types.')
                    changes.append({'sheet': item['sheet'], 'cell': _cell(item['cell']), 'value': item['value']})
                output = self._query('scenario', inputs=changes, targets=targets)
                values = {_reference(t['sheet'], t['cell']): v for t, v in zip(targets, output, strict=True)}
                results[name] = {'status': 'errors_found' if any(v['error'] for v in output) else 'success',
                                 'scope': 'observed_cells', 'cells': values}
            except (RuntimeError, ValueError, TypeError, KeyError) as error:
                results[name] = {'status': 'failed', 'error': str(error)}
                self.load(self.source)
        return results

    def recalculate(self, *, output):
        self._require('workbook')

        def calculate(copied, destination, _args, work):
            self._query('calculate')
            converted = work / 'converted'
            converted.mkdir()
            self._export(converted / (copied.stem + '.xlsx'))
            if needs_spill_probe(converted / (copied.stem + '.xlsx')):
                self._export(converted / (copied.stem + '.ods'))
            (converted / (copied.stem + '.xlsx')).replace(destination)
            return dict(self.engine)

        with staged_output(output, self.source) as candidate:
            audit = _recalculate(self.source.path, candidate, None, converter=calculate)
        return Workbook(output, audit)

    def writer_layout(self):
        self._require('document')
        report = self._query('writerLayout')
        info = self.info()
        report.update(pageCount=len(info['pageRects']), missingFonts=info['missingFonts'],
                      positionUnit='1/100 mm', visualReview='pending')
        for f in self.fields()['fields']:
            if f['display'].lower().startswith(('error:', '错误', '錯誤')):
                report['issues'].append({'type': 'possible_field_error', **f})
        return report

    def locate(self, text):
        self._require('document')
        if not isinstance(text, str) or not text:
            raise ValueError('Supply a nonempty search term.')
        return [{**match, 'pageSpace': 'writer', 'positionUnit': '1/100 mm'}
                for match in self._query('find', text=text)]

    def fields(self):
        self._require('document')
        return self._query('fields')

    def refresh_references(self, *, output):
        """Update existing bookmark fields and TOC labels, retaining Word's original TOC settings."""
        from ._word_fields import refresh_references
        self._require('document')
        return refresh_references(self, output)

    def refresh_fields(self, *, output):
        """Refresh Writer fields and document indexes on the in-memory copy. Always export separately."""
        self._require('document')
        if Path(output).resolve() == self.source.path:
            raise ValueError('Use a separate destination for a Writer round trip.')
        # This operation exports the whole document. Never export a view-only chart change.
        if 'previewAdjustment' in self.engine:
            self._load(self.source, preview=False)
        with staged_output(output, self.source) as candidate:
            self._query('refresh')
            self._refreshed = True
            self._export(candidate)
            check_package(candidate)
            with ZipFile(self.source.path) as before, ZipFile(candidate) as after:
                for name in before.namelist():
                    if name.endswith('vbaProject.bin') and (name not in after.namelist() or before.read(name) != after.read(name)):
                        raise RuntimeError('The Writer export did not preserve the VBA project. The output was not replaced.')
        return type(self.source)(output)
