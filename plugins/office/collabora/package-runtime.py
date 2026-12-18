# SPDX-License-Identifier: MPL-2.0
"""Build an offline Windows conversion component from the pinned Collabora source build."""
import argparse
import hashlib
import json
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory
from xml.dom.minidom import parseString
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED

HERE = Path(__file__).resolve().parent
LOCK = HERE / 'source-lock.json'
THIRD_PARTY = HERE.parents[2] / 'third_party'

# The engine's license.xml marks just these spelling / hyphenation data as
# NOASSERTION. Other dictionaries for the same languages have separate terms.
OMITTED_DICTIONARIES = {
    'HunSpellDic_gug_PY': ('dict-gug/gug.aff', 'dict-gug/gug.dic'),
    'HyphDic_id-ID': ('dict-id/hyph_id_ID.dic',),
    'HyphDic_ru-RU': ('dict-ru/hyph_ru_RU.dic',),
}
OMITTED_PATHS = {'share/dictionaries/' + name for files in OMITTED_DICTIONARIES.values() for name in files}


def dictionary_registry(data):
    # Preserve namespace declarations (including prefixes used in attribute values).
    with parseString(data) as doc:
        removed = set()
        for node in doc.getElementsByTagName('node'):
            name = node.getAttribute('oor:name')
            if name in OMITTED_DICTIONARIES:
                if name in removed or not all(path in node.toxml() for path in OMITTED_DICTIONARIES[name]):
                    raise ValueError(f'Unexpected dictionary registration: {name}')
                node.parentNode.removeChild(node)
                removed.add(name)
        result = doc.toxml(encoding='utf-8')
    if removed != OMITTED_DICTIONARIES.keys() or any(path.encode() in result for path in OMITTED_PATHS):
        raise ValueError('Dictionary registrations do not match the pinned engine')
    return result


def digest(data):
    return hashlib.sha256(data).hexdigest()


def json_bytes(value):
    return (json.dumps(value, indent=2, ensure_ascii=False) + '\n').encode()


