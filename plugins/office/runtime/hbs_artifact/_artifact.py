# SPDX-License-Identifier: MPL-2.0
"""One immutable Office file revision and the derived data for this Python session."""
from copy import deepcopy
from pathlib import Path

import office
from document_files import page_indices

from . import _layout, _text


def changes_list(changes):
    edits = list(changes)
    if not edits or not all(isinstance(item, dict) for item in edits):
        raise ValueError('Provide a nonempty sequence of edit dictionaries.')
    return edits


class Artifact:
    def __init__(self, path):
        self.path = Path(path).resolve(strict=True)
        self.revision = office.sha256(self.path)
        self._report = None
        self._layout = None

    def _check(self):
        if office.sha256(self.path) != self.revision:
            raise RuntimeError(f'Document changed. Reopen it before continuing: {self.path}')

    def _read_report(self):
        return office.inspect(self.path)

    def _inspection(self):
        self._check()
        if self._report is None:
            report = self._read_report()
            if report['sha256'] != self.revision:
                raise RuntimeError('Document changed during inspection. Reopen it before continuing.')
            self._report = report
        return self._report

    def inspect(self):
        """Full structural report. Use summary() when the model only needs counts."""
        return deepcopy(self._inspection())

    def summary(self):
        return deepcopy(office.inspection_summary(self._inspection()))

    def checkpoint(self):
        """Retain a versioned, workspace-local snapshot for another Python invocation."""
        from ._checkpoint import checkpoint
        return checkpoint(self)

    def compare(self, other, *, details=False):
        """Use True for all change records or 'edits' to count but omit cache-only differences."""
        from ._diff import compare
        if type(details) is not bool and details != 'edits':
            raise ValueError("Use details=True, False or 'edits'.")
        return compare(self, other, details)

    def native(self):
        """Start an isolated, reusable Office engine inside a with block."""
        from ._native import NativeSession
        return NativeSession(self)

    def _preview(self, output_dir=None, timeout=None, refresh=False):
        self._check()
        parent = Path(output_dir or Path.cwd() / '.tmp' / 'document-previews').resolve()
        if (not refresh and self._layout is not None and (output_dir is None or self._layout.pdf.parent.parent == parent)
                and self._layout.intact()):
            return self._layout
        self._layout = _layout.Layout.convert(self, parent, timeout)
        return self._layout

    def render(self, pages=None, *, dpi=144, region=None, output_dir=None, timeout=None, refresh=False):
        """Render 1-based PDF pages and optionally a top-left region (x, y, width, height) in points."""
        previous = self._layout
        layout = self._preview(output_dir, timeout, refresh)
        return layout.render(pages, dpi, region, layout is previous)

    def locate(self, text, *, pages=None):
        """Find text on rendered pages. A match can have several rectangles across line breaks."""
        return self._preview().locate(text, pages)

    def check_layout(self):
        """Return review candidates. The PDF may not contain every source object or glyph."""
        return self._preview().check(self._inspection())

    def compare_layout(self, other, *, dpi=144):
        """Compare rendered page pixels, not workbook values or hidden document content."""
        if self.kind != other.kind:
            raise ValueError('Compare documents of the same kind.')
        return _layout.compare(self._preview(), other._preview(), dpi)

    def review_changes(self, other, *, dpi=144):
        """Combine structural and visual evidence. Reuse verified machine checks, never visual approval."""
        changes = self.compare(other)
        layout = self.compare_layout(other, dpi=dpi)
        selected = layout['changed'] + layout['added']
        baseline = self._layout
        revised = other._layout
        checks = revised.check(other._inspection(), baseline=baseline, changed=set(selected))
        images = revised.render(selected, dpi, None, True)['pages'] if selected else []
        result = {'changes': changes, 'layout': layout, 'checks': checks,
                  'reviewPages': [{'number': p['number'], 'image': p['image']} for p in images],
                  'visualReview': 'pending'}
        if other.kind == 'workbook':
            result['calculation'] = other.summary()
        self._check()
        other._check()
        return result


