# SPDX-License-Identifier: MPL-2.0
"""Locate and patch ordinary text runs without flattening their parent objects."""
from dataclasses import dataclass
import posixpath
from zipfile import ZipFile

from lxml import etree as ET

from document_files import write_parts
from ._files import check_package, staged_output

W = '{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'
P = '{http://schemas.openxmlformats.org/presentationml/2006/main}'
A = '{http://schemas.openxmlformats.org/drawingml/2006/main}'
RID = '{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id'
SPACE = '{http://www.w3.org/XML/1998/namespace}space'
BODY = 'word/document.xml'


def _xml(archive, part):
    root = ET.fromstring(archive.read(part), ET.XMLParser(resolve_entities=False, load_dtd=False, no_network=True))
    if root.getroottree().docinfo.doctype:
        raise ValueError(f'Unexpected DTD in document part: {part}')
    return root


@dataclass
class _Span:
    address: dict
    nodes: list

    @property
    def text(self):
        return ''.join(node.text or '' for node in self.nodes)

    def replace(self, old, new):
        # Match the full literal for disambiguation, but leave its unchanged
        # ends in their original styled runs. Keep one anchor for pure insertions.
        if old == new:
            return
        prefix = suffix = 0
        limit = min(len(old) - 1, len(new))
        while prefix < limit and old[prefix] == new[prefix]:
            prefix += 1
        while prefix + suffix < limit and old[-suffix - 1] == new[-suffix - 1]:
            suffix += 1
        replacement = new[prefix:len(new) - suffix]
        removed = len(old) - prefix - suffix
        text = self.text
        starts = []
        offset = 0
        while (offset := text.find(old, offset)) != -1:
            starts.append(offset + prefix)
            offset += len(old)
        index = offset = 0
        for node in self.nodes:
            value = node.text or ''
            end = offset + len(value)
            pieces = []
            cursor = 0
            while index < len(starts) and starts[index] < end:
                start = starts[index]
                if start >= offset:
                    pieces.extend((value[cursor:start - offset], replacement))
                cursor = start + removed - offset
                if cursor > len(value):
                    break
                index += 1
            if cursor:
                value = ''.join(pieces) + value[cursor:]
                node.text = value
                if node.tag == W + 't' and value.strip() != value:
                    node.set(SPACE, 'preserve')
            offset = end


def _word_spans(root, part):
    """Do not join text across tabs, breaks, fields, revisions or hyperlink boundaries."""
    paragraph = depth = 0
    containers = []
    span = None
    for event, node in ET.iterwalk(root, events=('start', 'end')):
        tag = node.tag
        if tag == W + 'p':
            span = None
            if event == 'start':
                paragraph += 1
                containers.append(paragraph)
            else:
                containers.pop()
        elif event == 'start' and tag == W + 'fldChar':
            kind = node.get(W + 'fldCharType')
            if kind == 'begin':
                depth += 1
            elif kind == 'end':
                depth = max(depth - 1, 0)
            span = None
        elif tag in (W + 'r', W + 'rPr') or any(p.tag == W + 'rPr' for p in node.iterancestors()):
            continue
        elif tag == W + 't':
            if event == 'end':
                continue
            if not containers or depth or any(p.tag in (W + 'fldSimple', W + 'del', W + 'moveFrom')
                                              for p in node.iterancestors()):
                span = None
                continue
            if span is None:
                span = _Span({'part': part, 'paragraph': containers[-1]}, [])
                yield span
            span.nodes.append(node)
        else:
            span = None


def _shape_id(shape):
    node = shape.find('./*/' + P + 'cNvPr')
    return int(node.get('id')) if node is not None else None


def _slide_spans(root, slide):
    # Slide order follows presentation relationships, not slideN.xml numbering.
    for shape in root.iter(P + 'sp', P + 'graphicFrame', P + 'cxnSp'):
        shape_id = _shape_id(shape)
        for number, paragraph in enumerate(shape.iter(A + 'p'), 1):
            span = None
            for run in paragraph:
                text = run.find(A + 't') if run.tag == A + 'r' else None
                if text is None:
                    span = None
                    continue
                if span is None:
                    span = _Span({'slide': slide, 'shape': shape_id, 'paragraph': number}, [])
                    yield span
                span.nodes.append(text)


def _parts(archive, word):
    if word:
        yield BODY, None
        for entry in _xml(archive, '[Content_Types].xml'):
            if entry.get('ContentType', '').endswith(('.wordprocessingml.header+xml', '.wordprocessingml.footer+xml')):
                yield entry.get('PartName').lstrip('/'), None
        return
    targets = {r.get('Id'): r.get('Target') for r in _xml(archive, 'ppt/_rels/presentation.xml.rels')
               if r.get('Type', '').endswith('/slide') and r.get('TargetMode') != 'External'}
    slides = _xml(archive, 'ppt/presentation.xml').findall(P + 'sldIdLst/' + P + 'sldId')
    for number, slide in enumerate(slides, 1):
        target = targets[slide.get(RID)]
        yield posixpath.normpath(posixpath.join('ppt', target)).lstrip('/'), number


