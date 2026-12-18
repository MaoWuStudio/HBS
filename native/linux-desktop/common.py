# SPDX-License-Identifier: MPL-2.0
"""Shared Linux sidecar data and process identity. No display imports here."""
import html
import json
import math
import os
from pathlib import Path


class Rejected(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


class Interaction:
    """One act request, including any successfully dispatched earlier steps."""
    def __init__(self, overlay, approved_host):
        self.overlay = overlay
        self.approved_host = approved_host
        self.sent = False

    def send(self, operation, *args):
        # A lost reply cannot prove that a non-idempotent action failed.
        self.sent = True
        return operation(*args)


def require(valid, message):
    if not valid:
        raise Rejected('ERR_INVALID_ARGS', message)


def content(value):
    return {'type': 'text', 'text': json.dumps(value, ensure_ascii=False)}


def untrusted(value):
    text = html.escape(' '.join(value.splitlines()), quote=False)
    return '<untrusted_ui_content>' + text + '</untrusted_ui_content>'


def process_identity(pid):
    """Use only PIDs from X-Resource or the accessibility bus, never from
    application properties such as _NET_WM_PID or user-provided arguments."""
    if not pid or pid == os.getpid():
        return None
    proc = Path('/proc') / str(pid)
    if proc.stat().st_uid != os.getuid():
        return None
    exe = os.readlink(proc / 'exe')
    start = (proc / 'stat').read_bytes().rsplit(b')', 1)[1].split()[19]
    return pid, start, exe


def check_host(row, args):
    if row.get('is_host_workbench') or row.get('shared_desktop'):
        if args.get('allow_protected_host_window') is not True:
            raise Rejected('ERR_HOST_WINDOW_PROTECTED', 'Host approval is required for this target.')


def coordinates(values, count):
    require(isinstance(values, list) and len(values) == count and all(
        type(v) in (int, float) and 0 <= v <= 1000 and math.isfinite(v) for v in values
    ), 'Expected normalized coordinates from 0 through 1000.')
    return values


def pixel_point(point, size):
    return tuple(min(extent - 1, round(fraction * extent / 1000))
                 for fraction, extent in zip(coordinates(point, 2), size))


def pixel_region(region, size):
    box = [round(fraction * extent / 1000) for fraction, extent in zip(coordinates(region, 4), size * 2)]
    require(box[0] < box[2] and box[1] < box[3], 'Invalid crop bounds.')
    return box
