# SPDX-License-Identifier: MPL-2.0
"""Translate Calc's sparse row/column runs to the pixel grid used by paintPartTile."""
from fractions import Fraction
import math


def _runs(data, flag=False):
    value = None
    for run in data.split():
        if ':' in run:
            value, end = map(int, run.split(':'))
        elif flag and value is not None:
            value, end = 1 - value, int(run)
        else:
            raise ValueError('Invalid Calc geometry run.')
        yield value, end


def _visible_sizes(axis, final):
    # COKit sizes use a width/height and an inclusive end index. Visibility
    # uses alternating booleans. Merge the three runs without expanding the sheet.
    sizes = _runs(axis['sizes'])
    hidden = _runs(axis['hidden'], True)
    filtered = _runs(axis['filtered'], True)
    i = 0
    try:
        size, s = next(sizes)
        hide, h = next(hidden)
        omit, f = next(filtered)
        while True:
            end = min(s, h, f, final)
            if end < i:
                raise ValueError('Invalid Calc grid order.')
            if size and not hide and not omit:
                yield i, end, size
            if end == final:
                return
            i = end + 1
            if end == s:
                size, s = next(sizes)
            if end == h:
                hide, h = next(hidden)
            if end == f:
                omit, f = next(filtered)
    except StopIteration as error:
        raise ValueError('Requested range extends beyond the engine grid.') from error


def _axis(axis, first, last, dpi):
    # Calc snaps each visible cell to a whole pixel before summing offsets.
    # Preserve that zoom in the integer tile request, then remove edge padding.
    spans = list(_visible_sizes(axis, last))
    extent = sum(max(0, end - max(i, first) + 1) * size for i, end, size in spans)
    if not extent:
        raise ValueError('The requested region is hidden or filtered out.')
    scale = (Fraction(str(dpi)) / 1440).limit_denominator(extent)
    px, twips = scale.numerator, scale.denominator
    if not px:
        raise ValueError('The requested DPI produces an empty tile.')
    start = stop = 0
    for i, end, size in spans:
        unit = max(1, size * px // twips)
        start += max(0, min(end + 1, first) - i) * unit
        stop += (end + 1 - i) * unit
    origin = start // px
    blocks = (stop + px - 1) // px - origin
    return origin * twips, blocks * twips, blocks * px, start - origin * px, stop - origin * px


def grid_tile(geometry, area, dpi):
    if int(geometry['part']) != area['Sheet']:
        raise ValueError('Sheet geometry came from a different worksheet.')
    if not math.isfinite(dpi) or dpi <= 0:
        raise ValueError('DPI must be positive and finite.')
    x, w, columns, left, right = _axis(geometry['columns'], area['StartColumn'], area['EndColumn'], dpi)
    y, h, rows, top, bottom = _axis(geometry['rows'], area['StartRow'], area['EndRow'], dpi)
    return {'bounds': (x, y, w, h), 'size': (columns, rows), 'crop': (left, top, right, bottom)}
