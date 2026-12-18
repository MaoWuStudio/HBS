# SPDX-License-Identifier: MPL-2.0
"""Window-only XComposite capture and X-Resource verified local handles."""
import os
import secrets
from contextlib import contextmanager

from gi.repository import GLib
from PIL import Image
from Xlib import X, XK, display, error, protocol
from Xlib.ext import composite, res

import accessibility
from common import Rejected, check_host, process_identity, untrusted
from x11_input import Foreground, deliver


def bounds(win):
    top = win.display.screen().root if hasattr(win.display, 'screen') else win.query_tree().root
    pos = top.translate_coords(win, 0, 0)
    size = win.get_geometry()
    return [pos.x, pos.y, size.width, size.height]


def capture(win, row, region):
    # A redirected window pixmap contains only this application's surface.
    # XGetImage on the desktop would include unrelated overlapping windows.
    redirected = error.CatchError()
    win.composite_redirect_window(composite.RedirectAutomatic, onerror=redirected)
    win.query_tree()
    if redirected.get_error():
        raise Rejected('ERR_CAPTURE_UNAVAILABLE', 'Window redirection is unavailable.')
    try:
        pixmap = win.composite_name_window_pixmap()
        try:
            size = pixmap.get_geometry()
            if [size.width, size.height] != row['bounds_px'][2:]:
                raise Rejected('ERR_STALE_REF', 'Window resized. Observe again.')
            x0, y0, x1, y1 = region or [0, 0, size.width, size.height]
            if not (0 <= x0 < x1 <= size.width and 0 <= y0 < y1 <= size.height):
                raise Rejected('ERR_INVALID_ARGS', 'Invalid crop bounds.')
            width, height = x1 - x0, y1 - y0
            pixels = pixmap.get_image(x0, y0, width, height, X.ZPixmap, 0xffffffff)
            if pixels.depth not in (24, 32) or len(pixels.data) != width * height * 4:
                raise Rejected('ERR_CAPTURE_UNAVAILABLE', 'Unsupported X11 pixel format.')
            image = Image.frombytes('RGB', (width, height), pixels.data, 'raw', 'BGRX')
        finally:
            pixmap.free()
    finally:
        win.composite_unredirect_window(composite.RedirectAutomatic)
    return image


@contextmanager
def input_shield(connection, win, config):
    """Shield only the target child tree during an action. X11 drops all
    helper-owned children, including the shield, on cancellation or EOF."""
    windows = []
    shield = None
    previous = None
    try:
        size = win.get_geometry()
        width, height = size.width, size.height
        if config.get('enabled', True):
            r, g, b = config.get('active_rgb', [188, 86, 47])
            color = (r << 16) | (g << 8) | b
            for box in [(0, 0, width, 2), (0, height - 2, width, 2),
                        (0, 0, 2, height), (width - 2, 0, 2, height)]:
                bar = win.create_window(*box, 0, X.CopyFromParent, X.InputOutput, X.CopyFromParent,
                                        background_pixel=color, override_redirect=1)
                windows.append(bar)
                bar.map()
        if config.get('lock_input', True):
            shield = win.create_window(0, 0, width, height, 0, 0, X.InputOnly, X.CopyFromParent,
                                       override_redirect=1, event_mask=X.ButtonPressMask | X.ButtonReleaseMask
                                       | X.KeyPressMask | X.KeyReleaseMask | X.PointerMotionMask)
            windows.append(shield)
            shield.map()
            connection.sync()
            if shield.get_attributes().map_state != X.IsViewable:
                raise Rejected('ERR_INPUT_LOCK_FAILED', 'Target shield is unavailable.')
            current = connection.get_input_focus().focus
            ancestor = current
            while hasattr(ancestor, 'id'):
                if ancestor.id == win.id:
                    previous = current
                    shield.set_input_focus(X.RevertToParent, X.CurrentTime)
                    if connection.get_input_focus().focus != shield:
                        raise Rejected('ERR_INPUT_LOCK_FAILED', 'Cannot protect target input.')
                    break
                ancestor = ancestor.query_tree().parent
        connection.sync()
        yield
    finally:
        if previous and connection.get_input_focus().focus == shield:
            previous.set_input_focus(X.RevertToParent, X.CurrentTime)
        for item in reversed(windows):
            item.destroy()
        connection.sync()


