# SPDX-License-Identifier: MPL-2.0
"""Line-oriented inspection of one file through an existing HBS command session."""
from inspect import signature
import json
from pathlib import Path
import sys

from . import open as open_artifact


def _send(payload):
    print(json.dumps(payload, ensure_ascii=False, default=str, allow_nan=False), flush=True)


def serve(file):
    """Read plain data commands until EOF or close. Never load code or new paths from stdin."""
    path = Path(file).resolve(strict=True)
    source = open_artifact(path)
    with source.native() as live:
        def reply(result):
            _send({'ok': True, 'pid': live.pid, 'revision': source.revision, 'result': result})

        queries = {'info': live.info, 'slide': live.slide, 'writer_layout': live.writer_layout,
                   'fields': live.fields, 'locate': live.locate, 'values': live.values,
                   'trace': live.trace, 'simulate': live.simulate, 'render': live.render,
                   'title_trials': live.title_trials, 'render_range': live.render_range,
                   'render_shape': live.render_shape}
        operations = {'document': ('writer_layout', 'fields', 'locate', 'render'),
                      'presentation': ('slide', 'title_trials', 'render', 'render_shape'),
                      'workbook': ('values', 'trace', 'simulate', 'render_range')}
        usage = {name: str(signature(queries[name])) for name in ('info', *operations[source.kind])}
        reply({'status': 'ready', 'kind': source.kind, 'operations': {**usage, 'reload': '()', 'close': '()'}})
        for line in sys.stdin:
            if not line.strip():
                continue
            try:
                request = json.loads(line)
                if not isinstance(request, dict) or not isinstance(request.get('op'), str):
                    raise ValueError('Send a JSON object with an op field.')
                name = request.pop('op')
                if name == 'close' and not request:
                    reply({'status': 'closing'})
                    break
                if name == 'reload' and not request:
                    updated = open_artifact(path)
                    live.load(updated)
                    source = updated
                    reply({'status': 'reloaded', 'kind': source.kind})
                    continue
                query = queries.get(name)
                if query is None:
                    raise ValueError(f'Unknown inspection operation: {name}')
                reply(query(**request))
            except Exception as error:
                _send({'ok': False, 'error': str(error), 'type': type(error).__name__})
    return 0
