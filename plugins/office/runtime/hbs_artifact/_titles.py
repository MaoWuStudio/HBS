# SPDX-License-Identifier: MPL-2.0
"""Measure title trials using differences between actual, slide-sized native tiles."""
from itertools import groupby
from math import ceil, floor
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZipFile

from lxml import etree as ET
from PIL import Image, ImageChops

from document_files import write_parts
from ._text import A, P, _parts, _xml


def _single_slide(source, slide, work):
    """Make a disposable view of one slide, keeping its master, layout and media relationships."""
    manifest = 'ppt/presentation.xml'
    path = work / ('template' + source.path.suffix)
    source._check()
    with ZipFile(source.path) as package:
        selected = next(part for part, n in _parts(package, False) if n == slide)
        deck = _xml(package, manifest)
        ids = deck.find(P + 'sldIdLst')
        chosen = ids[slide - 1]
        for item in list(ids):
            if item is not chosen:
                ids.remove(item)
        number = str(int(deck.get('firstSlideNum', '1')) + slide - 1)
        deck.set('firstSlideNum', number)
        root = _xml(package, selected)
        # Some engines start automatic slide numbers at one regardless of
        # firstSlideNum. Freeze explicit page fields in this private view only.
        for field in root.iter(A + 'fld'):
            if field.get('type', '').lower() == 'slidenum':
                field.tag = A + 'r'
                field.attrib.clear()
                text = field.find(A + 't')
                if text is None:
                    text = ET.SubElement(field, A + 't')
                text.text = number
        write_parts(package, path, {manifest: ET.tostring(deck, encoding='UTF-8'),
                                    selected: ET.tostring(root, encoding='UTF-8')})
    source._check()
    return type(source)(path)


def _evidence(control, path, frame):
    with Image.open(path) as trial:
        if trial.size != control.size:
            raise ValueError('Slide size changed between trials.')
        with ImageChops.difference(control, trial.convert('RGB')) as delta:
            bounds = delta.getbbox()
            if not bounds:
                return {'inkBounds': None, 'inkBands': [], 'outsideFrame': None}
            y = 0
            bands = []
            for visible, rows in groupby(delta.getprojection()[1]):
                end = y + sum(1 for _ in rows)
                if visible:
                    bands.append([y, end])
                y = end
    x, y, r, b = bounds
    left, top, right, bottom = frame
    return {'inkBounds': list(bounds), 'inkBands': bands,
            'outsideFrame': x < left or y < top or r > right or b > bottom}


def trials(live, slide, shape, text, sizes, dpi):
    if type(slide) is not int or type(shape) is not int:
        raise ValueError('Specify the one-based slide and the file shape ID.')
    if not isinstance(text, str) or not text.strip() or len(text.splitlines()) != 1:
        raise ValueError('Supply the literal title as one nonempty paragraph.')
    if not isinstance(sizes, (tuple, list)):
        raise ValueError('Specify a list of trial sizes in points.')
    source = live.source
    data, = source.slides([slide])
    targets = [s for s in data['shapes'] if s['id'] == shape]
    if len(targets) != 1 or not targets[0]['textFrame'] or targets[0]['outsideSlide'] is not False or targets[0]['rotation']:
        raise ValueError('Choose one unrotated top-level text frame with known in-slide bounds.')
    target = targets[0]
    report = source._inspection()
    results = []
    with TemporaryDirectory(dir=live._profile) as directory:
        work = Path(directory)
        template = _single_slide(source, slide, work)

        def view(title, size):
            edits = [dict(slide=1, shape=shape, old=target['text'], new=title)]
            if size is not None:
                edits.append(dict(slide=1, shape=shape, fontSize=size))
            revision = template.edit(edits, output=work / ('trial' + source.path.suffix))
            live.load(revision)
            return live.render([1], dpi=dpi)['pages'][0]['image']

        try:
            # A nonbreaking space keeps the placeholder active. All other
            # graphics remain, so a rule or logo does not count as title ink.
            with Image.open(view('\u00a0', None)) as blank:
                control = blank.convert('RGB')
            with control:
                sx, sy = control.width / report['width'], control.height / report['height']
                frame = [floor(target['left'] * sx), floor(target['top'] * sy),
                         ceil((target['left'] + target['width']) * sx), ceil((target['top'] + target['height']) * sy)]
                for size in [None, *sizes]:
                    path = view(text, size)
                    points = target.get('dominantFontPt') if size is None else size
                    evidence = _evidence(control, path, frame)
                    bounds = evidence['inkBounds']
                    # Adjacent lines need not have a completely white row between them.
                    if bounds and points:
                        evidence['inkHeightEm'] = round((bounds[3] - bounds[1]) * 72 / dpi / points, 2)
                    results.append({'template': size is None, 'fontPt': points, 'image': path, **evidence})
        finally:
            live.load(source)
    return {'slide': slide, 'shape': shape, 'frame': frame, 'unit': 'px', 'dpi': dpi,
            'trials': results, 'visualReview': 'pending',
            'note': 'Single-slide trials only. Ink bands are changed pixel rows, not line counts. A tall inkHeightEm '
                    'can indicate wrapping. Check the images and render the final slide in the complete file.'}
