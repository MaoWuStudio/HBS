# SPDX-License-Identifier: MPL-2.0
"""Resolve stored, opaque Office theme colors. Unsupported effects stay unknown."""
from colorsys import hls_to_rgb, rgb_to_hls
import posixpath
import re
from xml.etree import ElementTree as ET

_A = '{http://schemas.openxmlformats.org/drawingml/2006/main}'
_W = '{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'
_THEME = ('lt1', 'dk1', 'lt2', 'dk2', 'accent1', 'accent2', 'accent3', 'accent4',
          'accent5', 'accent6', 'hlink', 'folHlink')
_ALIAS = {'light1': 'lt1', 'dark1': 'dk1', 'light2': 'lt2', 'dark2': 'dk2',
          'hyperlink': 'hlink', 'followedHyperlink': 'folHlink'}
_MAP = {'tx1': 'dk1', 'tx2': 'dk2', 'bg1': 'lt1', 'bg2': 'lt2'}


def _rgb(value):
    return value.upper() if re.fullmatch('[a-fA-F0-9]{6}', value or '') else None


def _hls(rgb, modifier=1, offset=0):
    h, light, s = rgb_to_hls(*(v / 255 for v in bytes.fromhex(rgb)))
    light = max(0, min(1, light * modifier + offset))
    return ''.join(f'{round(c * 255):02X}' for c in hls_to_rgb(h, light, s))


def _amount(value):
    if value.endswith('%'):
        return float(value[:-1]) / 100
    return float(value) / 100000


def drawing_color(fill, theme):
    """Solid DrawingML fill including common theme transformations in document order."""
    if fill is None or len(fill) != 1:
        return None
    node = fill[0]
    if node.tag == _A + 'srgbClr':
        color = _rgb(node.get('val'))
    elif node.tag == _A + 'schemeClr':
        color = theme.get(node.get('val'))
    elif node.tag == _A + 'sysClr':
        color = _rgb(node.get('lastClr'))
    else:
        return None
    if not color:
        return None
    for op in node:
        try:
            fraction = _amount(op.get('val', ''))
        except ValueError:
            return None
        if op.tag == _A + 'lumMod':
            color = _hls(color, modifier=fraction)
        elif op.tag == _A + 'lumOff':
            color = _hls(color, offset=fraction)
        elif op.tag in (_A + 'tint', _A + 'shade') and 0 <= fraction <= 1:
            # DrawingML tint/shade use linear-light RGB, unlike spreadsheet tints.
            target = 1 if op.tag == _A + 'tint' else 0
            channels = []
            for value in bytes.fromhex(color):
                v = value / 255
                linear = v / 12.92 if v <= .04045 else ((v + .055) / 1.055) ** 2.4
                result = linear * fraction + target * (1 - fraction)
                srgb = result * 12.92 if result <= .0031308 else 1.055 * result ** (1 / 2.4) - .055
                channels.append(round(srgb * 255))
            color = bytes(channels).hex().upper()
        elif op.tag != _A + 'alpha' or fraction != 1:
            return None
    return color


def theme_colors(data, mapping=None):
    root = ET.fromstring(data)
    scheme = root.find(_A + 'themeElements/' + _A + 'clrScheme')
    if scheme is None:
        return {}
    colors = {item.tag.removeprefix(_A): drawing_color(item, {}) for item in scheme}
    aliases = {**_MAP, **(mapping or {})}
    return {**colors, **{alias: colors.get(actual) for alias, actual in aliases.items()}}


def file_theme(archive, word=False):
    base = 'word' if word else 'xl'
    rels = base + ('/_rels/document.xml.rels' if word else '/_rels/workbook.xml.rels')
    if rels not in archive.namelist():
        return {}
    target = next((r.get('Target') for r in ET.fromstring(archive.read(rels))
                   if r.get('Type', '').endswith('/theme') and r.get('TargetMode') != 'External'), None)
    if not target:
        return {}
    path = posixpath.normpath(posixpath.join(base, target)).lstrip('/')
    if path not in archive.namelist():
        return {}
    mapping = {}
    if word and 'word/settings.xml' in archive.namelist():
        node = ET.fromstring(archive.read('word/settings.xml')).find(_W + 'clrSchemeMapping')
        if node is not None:
            for key, value in node.attrib.items():
                name = key.removeprefix(_W)
                mapping[{'t1': 'tx1', 't2': 'tx2'}.get(name, name)] = _ALIAS.get(value, value)
    return theme_colors(archive.read(path), mapping)


def excel_color(node, theme, palette):
    if node is None:
        return None
    if 'rgb' in node.attrib:
        color = _rgb(node.get('rgb')[-6:])
    elif node.get('theme', '').isdecimal() and int(node.get('theme')) < len(_THEME):
        color = theme.get(_THEME[int(node.get('theme'))])
    elif node.get('indexed', '').isdecimal() and int(node.get('indexed')) < len(palette):
        color = _rgb(palette[int(node.get('indexed'))][-6:])
    else:
        return None
    if not color or 'tint' not in node.attrib:
        return color
    try:
        tint = float(node.get('tint'))
    except ValueError:
        return None
    return _hls(color, 1 - abs(tint), max(tint, 0)) if -1 <= tint <= 1 else None


def word_color(node, theme, *, fill=False):
    if node is None:
        return None
    key = node.get(_W + ('themeFill' if fill else 'themeColor'))
    if not key:
        return _rgb(node.get(_W + ('fill' if fill else 'val')))
    alias = {'text1': 'tx1', 'text2': 'tx2', 'background1': 'bg1', 'background2': 'bg2'}.get(key, key)
    color = theme.get(_ALIAS.get(alias, alias))
    if not color:
        return None
    for kind in ('Tint', 'Shade'):
        value = node.get(_W + ('themeFill' if fill else 'theme') + kind)
        if value is not None:
            if not re.fullmatch('[0-9A-Fa-f]{2}', value):
                return None
            factor = int(value, 16) / 255
            return _hls(color, factor, 1 - factor if kind == 'Tint' else 0)
    return color
