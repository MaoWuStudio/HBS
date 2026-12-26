# SPDX-License-Identifier: MPL-2.0
"""PowerPoint placeholder typography. Stored styles and scaling are estimates, not measured ink."""
from collections import Counter

from pptx.enum.shapes import PP_PLACEHOLDER as PH
from pptx.opc.constants import RELATIONSHIP_TYPE as RT
from pptx.oxml.ns import qn
from office_colors import drawing_color, theme_colors
from office_features import contrast, low_contrast


def _size(node, path):
    if node is not None:
        props = node.find(path)
        if props is not None:
            return props.get('sz')
    return None


def _list_size(style, level):
    return (_size(style, qn(f'a:lvl{level + 1}pPr') + '/' + qn('a:defRPr'))
            or _size(style, qn('a:defPPr') + '/' + qn('a:defRPr')))


def _dominant_size(shape, styles):
    # Count visible characters, not runs. A single bold word may be split across
    # several runs. Ignore prompt text in the template and empty paragraph marks.
    weights = Counter()
    for paragraph in shape.element.xpath('./p:txBody/a:p'):
        props = paragraph.find(qn('a:pPr'))
        level = props.get('lvl', '0') if props is not None else '0'
        if not level.isdecimal():
            return None
        default = _size(props, qn('a:defRPr'))
        for style in styles:
            if default:
                break
            default = _list_size(style, int(level))
        for run in paragraph:
            if run.tag not in (qn('a:r'), qn('a:fld')):
                continue
            text = run.findtext(qn('a:t')) or ''
            length = len(''.join(text.split()))
            if length:
                size = _size(run, qn('a:rPr')) or default
                weights[int(size) if size and size.isdecimal() else None] += length
    if weights:
        size, weight = weights.most_common(1)[0]
        if size and weight * 2 > weights.total():
            # PowerPoint can store 72 pt runs with a 25% text-frame scale.
            autofit = shape.element.xpath('./p:txBody/a:bodyPr/a:normAutofit')
            scale = autofit[0].fontScale if autofit else 100
            return round(size * scale / 10000, 2)
    return None


def _placeholder_style(slide, shape):
    """Follow the layout by index and the master by role, never by display name."""
    if not shape.has_text_frame or not shape.is_placeholder:
        return {}
    layout = slide.slide_layout
    placeholder = layout.placeholders.get(shape.placeholder_format.idx)
    kind = shape.placeholder_format.type
    if placeholder is not None and shape.element.ph.get('type') is None:
        kind = placeholder.placeholder_format.type
    if kind in (PH.TITLE, PH.CENTER_TITLE, PH.VERTICAL_TITLE):
        role, master_type = 'title', PH.TITLE
    elif kind in (PH.BODY, PH.OBJECT, PH.VERTICAL_BODY, PH.VERTICAL_OBJECT):
        role, master_type = 'body', PH.BODY
    else:
        return {}
    master = layout.slide_master
    styles = [item.element.find(qn('p:txBody') + '/' + qn('a:lstStyle'))
              for item in (shape, placeholder, master.placeholders.get(master_type)) if item is not None]
    styles.append(master.element.find(qn('p:txStyles') + '/' + qn(f'p:{role}Style')))
    return {'textRole': role, 'dominantFontPt': _dominant_size(shape, styles)}


def slide_theme(slide):
    layout = slide.slide_layout
    master = layout.slide_master
    try:
        theme = master.part.part_related_by(RT.THEME)
    except (KeyError, ValueError):
        return {}
    mapping = master.element.find(qn('p:clrMap'))
    for owner in (slide, layout):
        override = owner.element.find(qn('p:clrMapOvr'))
        if override is not None:
            custom = override.find(qn('a:overrideClrMapping'))
            if custom is not None:
                mapping = custom
            break
    return theme_colors(theme.blob, mapping.attrib if mapping is not None else {})


def text_style(slide, shape, theme):
    style = _placeholder_style(slide, shape)
    if shape.has_text_frame:
        background = drawing_color(shape.element.find(qn('p:spPr') + '/' + qn('a:solidFill')), theme)
        if background:
            candidates = []
            for run in shape.element.xpath('./p:txBody/a:p/a:r[normalize-space(a:t)]'):
                props = run.find(qn('a:rPr'))
                if props is not None and props.find(qn('a:highlight')) is not None:
                    continue
                fill = props.find(qn('a:solidFill')) if props is not None else None
                if fill is None and (props is None or not props.xpath('./a:noFill|./a:gradFill|./a:pattFill')):
                    fill = run.getparent().find(qn('a:pPr') + '/' + qn('a:defRPr') + '/' + qn('a:solidFill'))
                foreground = drawing_color(fill, theme)
                ratio = contrast(foreground, background)
                if ratio is not None:
                    size = props.get('sz', '') if props is not None else ''
                    bold = props is not None and props.get('b') in ('1', 'true')
                    points = int(size) / 100 if size.isdecimal() else style.get('dominantFontPt')
                    candidates.append((ratio, foreground, low_contrast(ratio, points, bold)))
            if candidates:
                ratio, foreground, _ = min(candidates)
                style.update(minContrastRatio=ratio, foreground=foreground, background=background)
                flagged = [item for item in candidates if item[2]]
                if flagged:
                    style['lowContrastRatio'] = min(flagged)[0]
    return style


def typography_issues(number, shapes):
    """Flag inverted size hierarchy for review. Equal sizes can be intentional."""
    bodies = [s for s in shapes if s.get('textRole') == 'body' and s['dominantFontPt']]
    hints = [{'type': 'possible_low_contrast', 'slide': number, 'shape': s['id'], 'ratio': s['lowContrastRatio']}
             for s in shapes if 'lowContrastRatio' in s]
    if not bodies:
        return hints
    body = max(bodies, key=lambda s: len(''.join(s['text'].split())))
    return hints + [{'type': 'title_smaller_than_body', 'slide': number, 'shape': s['id'], 'bodyShape': body['id'],
             'titlePt': s['dominantFontPt'], 'bodyPt': body['dominantFontPt']}
            for s in shapes if s.get('textRole') == 'title' and s['dominantFontPt']
            and s['dominantFontPt'] < body['dominantFontPt']]
