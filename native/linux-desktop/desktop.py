# SPDX-License-Identifier: MPL-2.0
"""Linux desktop MCP adapter. Loaded from HBS's own application resources."""
import json
import os
from pathlib import Path
import sys
import time

# -I omits the script directory as well as PYTHONPATH. Import peers only
# from this installed directory, never a workspace or the caller's cwd.
sys.path.insert(0, str(Path(__file__).resolve().parent))

from gi.repository import Gio, GLib

import accessibility
from common import Interaction, Rejected, content, pixel_point, require
from observation import Observations, snapshot_key


def launch(args):
    # Use the desktop's application registry, not an unsandboxed command line.
    app = args.get('app')
    require(isinstance(app, str) and app.endswith('.desktop') and '/' not in app
            and '\0' not in app and not args.get('args'), 'Supply an installed .desktop ID without arguments.')
    try:
        entry = Gio.DesktopAppInfo.new(app)
    except TypeError:  # PyGObject reports a NULL GDesktopAppInfo this way.
        entry = None
    if not entry or entry.get_is_hidden():
        raise Rejected('ERR_APP_NOT_FOUND', 'No installed application with that desktop ID.')
    context = Gio.AppLaunchContext()
    context.unsetenv('HBS_CU_PROTECTED_HOST_PID')
    with open(os.devnull, 'r+b') as null:
        fd = null.fileno()
        sent = entry.launch_uris_as_manager_with_fds([], context, GLib.SpawnFlags.SEARCH_PATH,
                                                     None, None, None, None, fd, fd, fd)
    if not sent:
        raise Rejected('ERR_LAUNCH_FAILED', 'Desktop launcher rejected the request.')
    # Single-instance and D-Bus activated applications can reuse another PID.
    return [content({'status': 'ok', 'launch_requested': True, 'observation_required': True,
                     'message': 'List windows to find the opened application.'})]


