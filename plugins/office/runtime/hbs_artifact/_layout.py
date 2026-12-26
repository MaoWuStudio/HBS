# SPDX-License-Identifier: MPL-2.0
"""Private, revision-scoped PDF/PNG reuse. No file or cache is shared with the Host."""
from contextlib import closing
from copy import deepcopy
import hashlib
import json
import math
from pathlib import Path
import re
from types import SimpleNamespace

import pypdfium2 as pdfium

import office
from document_files import create_output_directory, page_indices


def _intact(path, digest):
    try:
        return office.sha256(path) == digest
    except FileNotFoundError:
        return False


def _region(page, rectangle):
    """Map native PDF text boxes to top-left coordinates, including rotated sheets."""
    left, bottom, right, top = page.get_bbox()
    x1, y1, x2, y2 = rectangle
    box = {
        0: (x1 - left, top - y2, x2 - left, top - y1),
        90: (y1 - bottom, x1 - left, y2 - bottom, x2 - left),
        180: (right - x2, y1 - bottom, right - x1, y2 - bottom),
        270: (top - y2, right - x2, top - y1, right - x1),
    }[page.get_rotation()]
    return [box[0], box[1], box[2] - box[0], box[3] - box[1]]


def _pixels(page, dpi):
    with closing(page.render(scale=dpi / 72)) as bitmap, bitmap.to_pil() as image:
        return image.size, image.mode, hashlib.sha256(image.tobytes()).digest()


def _shape_region(page, shape, report):
    w, h = page.get_size()
    # Scale endpoints, not dimensions, to avoid rounding a flush edge outside the page.
    left = w * shape['left'] / report['width']
    top = h * shape['top'] / report['height']
    right = w * (shape['left'] + shape['width']) / report['width']
    bottom = h * (shape['top'] + shape['height']) / report['height']
    return left, top, right - left, bottom - top


def _slide_issues(page, content, text, report, index):
    visible = ''.join(text.split())
    printed = []
    slide = report['slides'][index]
    for shape in [*slide['shapes'], *slide.get('groupMembers', ())]:
        if shape.get('group'):
            continue
        # Generated bullets and table separators are absent in the source runs.
        lines = [''.join(line.split()) for line in re.split(r'[\r\n\v\t]', shape['text']) if line.strip()]
        if not lines:
            continue
        location = {'page': index + 1, 'shape': shape['id'], 'name': shape['name']}
        if any(line not in visible for line in lines):
            yield {**location, 'type': 'slide_text_not_found_in_pdf'}
        elif (shape['textFrame'] and shape['outsideSlide'] is False and not shape['rotation']
              and not shape.get('transformedText') and not page.get_rotation()):
            # An in-bounds shape can still paint text beyond its frame. This is a
            # review hint: intentional overflow and PDF text ordering can differ.
            x, y, width, height = _shape_region(page, shape, report)
            left, _, _, top = page.get_bbox()
            bounded = content.get_text_bounded(left + x, top - y - height, left + x + width, top - y)
            inside = ''.join(bounded.split())
            if any(line not in inside for line in lines):
                yield {**location, 'type': 'possible_text_overflow', 'regionPoints': [x, y, width, height]}
            # Do not infer occlusion from overlapping shape boxes alone. Use
            # unambiguous printed lines and skip repeated labels/rotated text.
            for literal in shape['text'].splitlines():
                literal = literal.strip()
                if not literal or text.count(literal) != 1:
                    continue
                with closing(content.search(literal, match_case=True)) as search:
                    match = search.get_next()
                    if match is None or search.get_next() is not None:
                        continue
                    for n in range(content.count_rects(*match)):
                        printed.append((*_region(page, content.get_rect(n)), shape['id']))
    active = []
    reported = set()
    for x, y, w, h, shape in sorted(printed, key=lambda item: item[1]):
        active = [other for other in active if other[1] + other[3] > y]
        for left, top, width, height, other_id in active:
            pair = tuple(sorted((other_id, shape)))
            if other_id != shape and max(left, x) < min(left + width, x + w) and pair not in reported:
                reported.add(pair)
                yield {'page': index + 1, 'type': 'possible_text_overlap', 'shapes': list(pair)}
        active.append((x, y, w, h, shape))


def compare(before, after, dpi):
    """Compare rendered pages by position, including pages affected by reflow."""
    if not math.isfinite(dpi) or dpi <= 0:
        raise ValueError('DPI must be positive and finite.')
    old, new = before.fingerprints(dpi), after.fingerprints(dpi)
    return {'beforePages': len(old), 'afterPages': len(new), 'dpi': dpi,
            'changed': [n for n, (a, b) in enumerate(zip(old, new), 1) if a != b],
            'added': list(range(len(old) + 1, len(new) + 1)), 'removed': list(range(len(new) + 1, len(old) + 1)),
            'visualReview': 'pending'}


