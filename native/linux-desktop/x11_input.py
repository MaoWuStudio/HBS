# SPDX-License-Identifier: MPL-2.0
"""Foreground XTEST input. Never aim through a covered or unfocused window."""
from contextlib import contextmanager
import signal

from Xlib import X
from Xlib.ext import xtest

from common import Rejected, require
from gestures import dispatch, MODIFIERS


def interrupted(*_):
    raise Rejected('USER_INTERRUPTED', 'Physical input interrupted the desktop action.')


class Foreground:
    def __init__(self, backend, win, row, approved_host):
        self.backend, self.win, self.row = backend, win, row
        self.approved_host = approved_host
        self.display, self.root = backend.display, backend.root
        self.handle = row['window_id']
        self.position = None
        self.keys = set()
        self.buttons = set()

    def _hit_test(self, point):
        x, y = self.row['bounds_px'][:2]
        screen = x + point[0], y + point[1]
        current = self.root
        found = False
        while hasattr(current, 'id'):
            if current == self.win:
                found = True
            elif found:
                identity = self.backend.identify(current)
                if not identity or identity[0] != self.row['pid']:
                    raise Rejected('ERR_OCCLUDED', 'The point belongs to another client.')
            current = current.translate_coords(self.root, *screen).child
        if not found:
            raise Rejected('ERR_OCCLUDED', 'Another window covers this point.')
        return screen

    @contextmanager
    def verified(self):
        # Only X requests and local identity checks while grabbed. In
        # particular, never wait for a toolkit, a user or a timer here.
        self.display.grab_server()
        try:
            _, fresh = self.backend.target(self.handle, {'allow_protected_host_window': self.approved_host})
            if fresh['bounds_px'] != self.row['bounds_px'] or fresh['minimized']:
                raise Rejected('ERR_STALE_REF', 'Target geometry changed. Observe again.')
            if not fresh['foreground']:
                raise Rejected('ERR_OCCLUDED', 'Focus the target window before foreground input.')
            pointer = self.root.query_pointer()
            if self.position is not None and self.position != (pointer.root_x, pointer.root_y):
                interrupted()
            if not self.buttons and pointer.mask & (X.Button1Mask | X.Button2Mask | X.Button3Mask):
                interrupted()
            for index, byte in enumerate(self.display.query_keymap()):
                if byte and any(byte & (1 << bit) and index * 8 + bit not in self.keys for bit in range(8)):
                    interrupted()
            yield
        finally:
            self.display.ungrab_server()
            self.display.sync()

    def check_points(self, start, end):
        with self.verified():
            self._hit_test(start)
            if end is not None:
                self._hit_test(end)

    def move(self, point):
        with self.verified():
            x, y = self._hit_test(point)
            xtest.fake_input(self.display, X.MotionNotify, root=self.root, x=x, y=y)
            self.position = (x, y)

    def _button(self, button, pressed):
        if pressed:
            with self.verified():
                x, y = self.row['bounds_px'][:2]
                self._hit_test((self.position[0] - x, self.position[1] - y))
                self.buttons.add(button)
                xtest.fake_input(self.display, X.ButtonPress, button)
        elif button in self.buttons:
            xtest.fake_input(self.display, X.ButtonRelease, button)
            self.display.sync()
            self.buttons.remove(button)

    def button(self, right, pressed):
        self._button(3 if right else 1, pressed)

    def scroll(self, dx, dy):
        for delta, code in ((dy, 4 if dy > 0 else 5), (dx, 7 if dx > 0 else 6)):
            for _ in range(abs(delta)):
                self._button(code, True)
                self._button(code, False)

    def key_sequence(self, keys):
        result = []
        for symbol in keys:
            bindings = [(code, group) for code, group in self.display.keysym_to_keycodes(symbol) if group in (0, 1)]
            require(bindings, 'Key is not mapped on this desktop. Use an editable AT-SPI ref for text.')
            code, group = min(bindings, key=lambda pair: pair[1])
            if group == 1:
                shift = self.display.keysym_to_keycode(MODIFIERS['shift'])
                require(shift, 'Shift is unavailable on this keyboard.')
                if shift not in result:
                    result.append(shift)
            require(code not in result, 'Duplicate physical key.')
            result.append(code)
        return result

    def key(self, code, pressed):
        if pressed:
            with self.verified():
                self.keys.add(code)
                xtest.fake_input(self.display, X.KeyPress, code)
        elif code in self.keys:
            xtest.fake_input(self.display, X.KeyRelease, code)
            self.display.sync()
            self.keys.remove(code)

    def release(self):
        for button in list(self.buttons):
            self._button(button, False)
        for key in list(self.keys):
            self.key(key, False)


def deliver(driver, step, start, end, interaction):
    def terminate(*_):
        raise SystemExit(0)

    previous = signal.signal(signal.SIGTERM, terminate)
    try:
        dispatch(driver, step, start, end, interaction)
    finally:
        driver.release()
        signal.signal(signal.SIGTERM, previous)
