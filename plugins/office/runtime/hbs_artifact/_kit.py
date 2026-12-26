# SPDX-License-Identifier: MPL-2.0
"""Lifetime and transport of a private COKit or LibreOfficeKit process."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import warnings

import office
from chart_preview import preview_source
from document_files import create_output_directory
from office_renderer import collabora_environment, linux_font_environment, managed_renderer, remove_work


def _program():
    path = Path(__file__).resolve().with_name('hbs-office-kit.exe')
    if not path.is_file():
        raise RuntimeError('Missing the built Office bridge. Use the installed skill and its helpersDirectory.')
    return path


def _launch(profile, renderer):
    if sys.platform == 'linux':
        # pyuno is a binary extension tied to the distribution's Python ABI.
        # Only this isolated engine process needs it. User scripts still run
        # under the packaged interpreter. Never search PATH for the bridge.
        python = Path('/usr/bin/python3')
        if not python.is_file():
            raise RuntimeError('Linux native sessions need the system Python 3 and LibreOffice Python UNO bridge.')
        worker = Path(__file__).resolve().with_name('_linux_worker.py')
        command = [python, '-I', '-B', '-X', 'utf8', worker]
        env = dict(PATH='/usr/bin:/bin', LANG='C.UTF-8', HOME=str(profile), TMPDIR=str(profile),
                   UserInstallation=profile.as_uri(), SAL_USE_VCLPLUGIN='svp', SAL_DISABLE_OPENCL='1')
        env.update(linux_font_environment(profile))
        return command, env, {'protocol': 1, 'version': renderer['version']}
    directory = Path(renderer['executable']).parent
    env = collabora_environment(profile)
    env['PATH'] = str(directory) + os.pathsep + env.get('PATH', '')
    return [_program(), directory, renderer['fingerprint']], env, {'protocol': 1, 'lock': renderer['fingerprint']}


class Kit:
    """One caller, one profile, no socket, no background service or global document registry."""
    def __init__(self, source):
        self.source = source
        self._process = None
        self._profile = None
        self._log = None
        self._owner = None

    def __enter__(self):
        if self._process is not None:
            raise RuntimeError('Office session already open.')
        linux = sys.platform == 'linux'
        if not linux and sys.platform != 'win32':
            raise RuntimeError('Native Office sessions require Windows x64 or Linux. PDF rendering is available separately.')
        renderer = managed_renderer()
        self.engine = {'name': 'LibreOffice' if linux else 'Collabora Office',
                       'version': renderer['version'], 'isolatedProfile': True}
        self._owner = threading.get_ident()
        self._profile = create_output_directory(Path(tempfile.gettempdir()).resolve(), 'hbs-kit-')
        try:
            user = self._profile / 'user'
            user.mkdir()
            profile_file = 'libreoffice-profile.xcu' if linux else 'collabora-profile.xcu'
            shutil.copyfile(Path(office.__file__).with_name(profile_file), user / 'registrymodifications.xcu')
            self._log = (self._profile / 'engine.log').open('wb')
            command, env, expected = _launch(self._profile, renderer)
            self._process = subprocess.Popen(
                command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                stderr=self._log, cwd=self._profile, env=env,
                creationflags=0 if linux else subprocess.CREATE_NO_WINDOW)
            identity = self._receive('json')
            if identity != expected:
                raise RuntimeError('The native bridge and the managed engine have different revisions.')
            return self.load(self.source)
        except BaseException:
            self.close()
            raise

    def __exit__(self, *_):
        self.close()

    @property
    def pid(self):
        self._assert_open()
        return self._process.pid

    def _assert_open(self):
        if self._process is None or self._owner != threading.get_ident():
            raise RuntimeError('Use the native document within its owning with block and thread.')

    def close(self):
        try:
            if self._process is not None:
                # EOF is also the worker's exit signal when the caller is cancelled.
                with self._process as process:
                    try:
                        process.stdin.close()
                    except BrokenPipeError:
                        # Preserve the original operation error if the engine already exited.
                        pass
                    process.stdout.close()
        finally:
            self._process = None
            if self._log is not None:
                self._log.close()
                self._log = None
            if self._profile is not None:
                warning = remove_work(self._profile)
                self._profile = None
                if warning:
                    warnings.warn(warning, RuntimeWarning)

    def _receive(self, expected):
        pipe = self._process.stdout
        header = pipe.readline().split()
        if len(header) != 2 or not header[1].isdigit():
            raise RuntimeError(f'Office worker ended without a complete response (exit {self._process.poll()}).')
        kind, size = header[0].decode('ascii'), int(header[1])
        data = pipe.read(size)
        if len(data) != size:
            raise RuntimeError('Incomplete native Office response.')
        if kind == 'error':
            raise RuntimeError(data.decode('utf-8', errors='replace'))
        if expected == 'pixels' and kind in ('rgba', 'bgra'):
            return kind.upper(), data
        if kind != expected:
            raise RuntimeError('Unexpected native Office response type.')
        return json.loads(data)

    def _request(self, command, arg='', expected='json'):
        self._assert_open()
        if any(c in arg for c in '\r\n\0'):
            raise ValueError('Invalid Office protocol argument.')
        try:
            self._process.stdin.write((command + '\t' + arg + '\n').encode('utf-8'))
            self._process.stdin.flush()
        except BrokenPipeError as exc:
            raise RuntimeError('The native Office process is no longer available.') from exc
        return self._receive(expected)

    def _query(self, op, **payload):
        return self._request('query', json.dumps({'op': op, **payload}, allow_nan=False))

    def load(self, source):
        """Use a fresh local snapshot. Opening a second file closes the previous engine document."""
        return self._load(source, preview=True)

    def _load(self, source, *, preview):
        self._assert_open()
        source._check()
        self._request('close')
        if getattr(self, '_copy', None) is not None:
            self._copy.unlink(missing_ok=True)
        work = create_output_directory(self._profile, 'input-')
        copied = work / source.path.name
        self._copy = copied
        shutil.copyfile(source.path, copied)
        if office.sha256(copied) != source.revision:
            raise RuntimeError('Source changed while opening the native document.')
        self.engine.pop('previewAdjustment', None)
        if preview:
            view, adjustment = preview_source(copied, self.engine['version'], work)
            if adjustment:
                view.replace(copied)
                self.engine['previewAdjustment'] = adjustment
        kind = self._request('open', copied.as_uri())
        if kind != {'document': 0, 'workbook': 1, 'presentation': 2}[source.kind]:
            self._request('close')
            raise ValueError('The document content does not match its extension.')
        self.source = source
        self._refreshed = False
        self._references = None
        self._grids = {}
        return self

    def _require(self, kind):
        self._assert_open()
        if self.source.kind != kind:
            raise ValueError(f'This operation needs a {kind}.')
        self.source._check()

    def _export(self, destination):
        self.source._check()
        self._request(destination.suffix[1:].lower(), destination.as_uri())
        if not destination.is_file() or not destination.stat().st_size:
            raise RuntimeError('The native Office engine returned no file.')

    def info(self):
        self.source._check()
        info = self._request('info')
        raw = info.pop('fonts')
        try:
            fonts = json.loads(raw)['fontsmissing'] if raw else ([] if raw == '' else None)
        except (ValueError, KeyError, TypeError):
            # The engine may not quote unusual family names in callback JSON.
            fonts = None
            warnings.warn('Office returned unparseable font substitution evidence.', RuntimeWarning)
        pages = [tuple(int(x) for x in item.split(',')) for item in info.pop('pages').split(';') if item.strip()]
        if fonts is None and 'fontSubstitutions' in info:
            fonts = sorted(info['fontSubstitutions'])
        return {**info, 'kind': self.source.kind, 'unit': 'twip', 'pageRects': pages, 'missingFonts': fonts,
                'refreshed': self._refreshed, 'engine': dict(self.engine), 'pid': self.pid}