class Layout:
    @classmethod
    def convert(cls, source, output_dir, timeout):
        args = SimpleNamespace(file=source.path, command='render', output_dir=output_dir, pdf_only=True, timeout=timeout)
        result = office.convert(args)
        if result['sourceSha256'] != source.revision:
            raise RuntimeError('Document changed before rendering. Reopen the current revision.')
        return cls(result)

    def __init__(self, result):
        self.result = result
        self.pdf = Path(result['pdf'])
        self.views = self.pdf.parent
        self.digest = office.sha256(self.pdf)
        self.images = {}
        self._fingerprints = {}
        self.checks = {}
        with pdfium.PdfDocument(self.pdf) as document:
            self.count = len(document)

    def intact(self):
        return _intact(self.pdf, self.digest)

    def fingerprints(self, dpi):
        # Retain just the page geometry and digest when comparing many drafts
        # against one baseline. A changed source or PDF invalidates the whole layout.
        if dpi not in self._fingerprints:
            pages = []
            with pdfium.PdfDocument(self.pdf) as document:
                for index in range(len(document)):
                    with closing(document[index]) as page:
                        pages.append((page.get_size(), _pixels(page, dpi)))
            self._fingerprints[dpi] = pages
        return self._fingerprints[dpi]

    def shape_region(self, slide, shape, report):
        with pdfium.PdfDocument(self.pdf) as document, closing(document[slide - 1]) as page:
            return _shape_region(page, shape, report)

    def render(self, pages, dpi, region, reused):
        selection = [index + 1 for index in page_indices(pages, self.count)]
        region = tuple(region) if region is not None else None
        images = self.images.setdefault((dpi, region), {})
        cached = [n for n in selection if n in images and _intact(images[n][0]['image'], images[n][1])]
        known = set(cached)
        missing = [n for n in selection if n not in known]
        work = create_output_directory(self.views, 'view-' if self.views == self.pdf.parent else 'hbs-office-')
        if missing:
            for item in office.rasterize(self.pdf, work, dpi, missing, region):
                images[item['number']] = item, office.sha256(item['image'])
        result = {**deepcopy(self.result), 'pageCount': self.count, 'dpi': dpi,
                  'reusedPdf': reused, 'reusedPages': cached}
        return office.render_manifest(result, work, [deepcopy(images[n][0]) for n in selection])

    def locate(self, text, pages):
        if not isinstance(text, str) or not text:
            raise ValueError('Provide nonempty text to locate.')
        matches = []
        with pdfium.PdfDocument(self.pdf) as document:
            for index in page_indices(pages, self.count):
                with closing(document[index]) as page, closing(page.get_textpage()) as content:
                    with closing(content.search(text, match_case=True)) as search:
                        while found := search.get_next():
                            count = content.count_rects(*found)
                            regions = [_region(page, content.get_rect(i)) for i in range(count)]
                            matches.append({'page': index + 1, 'pageSpace': 'pdf', 'regions': regions})
        return matches

    def check(self, report, *, baseline=None, changed=None):
        issues = deepcopy(report.get('designIssues', []))
        checked, reused = [], []
        kind = report['kind']
        if kind == 'presentation':
            for slide in report['slides']:
                issues.extend(deepcopy(slide['typographyIssues']))
                issues.extend(deepcopy(slide.get('groupIssues', [])))
                for shape in slide['shapes']:
                    if shape['outsideSlide'] is not False:
                        issues.append({'slide': slide['number'], 'shape': shape['id'], 'name': shape['name'],
                                       'type': 'outside_slide' if shape['outsideSlide'] else 'unknown_bounds'})
            if self.count != report['slideCount']:
                issues.append({'type': 'slide_page_count_mismatch', 'slideCount': report['slideCount']})
        with pdfium.PdfDocument(self.pdf) as document:
            for index in range(len(document)):
                number = index + 1
                if number in self.checks:
                    issues.extend(deepcopy(self.checks[number]['issues']))
                    reused.append(number)
                    continue
                with closing(document[index]) as page, closing(page.get_textpage()) as content:
                    text = content.get_text_range()
                    slide = report['slides'][index] if kind == 'presentation' and self.count == report['slideCount'] else None
                    signature = hashlib.sha256(json.dumps([kind, text, slide], sort_keys=True).encode()).hexdigest()
                    if (baseline is not None and number not in changed and number in baseline.checks
                            and signature == baseline.checks[number]['signature']):
                        self.checks[number] = deepcopy(baseline.checks[number])
                        issues.extend(deepcopy(self.checks[number]['issues']))
                        reused.append(number)
                        continue
                    checked.append(number)
                    offset = len(issues)
                    if not text.strip():
                        # A photograph or diagram can have no text and still be an entire page.
                        with closing(page.render(scale=1)) as bitmap, bitmap.to_pil() as image:
                            if all(low == high for low, high in image.getextrema()):
                                issues.append({'page': index + 1, 'type': 'possibly_blank_page'})
                    if kind == 'workbook' and re.search(r'#{3,}', text):
                        issues.append({'page': index + 1, 'type': 'possible_column_overflow'})
                    if slide is not None:
                        issues.extend(_slide_issues(page, content, text, report, index))
                    self.checks[number] = {'signature': signature, 'issues': deepcopy(issues[offset:])}
        return {'pageCount': self.count, 'pdf': str(self.pdf), 'issues': issues, 'visualReview': 'pending',
                'checkedPages': checked, 'reusedChecks': reused}
