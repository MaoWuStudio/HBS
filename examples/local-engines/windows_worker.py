# SPDX-License-Identifier: MPL-2.0
"""Trusted -I -S bootstrap. No plugin imports, network capabilities or inherited handles except stdio."""
import ctypes as c
from ctypes import wintypes as w
import hashlib
import msvcrt
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

P, H, D = c.c_void_p, w.HANDLE, w.DWORD
kernel = c.WinDLL("kernel32", use_last_error=True)
userenv = c.WinDLL("userenv", use_last_error=True)
security = c.WinDLL("advapi32", use_last_error=True)


class Capabilities(c.Structure):
    _fields_ = [("sid", P), ("capabilities", P), ("count", D), ("reserved", D)]


class StartupInfoEx(c.Structure):
    _fields_ = [("cb", D), ("reserved", P), ("desktop", P), ("title", P),
                ("geometry", D * 7), ("flags", D), ("show", w.WORD), ("cbReserved", w.WORD),
                ("reserved2", P), ("stdin", H), ("stdout", H), ("stderr", H), ("attributes", P)]


class ProcessInfo(c.Structure):
    _fields_ = [("process", H), ("thread", H), ("pid", D), ("tid", D)]


def require(success):
    if not success:
        raise c.WinError(c.get_last_error())


def regular(directory):
    if not directory.is_dir() or directory.resolve(strict=True) != directory:
        raise ValueError("Redirected runtime directory")
    return directory


def grant(directory, sid):
    regular(directory)
    # Host-created package trees only. No recursive command-line glob, external imports or user workspaces.
    subprocess.run([str(Path(os.environ["SystemRoot"]) / "System32/icacls.exe"),
                    str(directory), "/grant:r", "*" + sid + ":(OI)(CI)(RX)", "/L"],
                   stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, check=True,
                   creationflags=subprocess.CREATE_NO_WINDOW)


def launch(sid, env, args, cwd):
    if c.sizeof(P) != 8:
        raise RuntimeError("Expected x64")
    kernel.CreateJobObjectW.restype = H
    job = H(kernel.CreateJobObjectW(None, None))
    require(job)
    # x64 JOBOBJECT_EXTENDED_LIMIT_INFORMATION. ActiveProcessLimit=1, kill on owner loss.
    limits = (D * 36)()
    limits[4], limits[10] = 0x2008, 1
    require(kernel.SetInformationJobObject(job, 9, c.byref(limits), c.sizeof(limits)))
    handles = (H * 3)(*(msvcrt.get_osfhandle(n) for n in range(3)))
    for value in handles:
        os.set_handle_inheritable(value, True)
    caps = Capabilities(sid, 0, 0, 0)
    # SECURITY_CAPABILITIES, HANDLE_LIST and JOB_LIST are applied atomically at creation.
    size = c.c_size_t()
    kernel.InitializeProcThreadAttributeList(None, 3, 0, c.byref(size))
    attributes = c.create_string_buffer(size.value)
    require(kernel.InitializeProcThreadAttributeList(attributes, 3, 0, c.byref(size)))
    for key, value in [(0x20009, caps), (0x20002, handles), (0x2000D, job)]:
        require(kernel.UpdateProcThreadAttribute(attributes, 0, key, c.byref(value),
                                                 c.sizeof(value), None, None))
    startup = StartupInfoEx()
    startup.cb, startup.flags = c.sizeof(startup), 0x100
    startup.attributes = c.addressof(attributes)
    startup.stdin, startup.stdout, startup.stderr = handles
    process = ProcessInfo()
    block = c.create_unicode_buffer("\0".join(k + "=" + v for k, v in sorted(env.items())) + "\0")
    command = c.create_unicode_buffer(subprocess.list2cmdline(args))
    require(kernel.CreateProcessW(args[0], command, None, None, True, 0x08080400,
                                  block, str(cwd), c.byref(startup), c.byref(process)))
    kernel.CloseHandle(H(process.thread))
    handle = H(process.process)
    require(kernel.WaitForSingleObject(handle, -1) == 0)
    result = D()
    require(kernel.GetExitCodeProcess(handle, c.byref(result)))
    kernel.CloseHandle(handle)
    kernel.CloseHandle(job)
    return result.value if result.value < 256 else 1


def run():
    root = regular(Path.cwd())
    base = regular(Path(sys.executable).parent)
    weights, env_dir = root / "weights", regular(root / "env")
    weights.mkdir(exist_ok=True)
    cache = root / "cache"
    cache.mkdir(exist_ok=True)
    regular(cache)
    identity = hashlib.sha256(str(root).casefold().encode()).hexdigest()
    name = "HongBaoShu.Inference." + identity[:32]
    sid = P()
    result = userenv.CreateAppContainerProfile(name, name, name, None, 0, c.byref(sid))
    if result & 0xffffffff == 0x800700B7:  # A previous owner may have been force-cancelled.
        result = userenv.DeriveAppContainerSidFromAppContainerName(name, c.byref(sid))
    if result:
        raise RuntimeError("Cannot prepare AppContainer", hex(result & 0xffffffff))
    try:
        text_sid = c.c_wchar_p()
        require(security.ConvertSidToStringSidW(sid, c.byref(text_sid)))
        profile = c.c_wchar_p()
        if userenv.GetAppContainerFolderPath(text_sid, c.byref(profile)):
            raise RuntimeError("No container storage")
        temp = regular(Path(profile.value)) / "TempState"
        temp.mkdir(exist_ok=True)
        regular(temp)
        with tempfile.TemporaryDirectory(dir=cache) as folder:
            runtime = Path(folder)
            for script in ("plugin_worker.py", "visual_worker.py"):
                shutil.copyfile(Path(__file__).with_name(script), runtime / script)
            shutil.copyfile(root / "engine.json", runtime / "engine.json")
            for directory in (base, env_dir, weights, runtime):
                grant(directory, text_sid.value)
            system = os.environ["SystemRoot"]
            env = dict(SystemRoot=system, WINDIR=system, SystemDrive=Path(system).drive,
                       PATH=system + "\\System32;" + str(base), TEMP=str(temp), TMP=str(temp),
                       USERPROFILE=str(temp), APPDATA=str(temp), LOCALAPPDATA=str(temp),
                       HF_HOME=str(temp / "huggingface"), CUDA_CACHE_DISABLE="1")
            if "CUDA_VISIBLE_DEVICES" in os.environ:
                env["CUDA_VISIBLE_DEVICES"] = os.environ["CUDA_VISIBLE_DEVICES"]
            # Disable site processing before loading the approved environment (including .pth files).
            boot = ("import sys,runpy;sys.path.append(sys.argv.pop(1));sys.argv.pop(0);"
                    "runpy.run_path(sys.argv[0],run_name='__main__')")
            args = [sys.executable, "-I", "-S", "-B", "-u", "-c", boot,
                    str(env_dir / "Lib/site-packages"), str(runtime / "plugin_worker.py"),
                    "--root", str(runtime), "--weights", str(weights), *sys.argv[1:]]
            return launch(sid, env, args, temp)
    finally:
        if userenv.DeleteAppContainerProfile(name):
            print("HBS_ENGINE_ERROR SandboxCleanup windows_worker.py 0", file=sys.stderr)


if __name__ == "__main__":
    try:
        sys.exit(run())
    except Exception:
        print("HBS_ENGINE_ERROR SandboxUnavailable windows_worker.py 0", file=sys.stderr)
        raise
