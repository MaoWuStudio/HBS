# SPDX-License-Identifier: MPL-2.0
"""Wayland never uses XWayland as a proxy for the active desktop."""
import ctypes
import os
import secrets

from gi.repository import GLib

import accessibility
from common import Rejected, check_host, process_identity, require, untrusted
from portal import Share, POINTER, KEYBOARD, capabilities


def verify_connection():
    library = ctypes.CDLL('libwayland-client.so.0')
    library.wl_display_connect.argtypes = [ctypes.c_char_p]
    library.wl_display_connect.restype = ctypes.c_void_p
    library.wl_display_disconnect.argtypes = [ctypes.c_void_p]
    library.wl_display_disconnect.restype = None
    display = library.wl_display_connect(None)
    if not display:
        raise RuntimeError('No local Wayland display.')
    library.wl_display_disconnect(display)


class Wayland:
    def __init__(self, host_pid):
        verify_connection()
        self.host_pid = host_pid
        self.handles = {}
        self.share = None
        self.features = capabilities()

    def _windows(self):
        current = {}
        for frame in accessibility.frames():
            try:
                identity = process_identity(frame.get_process_id())
                if not identity:
                    continue
                pid, _, exe = identity
                rect = frame.get_extents(accessibility.Atspi.CoordType.WINDOW)
                states = frame.get_state_set()
                minimized = states.contains(accessibility.STATE.ICONIFIED)
                if not minimized and (not states.contains(accessibility.STATE.SHOWING)
                                      or rect.width <= 0 or rect.height <= 0):
                    continue
                key = identity, accessibility.identity(frame)
                handle = self.handles.get(key) or 'wayland:' + secrets.token_hex(16)
                current[key] = handle
                yield frame, {
                    'window_id': handle, 'pid': pid, 'title': untrusted(frame.get_name() or ''),
                    'class_name': '', 'exe_name': os.path.basename(exe), 'is_host_workbench': pid == self.host_pid,
                    'foreground': states.contains(accessibility.STATE.ACTIVE), 'minimized': minimized,
                    'bounds_px': [0, 0, rect.width, rect.height], 'surface': 'atspi',
                }
            except (GLib.Error, OSError, UnicodeError):
                continue
        self.handles = current

    def _shared_row(self):
        share = self.share
        share.ensure_open()
        return {
            'window_id': share.handle, 'title': untrusted('Wayland · ' + share.source),
            'shared_desktop': True, 'surface': share.source, 'minimized': False,
            'bounds_px': [0, 0, *share.frame_size],
            'pointer': bool(share.devices & POINTER), 'keyboard': bool(share.devices & KEYBOARD),
        }

    def windows(self):
        rows = [row for _, row in self._windows()]
        if self.share:
            try:
                rows.append(self._shared_row())
            except Rejected:
                self.close()
        return rows

    def target(self, handle, args):
        if self.share and self.share.handle == handle:
            row = self._shared_row()
            check_host(row, args)
            return self.share, row
        for frame, row in self._windows():
            if row['window_id'] == handle:
                check_host(row, args)
                return frame, row
        raise Rejected('ERR_WINDOW_NOT_FOUND', 'Window or share ended. List windows again.')

    def start_share(self, args):
        source, access = args.get('source', 'window'), args.get('access', 'view')
        require(access in ('view', 'control') and source in ('window', 'monitor'), 'Invalid sharing request.')
        if source not in self.features.get('sources', []):
            raise Rejected('ERR_PORTAL_UNAVAILABLE', 'This source needs a ScreenCast portal and PipeWire.')
        devices = 0
        if access == 'control':
            if self.features.get('pointer'):
                devices |= POINTER
            if self.features.get('keyboard'):
                devices |= KEYBOARD
            if not devices:
                raise Rejected('ERR_PORTAL_UNAVAILABLE', 'RemoteDesktop input is unavailable on this desktop.')
        self.close()
        try:
            self.share = Share(source, devices)
            return self._shared_row()
        except (GLib.Error, OSError, ValueError, ImportError) as exc:
            self.close()
            raise Rejected('ERR_PORTAL_UNAVAILABLE', 'Cannot start the selected desktop share.') from exc

    def close(self):
        if self.share:
            self.share.close()
            self.share = None

    def activate(self, handle, args):
        frame, row = self.target(handle, args)
        require(frame is not self.share, 'The compositor owns focus for a shared surface.')
        if not row['foreground'] or row['minimized']:
            frame.grab_focus()
            _, row = self.target(handle, args)
            if not row['foreground'] or row['minimized']:
                raise Rejected('ERR_FOCUS_DENIED', 'The compositor requires the user to activate this window.')
        return row

    def controls(self, frame, row):
        return [] if frame is self.share else accessibility.read_controls(frame, row)

    def capture(self, frame, row, region):
        if frame is not self.share:
            raise Rejected('ERR_SHARE_REQUIRED', 'Use window_manage share, then observe the returned portal handle.')
        image = frame.capture()
        if list(image.size) != row['bounds_px'][2:]:
            # The compositor may also have changed its logical scale. The
            # original input mapping can no longer be used safely.
            self.close()
            raise Rejected('ERR_SHARE_ENDED', 'The shared surface changed size. A new share is needed.')
        return image.crop(region) if region else image

    def semantic(self, frame, item, step, interaction):
        return accessibility.perform(item, step, interaction)

    def gesture(self, frame, row, step, start, end, interaction):
        from gestures import dispatch
        if frame is not self.share:
            raise Rejected('ERR_SHARE_REQUIRED', 'Use an AT-SPI action or explicitly request a control share.')
        if not frame.devices:
            raise Rejected('ERR_SHARE_DENIED', 'This share is view-only.')
        self.capture(frame, row, None)
        dispatch(frame, step, start, end, interaction)
        return 'portal'