def file_hash(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def engine_file(name):
    # COConvert does not need the full editor, browser frontend, updater, AI or
    # bundled Python. Preserve the engine's data, registered filters and notices.
    if name in ('license.txt', 'LICENSE.html', 'NOTICE', 'CREDITS.fodt', 'EULA_en-US.rtf', 'EULA.odt'):
        return True
    # The engine initializes new user profiles from presets, even without the UI.
    if name.startswith(('sbom/', 'presets/', 'program/fonts/', 'program/resource/', 'program/services/', 'program/types/')):
        return True
    if name in OMITTED_PATHS:
        return False
    if name.startswith('share/'):
        return not name.startswith(('share/cool-ai-templates/', 'share/themes/', 'share/theme_definitions/',
                                    'share/Scripts/', 'share/basic/', 'share/gallery/', 'share/template/'))
    if name.startswith('program/') and name.count('/') == 1:
        return name == 'program/COConvert.exe' or (name.endswith(('.dll', '.ini', '.rdb'))
            and name not in ('program/WebView2Loader.dll', 'program/python3.dll', 'program/python314.dll',
                             'program/pythonloaderlo.dll', 'program/pythonloader.uno.ini'))
    return False


def git(directory, *args):
    return subprocess.check_output(['git', '-C', str(directory), *args], encoding='utf-8').strip()


def build_inputs(build, source):
    """Use only the reviewed source tree and the Release output of COConvert."""
    engine = build / 'engine'
    config = (engine / 'config_host.mk').read_text(encoding='utf-8').splitlines()
    settings = dict(line[7:].split('=', 1) for line in config if line.startswith('export ') and '=' in line)
    for key, value in {'OS': 'WNT', 'CPUNAME': 'X86_64', 'ENABLE_OPTIMIZED': 'TRUE', 'MPL_SUBSET': 'TRUE',
                       'MERGELIBS': 'TRUE', 'ENABLE_KIT_ALWAYS_ACTIVE': 'TRUE', 'CUSTOM_BRAND_DIR': '',
                       'PRODUCTNAME': source['engine'], 'OOO_VENDOR': source['vendor']}.items():
        if settings.get(key) != value:
            raise ValueError(f'Unexpected engine setting: {key}')
    src = Path(settings['SRCDIR']).resolve(strict=True).parent
    translations = src / 'engine/translations'
    if git(src, 'rev-parse', 'HEAD') != source['commit'] or (
            git(translations, 'rev-parse', 'HEAD') != source['translations']['commit'] or
            git(translations, 'diff', '--name-only', 'HEAD')):
        raise ValueError('Source or translation revision mismatch')
    changed = set(git(src, 'diff', '--name-only', 'HEAD').splitlines())
    if changed != {entry['target'] for entry in source['patches']}:
        raise ValueError('Source changes do not match the reviewed patch set')
    for patch in source['patches']:
        path = HERE / patch['file']
        target = src / patch['target']
        if file_hash(path) != patch['sha256'] or file_hash(target) != patch['resultSha256']:
            raise ValueError(f"Modified source or patch: {patch['target']}")
        yield 'hbs-source/' + patch['file'], path
        yield 'hbs-source/modified/' + patch['target'], target
    recipe = HERE / 'hbs-converter.mk'
    if file_hash(recipe) != source['converterMakefileSha256']:
        raise ValueError('Unexpected COConvert build recipe')
    yield 'hbs-source/hbs-converter.mk', recipe
    yield 'hbs-source/package-runtime.py', Path(__file__)
    for name in ('l10ntools/source/idxdict/idxdict.cxx', 'l10ntools/Executable_idxdict.mk',
                 'solenv/gbuild/Dictionary.mk', 'dictionaries/util/mkregistry.py', 'COPYING.MPL'):
        yield 'hbs-source/engine/' + name, src / 'engine' / name
    for name in ('SOURCE.md', 'source-map.json', 'README_as_IN.txt', 'README-kn_IN.txt', 'Odia-Copyright.txt'):
        yield 'hbs-source/' + name, THIRD_PARTY / 'collabora' / name
    narrow = 'liberation-sans-narrow-1.07.6.tar.gz'
    yield 'hbs-source/' + narrow, THIRD_PARTY / 'fonts' / 'sources' / narrow

    tree = engine / 'instdir'
    version = (tree / 'program/version.ini').read_text(encoding='utf-8-sig').splitlines()
    if 'buildid=' + source['commit'] not in version or 'AllLanguages=' + ' '.join(source['languages']) not in version:
        raise ValueError('Compiled engine revision or languages differ from source lock')
    for path in sorted(tree.rglob('*')):
        if path.is_symlink() or (hasattr(path, 'is_junction') and path.is_junction()):
            raise ValueError(f'Linked engine input: {path}')
        name = path.relative_to(tree).as_posix()
        if not path.is_file() or not engine_file(name) or name == 'program/COConvert.exe':
            continue
        # Match the CODA post-build step. Libraries linked into mergedlo.dll
        # leave text placeholders in instdir, not loadable Windows modules.
        if path.suffix.lower() == '.dll' and path.stat().st_size == 21 and path.read_bytes() == b'invalid - merged lib\n':
            continue
        yield name, path
    yield 'program/COConvert.exe', build / 'online/windows/coda/x64/Release/program/COConvert.exe'


def package(build, crt, notice, output, sources):
    source = json.loads(LOCK.read_bytes())
    if file_hash(notice) != source['vcNotice']:
        raise ValueError('Unexpected VC redistribution notice')
    dictionary = source['koreanDictionarySource']
    archive = (sources / dictionary['filename']).read_bytes()
    if digest(archive) != dictionary['sha256']:
        raise ValueError('Unexpected Korean dictionary source archive')
    revision = source['componentRevision']
    filename = f'hbs-collabora-{revision}-win-x64.zip'
    output.mkdir(parents=True, exist_ok=True)
    files = []
    identity = dict(sourceLockSha256=file_hash(LOCK), componentRevision=revision, architecture='x64')
    with TemporaryDirectory(dir=output) as tmp:
        staged = Path(tmp) / filename
        with ZipFile(staged, 'x') as bundle:
            def add(name, data):
                if '..' in name.split('/') or name.startswith('/') or '\\' in name or ':' in name:
                    raise ValueError(f'Invalid path in Office component: {name}')
                entry = ZipInfo(name)
                entry.create_system = 0
                bundle.writestr(entry, data, compress_type=ZIP_DEFLATED, compresslevel=6)
                files.append(dict(path=name, sha256=digest(data)))

            for name, path in build_inputs(build, source):
                data = path.read_bytes()
                if name == 'share/registry/dictionaries.xcd':
                    data = dictionary_registry(data)
                add(name, data)
            add('hbs-source/' + dictionary['filename'], archive)
            for name, expected in source['vcRuntime'].items():
                data = (crt / name).read_bytes()
                if digest(data) != expected:
                    raise ValueError(f'Unexpected VC runtime: {name}')
                add('program/' + name, data)
            add('hbs-source/Visual-Studio-Redist.txt', notice.read_bytes())
            add('hbs-source/source-lock.json', LOCK.read_bytes())
            add('hbs-build.json', json_bytes(identity))
            names = {entry['path'].lower() for entry in files}
            required = {'program/coconvert.exe', 'program/mergedlo.dll', 'program/services.rdb',
                        'program/types.rdb', 'share/registry/dictionaries.xcd', 'license.txt', 'license.html', 'notice'}
            if (len(names) != len(files) or not required <= names or
                    not any(name.startswith('presets/') for name in names) or
                    not any(name.startswith('sbom/') for name in names)):
                raise ValueError('Incomplete or ambiguous conversion component')
            manifest = json_bytes(dict(schemaVersion=1, sourceLockSha256=identity['sourceLockSha256'], files=files))
            add('hbs-files.json', manifest)
        lock = dict(schemaVersion=2, version=revision, deployment='hbs-collabora-zip-v1', channel=source['channel'],
                    repository=source['repository'], commit=source['commit'], sourceCode=source['sourceCode'],
                    sourceLockSha256=identity['sourceLockSha256'], runtimeLibraries=list(source['vcRuntime']),
                    architectures={'x64': dict(filename=filename, sha256=file_hash(staged), filesSha256=digest(manifest))})
        dest = output / filename
        if dest.exists():
            if file_hash(dest) != lock['architectures']['x64']['sha256']:
                raise ValueError('Different component already exists. Use a new revision or an isolated output directory.')
        else:
            staged.rename(dest)
        return lock


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('build', type=Path, help='Out-of-tree build containing engine/instdir and online/windows/coda')
    parser.add_argument('--crt', type=Path, required=True)
    parser.add_argument('--notice', type=Path, required=True)
    parser.add_argument('--output', type=Path, default=HERE.parents[2] / 'build/document-components')
    parser.add_argument('--sources', type=Path, default=HERE.parents[2] / 'build/document-components/sources',
                        help='Directory with the pinned hunspell-dict-ko source tarball')
    parser.add_argument('--write-lock', action='store_true', help='Update the tracked runtime lock after reviewing a new source')
    args = parser.parse_args()
    result = package(args.build, args.crt, args.notice, args.output, args.sources)
    destination = HERE.parent / 'runtime/collabora-lock.json'
    if args.write_lock:
        destination.write_bytes(json_bytes(result))
    elif json.loads(destination.read_bytes()) != result:
        raise ValueError('Archive does not match the committed runtime lock')
    print(result['architectures']['x64'])
