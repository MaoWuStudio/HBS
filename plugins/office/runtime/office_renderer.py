# SPDX-License-Identifier: MPL-2.0
"""Office conversion using Windows COConvert or the system LibreOffice on POSIX. The caller's command permissions still apply."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
import tempfile
from document_files import create_output_directory
from chart_preview import preview_source


def managed_renderer():
    if sys.platform in ('linux', 'darwin'):
        executable = Path('/usr/bin/libreoffice' if sys.platform == 'linux' else
                          '/Applications/LibreOffice.app/Contents/MacOS/soffice')
        if not executable.is_file():
            raise RuntimeError('未找到 LibreOffice。安装 LibreOffice 后即可导出或重算文档。')
        version = subprocess.check_output([str(executable), '--version'], encoding='utf-8').strip()
        return {'root': str(executable.resolve().parent), 'executable': str(executable), 'version': version}
    parent = Path(sys.executable).resolve().parent.parent
    record = json.loads((parent / 'collabora-renderer.json').read_text(encoding='utf-8-sig'))
    root = Path(record['root']).resolve(strict=True)
    executable = Path(record['executable']).resolve(strict=True)
    lock_hash = hashlib.sha256(Path(__file__).with_name('collabora-lock.json').read_bytes()).hexdigest()
    if root.parent != parent or executable != root / 'program/COConvert.exe' or record['fingerprint'] != lock_hash:
        raise RuntimeError('HBS 文档组件路径或版本已变化，请重新读取文档技能以准备运行时。')
    return record


def remove_work(directory):
    # Windows can finish releasing extension registry files just after the converter exits.
    target = str(directory.resolve())
    if os.name == 'nt' and not target.startswith('\\\\?\\'):
        target = '\\\\?\\' + target if not target.startswith('\\\\') else '\\\\?\\UNC\\' + target[2:]
    for attempt in range(4):
        try:
            shutil.rmtree(target)
            return None
        except FileNotFoundError:
            return None
        except OSError as error:
            if attempt == 3:
                return f'临时文件清理未完成，输出已保留：{directory} ({error})'
            time.sleep(0.1 * (attempt + 1))


def collabora_environment(profile):
    # COKit reads bootstrap keys from the process environment, not -env: arguments.
    env = os.environ.copy()
    for name in ('KIT_DOCUMENT_HOST', 'KIT_EXEMPT_VERIFY_HOST', 'KIT_HOST_ALLOWLIST_EXEMPT_VERIFY_HOST'):
        env.pop(name, None)
    env.update(UserInstallation=profile.as_uri(), SAL_DISABLE_OPENCL='1',
               KIT_DISABLE_SHARED_LIBRARY_LOADER='1', KIT_HOST_ALLOWLIST='^$', KIT_ALLOWED_EXTREF_PATHS=':',
               APPDATA=str(profile), LOCALAPPDATA=str(profile), TEMP=str(profile), TMP=str(profile))
    return env


def linux_font_environment(profile):
    """Expose packaged CJK fallback fonts only to this LibreOffice process."""
    if sys.platform != 'linux':
        return {}
    from xml.etree import ElementTree as ET
    fonts = Path(sys.prefix) / 'fonts'
    system = Path('/etc/fonts/fonts.conf')
    if not system.is_file() or not (fonts / 'NotoSansSC-Regular.ttf').is_file():
        return {}
    config = ET.Element('fontconfig')
    ET.SubElement(config, 'cachedir').text = str(profile / 'font-cache')
    ET.SubElement(config, 'include').text = str(system)
    ET.SubElement(config, 'dir').text = str(fonts)
    target = profile / 'fonts.conf'
    ET.ElementTree(config).write(target, encoding='utf-8', xml_declaration=True)
    return {'FONTCONFIG_FILE': str(target)}


def convert(input_file, output_file, operation, work, timeout):
    renderer = managed_renderer()
    windows = sys.platform == 'win32'
    engine = 'Collabora Office' if windows else 'LibreOffice'
    target = work / 'converted'
    target.mkdir()
    profile = create_output_directory(Path(tempfile.gettempdir()).resolve(), 'hbs-lo-')
    journal = work / 'task.json'

    def state(status, **extra):
        journal.write_text(json.dumps({'status': status, 'operation': operation, 'source': str(input_file),
                                       'profile': str(profile), **extra}, ensure_ascii=False), encoding='utf-8')

    def run(extension, remaining):
        if windows:
            argv = [renderer['executable'], extension, '--outdir', str(target), str(input_file)]
            env = collabora_environment(profile)
        else:
            argv = [renderer['executable'], f'-env:UserInstallation={profile.as_uri()}', '--headless', '--nologo',
                    '--nodefault', '--norestore', '--convert-to', extension, '--outdir', str(target), str(input_file)]
            env = {**os.environ, 'SAL_DISABLE_OPENCL': '1'}
            if 'FONTCONFIG_FILE' not in env:
                env.update(linux_font_environment(profile))
        state('starting', format=extension)
        try:
            process = subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env,
                                       cwd=target if windows else None,
                                       creationflags=subprocess.CREATE_NO_WINDOW if windows else 0)
        except OSError:
            state('failed', reason='launch_failed')
            raise
        state('running', pid=process.pid, format=extension)
        try:
            stdout, stderr = process.communicate(timeout=remaining)
        except subprocess.TimeoutExpired as error:
            # Kill only this task's converter. The existing Native job also owns its descendants.
            if windows:
                subprocess.run([str(Path(os.environ['SystemRoot']) / 'System32/taskkill.exe'),
                                '/PID', str(process.pid), '/T', '/F'], capture_output=True,
                               creationflags=subprocess.CREATE_NO_WINDOW, timeout=15)
            else:
                process.kill()
            process.communicate(timeout=15)
            state('timed_out')
            raise RuntimeError(f'{engine} 转换超时，原文件未修改。') from error
        if process.returncode:
            state('failed', exitCode=process.returncode)
            raise RuntimeError(f'{engine} 转换失败（{process.returncode}）：{(stderr or stdout).decode("utf-8", errors="replace")}')
        generated = target / f'{input_file.stem}.{extension}'
        if not generated.is_file() or not generated.stat().st_size:
            state('failed', reason='missing_output')
            raise RuntimeError(f'{engine} 未生成输出。原文件已保留；请检查文档格式和任务记录。')
        return generated

    try:
        (profile / 'user').mkdir()
        template = 'collabora-profile.xcu' if windows else 'libreoffice-profile.xcu'
        shutil.copyfile(Path(__file__).with_name(template), profile / 'user/registrymodifications.xcu')
        adjustment = None
        if operation == 'render':
            input_file, adjustment = preview_source(input_file, renderer['version'], profile)
        started = time.monotonic()
        # Only formula results are copied back to the original OOXML package, including for XLSM.
        extension = 'pdf' if operation == 'render' else ('xlsx' if windows else output_file.suffix.lstrip('.'))
        generated = run(extension, timeout)
        if windows and operation == 'recalc':
            from workbook_cache import needs_spill_probe
            if needs_spill_probe(generated):
                remaining = None if timeout is None else max(0, timeout - (time.monotonic() - started))
                run('ods', remaining)
        try:
            shutil.copyfile(generated, output_file)
        except OSError:
            state('failed', reason='output_copy_failed')
            raise
        state('completed')
    finally:
        warning = remove_work(profile)
    return {'name': engine, 'version': renderer['version'], 'isolatedProfile': True,
            **({'previewAdjustment': adjustment} if adjustment else {}),
            **({'cleanupWarning': warning} if warning else {})}
