# SPDX-License-Identifier: MPL-2.0
"""Count native document features while validating OPC parts, independently of editor support."""
from collections import Counter
import re

_WORD = '{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'
_SHEET = '{http://schemas.openxmlformats.org/spreadsheetml/2006/main}'
_X14 = '{http://schemas.microsoft.com/office/spreadsheetml/2009/9/main}'
_SLIDE = '{http://schemas.openxmlformats.org/presentationml/2006/main}'
_DRAWING = '{http://schemas.openxmlformats.org/drawingml/2006/main}'

_FEATURES = {
    _WORD + 'bookmarkStart': 'bookmarks', _WORD + 'hyperlink': 'hyperlinks',
    _WORD + 'tbl': 'tables', _WORD + 'sectPr': 'sections', _WORD + 'sdt': 'contentControls',
    _WORD + 'comment': 'comments', _WORD + 'fldSimple': 'fields',
    _WORD + 'ins': 'insertions', _WORD + 'del': 'deletions',
    _SLIDE + 'timing': 'timingTrees', _SLIDE + 'transition': 'transitions',
    _SLIDE + 'notes': 'notes', _SLIDE + 'sldMaster': 'masters',
    _SLIDE + 'sldLayout': 'layouts', _DRAWING + 'tbl': 'tables',
    _SHEET + 'table': 'tables', _SHEET + 'definedName': 'definedNames',
    _SHEET + 'mergeCell': 'mergedCells', _SHEET + 'autoFilter': 'autoFilters',
    _SHEET + 'dataValidation': 'validations', _X14 + 'dataValidation': 'validations',
    _SHEET + 'conditionalFormatting': 'conditionalFormats', _X14 + 'conditionalFormatting': 'conditionalFormats',
    _SHEET + 'pivotTableDefinition': 'pivotTables',
    '{http://schemas.openxmlformats.org/drawingml/2006/chart}chartSpace': 'charts',
}


def features(root):
    counts = Counter()
    for node in root.iter():
        tag = node.tag
        name = _FEATURES.get(tag)
        if name:
            counts[name] += 1
        elif tag == _WORD + 'fldChar' and node.get(_WORD + 'fldCharType') == 'begin':
            counts['fields'] += 1
        elif tag == _SHEET + 'pane' and node.get('state') in ('frozen', 'frozenSplit'):
            counts['frozenPanes'] += 1
    return counts


def contrast(foreground, background):
    """Advisory sRGB ratio for explicit, opaque colors. No theme or gradient guesses."""
    if not all(isinstance(value, str) and re.fullmatch(r'[0-9a-fA-F]{6}', value)
               for value in (foreground, background)):
        return None

    def luminance(value):
        def linear(channel):
            c = channel / 255
            return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4
        return sum(k * linear(v) for k, v in zip((0.2126, 0.7152, 0.0722), bytes.fromhex(value)))

    a, b = sorted(map(luminance, (foreground, background)))
    return round((b + 0.05) / (a + 0.05), 2)


def low_contrast(ratio, points=None, bold=False):
    # WCAG 2.2 SC 1.4.3 as a review hint only. Unknown size uses the
    # less restrictive large-text ratio, never an assumed body-text size.
    large = points is None or points >= 18 or (bold and points >= 14)
    return ratio is not None and ratio < (3 if large else 4.5)
