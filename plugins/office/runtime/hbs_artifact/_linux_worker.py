# SPDX-License-Identifier: MPL-2.0
"""Private pipe worker for a system LibreOfficeKit and its matching pyuno."""
import json
import os
from pathlib import Path
import sys


def _reply(stream, kind, data):
    stream.write(f'{kind} {len(data)}\n'.encode())
    stream.write(data)
    stream.flush()


def _json(stream, value):
    _reply(stream, 'json', json.dumps(value, allow_nan=False).encode())


def _local(uri):
    if not uri.startswith('file:///') or uri.startswith('file:////') or '\0' in uri:
        raise ValueError('Expected a local working file.')
    return uri


def _serve(engine, stream):
    # Import pyuno after the LOK bootstrap so both use the same component
    # context. No UNO server, remote resolver or user profile is needed.
    try:
        from _linux_uno import services, query, font_mappings
    except ImportError as error:
        raise RuntimeError('Install the matching LibreOffice Python UNO bridge (python3-uno on Debian/Ubuntu). '
                           + str(error)) from error
    office, toolkit = services()
    mappings = {}
    _json(stream, {'protocol': 1, 'version': engine.version})
    for line in sys.stdin:
        op, _, arg = line.rstrip('\n').partition('\t')
        try:
            if op == 'quit':
                return
            if op == 'open':
                mappings.clear()
                if toolkit:
                    toolkit.startTrackingFontMappingUse()
                try:
                    result = engine.load(_local(arg))
                finally:
                    if toolkit:
                        font_mappings(toolkit, mappings)
            elif op == 'close':
                engine.close()
                result = True
            elif not engine.doc:
                raise ValueError('No document loaded.')
            elif op == 'info':
                result = engine.info()
                if mappings:
                    result['fontSubstitutions'] = {k: sorted(v) for k, v in mappings.items()}
            elif op == 'query':
                result = query(office.getCurrentComponent(), json.loads(arg))
            elif op == 'paint':
                if toolkit:
                    toolkit.startTrackingFontMappingUse()
                try:
                    tile = engine.paint(arg)
                finally:
                    if toolkit:
                        font_mappings(toolkit, mappings)
                _reply(stream, *tile)
                del tile
                continue
            elif op == 'grid':
                result = engine.grid(int(arg))
            elif op in ('docx', 'docm', 'xlsx', 'ods', 'pdf'):
                engine.save(_local(arg), op)
                result = True
            else:
                raise ValueError('Unknown Office operation.')
            _json(stream, result)
        except Exception as error:
            _reply(stream, 'error', str(error).encode())


def _run():
    # Reserve the original stdout for frames before loading the engine.
    stream = os.fdopen(os.dup(1), 'wb')
    os.dup2(2, 1)
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    with stream:
        try:
            from _lok import Engine
            engine = Engine(Path.cwd())
            try:
                _serve(engine, stream)
            finally:
                engine.shutdown()
        except BrokenPipeError:
            return 1
        except Exception as error:
            _reply(stream, 'error', str(error).encode())
            return 1
    return 0


if __name__ == '__main__':
    # The engine owns the UNO runtime. After explicit document and engine
    # teardown, pyuno's interpreter finalizers must not release it a second time.
    os._exit(_run())
