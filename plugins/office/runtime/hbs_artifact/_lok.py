# SPDX-License-Identifier: MPL-2.0
"""Linux LibreOfficeKit C ABI. Used only in the isolated engine process."""
import ctypes as c
import json
from pathlib import Path


# Prefixes of LibreOfficeKit.h. Keep unused slots in their declared order.
# Only the host's installed program directory is used, never a caller's library.
_PTR = c.c_void_p
_STR = c.c_char_p
_INT = c.c_int
_LONG = c.POINTER(c.c_long)
_CALLBACK = c.CFUNCTYPE(None, _INT, _STR, _PTR)


def _method(result, *args):
    return c.CFUNCTYPE(result, _PTR, *args)


class _Office(c.Structure):
    _fields_ = [
        ('nSize', c.c_size_t), ('destroy', _method(None)), ('documentLoad', _PTR),
        ('getError', _method(_PTR)), ('load', _method(_PTR, _STR, _STR)),
        ('free', c.CFUNCTYPE(None, _PTR)), ('registerCallback', _PTR), ('getFilterTypes', _PTR),
        ('setOptionalFeatures', _PTR), ('setDocumentPassword', _PTR), ('version', _method(_PTR)),
    ]


class _Document(c.Structure):
    _fields_ = [
        ('nSize', c.c_size_t), ('destroy', _method(None)), ('saveAs', _method(_INT, _STR, _STR, _STR)),
        ('kind', _method(_INT)), ('parts', _method(_INT)), ('rects', _method(_PTR)),
        ('getPart', _method(_INT)), ('setPart', _method(None, _INT)), ('getPartName', _PTR),
        ('setPartMode', _PTR), ('paint', _method(None, _PTR, _INT, _INT, _INT, _INT, _INT, _INT)),
        ('tileMode', _method(_INT)), ('size', _method(None, _LONG, _LONG)),
        ('initialize', _method(None, _STR)), ('callback', _method(None, _CALLBACK, _PTR)),
        ('postKeyEvent', _PTR), ('postMouseEvent', _PTR), ('postUnoCommand', _PTR),
        ('setTextSelection', _PTR), ('getTextSelection', _PTR), ('paste', _PTR),
        ('setGraphicSelection', _PTR), ('resetSelection', _PTR), ('command', _method(_PTR, _STR)),
    ]


def _api(handle, interface):
    table = c.cast(handle, c.POINTER(_PTR))[0] if handle else None
    if not table or c.c_size_t.from_address(table).value < c.sizeof(interface):
        raise RuntimeError('The installed LibreOfficeKit does not expose the required API.')
    return interface.from_address(table)


class Engine:
    def __init__(self, profile):
        program = Path('/usr/bin/libreoffice').resolve(strict=True).parent
        library = next((p for p in (program / 'libmergedlo.so', program / 'libsofficeapp.so') if p.is_file()), None)
        if not library:
            raise RuntimeError(f'LibreOfficeKit was not found in {program}. Use a full system LibreOffice installation.')
        self.lib = c.CDLL(str(library), mode=c.RTLD_GLOBAL)
        hook = self.lib.libreofficekit_hook_2
        hook.argtypes, hook.restype = [_STR, _STR], _PTR
        self.kit = hook(bytes(program), profile.as_uri().encode())
        self.office = _api(self.kit, _Office)
        details = json.loads(self._take(self.office.version(self.kit)))
        self.version = '{ProductName} {ProductVersion}{ProductExtension} {BuildId}'.format(**details).strip()
        self.doc = None
        self._callback = _CALLBACK(self._event)

    def _take(self, address):
        if not address:
            return ''
        try:
            return c.string_at(address).decode('utf-8')
        finally:
            self.office.free(address)

    def _event(self, event, payload, _):
        if event == 57 and payload:  # LOK_CALLBACK_FONTS_MISSING
            self.missing = payload.decode('utf-8', errors='replace')

    def close(self):
        if self.doc:
            self.api.destroy(self.doc)
            self.doc = None

    def shutdown(self):
        self.close()
        self.office.destroy(self.kit)

    def load(self, uri):
        self.close()
        self.missing = None  # Older engines may not report font substitutions.
        doc = self.office.load(self.kit, uri.encode(), None)
        if not doc:
            reason = self._take(self.office.getError(self.kit))
            raise RuntimeError(f'LibreOfficeKit load failed: {reason}. Native views need the full Writer, '
                               'Calc or Impress component including UI resources, even when headless.')
        self.api = _api(doc, _Document)
        self.doc = doc
        self.api.initialize(doc, b'{".uno:SpellOnline":{"type":"boolean","value":"false"}}')
        # LOK delivers the initial missing-font list synchronously. Do not
        # keep a Python callback registered: the UI thread can otherwise
        # block on the GIL while a pyuno call waits on the SolarMutex.
        self.api.callback(doc, self._callback, None)
        self.api.callback(doc, _CALLBACK(), None)
        self.kind = self.api.kind(doc)
        return self.kind

    def save(self, uri, extension):
        if not self.api.saveAs(self.doc, uri.encode(), extension.encode(), None):
            raise RuntimeError('LibreOfficeKit export failed: ' + self._take(self.office.getError(self.kit)))

    def info(self):
        width, height = c.c_long(), c.c_long()
        self.api.size(self.doc, c.byref(width), c.byref(height))
        pages = self._take(self.api.rects(self.doc)) if self.kind == 0 else ''
        return dict(width=width.value, height=height.value, parts=self.api.parts(self.doc),
                    pages=pages, fonts=self.missing)

    def _select(self, part):
        if not 0 <= part < self.api.parts(self.doc):
            raise ValueError('Unknown document part.')
        if self.kind != 0:
            self.api.setPart(self.doc, part)
            if self.api.getPart(self.doc) != part:
                raise RuntimeError('The requested Office part is not active.')

    def grid(self, part):
        if self.kind != 1:
            raise ValueError('Expected a worksheet.')
        self._select(part)
        query = b'.uno:SheetGeometryData?columns&rows&sizes&hidden&filtered'
        result = json.loads(self._take(self.api.command(self.doc, query)))
        # Some versions omit the sheet index. Check the actual selection before
        # and after the query and let the client verify it against the cell range.
        result.setdefault('part', self.api.getPart(self.doc))
        return result

    def paint(self, args):
        part, x, y, width, height, columns, rows = map(int, args.split())
        # LOK accepts signed C int coordinates and a four-byte pixel stride.
        if (min(x, y) < 0 or min(width, height, columns, rows) <= 0
                or max(x + width, y + height, 4 * columns, rows) > 2**31 - 1):
            raise ValueError('Unrepresentable tile geometry.')
        self._select(part)
        pixels = bytearray(columns * rows * 4)
        self.api.paint(self.doc, c.byref(c.c_ubyte.from_buffer(pixels)), columns, rows, x, y, width, height)
        return {0: 'rgba', 1: 'bgra'}[self.api.tileMode(self.doc)], pixels
