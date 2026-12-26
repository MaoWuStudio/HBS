# SPDX-License-Identifier: MPL-2.0
"""Map nested group members to slide EMU. Use drawing order only for conservative cover hints."""
from math import cos, radians, sin

from pptx.oxml.ns import qn
from office_colors import drawing_color


def _matrix(shape, group):
    """Transform child coordinates to the parent frame, then flip and rotate about its center."""
    x, y, w, h = shape.left, shape.top, shape.width, shape.height
    if None in (x, y, w, h):
        return None
    xf = shape.element.find('*/' + qn('a:xfrm'))
    if xf is None:
        xf = shape.element.find(qn('p:xfrm'))
    attrs = xf.attrib if xf is not None else {}
    cx, cy = x + w / 2, y + h / 2
    ox, oy, sx, sy = cx, cy, 1, 1
    if group:
        off = xf.find(qn('a:chOff')) if xf is not None else None
        ext = xf.find(qn('a:chExt')) if xf is not None else None
        if off is None or ext is None:
            return None
        cw, ch = int(ext.get('cx')), int(ext.get('cy'))
        if cw == 0 or ch == 0:
            return None
        ox, oy = int(off.get('x')) + cw / 2, int(off.get('y')) + ch / 2
        sx, sy = w / cw, h / ch
    angle = radians(shape.rotation)
    if attrs.get('flipH') in ('true', '1'):
        sx *= -1
    if attrs.get('flipV') in ('true', '1'):
        sy *= -1
    a, b, c, d = cos(angle) * sx, -sin(angle) * sy, sin(angle) * sx, cos(angle) * sy
    return a, b, c, d, cx - a * ox - b * oy, cy - c * ox - d * oy


def _corners(shape, ancestors):
    transforms = [_matrix(shape, False), *ancestors]
    if None in transforms:
        return None
    x, y, w, h = shape.left, shape.top, shape.width, shape.height
    points = [(x, y), (x + w, y), (x + w, y + h), (x, y + h)]
    for a, b, c, d, u, v in transforms:
        points = [(a * x + b * y + u, c * x + d * y + v) for x, y in points]
    return [(round(x), round(y)) for x, y in points]


def _contains(box, points):
    # Test each corner against all four edges of the transformed rectangle.
    if not box or not points:
        return False
    sides = list(zip(box, box[1:] + box[:1]))
    for px, py in points:
        crosses = [(bx - ax) * (py - ay) - (by - ay) * (px - ax) for (ax, ay), (bx, by) in sides]
        if not (any(crosses) and (max(crosses) <= 0 or min(crosses) >= 0)):
            return False
    return True


def _opaque(shape, theme):
    props = shape.element.find(qn('p:spPr'))
    if props is None or props.find(qn('a:prstGeom') + '[@prst="rect"]') is None:
        return False
    return drawing_color(props.find(qn('a:solidFill')), theme) is not None


def inspect_groups(slide, number, deck, top, describe, theme):
    members, issues, texts = [], [], []

    def walk(items, path, transforms):
        for shape in items:
            props = shape.element.find('*/' + qn('p:cNvPr'))
            if props is not None and props.get('hidden') in ('1', 'true'):
                continue
            if hasattr(shape, 'shapes'):
                walk(shape.shapes, [*path, shape.shape_id], [_matrix(shape, True), *transforms])
                continue
            info = describe(shape) if path else top[shape.shape_id]
            points = _corners(shape, transforms)
            if path:
                info['groupPath'] = path
                info['outsideSlide'] = None
                if points and deck.slide_width is not None and deck.slide_height is not None:
                    x, y = zip(*points)
                    info.update(left=min(x), top=min(y), width=max(x) - min(x), height=max(y) - min(y),
                                outsideSlide=(min(x) < 0 or min(y) < 0 or max(x) > deck.slide_width
                                              or max(y) > deck.slide_height),
                                transformedText=any(t[1] or t[2] or t[0] < 0 or t[3] < 0 for t in transforms))
                else:
                    info.update(left=None, top=None, width=None, height=None)
                members.append(info)
                if info['outsideSlide'] is not False:
                    issues.append({'type': 'group_member_outside_slide' if info['outsideSlide'] else 'unknown_group_bounds',
                                   'slide': number, 'shape': shape.shape_id, 'groupPath': path})
            if points and _opaque(shape, theme):
                for covered, box in texts:
                    if (path or 'groupPath' in covered) and _contains(points, box):
                        issues.append({'type': 'possible_group_occlusion', 'slide': number, 'shape': covered['id'],
                                       'coveredBy': shape.shape_id, 'groupPath': covered.get('groupPath', []),
                                       'coverGroupPath': path})
            if points and info['text'].strip():
                texts.append((info, points))

    if any('group' in shape for shape in top.values()):
        walk(slide.shapes, [], [])
    return members, issues
