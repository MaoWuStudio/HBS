# SPDX-License-Identifier: MPL-2.0
"""Refresh existing Word bookmark references without re-exporting the package."""
from dataclasses import dataclass, field
import re
from zipfile import ZipFile

from lxml import etree as ET

from document_files import write_parts
from ._files import staged_output, check_package
from ._text import W, BODY, SPACE, _Span, _xml


@dataclass
class _Field:
    start: object
    command: str = ''
    text: list = field(default_factory=list)
    result: bool = False
    nested: bool = False
    in_toc: bool = False
    locked: bool = False


def _fields(root):
    stack = []
    for node in root.iter():
        if node.tag == W + 'fldSimple':
            yield _Field(node, node.get(W + 'instr', ''), list(node.iter(W + 't')))
        elif node.tag == W + 'fldChar':
            kind = node.get(W + 'fldCharType')
            if kind == 'begin':
                if stack:
                    stack[-1].nested = True
                in_toc = any(f.command.strip().upper().startswith('TOC ') for f in stack)
                locked = any(f.locked for f in stack) or _locked(node)
                stack.append(_Field(node, in_toc=in_toc, locked=locked))
            elif stack and kind == 'separate':
                stack[-1].result = True
            elif stack and kind == 'end':
                yield stack.pop()
        elif stack and node.tag == W + 'instrText' and not stack[-1].result:
            stack[-1].command += node.text or ''
        elif stack and node.tag == W + 't' and stack[-1].result:
            stack[-1].text.append(node)


def _locked(node):
    return node.get(W + 'fldLock') in ('true', '1', 'on')


def _toc_caption(start, name):
    # Only the linked label before the page tab belongs to this bookmark.
    link = next(start.iterancestors(W + 'hyperlink'), None)
    if link is None or link.get(W + 'anchor') != name:
        return []
    nodes = [[]]
    for node in link.iter():
        if node is start:
            return []
        if node.tag == W + 'tab' and node.getparent().tag == W + 'r':
            return nodes
        if node.tag == W + 'noBreakHyphen':
            nodes.append([])
        if node.tag in (W + 'br', W + 'cr', W + 'sym', W + 'softHyphen'):
            return []
        if node.tag == W + 't':
            nodes[-1].append(node)
    return []


def _set_text(nodes, value):
    if not nodes:
        return False
    span = _Span({}, nodes)
    old = span.text
    if old == value:
        return False
    if old:
        span.replace(old, value)
    else:
        nodes[0].text = value
        if value.strip() != value:
            nodes[0].set(SPACE, 'preserve')
    return True


def refresh_references(session, output):
    source = session.source
    pending, skipped, changes = [], [], []
    with staged_output(output, source) as candidate:
        with ZipFile(source.path) as package:
            root = _xml(package, BODY)
            for f in _fields(root):
                match = re.fullmatch(r'\s*(PAGEREF|REF)\s+("[^"]+"|[^\s\\]+)(.*)', f.command, re.I | re.S)
                if not match:
                    continue
                kind, name, switches = match.groups()
                name = name.strip('"')
                if f.locked or _locked(f.start) or f.nested or not f.text or any(
                    p.tag in (W + 'del', W + 'moveFrom') for p in f.start.iterancestors()
                ):
                    skipped.append({'name': name, 'reason': 'protected_or_complex_result'})
                elif re.sub(r'\\h\b|\\\*\s+MERGEFORMAT\b', '', switches, flags=re.I).strip():
                    skipped.append({'name': name, 'reason': 'unsupported_switch'})
                else:
                    pending.append((kind.upper(), name, f))
            names = list(dict.fromkeys(name for _, name, _ in pending))
            answers = session._query('bookmarks', names=names) if names else []
            references = {item['name']: item for item in answers}
            for kind, name, f in pending:
                reference = references[name]
                if reference.get('missing'):
                    skipped.append({'name': name, 'reason': 'missing_bookmark'})
                    continue
                caption = reference['caption'].strip('\r\n')
                if kind == 'PAGEREF':
                    label = reference['label']
                    if not label or label.lower().startswith(('error:', '错误', '錯誤')):
                        skipped.append({'name': name, 'reason': 'unresolved_page'})
                        continue
                    if _set_text(f.text, label):
                        changes.append({'name': name, 'field': 'PAGEREF', 'value': label})
                    if not f.in_toc:
                        continue
                    spans = _toc_caption(f.start, name)
                    labels = re.split('[-\u2011]', caption) if len(spans) > 1 else [caption]
                    if len(spans) != len(labels) or not all(spans):
                        skipped.append({'name': name, 'reason': 'ambiguous_toc_label'})
                        continue
                else:
                    spans, labels = [f.text], [caption]
                if not caption or any(c in caption for c in '\t\r\n'):
                    skipped.append({'name': name, 'reason': 'non_scalar_caption'})
                elif sum(_set_text(nodes, label) for nodes, label in zip(spans, labels, strict=True)):
                    changes.append({'name': name, 'field': 'TOC' if f.in_toc else 'REF', 'value': caption})
            changed = {BODY: ET.tostring(root, xml_declaration=True, encoding='UTF-8', standalone=True)} if changes else {}
            write_parts(package, candidate, changed)
        check_package(candidate)
    return {'scope': 'existing_body_references', 'output': str(output), 'checked': len(pending),
            'changes': changes, 'skipped': skipped, 'visualReview': 'pending'}
