# SPDX-License-Identifier: MPL-2.0
"""Task-local, immutable snapshots. No object deserialization or shared Host cache."""
from datetime import date, datetime, time, timedelta
import hashlib
import json
from pathlib import Path
import platform
import re
import shutil
import sys

from document_files import create_output_directory
import office
from office_renderer import managed_renderer

from ._layout import Layout


def _identity():
    base = Path(office.__file__).parent
    files = [*base.glob('*.py'), *base.glob('*-lock.json'), *base.glob('*-profile.xcu'),
             *Path(__file__).parent.glob('*.py')]
    key = hashlib.sha256(f'{platform.platform()} {sys.version}'.encode())
    for path in sorted(files):
        key.update(path.name.encode())
        key.update(path.read_bytes())
    return key.hexdigest()


def _serialize(value):
    if isinstance(value, (datetime, date, time)):
        return {'$type': type(value).__name__, 'iso': value.isoformat()}
    if isinstance(value, timedelta):
        return {'$type': 'timedelta', 'args': [value.days, value.seconds, value.microseconds]}
    raise TypeError(f'Cannot checkpoint a {type(value).__name__} value.')


def _decode(value):
    if value.keys() == {'$type', 'iso'}:
        return {'datetime': datetime, 'date': date, 'time': time}[value['$type']].fromisoformat(value['iso'])
    if value.keys() == {'$type', 'args'} and value['$type'] == 'timedelta':
        return timedelta(*value['args'])
    return value


def _root():
    return Path.cwd() / '.tmp' / 'document-previews'


def _read_file(root, path, digest):
    if path.resolve(strict=True) != path or not path.is_file() or not path.is_relative_to(root):
        raise ValueError('Checkpoint file is not local to its session.')
    if office.sha256(path) != digest:
        raise ValueError('Checkpoint contents changed. Open the source again.')
    return path


def _save_layout(layout, root):
    if not layout.intact():
        raise ValueError('The preview has changed. Render again before checkpointing.')
    root.mkdir()
    shutil.copyfile(layout.pdf, root / 'rendered.pdf')
    images = []
    for (dpi, region), items in layout.images.items():
        for number, (page, digest) in items.items():
            target = root / f'image-{len(images)}.png'
            shutil.copyfile(page['image'], target)
            if office.sha256(target) != digest:
                raise ValueError('The preview image changed during checkpoint creation.')
            images.append({'dpi': dpi, 'region': region, 'digest': digest, 'number': number,
                           'page': {k: v for k, v in page.items() if k != 'image'}})
    # Geometry and image digests are portable across commands, never executable state.
    prints = [[dpi, [[size, pixels, mode, digest.hex()] for size, (pixels, mode, digest) in pages]]
              for dpi, pages in layout._fingerprints.items()]
    return {'digest': layout.digest, 'engine': layout.result['engine'], 'images': images,
            'fingerprints': prints, 'checks': layout.checks,
            'projection': {k: layout.result[k] for k in ('sheet', 'range', 'printCopySha256') if k in layout.result}}


def _load_layout(source, root, saved):
    pdf = _read_file(root, root / 'rendered.pdf', saved['digest'])
    renderer = managed_renderer()
    if renderer['version'] != saved['engine']['version']:
        raise ValueError('The rendering engine changed. Reopen the source and render again.')
    projection = saved['projection']
    result = {'operation': 'render', 'source': str(source.path), 'sourceSha256': source.revision,
              'engine': saved['engine'], 'pdf': str(pdf),
              **{k: projection[k] for k in ('sheet', 'range', 'printCopySha256') if k in projection}}
    layout = Layout(result)
    if layout.digest != saved['digest']:
        raise ValueError('Checkpoint PDF changed while loading it.')
    layout.views = _root()
    for i, item in enumerate(saved['images']):
        image = _read_file(root, root / f'image-{i}.png', item['digest'])
        region = tuple(item['region']) if item['region'] is not None else None
        cache = layout.images.setdefault((item['dpi'], region), {})
        cache[item['number']] = ({**item['page'], 'image': str(image)}, item['digest'])
    layout._fingerprints = {
        dpi: [(tuple(size), (tuple(pixels), mode, bytes.fromhex(digest))) for size, pixels, mode, digest in pages]
        for dpi, pages in saved['fingerprints']
    }
    layout.checks = {int(n): issues for n, issues in saved['checks'].items()}
    return layout


def checkpoint(source):
    report = source._inspection()
    parent = _root()
    parent.mkdir(parents=True, exist_ok=True)
    if parent.resolve() != parent:
        raise ValueError('Use a local workspace directory for checkpoints.')
    root = create_output_directory(parent, 'hbs-session-')
    data = {'schema': 1, 'runtime': _identity(), 'path': str(source.path), 'revision': source.revision,
            'report': report, 'values': getattr(source, '_values', None)}
    if source._layout is not None:
        data['layout'] = _save_layout(source._layout, root / 'layout')
    data['areas'] = [_save_layout(layout, root / f'area-{i}')
                     for i, layout in enumerate(getattr(source, '_print_areas', {}).values())]
    source._check()
    payload = json.dumps(data, ensure_ascii=False, default=_serialize, allow_nan=False).encode('utf-8')
    (root / 'snapshot.json').write_bytes(payload)
    return root.name + ':' + hashlib.sha256(payload).hexdigest()


def restore(source, token):
    if not isinstance(token, str) or not re.fullmatch(r'hbs-session-[0-9a-f]{32}:[0-9a-f]{64}', token):
        raise ValueError('Expected a checkpoint token returned by checkpoint().')
    name, digest = token.split(':')
    root = _root() / name
    manifest = _read_file(root, root / 'snapshot.json', digest)
    payload = manifest.read_bytes()
    if hashlib.sha256(payload).hexdigest() != digest:
        raise ValueError('The checkpoint changed while reading it.')
    state = json.loads(payload, object_hook=_decode)
    if (state['schema'] != 1 or state['path'] != str(source.path) or state['revision'] != source.revision
            or state['runtime'] != _identity() or state['report']['kind'] != source.kind
            or state['report']['sha256'] != source.revision):
        raise ValueError('Checkpoint does not match the document revision or runtime. Reopen the file.')
    source._report = state['report']
    if source.kind == 'workbook':
        source._values = state['values']
        for i, area in enumerate(state['areas']):
            projection = area['projection']
            source._print_areas[projection['sheet'], projection['range']] = _load_layout(source, root / f'area-{i}', area)
    if 'layout' in state:
        source._layout = _load_layout(source, root / 'layout', state['layout'])
    source._check()
    return source