class X11:
    def __init__(self, host_pid):
        self.display = display.Display()
        if not self.display.has_extension('X-Resource') or not self.display.has_extension('Composite'):
            raise RuntimeError('X-Resource and Composite are required')
        self.display.composite_query_version()
        self.root = self.display.screen().root
        self.host_pid = host_pid
        self.handles = {}
        xtest = self.display.has_extension('XTEST')
        self.features = {'pointer': xtest, 'keyboard': xtest}

    def pending_events(self):
        self.display.sync()
        while self.display.pending_events():
            event = self.display.next_event()
            if event.type == X.DestroyNotify:
                self.handles.pop(event.window.id, None)
            if event.type == X.KeyPress and self.display.keycode_to_keysym(event.detail, 0) == XK.XK_Escape:
                raise Rejected('USER_INTERRUPTED', 'User released the input shield.')

    def identify(self, win):
        # Server-reported local PID, never the client-supplied _NET_WM_PID.
        ids = self.display.res_query_client_ids([{'client': win.id, 'mask': res.LocalClientPIDMask}]).ids
        if not ids or not ids[0].value:
            return None
        identity = process_identity(ids[0].value[0])
        class_name = (win.get_wm_class() or ('', ''))[-1]
        return (*identity, class_name) if identity else None

    def summary(self, win, identity, handle):
        title = win.get_full_property(self.display.intern_atom('_NET_WM_NAME'), X.AnyPropertyType)
        name = (title.value.decode('utf-8', 'replace')
                if title and isinstance(title.value, bytes) else win.get_wm_name() or '')
        pid, _, exe, class_name = identity
        return {'window_id': handle, 'pid': pid, 'title': untrusted(name), 'class_name': class_name,
                'exe_name': os.path.basename(exe), 'is_host_workbench': pid == self.host_pid,
                'foreground': self.foreground(win, pid),
                'minimized': win.get_attributes().map_state != X.IsViewable, 'bounds_px': bounds(win)}

    def windows(self):
        self.pending_events()
        stack = self.root.get_full_property(self.display.intern_atom('_NET_CLIENT_LIST_STACKING'), X.AnyPropertyType)
        windows = ([self.display.create_resource_object('window', xid) for xid in stack.value]
                   if stack else self.root.query_tree().children)
        rows = []
        for win in reversed(windows):
            try:
                attributes = win.get_attributes()
                if attributes.override_redirect or (not stack and attributes.map_state != X.IsViewable):
                    continue
                identity = self.identify(win)
                if not identity:
                    continue
                previous = self.handles.get(win.id)
                if not previous or previous[0] != identity:
                    win.change_attributes(event_mask=X.StructureNotifyMask)
                    self.handles[win.id] = (identity, 'x11:' + secrets.token_hex(16))
                row = self.summary(win, identity, self.handles[win.id][1])
                rows.append(row)
            except (error.XError, OSError, UnicodeError):
                continue
        return rows

    def target(self, handle, args):
        self.pending_events()
        for xid, (identity, token) in self.handles.items():
            if token != handle:
                continue
            win = self.display.create_resource_object('window', xid)
            try:
                if self.identify(win) != identity:
                    break
                row = self.summary(win, identity, handle)
            except (error.XError, OSError):
                break
            check_host(row, args)
            return win, row
        raise Rejected('ERR_WINDOW_NOT_FOUND', 'Window changed. List windows again.')

    def foreground(self, win, pid):
        current = self.display.get_input_focus().focus
        descendants = []
        while hasattr(current, 'id') and current != self.root:
            if current == win:
                # A foreign XEmbed client can hold focus in a child of win.
                for child in descendants:
                    owner = self.identify(child)
                    if not owner or owner[0] != pid:
                        return False
                return True
            descendants.append(current)
            current = current.query_tree().parent
        return False

    def activate(self, handle, args):
        win, row = self.target(handle, args)
        if args['op'] == 'restore':
            win.map()
        if self.root.get_full_property(self.display.intern_atom('_NET_SUPPORTING_WM_CHECK'), X.AnyPropertyType):
            event = protocol.event.ClientMessage(window=win, client_type=self.display.intern_atom('_NET_ACTIVE_WINDOW'),
                                                 data=(32, [2, X.CurrentTime, 0, 0, 0]))
            self.root.send_event(event, event_mask=X.SubstructureRedirectMask | X.SubstructureNotifyMask)
        else:
            win.configure(stack_mode=X.Above)
            win.set_input_focus(X.RevertToParent, X.CurrentTime)
        self.display.sync()
        return self.target(handle, args)[1]

    def controls(self, win, row):
        matches = []
        for frame in accessibility.frames(row['pid']):
            try:
                if untrusted(frame.get_name() or '') == row['title']:
                    matches.append(frame)
            except GLib.Error:
                continue
        if len(matches) != 1:
            return []
        borders = win.get_full_property(self.display.intern_atom('_NET_FRAME_EXTENTS'), X.AnyPropertyType)
        extents = borders.value if borders and borders.format == 32 and len(borders.value) == 4 else None
        return accessibility.read_controls(matches[0], row, extents)

    capture = staticmethod(capture)

    def semantic(self, win, item, step, interaction):
        with input_shield(self.display, win, interaction.overlay):
            result = accessibility.perform(item, step, interaction)
            self.pending_events()
            return result

    def gesture(self, win, row, step, start, end, interaction):
        if not self.features['pointer']:
            raise Rejected('ERR_INPUT_UNAVAILABLE', 'This X11 session does not provide XTEST.')
        with input_shield(self.display, win, {**interaction.overlay, 'lock_input': False}):
            deliver(Foreground(self, win, row, interaction.approved_host), step, start, end, interaction)
        return 'xtest'

    def close(self):
        # Per-turn resources are transient. X11 handles remain server-bound.
        self.pending_events()