class TextArtifact(Artifact):
    def add_chart(self, name, *, output, kind, data, box, slide=None, after=None, **options):
        """Add a native chart with an embedded data matrix. Positions and sizes use EMU."""
        from ._embedded import write
        return write(self, name, output, slide, options, create=dict(kind=kind, data=data, box=box, after=after))

    def edit_chart(self, name, *, output, slide=None, inputs=None, **options):
        """Edit a chart, optionally changing literal inputs in its embedded workbook."""
        from ._embedded import write
        return write(self, name, output, slide, options, inputs=inputs)

    def check_charts(self, name=None, *, slide=None):
        """Check the embedded XLSX bindings of Word body or PowerPoint slide charts."""
        from ._embedded import audit
        return audit(self, name, slide)

    def find(self, text):
        """Find editable literal spans, including tables. Excludes field results and deleted runs."""
        self._check()
        matches = _text.find(self, text)
        self._check()
        return matches

    def edit(self, changes, *, output):
        """Apply ordered text/geometry changes to a candidate and return its published revision."""
        _text.edit(self, output, changes_list(changes))
        return type(self)(output)


class Document(TextArtifact):
    kind = 'document'

    def outline(self):
        """Heading levels, paragraph indices and bookmarks in document order."""
        return deepcopy(self._inspection()['outline'])

    def tables(self, selection=None):
        """One-based table, row, column and paragraph positions. Nested tables have their own IDs."""
        report = self._inspection()
        tables = report['tableIndex']
        result = [deepcopy(tables[i]) for i in page_indices(selection, len(tables), 'table')]
        for table in result:
            for row in table['rows']:
                for cell in row['cells']:
                    cell['text'] = '\n'.join(report['paragraphs'][i - 1] for i in cell['paragraphs'])
        return result

    def paragraphs(self, selection=None, *, part='word/document.xml'):
        """One-based paragraph numbers, including table paragraphs, relative to one document part."""
        report = self._inspection()
        parts = {p['part']: p['paragraphs'] for p in report['headers'] + report['footers']}
        parts['word/document.xml'] = report['paragraphs']
        paragraphs = parts[part]
        return [{'part': part, 'paragraph': i + 1, 'text': paragraphs[i]}
                for i in page_indices(selection, len(paragraphs), 'paragraph')]


class Presentation(TextArtifact):
    kind = 'presentation'

    def slides(self, selection=None):
        slides = self._inspection()['slides']
        return [deepcopy(slides[i]) for i in page_indices(selection, len(slides), 'slide')]

    def group_review(self, selection=None, *, shape=None):
        """Return all group diagnostics and only the members they cite, plus a requested child ID."""
        slides = self._inspection()['slides']
        result = []
        for index in page_indices(selection, len(slides), 'slide'):
            slide = slides[index]
            members = slide['groupMembers']
            issues = slide['groupIssues']
            ids = {i[key] for i in issues for key in ('shape', 'coveredBy') if key in i}
            ids.add(shape)
            result.append({'slide': index + 1, 'memberCount': len(members), 'issues': deepcopy(issues),
                           'members': [deepcopy(m) for m in members if m['id'] in ids]})
        return result

    def render_shape(self, slide, shape, *, dpi=144):
        """Crop the on-slide rectangle, including overlapping objects within it."""
        report = self._inspection()
        target = report['slides'][page_indices([slide], report['slideCount'], 'slide')[0]]
        matches = [s for s in [*target['shapes'], *target.get('groupMembers', ())] if s['id'] == shape]
        if len(matches) != 1 or matches[0]['outsideSlide'] is not False:
            raise ValueError('Select one shape with known bounds inside the slide.')
        previous = self._layout
        layout = self._preview()
        if report['slideCount'] != layout.count:
            raise ValueError('Printed pages do not correspond one-to-one with slides. Inspect the PDF pages.')
        region = layout.shape_region(slide, matches[0], report)
        return layout.render([slide], dpi, region, layout is previous)
