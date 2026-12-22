# SPDX-License-Identifier: MPL-2.0
"""Window-bound AT-SPI snapshots, visual anchors and image delivery."""
import base64
import io
import json
import secrets
import subprocess

from PIL import Image

import accessibility
from common import Rejected, content, pixel_region, require, untrusted


def patch_limited_size(width, height, edge, grid, budget):
    # Search in visible pixels. Grid padding counts toward the budget only.
    ratio = max(width, height) / min(width, height)
    lo, hi = 1, min(edge, max(width, height))
    while lo < hi:
        long = (lo + hi + 1) // 2
        short = max(1, round(long / ratio))
        if ((long + grid - 1) // grid) * ((short + grid - 1) // grid) <= budget:
            lo = long
        else:
            hi = long - 1
    short = max(1, round(lo / ratio))
    return (lo, short) if width >= height else (short, lo)


def encode(image, sizing):
    edge = sizing.get('max_long_edge')
    grid, budget = sizing.get('grid_multiple'), sizing.get('max_patches')
    if edge and grid in (28, 32) and isinstance(budget, int) and budget > 0:
        target = patch_limited_size(*image.size, edge, grid, budget)
        if target != image.size:
            image = image.resize(target, Image.Resampling.LANCZOS)
    elif edge:
        image.thumbnail((edge, edge), Image.Resampling.LANCZOS)
    output = io.BytesIO()
    image.save(output, 'PNG')
    return list(image.size), {'type': 'image', 'mimeType': 'image/png',
                              'data': base64.b64encode(output.getvalue()).decode('ascii')}


def ocr_text(image):
    # OCR stays local and uses the same authorized pixels as the screenshot.
    program = '/usr/bin/tesseract'
    listing = subprocess.run([program, '--list-langs'], capture_output=True, check=True)
    available = listing.stdout.decode().splitlines()
    langs = [name for name in ('eng', 'chi_sim', 'chi_tra') if name in available]
    options = ['-l', '+'.join(langs)] if langs else []
    output = io.BytesIO()
    image.save(output, 'PNG')
    result = subprocess.run([program, 'stdin', 'stdout', *options], input=output.getvalue(),
                            capture_output=True, check=True)
    return untrusted(result.stdout.decode().strip())


def descendants(nodes, root):
    # AT-SPI paths are opaque. Follow actual parent relationships.
    selected = set()
    for index, node in enumerate(nodes):
        if node is root or node['parent'] in selected:
            selected.add(index)
            yield node


def snapshot_key(args):
    if args.get('snapshot_id'):
        return args['snapshot_id']
    ref = args.get('target_ref') or args.get('root_ref')
    if isinstance(ref, str) and ref.startswith('@') and ':' in ref:
        return ref[1:].split(':', 1)[0]
    return None


class Observations:
    def __init__(self, backend):
        self.backend = backend
        self.snapshots = {}

    def get(self, key, handle=None):
        cached = self.snapshots.get(key)
        if not cached or (handle and cached['window_id'] != handle):
            raise Rejected('ERR_STALE_REF', 'Observe the requested target again.')
        return cached

    def resolve(self, row, nodes, ref, snapshot_id=None):
        require(isinstance(ref, str) and ref.startswith('@'), 'A semantic control ref is required.')
        spec = ref[1:].split(':')
        key = snapshot_id or (spec[0] if len(spec) == 2 else None)
        cached = self.get(key, row['window_id'])
        if len(spec) > 2 or (len(spec) == 2 and spec[0] != key) or not spec[-1].isdigit():
            raise Rejected('ERR_STALE_REF', 'The ref is not from the selected observation.')
        old = cached['refs'].get(int(spec[-1]))
        for node in nodes:
            if node['key'] == old:
                return node
        raise Rejected('ERR_STALE_REF', 'The control changed. Observe again before continuing.')

    def observe(self, args, inline=False):
        handle = args.get('window_id')
        win, row = self.backend.target(handle, args)
        if row['minimized']:
            raise Rejected('ERR_WINDOW_MINIMIZED', 'Restore the window before observation.')
        mode = args.get('mode', 'full')
        require(mode in ('full', 'diff', 'skeleton'), 'Unsupported observation mode.')
        previous = self.get(args.get('since_snapshot_id'), handle) if mode == 'diff' else None
        nodes = self.backend.controls(win, row)
        if args.get('root_ref'):
            root = self.resolve(row, nodes, args['root_ref'], args.get('since_snapshot_id'))
            nodes = list(descendants(nodes, root))
        key = 'snap_' + secrets.token_hex(12)
        query = (args.get('query') or '').casefold()
        refs, items, lines = {}, {}, []
        for seq, node in enumerate(nodes, 1):
            if mode == 'skeleton' and node['role'] in ('panel', 'filler') and not node['name']:
                continue
            if query and query not in ' '.join([node['role'], node['name'], node['automation_id'],
                                                node['value'] or '']).casefold():
                continue
            description = accessibility.describe(node)
            refs[seq] = node['key']
            items[node['key']] = description
            if not previous or previous['items'].get(node['key']) != description:
                lines.append(('+ ' if previous else '') + f'@{key}:{seq} {description}')
        shared = row.get('shared_desktop', False)
        header = {
            'status': 'ok', 'window_id': handle, 'snapshot_id': key, 'window_title': row['title'],
            'pid': row.get('pid'), 'exe_name': row.get('exe_name'), 'class_name': row.get('class_name'),
            'is_host_workbench': row.get('is_host_workbench', False), 'shared_desktop': shared,
            'perception_tier': 'portal' if shared else 'atspi',
            'mode_used': mode, 'surface_used': row.get('surface', 'main'), 'has_image': False,
            'coordinate_space': 'normalized_1000', 'canvas_rect_px': row['bounds_px'],
            'canvas_size_px': row['bounds_px'][2:], 'element_count': len(lines), 'warnings': [],
        }
        if previous and not query and not args.get('root_ref'):
            header['removed_refs'] = [f"@{args['since_snapshot_id']}:{seq}"
                                      for seq, old in previous['refs'].items() if old not in items]
        if not nodes and not shared:
            header['warnings'].append('No unambiguous AT-SPI tree was available.')
        blocks = []
        if lines:
            blocks.append({'type': 'text', 'text': '<untrusted_ui_content>\n' + '\n'.join(lines)
                           + '\n</untrusted_ui_content>'})
        if not inline and (args.get('force_vision') or args.get('ocr') or shared):
            image = self.backend.capture(win, row, None)
            if args.get('ocr'):
                try:
                    header['ocr_text'] = ocr_text(image)
                    header['perception_tier'] = 'ocr_augmented'
                except (OSError, UnicodeError, subprocess.SubprocessError):
                    header['warnings'].append('Local Tesseract OCR or its language data is unavailable.')
            size, pixels = encode(image, args.get('_target_sizing', {}))
            header.update(has_image=True, sent_image_size_px=size)
            blocks.append(pixels)
        _, fresh = self.backend.target(handle, args)
        if fresh['bounds_px'][2:] != row['bounds_px'][2:]:
            raise Rejected('ERR_STALE_REF', 'Target resized during observation.')
        self.snapshots[key] = {'window_id': handle, 'refs': refs, 'bounds': row['bounds_px'],
                               'items': items, 'crops': {}}
        return [content(header), *blocks]

    def inline(self, args, mode='full', previous=None):
        reply = self.observe({'window_id': args['window_id'], 'mode': mode, 'since_snapshot_id': previous,
                              'allow_protected_host_window': args.get('allow_protected_host_window')}, inline=True)
        return {**json.loads(reply[0]['text']), 'elements_text': reply[1]['text'] if len(reply) > 1 else ''}

    def inspect(self, args):
        key = snapshot_key(args)
        cached = self.get(key, args.get('window_id'))
        handle = cached['window_id']
        win, row = self.backend.target(handle, args)
        if row['bounds_px'][2:] != cached['bounds'][2:]:
            raise Rejected('ERR_STALE_REF', 'Window resized. Observe again.')
        region = args.get('region')
        if args.get('target_ref'):
            require(region is None, 'Select either a region or a control ref.')
            region = self.resolve(row, self.backend.controls(win, row), args['target_ref'], key)['box']
            region = [min(1000, max(0, value)) for value in region]
        box = pixel_region(region, row['bounds_px'][2:])
        size, pixels = encode(self.backend.capture(win, row, box), args.get('_target_sizing', {}))
        self.backend.target(handle, args)
        crop = 'crop_' + secrets.token_hex(12)
        cached['crops'][crop] = box
        return [content({'status': 'ok', 'window_id': handle, 'snapshot_id': key, 'crop_id': crop,
                         'coordinate_space': 'normalized_1000', 'crop_box_norm': region, 'crop_box_px': box,
                         'crop_image_size_px': size}), pixels]