class Desktop:
    def __init__(self, backend):
        self.backend = backend
        self.observations = Observations(backend)
        self.overlay = {}
        self.waiting = False

    def list_windows(self, args):
        query = (args.get('query') or '').casefold()
        rows = [row for row in self.backend.windows() if query in ' '.join(
            row.get(k, '') for k in ('window_id', 'title', 'exe_name', 'class_name')).casefold()]
        offset, limit = int(args.get('cursor') or 0), int(args.get('limit', 50))
        require(offset >= 0 and limit > 0, 'Invalid pagination.')
        result = {'status': 'ok', 'windows': rows[offset:offset + limit], 'total_count': len(rows),
                  'capabilities': self.backend.features}
        if offset + limit < len(rows):
            result['next_cursor'] = str(offset + limit)
        return [content(result)]

    def manage(self, args):
        op = args.get('op')
        if op == 'list':
            return self.list_windows(args)
        if op == 'launch':
            return launch(args)
        if op == 'share' and hasattr(self.backend, 'start_share'):
            require(not args.get('window_id'), 'The user selects the source in the system portal.')
            row = self.backend.start_share(args)
            return [content({'status': 'ok', 'target_window': row, 'observation_required': True})]
        if op == 'unshare' and hasattr(self.backend, 'share'):
            share = self.backend.share
            require(share and args.get('window_id') == share.handle, 'Select the current shared surface.')
            self.backend.close()
            return [content({'status': 'ok'})]
        require(op in ('focus', 'restore'), 'Unsupported desktop window operation.')
        row = self.backend.activate(args.get('window_id'), args)
        result = {'status': 'ok', 'target_window': row}
        if args.get('auto_observe', True) and not row['minimized']:
            result['initial_observation'] = self.observations.inline(args)
        return [content(result)]

    def perform(self, step, handle, args, key, interaction):
        action = step.get('action')
        require(isinstance(action, str), 'An action is required.')
        delay = step.get('wait_ms', 0)
        require(type(delay) is int and 0 <= delay <= 5000, 'Invalid wait_ms.')
        if delay:
            time.sleep(delay / 1000)
        win, row = self.backend.target(handle, args)
        if row['minimized']:
            raise Rejected('ERR_WINDOW_MINIMIZED', 'Target is no longer visible.')
        require(sum(k in step for k in ('point', 'target_ref', 'target')) <= 1,
                'Select exactly one control or point.')
        require(not ('to_point' in step and 'to_ref' in step), 'Select a single destination.')
        require('keys' not in step or action == 'hotkey', 'Use keys only for hotkey.')
        require(action == 'drag' or not ('to_point' in step or 'to_ref' in step), 'Only drag has a destination.')
        nodes = self.backend.controls(win, row) if any(k in step for k in ('target', 'target_ref', 'to_ref')) else []
        item = None
        if 'target' in step:
            item = accessibility.select(nodes, step['target'])
        elif 'target_ref' in step:
            item = self.observations.resolve(row, nodes, step['target_ref'], key)
        if item and not step.get('modifiers') and action in ('click', 'set_value', 'type_text', 'check', 'uncheck'):
            if not self.backend.semantic(win, item, step, interaction):
                raise Rejected('ERR_ACTION_FAILED', 'AT-SPI did not confirm the action.')
            return 'atspi'

        cached = self.observations.get(key or snapshot_key(step), handle)
        if cached['bounds'][2:] != row['bounds_px'][2:]:
            raise Rejected('ERR_STALE_REF', 'Target resized. Observe again.')
        crop_id = step.get('crop_id') or args.get('crop_id')
        if crop_id and crop_id not in cached['crops']:
            raise Rejected('ERR_STALE_REF', 'The crop belongs to another observation.')

        def point(control, explicit):
            if control is not None:
                if control['key'] not in cached['refs'].values() or 'disabled' in control['flags']:
                    raise Rejected('ERR_STALE_REF', 'Observe the target control before pointer input.')
                x1, y1, x2, y2 = control['box']
                explicit = [(x1 + x2) / 2, (y1 + y2) / 2]
            elif crop_id and explicit is not None:
                # Host converts sent-image pixels to normalized crop coordinates.
                # Only the adapter knows the rounded source rectangle.
                left, top, right, bottom = cached['crops'][crop_id]
                x, y = pixel_point(explicit, (right - left, bottom - top))
                return left + x, top + y
            return pixel_point(explicit, row['bounds_px'][2:]) if explicit is not None else None

        destination = self.observations.resolve(row, nodes, step['to_ref'], key) if 'to_ref' in step else None
        start = point(item, step.get('point'))
        end = point(destination, step.get('to_point'))
        require(start is None or action not in ('hotkey', 'type_text'),
                'Focus the input first, then send keyboard input without a point.')
        return self.backend.gesture(win, row, step, start, end, interaction)

    def act(self, args):
        if self.waiting:
            raise Rejected('ERR_CANCELLED', 'Waiting for the user.')
        handle = args.get('window_id')
        _, row = self.backend.target(handle, args)
        steps = args.get('batch', [args])
        require(isinstance(steps, list) and steps and all(isinstance(step, dict) for step in steps),
                'Supply a single action or a nonempty batch.')
        mode = args.get('auto_observe', 'full')
        require(mode in ('none', 'full', 'skeleton', 'diff'), 'Invalid auto_observe mode.')
        key = snapshot_key(args) or snapshot_key(steps[0])
        if key or mode == 'diff':
            self.observations.get(key, handle)
        complete = []
        interaction = Interaction(self.overlay, args.get('allow_protected_host_window') is True)
        try:
            for index, step in enumerate(steps):
                channel = self.perform(step, handle, args, key, interaction)
                complete.append({'index': index, 'action': step['action'], 'status': 'ok',
                                 'delivery': 'delivered_unverified', 'retry': 'unsafe', 'channel_used': channel})
        except Exception as exc:
            code = getattr(exc, 'code', 'ERR_ACTION_FAILED')
            retryable = not interaction.sent and code in ('ERR_STALE_REF', 'ERR_OCCLUDED', 'ERR_WINDOW_MINIMIZED')
            return [content({'status': 'error', 'error_code': code,
                             'message': str(exc), 'steps': complete, 'completed_steps': len(complete),
                             'total_steps': len(steps),
                             'delivery': 'delivered_unverified' if interaction.sent else 'not_delivered',
                             'retry': 'safe' if retryable else 'unsafe', 'observation_required': True})]
        channels = {step['channel_used'] for step in complete}
        header = {'status': 'ok', 'steps': complete, 'completed_steps': len(complete),
                  'total_steps': len(steps), 'delivery': 'delivered_unverified', 'retry': 'unsafe',
                  'channel_used': channels.pop() if len(channels) == 1 else 'mixed', 'observation_required': True}
        if mode != 'none' and not row.get('shared_desktop'):
            try:
                header['post_observation'] = self.observations.inline(args, mode, key)
            except (Rejected, GLib.Error, OSError):
                pass  # A successful action can dismiss its own window.
        return [content(header)]

    def call(self, name, args):
        overlay = args.get('overlay' if name == 'configure_overlay' else '_overlay')
        if isinstance(overlay, dict):
            self.overlay = overlay
        if name == 'turn_ended':
            self.observations.snapshots.clear()
            self.waiting = False
            self.backend.close()
        elif name == 'configure_overlay':
            self.waiting = args.get('user_wait', self.waiting)
        elif name == 'window_manage':
            return self.manage(args)
        elif name == 'observe':
            return self.observations.observe(args)
        elif name == 'inspect_visual':
            return self.observations.inspect(args)
        elif name == 'act':
            return self.act(args)
        else:
            raise Rejected('ERR_INVALID_ARGS', 'Unknown desktop tool.')
        return [content({'status': 'ok'})]


def serve(desktop):
    for line in sys.stdin:
        request = json.loads(line)
        if 'id' not in request:
            continue
        try:
            if request['method'] == 'initialize':
                payload = {'protocolVersion': request['params']['protocolVersion'], 'capabilities': {'tools': {}},
                           'serverInfo': {'name': 'hbs-linux-desktop', 'version': '1.0.0'}}
            elif request['method'] == 'tools/call':
                params = request['params']
                blocks = desktop.call(params['name'], params['arguments'])
                payload = {'content': blocks, 'isError': json.loads(blocks[0]['text']).get('status') == 'error'}
            else:
                raise Rejected('ERR_INVALID_ARGS', 'Unknown desktop method.')
        except Exception as exc:
            payload = {'isError': True, 'content': [content({
                'status': 'error', 'error_code': getattr(exc, 'code', 'ERR_WINDOW_UNAVAILABLE'), 'message': str(exc),
            })]}
        print(json.dumps({'jsonrpc': '2.0', 'id': request['id'], 'result': payload}), flush=True)


def main():
    host_pid = int(os.environ['HBS_CU_PROTECTED_HOST_PID'])
    accessibility.Atspi.init()
    if sys.argv[1] == 'wayland':
        from wayland import Wayland
        backend = Wayland(host_pid)
    elif sys.argv[1] == 'x11':
        from x11 import X11
        backend = X11(host_pid)
    else:
        raise RuntimeError('Unknown Linux desktop.')
    if '--probe' in sys.argv:
        print(json.dumps(backend.features))
        return
    try:
        serve(Desktop(backend))
    finally:
        backend.close()


if __name__ == '__main__':
    main()
