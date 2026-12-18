# SPDX-License-Identifier: MPL-2.0
"""Explicit maintainer action: lock official Python and PyPI artifact URLs/hashes."""
import hashlib
import json
from pathlib import Path
import urllib.request

VERSIONS = {'python-docx': '1.2.0', 'openpyxl': '3.1.5', 'python-pptx': '1.0.2',
            'pypdfium2': '5.14.0', 'Pillow': '12.3.0', 'lxml': '6.1.3',
            'XlsxWriter': '3.2.9', 'et-xmlfile': '2.0.0', 'typing-extensions': '4.16.0',
            'pypdf': '6.20.1', 'reportlab': '5.0.1', 'charset-normalizer': '3.5.2',
            'fonttools': '4.67.0', 'pycryptodome': '4.0.0'}
PYTHON = '3.14.7'
FONT_REVISION = '94301472b4d809299b4775bc6502592b83dd6934'

def fetch(url):
    with urllib.request.urlopen(url, timeout=60) as response:
        return response.read()

def main():
    metadata = {name: json.loads(fetch(f'https://pypi.org/pypi/{name}/{version}/json')) for name, version in VERSIONS.items()}
    architectures = {}
    for arch, python_arch, wheel_arch in [('x64', 'amd64', 'win_amd64'), ('arm64', 'arm64', 'win_arm64')]:
        url = f'https://www.python.org/ftp/python/{PYTHON}/python-{PYTHON}-embed-{python_arch}.zip'
        runtime = {'url': url, 'sha256': hashlib.sha256(fetch(url)).hexdigest(), 'filename': url.rsplit('/', 1)[-1]}
        wheels = []
        for name, item in metadata.items():
            # Prefer pure wheels, then this interpreter's ABI. PyCryptodome publishes cp39 abi3 wheels.
            candidates = [entry for entry in item['urls'] if entry['filename'].endswith(('-py3-none-any.whl', '-py2.py3-none-any.whl'))]
            if not candidates:
                candidates = [entry for entry in item['urls'] if entry['filename'].endswith(f'-{wheel_arch}.whl') and
                              ('-cp314-cp314-' in entry['filename'] or '-py3-none-' in entry['filename'] or
                               (name == 'pycryptodome' and '-cp39-abi3-' in entry['filename']))]
            if len(candidates) != 1:
                raise RuntimeError(f'{name} {arch}: expected one wheel, found {[entry["filename"] for entry in candidates]}')
            wheel = candidates[0]
            wheels.append({'name': name, 'version': VERSIONS[name], 'filename': wheel['filename'], 'url': wheel['url'], 'sha256': wheel['digests']['sha256']})
        architectures[arch] = {'python': runtime, 'wheels': wheels}
    assets = []
    for remote, local in [('NotoSansSC%5Bwght%5D.ttf', 'NotoSansSC.ttf'), ('OFL.txt', 'OFL.txt')]:
        url = f'https://raw.githubusercontent.com/google/fonts/{FONT_REVISION}/ofl/notosanssc/{remote}'
        assets.append({'url': url, 'sha256': hashlib.sha256(fetch(url)).hexdigest(),
                       'filename': 'noto-sc-' + FONT_REVISION[:12] + '-' + local, 'path': 'fonts/' + local})
    output = Path(__file__).resolve().parents[2] / 'plugins/office/runtime/runtime-lock.json'
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps({'schemaVersion': 1, 'pythonVersion': PYTHON, 'architectures': architectures, 'assets': assets}, indent=2) + '\n', encoding='utf-8')
    print(output)

if __name__ == '__main__':
    main()