def _spans(root, part, slide):
    # Fully consume the generator before using its runs, which can span many XML nodes.
    return list(_word_spans(root, part) if slide is None else _slide_spans(root, slide))


def find(source, text):
    if not isinstance(text, str) or not text:
        raise ValueError('Search for a nonempty literal string.')
    matches = []
    with ZipFile(source.path) as archive:
        for part, slide in _parts(archive, source.kind == 'document'):
            for span in _spans(_xml(archive, part), part, slide):
                value = span.text
                if text in value:
                    matches.append({**span.address, 'text': value, 'count': value.count(text)})
    return matches


def _replace(spans, change):
    old, new = change.get('old'), change.get('new')
    if not isinstance(old, str) or not old or not isinstance(new, str) or any(c in new for c in '\t\r\n'):
        raise ValueError('Provide nonempty old text and plain new text within a single paragraph.')
    if type(change.get('all', False)) is not bool:
        raise ValueError('all must be boolean.')
    targets = [(span, span.text.count(old)) for span in spans
               if all(key not in change or change[key] == value for key, value in span.address.items())]
    count = sum(n for _, n in targets)
    if count == 0 or (count != 1 and not change.get('all')):
        raise ValueError(f'Found {count} matching occurrences. Refine the target or request all=True for repeated text.')
    for span, n in targets:
        if n:
            span.replace(old, new)
    return count


def _resize_text(shape, points):
    from decimal import Decimal
    from pptx.oxml.simpletypes import ST_TextFontSize

    if type(points) not in (float, int):
        raise ValueError('Specify a numeric fontSize in points.')
    size = Decimal(str(points)) * 100
    if not size.is_finite() or size != size.to_integral_value():
        raise ValueError('PowerPoint font sizes are stored in hundredths of a point.')
    value = ST_TextFontSize.to_xml(int(size))
    runs = shape.findall(P + 'txBody/' + A + 'p/' + A + 'r')
    if not runs:
        raise ValueError('The selected shape has no ordinary text runs.')
    for run in runs:
        props = run.find(A + 'rPr')
        if props is None:
            props = ET.Element(A + 'rPr')
            run.insert(0, props)
        props.set('sz', value)


def _resize(root, change):
    tree = root.find(P + 'cSld/' + P + 'spTree')
    shapes = [shape for shape in tree if _shape_id(shape) == change.get('shape')] if tree is not None else []
    if len(shapes) != 1:
        raise ValueError('Specify one top-level shape by its numeric shape ID.')
    shape = shapes[0]
    if 'fontSize' in change:
        _resize_text(shape, change['fontSize'])
    if 'bounds' not in change:
        return
    transform = shape.find(P + 'xfrm') if shape.tag == P + 'graphicFrame' else shape.find(P + 'spPr/' + A + 'xfrm')
    bounds = change['bounds']
    if not isinstance(bounds, dict) or not bounds or bounds.keys() - {'left', 'top', 'width', 'height'}:
        raise ValueError('Specify left/top/width/height in EMU.')
    for key, value in bounds.items():
        size = key in ('width', 'height')
        if type(value) is not int or size and value < 0:
            raise ValueError('Use integer EMU values and nonnegative sizes.')
        node = transform.find(A + ('ext' if size else 'off')) if transform is not None else None
        if node is None:
            raise ValueError('The shape has no explicit geometry. Inherited placeholder bounds were not changed.')
        node.set({'left': 'x', 'top': 'y', 'width': 'cx', 'height': 'cy'}[key], str(value))


def edit(source, output, changes):
    word = source.kind == 'document'
    with staged_output(output, source) as candidate:
        with ZipFile(source.path) as archive:
            parts = {part if word else slide: part for part, slide in _parts(archive, word)}
            roots, spans = {}, {}
            for index, change in enumerate(changes, 1):
                key = change.get('part', BODY) if word else change.get('slide')
                fields = {'part'} if word else {'slide', 'shape'}
                geometry = not word and ('bounds' in change or 'fontSize' in change)
                fields.update({'bounds', 'fontSize'} if geometry else {'paragraph', 'old', 'new', 'all'})
                if change.keys() - fields or any(type(change[k]) is not int or change[k] < (0 if k == 'shape' else 1)
                                                  for k in ('slide', 'shape', 'paragraph') if k in change):
                    raise ValueError(f'Invalid edit fields or target at change {index}.')
                if key not in parts:
                    raise ValueError(f'Unknown document part or slide at change {index}: {key!r}')
                part = parts[key]
                if part not in roots:
                    roots[part] = _xml(archive, part)
                if geometry:
                    _resize(roots[part], change)
                else:
                    if part not in spans:
                        spans[part] = _spans(roots[part], part, None if word else key)
                    _replace(spans[part], change)
            changed = {part: ET.tostring(root, encoding='UTF-8', xml_declaration=True, standalone=True)
                       for part, root in roots.items()}
            write_parts(archive, candidate, changed)
        check_package(candidate)
