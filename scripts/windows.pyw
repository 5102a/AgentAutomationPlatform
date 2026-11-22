"""Project-local Windows launcher. Double-click to start."""
import ctypes
import json
import msvcrt
import os
import re
import shlex
import shutil
import socket
import subprocess
import sys
import time
import traceback
from pathlib import Path, PurePosixPath
from urllib.parse import urlsplit

# Internal argv executor used by the RSI Runner. It runs before any launcher file,
# .env, or log handling and never parses a shell string: timeout, cwd, absolute
# executable and argv arrive as separate arguments. The child inherits this
# process environment and standard handles; stdin stays closed.
if len(sys.argv) > 1 and sys.argv[1] == "exec-argv":
    try:
        if len(sys.argv) < 5:
            raise ValueError("exec-argv requires timeout, cwd, executable and argv")
        deadline, cwd, executable = float(sys.argv[2]), sys.argv[3], sys.argv[4]
        if not os.path.isabs(executable):
            raise ValueError("exec-argv requires an absolute executable")
        if deadline <= 0:
            raise ValueError("exec-argv requires a positive timeout")
        completed = subprocess.run([executable, *sys.argv[5:]], cwd=cwd,
                                   stdin=subprocess.DEVNULL,
                                   creationflags=subprocess.CREATE_NO_WINDOW,
                                   timeout=deadline)
        sys.exit(completed.returncode)
    except Exception:
        traceback.print_exc(file=sys.stderr)
        sys.exit(1)

# Cancellable media variant: the same restricted argv contract, plus a marker path
# that Node creates in its own temporary directory. This process owns the real
# ffmpeg/ffprobe child and stops it on cancel or timeout. The child inherits this
# process stdout/stderr, so both streams stay separate and existing receipts
# (volume uses stderr) keep working. No shell string is ever parsed.
if len(sys.argv) > 1 and sys.argv[1] == "media-argv":
    try:
        if len(sys.argv) < 6:
            raise ValueError("media-argv requires timeout, cwd, marker and executable")
        deadline, cwd, marker = float(sys.argv[2]), sys.argv[3], sys.argv[4]
        executable = sys.argv[5]
        if not os.path.isabs(executable):
            raise ValueError("media-argv requires an absolute executable")
        if not os.path.isabs(marker):
            raise ValueError("media-argv requires an absolute cancel marker")
        if deadline <= 0:
            raise ValueError("media-argv requires a positive timeout")
        cancelled = os.path.exists(marker)
        if cancelled:
            sys.stderr.write("media-argv cancelled before start\n")
            sys.exit(124)
        started = time.monotonic()
        timed_out = False
        child = subprocess.Popen([executable, *sys.argv[6:]], cwd=cwd,
                                 stdin=subprocess.DEVNULL,
                                 creationflags=subprocess.CREATE_NO_WINDOW)
        while child.poll() is None:
            if os.path.exists(marker):
                cancelled = True
                break
            if time.monotonic() - started >= deadline:
                timed_out = True
                break
            time.sleep(0.2)
        if child.poll() is None:
            # End the real media child, never just this launcher process.
            child.terminate()
            try:
                child.wait(timeout=5)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()
        if cancelled:
            sys.stderr.write("media-argv cancelled\n")
            sys.exit(124)
        if timed_out:
            sys.stderr.write("media-argv timed out\n")
            sys.exit(124)
        sys.exit(child.returncode)
    except SystemExit:
        raise
    except Exception:
        traceback.print_exc(file=sys.stderr)
        sys.exit(1)

# Process-tree variant: the same restricted argv contract as media-argv, but the
# child is created suspended inside a Win32 Job Object with KILL_ON_JOB_CLOSE, so
# it is attached to the job before its first instruction ever runs. Cancel or
# timeout then terminates the whole parent/child/grandchild tree; taskkill /T
# sweeps any straggler. No shell string is parsed and no console window opens.
if len(sys.argv) > 1 and sys.argv[1] == "tree-argv":
    try:
        if len(sys.argv) < 6:
            raise ValueError("tree-argv requires timeout, cwd, marker and executable")
        deadline, cwd, marker = float(sys.argv[2]), sys.argv[3], sys.argv[4]
        executable = sys.argv[5]
        if not os.path.isabs(executable):
            raise ValueError("tree-argv requires an absolute executable")
        if not os.path.isabs(marker):
            raise ValueError("tree-argv requires an absolute cancel marker")
        if deadline <= 0:
            raise ValueError("tree-argv requires a positive timeout")
        if os.name != "nt":
            raise RuntimeError("tree-argv requires Windows job objects")
        if os.path.exists(marker):
            sys.stderr.write("tree-argv cancelled before start\n")
            sys.exit(124)

        CREATE_SUSPENDED = 0x00000004
        CREATE_NO_WINDOW = 0x08000000
        STARTF_USESTDHANDLES = 0x00000100
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000
        JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9
        WAIT_OBJECT_0 = 0
        WAIT_TIMEOUT = 0x00000102

        class _IoCounters(ctypes.Structure):
            _fields_ = [(name, ctypes.c_uint64) for name in (
                "ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
                "ReadTransferCount", "WriteTransferCount", "OtherTransferCount",
            )]

        class _BasicLimits(ctypes.Structure):
            _fields_ = [
                ("PerProcessUserTimeLimit", ctypes.c_int64),
                ("PerJobUserTimeLimit", ctypes.c_int64),
                ("LimitFlags", ctypes.c_uint32),
                ("MinimumWorkingSetSize", ctypes.c_size_t),
                ("MaximumWorkingSetSize", ctypes.c_size_t),
                ("ActiveProcessLimit", ctypes.c_uint32),
                ("Affinity", ctypes.c_size_t),
                ("PriorityClass", ctypes.c_uint32),
                ("SchedulingClass", ctypes.c_uint32),
            ]

        class _ExtendedLimits(ctypes.Structure):
            _fields_ = [
                ("BasicLimitInformation", _BasicLimits),
                ("IoInfo", _IoCounters),
                ("ProcessMemoryLimit", ctypes.c_size_t),
                ("JobMemoryLimit", ctypes.c_size_t),
                ("PeakProcessMemoryUsed", ctypes.c_size_t),
                ("PeakJobMemoryUsed", ctypes.c_size_t),
            ]

        class _StartupInfo(ctypes.Structure):
            _fields_ = [
                ("cb", ctypes.c_uint32),
                ("lpReserved", ctypes.c_wchar_p),
                ("lpDesktop", ctypes.c_wchar_p),
                ("lpTitle", ctypes.c_wchar_p),
                ("dwX", ctypes.c_uint32),
                ("dwY", ctypes.c_uint32),
                ("dwXSize", ctypes.c_uint32),
                ("dwYSize", ctypes.c_uint32),
                ("dwXCountChars", ctypes.c_uint32),
                ("dwYCountChars", ctypes.c_uint32),
                ("dwFillAttribute", ctypes.c_uint32),
                ("dwFlags", ctypes.c_uint32),
                ("wShowWindow", ctypes.c_uint16),
                ("cbReserved2", ctypes.c_uint16),
                ("lpReserved2", ctypes.c_void_p),
                ("hStdInput", ctypes.c_void_p),
                ("hStdOutput", ctypes.c_void_p),
                ("hStdError", ctypes.c_void_p),
            ]

        class _ProcessInformation(ctypes.Structure):
            _fields_ = [
                ("hProcess", ctypes.c_void_p),
                ("hThread", ctypes.c_void_p),
                ("dwProcessId", ctypes.c_uint32),
                ("dwThreadId", ctypes.c_uint32),
            ]

        # 64 位句柄一律声明为 c_void_p 并显式给出 restype/argtypes，避免指针被截断成 int32。
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.CreateJobObjectW.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p]
        kernel32.CreateJobObjectW.restype = ctypes.c_void_p
        kernel32.SetInformationJobObject.argtypes = [
            ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p, ctypes.c_uint32,
        ]
        kernel32.SetInformationJobObject.restype = ctypes.c_int
        kernel32.AssignProcessToJobObject.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
        kernel32.AssignProcessToJobObject.restype = ctypes.c_int
        kernel32.TerminateJobObject.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
        kernel32.TerminateJobObject.restype = ctypes.c_int
        kernel32.TerminateProcess.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
        kernel32.TerminateProcess.restype = ctypes.c_int
        kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
        kernel32.CloseHandle.restype = ctypes.c_int
        kernel32.ResumeThread.argtypes = [ctypes.c_void_p]
        kernel32.ResumeThread.restype = ctypes.c_uint32
        kernel32.WaitForSingleObject.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
        kernel32.WaitForSingleObject.restype = ctypes.c_uint32
        kernel32.GetExitCodeProcess.argtypes = [
            ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint32),
        ]
        kernel32.GetExitCodeProcess.restype = ctypes.c_int
        kernel32.GetStdHandle.argtypes = [ctypes.c_uint32]
        kernel32.GetStdHandle.restype = ctypes.c_void_p
        kernel32.GetCurrentProcess.argtypes = []
        kernel32.GetCurrentProcess.restype = ctypes.c_void_p
        kernel32.DuplicateHandle.argtypes = [
            ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p),
            ctypes.c_uint32, ctypes.c_int, ctypes.c_uint32,
        ]
        kernel32.DuplicateHandle.restype = ctypes.c_int
        kernel32.CreateProcessW.argtypes = [
            ctypes.c_wchar_p, ctypes.c_wchar_p, ctypes.c_void_p, ctypes.c_void_p,
            ctypes.c_int, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_wchar_p,
            ctypes.c_void_p, ctypes.c_void_p,
        ]
        kernel32.CreateProcessW.restype = ctypes.c_int

        def fail(message):
            raise OSError(ctypes.get_last_error(), message)

        def inheritable(handle):
            # 显式复制一份可继承句柄；原句柄可能属于父进程且不可继承。
            if not handle or handle in (-1, 0xFFFFFFFFFFFFFFFF):
                return None
            copy = ctypes.c_void_p()
            if not kernel32.DuplicateHandle(
                    kernel32.GetCurrentProcess(), handle, kernel32.GetCurrentProcess(),
                    ctypes.byref(copy), 0, 1, 0x00000002):
                return None
            return copy

        job = process = thread = stdin_device = None
        inherited = []
        assigned = finished = False
        try:
            limits = _ExtendedLimits()
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            job = kernel32.CreateJobObjectW(None, None)
            if not job:
                fail("tree-argv could not create a job object")
            if not kernel32.SetInformationJobObject(
                    job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, ctypes.byref(limits),
                    ctypes.sizeof(limits)):
                fail("tree-argv could not configure the job object")
            # 子进程 stdin 接 NUL；stdout/stderr 留在本启动器继承的管道上，调用方回执不变。
            stdin_device = open(os.devnull, "rb")
            os.set_inheritable(stdin_device.fileno(), True)
            startup = _StartupInfo()
            startup.cb = ctypes.sizeof(_StartupInfo)
            startup.dwFlags = STARTF_USESTDHANDLES
            startup.hStdInput = msvcrt.get_osfhandle(stdin_device.fileno())
            stdout = kernel32.GetStdHandle(ctypes.c_uint32(-11).value)
            stderr = kernel32.GetStdHandle(ctypes.c_uint32(-12).value)
            # 每个可继承副本都由本进程持有并在 finally 关闭，避免句柄泄漏。
            out_copy, err_copy = inheritable(stdout), inheritable(stderr)
            inherited.extend(handle for handle in (out_copy, err_copy) if handle)
            startup.hStdOutput = out_copy or startup.hStdInput
            startup.hStdError = err_copy or startup.hStdInput
            command = ctypes.create_unicode_buffer(
                subprocess.list2cmdline([executable, *sys.argv[6:]]))
            info = _ProcessInformation()
            # CREATE_SUSPENDED：先进入作业对象，再放行第一条指令，彻底消除派生前逃逸竞态。
            if not kernel32.CreateProcessW(
                    executable, command, None, None, 1,
                    CREATE_SUSPENDED | CREATE_NO_WINDOW, None, cwd,
                    ctypes.byref(startup), ctypes.byref(info)):
                fail("tree-argv could not start the child")
            process, thread = info.hProcess, info.hThread
            if not kernel32.AssignProcessToJobObject(job, process):
                fail("tree-argv could not attach the child to its job")
            assigned = True
            if kernel32.ResumeThread(thread) == 0xFFFFFFFF:
                fail("tree-argv could not resume the child")
            kernel32.CloseHandle(thread)
            thread = None
            started = time.monotonic()
            cancelled = timed_out = False
            while True:
                state = kernel32.WaitForSingleObject(process, 100)
                if state == WAIT_OBJECT_0:
                    break
                if state != WAIT_TIMEOUT:
                    fail("tree-argv could not wait for the child")
                if os.path.exists(marker):
                    cancelled = True
                    break
                if time.monotonic() - started >= deadline:
                    timed_out = True
                    break
            if cancelled or timed_out:
                # 作业对象回收整棵父子孙树，taskkill /T 兜底，最后才确认子进程退出。
                kernel32.TerminateJobObject(job, 1)
                kernel32.CloseHandle(job)
                job = None
                taskkill = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32" / "taskkill.exe"
                if taskkill.is_file():
                    subprocess.run(
                        [str(taskkill), "/PID", str(info.dwProcessId), "/T", "/F"],
                        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        creationflags=subprocess.CREATE_NO_WINDOW)
                if kernel32.WaitForSingleObject(process, 5000) != WAIT_OBJECT_0:
                    kernel32.TerminateProcess(process, 1)
                    kernel32.WaitForSingleObject(process, 5000)
                finished = True
                sys.stderr.write("tree-argv cancelled\n" if cancelled
                                 else "tree-argv timed out\n")
                sys.exit(124)
            code = ctypes.c_uint32(0)
            if not kernel32.GetExitCodeProcess(process, ctypes.byref(code)):
                fail("tree-argv could not read the child exit code")
            # 正常退出也要关闭作业对象，让任何残留后台孙进程随作业一起回收。
            finished = True
            sys.exit(code.value)
        finally:
            if not finished:
                if assigned and job:
                    kernel32.TerminateJobObject(job, 1)
                elif process:
                    kernel32.TerminateProcess(process, 1)
            if job:
                kernel32.CloseHandle(job)
            if thread:
                kernel32.CloseHandle(thread)
            if process:
                kernel32.CloseHandle(process)
            for handle in inherited:
                kernel32.CloseHandle(handle)
            if stdin_device is not None:
                stdin_device.close()
    except SystemExit:
        raise
    except Exception:
        traceback.print_exc(file=sys.stderr)
        sys.exit(1)

def resolve_root():
    """Resolve the writable host root, never the immutable release directory.

    A release bundles this launcher at `<host>/.local/releases/<sha>/scripts/windows.pyw`.
    Its directory is immutable and verified byte-for-byte by `aap-release.mjs verify`;
    creating `.local/` inside it would permanently fail verify/activate/rollback.
    Order: explicit AAP_LAUNCHER_ROOT → detect a bundled release and walk up to the
    host root → fall back to the checkout that contains this file.
    """
    configured = os.environ.get("AAP_LAUNCHER_ROOT", "").strip()
    if configured:
        candidate = Path(configured).resolve()
        if not candidate.is_absolute() or not candidate.is_dir():
            raise RuntimeError("AAP_LAUNCHER_ROOT must be an existing absolute directory")
        return candidate
    here = Path(__file__).resolve().parents[1]
    if (here / "release.json").is_file():
        # .../<host>/.local/releases/<sha> → host is three levels up.
        releases = here.parent
        local = releases.parent
        if releases.name == "releases" and local.name == ".local":
            return local.parent
    return here


ROOT = resolve_root()
LOCAL = ROOT / ".local"


def ensure_local():
    """Create the writable state directory only when a subcommand really needs it."""
    LOCAL.mkdir(parents=True, exist_ok=True)
    return LOCAL


STOP = LOCAL / "stop.request"
SYSTEM32 = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32"
ENV = os.environ | {
    "PATH": str(SYSTEM32) + os.pathsep + os.environ.get("PATH", ""),
    "ComSpec": str(SYSTEM32 / "cmd.exe"),
    "PATHEXT": ".COM;.EXE;.BAT;.CMD",
    "PYTHONUTF8": "1",
}
# AAP roles and the RSI Runner route external commands through this interpreter.
if sys.executable:
    ENV["AAP_RSI_PYTHONW"] = str(Path(sys.executable).resolve())
NODE = LOCAL / "node-v26.13.1-win-x64" / "node.exe"
NODE = str(NODE) if NODE.is_file() else shutil.which("node.exe", path=ENV["PATH"])
PG = LOCAL / "pgsql" / "bin"
PGDATA = LOCAL / "postgres"
MAIN = ROOT / "dist" / "server" / "main.js"
RELEASES = LOCAL / "releases"
ACTIVE = RELEASES / "active.json"
UIG_ACTIVE = RELEASES / "uig-active.json"
SHA40 = re.compile(r"^[a-f0-9]{40}$")
SHA64 = re.compile(r"^[a-f0-9]{64}$")


def release_file(folder, name):
    if not isinstance(name, str) or not name:
        raise RuntimeError("Release manifest path is invalid")
    if "\\" in name or name.startswith("/") or re.match(r"^[A-Za-z]:", name):
        raise RuntimeError("Release manifest path is invalid")
    parts = PurePosixPath(name).parts
    if not parts or any(part in ("", ".", "..") for part in parts):
        raise RuntimeError("Release manifest path escapes its root")
    path = folder.joinpath(*parts)
    try:
        path.resolve().relative_to(folder.resolve())
    except ValueError:
        raise RuntimeError("Release manifest path escapes its root") from None
    if path.is_symlink() or not path.is_file():
        raise RuntimeError(f"Release file is missing or not a plain file: {name}")
    return path


def active_release(log):
    """Verify and return the active release, or None to keep the default build."""
    try:
        pointer = json.loads(ACTIVE.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None
    except Exception:
        raise RuntimeError("Active release pointer is not valid JSON") from None
    if not isinstance(pointer, dict) or type(pointer.get("version")) is not int \
            or pointer.get("version") != 1:
        raise RuntimeError("Active release pointer has an unknown version")
    sha = pointer.get("sha")
    if not isinstance(sha, str) or not SHA40.match(sha):
        raise RuntimeError("Active release SHA is invalid")
    previous = pointer.get("previousSha")
    if previous is not None and (not isinstance(previous, str) or not SHA40.match(previous)):
        raise RuntimeError("Active release previous SHA is invalid")
    # The root Node CLI owns release verification, including runtime
    # node_modules/@aap/core, node_modules/@aap/sdk and the shared lock. Run it
    # before any release code so a bad release never starts.
    if not NODE:
        raise RuntimeError("Node.js 26 LTS is required")
    verifier = ROOT / "scripts" / "aap-release.mjs"
    if not verifier.is_file():
        raise RuntimeError("Release verifier is missing")
    verified = run([NODE, verifier, "verify", "--sha", sha], log)
    if verified.returncode != 0:
        raise RuntimeError(f"Active release failed verification: {sha}")
    folder = RELEASES / sha
    try:
        manifest = json.loads((folder / "release.json").read_text(encoding="utf-8"))
    except Exception:
        raise RuntimeError("Active release manifest is missing or unreadable") from None
    if not isinstance(manifest, dict) or type(manifest.get("version")) is not int \
            or manifest.get("version") not in (1, 2) or manifest.get("sha") != sha:
        raise RuntimeError("Active release manifest does not match its SHA")
    entry = manifest.get("entry")
    if not isinstance(entry, dict):
        raise RuntimeError("Active release manifest has no entry points")
    main = release_file(folder, entry.get("main"))
    ui = release_file(folder, entry.get("ui"))
    return {"sha": sha, "folder": folder, "manifest": manifest, "main": main, "ui": ui}


def active_uig_release(log):
    """Verify and return the active standalone UIG bundle, or None to fall back to bundled dist/uig."""
    try:
        pointer = json.loads(UIG_ACTIVE.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None
    except Exception:
        raise RuntimeError("Active UIG release pointer is not valid JSON") from None
    if not isinstance(pointer, dict) or type(pointer.get("version")) is not int \
            or pointer.get("version") != 1:
        raise RuntimeError("Active UIG release pointer has an unknown version")
    bundle = pointer.get("bundleSha256")
    if not isinstance(bundle, str) or not SHA64.match(bundle):
        raise RuntimeError("Active UIG bundle SHA-256 is invalid")
    if not NODE:
        raise RuntimeError("Node.js 26 LTS is required")
    verifier = ROOT / "scripts" / "aap-release.mjs"
    if not verifier.is_file():
        raise RuntimeError("Release verifier is missing")
    verified = run([NODE, verifier, "uig-verify", "--bundle", bundle], log)
    if verified.returncode != 0:
        raise RuntimeError(f"Active UIG release failed verification: {bundle}")
    folder = RELEASES / "uig" / bundle
    ui = release_file(folder, "dist/uig/index.html")
    return {"bundleSha256": bundle, "folder": folder, "ui": ui}


def run(args, log, **kwargs):
    return subprocess.run(args, cwd=ROOT, env=ENV, stdin=subprocess.DEVNULL,
                          stdout=log, stderr=subprocess.STDOUT,
                          creationflags=subprocess.CREATE_NO_WINDOW, **kwargs)

def start(args, log, *, managed=False, cwd=ROOT, extra_env=None):
    env = ENV | (extra_env or {}) | ({"AAP_MANAGED": "1"} if managed else {})
    return subprocess.Popen(args, cwd=cwd, env=env,
                            stdin=subprocess.PIPE if managed else subprocess.DEVNULL,
                            stdout=log, stderr=subprocess.STDOUT,
                            creationflags=subprocess.CREATE_NO_WINDOW)

def node(*args):
    if not NODE:
        raise RuntimeError("Node.js 26 LTS is required")
    # Always load the project configuration from an absolute path so children
    # started in another working directory keep the same runtime settings.
    return [NODE, f"--env-file={ROOT / '.env'}", *map(str, args)]

def env_settings():
    settings = {}
    try:
        lines = (ROOT / ".env").read_text(encoding="utf-8").splitlines()
    except FileNotFoundError:
        return settings
    for line in lines:
        if line and not line.startswith("#") and "=" in line:
            key, value = line.split("=", 1)
            settings[key.strip()] = value.strip().strip('"').strip("'")
    return settings

def absolute_setting(name, settings):
    """Keep a configured path absolute when the child runs in another cwd."""
    value = os.environ.get(name) or settings.get(name)
    if not value:
        return None
    path = Path(value)
    return str(path if path.is_absolute() else ROOT / path)


# ---------------------------------------------------------------------------
# v14a 高并发底座：便携 PG 参数与多 Worker 进程数
#
# `AAP_PG_MAX_CONNECTIONS` / `AAP_PG_SHARED_BUFFERS` / `AAP_WORKER_COUNT` 属于
# OVERRIDABLE_SETTINGS：进程环境优先、其次 `.env`；空串与纯空白视为「未设置」
# （沿用本文件 absolute_setting 的口径，也兼容 .env 里整行注释掉的写法）。
# 其余键（`AAP_DATABASE_URL` / `AAP_RSI_ENABLED` 等）仍以 `.env` 为权威，
# 避免被外层 shell 里残留的同名变量悄悄改写。
# 一旦给出非空值就必须完整通过校验，非法值一律在启动期抛 RuntimeError，
# **绝不**把未校验的字符串拼进 postgres 命令行。生成的参数始终是独立的
# argv 元素，本文件从不解析 shell 字符串。
# ---------------------------------------------------------------------------

DEFAULT_PG_MAX_CONNECTIONS = 200
MIN_PG_MAX_CONNECTIONS = 24
MAX_PG_MAX_CONNECTIONS = 1000
DEFAULT_PG_SHARED_BUFFERS = "256MB"
SHARED_BUFFERS = re.compile(r"^([1-9][0-9]{0,5})(kB|MB|GB)$")
MAX_PG_SHARED_BUFFERS_MB = 4096
DEFAULT_WORKER_COUNT = 1
MIN_WORKER_COUNT = 1
MAX_WORKER_COUNT = 16
# api / rsi / migrate 与预览实例共享的连接余量（设计 2.2 的「+32」）。
PG_POOL_RESERVE = 32
# 只有 v14a 新增/参数化的三项允许「进程环境覆盖 .env」。其余键（AAP_DATABASE_URL、
# AAP_RSI_ENABLED、AAP_WORKER_CONCURRENCY …）仍以 `.env` 为权威，保持 v13 语义：
# 外层 shell 里残留的同名变量不会悄悄改变线上启动形状。
OVERRIDABLE_SETTINGS = frozenset({
    "AAP_PG_MAX_CONNECTIONS", "AAP_PG_SHARED_BUFFERS", "AAP_WORKER_COUNT",
})


def setting_text(name, settings):
    """读一个配置项的文本值：进程环境优先，其次 `.env`；空串/纯空白视为未设置。"""
    raw = os.environ.get(name)
    if raw is None or not str(raw).strip():
        raw = settings.get(name)
    if raw is None:
        return None
    text = str(raw).strip()
    return text or None


def dotenv_text(name, settings):
    """只读 `.env`：v13 既有键（`AAP_WORKER_CONCURRENCY` / `AAP_RSI_ENABLED`）的权威口径。"""
    raw = settings.get(name)
    if raw is None:
        return None
    text = str(raw).strip()
    return text or None


def describe(name, raw):
    return f"{name}={raw!r}"


# 只接受规范十进制整数写法：拒绝 `0200`、`+200`、`2e2`、`1_000` 这类
# 「Python 能转成数、但运维一看就不是同一个值」的形态，也断掉任何多余字符。
POSITIVE_DECIMAL = re.compile(r"^(?:0|[1-9][0-9]*)$")


def parse_pg_max_connections(raw):
    """AAP_PG_MAX_CONNECTIONS: 24..1000, default 200. Non-integer or out-of-range fails closed."""
    if raw is None:
        return DEFAULT_PG_MAX_CONNECTIONS
    if not POSITIVE_DECIMAL.match(raw):
        raise RuntimeError(
            f"AAP_PG_MAX_CONNECTIONS 必须是 {MIN_PG_MAX_CONNECTIONS} 到 "
            f"{MAX_PG_MAX_CONNECTIONS} 的整数（收到 {describe('AAP_PG_MAX_CONNECTIONS', raw)}）")
    value = int(raw)
    if value < MIN_PG_MAX_CONNECTIONS or value > MAX_PG_MAX_CONNECTIONS:
        raise RuntimeError(
            f"AAP_PG_MAX_CONNECTIONS 必须是 {MIN_PG_MAX_CONNECTIONS} 到 "
            f"{MAX_PG_MAX_CONNECTIONS} 的整数（收到 {describe('AAP_PG_MAX_CONNECTIONS', raw)}）")
    return value


def parse_pg_shared_buffers(raw):
    """AAP_PG_SHARED_BUFFERS: `^[1-9][0-9]{0,5}(kB|MB|GB)$`, default 256MB, ceiling 4096MB."""
    if raw is None:
        return DEFAULT_PG_SHARED_BUFFERS
    matched = SHARED_BUFFERS.fullmatch(raw)
    if not matched:
        raise RuntimeError(
            "AAP_PG_SHARED_BUFFERS 必须形如 256MB、512MB、1GB、65536kB"
            f"（收到 {describe('AAP_PG_SHARED_BUFFERS', raw)}）")
    amount, unit = int(matched.group(1)), matched.group(2)
    megabytes = amount * {"kB": 1 / 1024, "MB": 1, "GB": 1024}[unit]
    if megabytes > MAX_PG_SHARED_BUFFERS_MB:
        raise RuntimeError(
            f"AAP_PG_SHARED_BUFFERS 不得超过 {MAX_PG_SHARED_BUFFERS_MB}MB，"
            f"否则小内存机器会被 OOM（收到 {describe('AAP_PG_SHARED_BUFFERS', raw)}）")
    return f"{amount}{unit}"


def parse_worker_count(raw):
    """AAP_WORKER_COUNT: 1..16, default 1 (default keeps the single-process v13 semantics)."""
    if raw is None:
        return DEFAULT_WORKER_COUNT
    if not POSITIVE_DECIMAL.match(raw):
        raise RuntimeError(
            f"AAP_WORKER_COUNT 必须是 {MIN_WORKER_COUNT} 到 {MAX_WORKER_COUNT} 的整数"
            f"（收到 {describe('AAP_WORKER_COUNT', raw)}）")
    value = int(raw)
    if value < MIN_WORKER_COUNT or value > MAX_WORKER_COUNT:
        raise RuntimeError(
            f"AAP_WORKER_COUNT 必须是 {MIN_WORKER_COUNT} 到 {MAX_WORKER_COUNT} 的整数"
            f"（收到 {describe('AAP_WORKER_COUNT', raw)}）")
    return value


def parse_worker_concurrency_hint(raw):
    """AAP_WORKER_CONCURRENCY 只用于连接预算估算；校验权在 Node 侧，这里从宽处理。"""
    if raw is None or not POSITIVE_DECIMAL.match(raw):
        return 1
    return max(1, int(raw))


def worker_log_name(worker_count, ordinal):
    """`N == 1` keeps `.local/worker.log` so existing ops scripts and docs stay valid."""
    return "worker.log" if worker_count == 1 else f"worker-{ordinal}.log"


WORKER_ID_MAX_CHARS = 200  # 014 的 worker_heartbeats.worker_id CHECK 上限


def worker_identity_env(worker_count, ordinal, host, launcher_pid):
    """每个 worker 子进程一个互不相同的 AAP_WORKER_ID，避免心跳互相覆盖。

    Node 的 `workerIdFor` 只在 `AAP_WORKER_ID` 非空时采用它，因此 `worker_count == 1`
    时不注入（键直接省略而不是置空），保持 v13 的「主机-进程号-随机后缀」自注册行为。
    注入值必须自己保证长度合法：014 的 CHECK 是 1..200，超长会让注册直接失败。
    """
    if worker_count == 1:
        return {}
    suffix = f"-{launcher_pid}-{ordinal}"
    head = str(host)[:max(1, WORKER_ID_MAX_CHARS - len(suffix))]
    return {"AAP_WORKER_ID": f"{head}{suffix}"}


def role_plan(worker_count, rsi_enabled, host, launcher_pid):
    """启动顺序：api → count 个 worker → 至多一个 rsi（RSI 进程锁本来只允许单实例）。"""
    plan = [{"role": "api", "log": "api.log", "extra_env": {}}]
    for ordinal in range(1, worker_count + 1):
        plan.append({
            "role": "worker",
            "log": worker_log_name(worker_count, ordinal),
            "ordinal": ordinal,
            "extra_env": worker_identity_env(worker_count, ordinal, host, launcher_pid),
        })
    if rsi_enabled:
        plan.append({"role": "rsi", "log": "rsi.log", "extra_env": {}})
    return plan


def launcher_config(settings, host=None, launcher_pid=None):
    """把环境变量 / .env 解析成一份可打印、可断言、且已通过校验的启动配置。

    读取口径：OVERRIDABLE_SETTINGS 内的三项「进程环境优先，其次 .env」；
    `AAP_WORKER_CONCURRENCY` 与 `AAP_RSI_ENABLED` 沿用 v13 的 `.env` 权威口径。
    """
    merged = settings | {key: os.environ[key] for key in OVERRIDABLE_SETTINGS
                         if os.environ.get(key)}
    worker_count = parse_worker_count(setting_text("AAP_WORKER_COUNT", merged))
    config = {
        "maxConnections": parse_pg_max_connections(setting_text("AAP_PG_MAX_CONNECTIONS", merged)),
        "sharedBuffers": parse_pg_shared_buffers(setting_text("AAP_PG_SHARED_BUFFERS", merged)),
        "workerCount": worker_count,
        "workerConcurrency": parse_worker_concurrency_hint(
            dotenv_text("AAP_WORKER_CONCURRENCY", settings)),
    }
    config["plannedPools"] = (
        config["workerCount"] * config["workerConcurrency"] + PG_POOL_RESERVE)
    config["poolBudgetExceeded"] = config["plannedPools"] > config["maxConnections"]
    config["postgresArgs"] = [
        "-c", f"shared_buffers={config['sharedBuffers']}",
        "-c", f"max_connections={config['maxConnections']}",
    ]
    config["roles"] = role_plan(
        worker_count, dotenv_text("AAP_RSI_ENABLED", settings) == "1",
        host if host is not None else socket.gethostname(),
        launcher_pid if launcher_pid is not None else os.getpid())
    config["postgresParameters"] = {
        "event": "postgres.parameters",
        "maxConnections": config["maxConnections"],
        "sharedBuffers": config["sharedBuffers"],
        "plannedPools": config["plannedPools"],
    }
    return config


def describe_process_exit(worker_count):
    if worker_count == 1:
        return "Workbench process exited. See api.log and worker.log."
    return (f"Workbench process exited. See api.log and worker-1.log .. "
            f"worker-{worker_count}.log.")


def emit(text, stream_name="stdout"):
    """按 UTF-8 写一行到 stdout/stderr。

    `pythonw.exe` 直连管道时流是 None，此时静默丢弃而不是崩溃；管道与文件统一用
    UTF-8 字节（与本文件写 `.local/*.log` 的 `encoding="utf-8"` 同口径），
    否则中文校验信息会按本地代码页输出，运维和回归都读不出来。
    """
    stream = getattr(sys, stream_name, None)
    if stream is None:
        return
    payload = (text + "\n").encode("utf-8")
    buffer = getattr(stream, "buffer", None)
    if buffer is not None:
        buffer.write(payload)
        buffer.flush()
        return
    stream.write(payload.decode("utf-8"))
    stream.flush()


def serve(log):
    with (LOCAL / "launcher.lock").open("a+b") as lock:
        lock.seek(0)
        try:
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError:
            print("Workbench is already running", file=log, flush=True)
            return
        STOP.unlink(missing_ok=True)
        # A normal start consumes the verified active release pointer first, so a
        # valid release can start without a default dist build. The root Node
        # CLI verifies the full release before any release code runs.
        release = active_release(log)
        uig_release = active_uig_release(log)
        if release:
            main = release["main"]
            ENV["AAP_RELEASE_SHA"] = release["sha"]
            ENV["AAP_RELEASE_ROOT"] = str(release["folder"])
            print(f"Starting release {release['sha']}", file=log, flush=True)
        else:
            main = MAIN
            if not main.is_file():
                raise RuntimeError("Run build before starting the workbench")
        if uig_release:
            print(f"Using standalone UIG release {uig_release['bundleSha256']}", file=log, flush=True)
        core = []
        database = None
        logs = []
        try:
            settings = env_settings()
            # 参数校验发生在拉起任何子进程之前：非法配置必须 fail-closed，
            # 绝不带着半截可用的进程池继续跑。
            config = launcher_config(settings)
            worker_count = config["workerCount"]
            applied = False
            portable = (PGDATA / "PG_VERSION").is_file() and (PG / "postgres.exe").is_file()
            if portable:
                address = urlsplit(settings["AAP_DATABASE_URL"])
                if address.hostname != "127.0.0.1" or not address.port:
                    raise RuntimeError("The portable PostgreSQL instance requires an explicit loopback port")
                running = run([PG / "pg_ctl.exe", "status", "-D", PGDATA], log).returncode == 0
                if not running:
                    logs.append((LOCAL / "postgres.log").open("ab"))
                    database = start([PG / "postgres.exe", "-D", PGDATA, "-h", "127.0.0.1",
                                      "-p", str(address.port), *config["postgresArgs"]], logs[-1])
                    applied = True
                for _ in range(50):
                    if run([PG / "pg_isready.exe", "-q", "-h", "127.0.0.1", "-p", str(address.port)], log).returncode == 0:
                        break
                    if database and database.poll() is not None:
                        raise RuntimeError("Portable PostgreSQL exited during startup")
                    time.sleep(0.2)
                else:
                    raise RuntimeError("PostgreSQL did not become ready")
            # 连接预算写进日志。`applied` 如实标注参数是否真的落在本次拉起的实例上：
            # 便携库是先起的常驻实例、或机器根本不带便携库时，配置并未生效——绝不假装已应用。
            print(json.dumps({**config["postgresParameters"], "applied": applied},
                             ensure_ascii=False), file=log, flush=True)
            if not applied:
                reason = ("portable database already running with its own startup parameters"
                          if portable else "no portable PostgreSQL configured")
                print(f"postgres.parameters deferred: {reason}", file=log, flush=True)
            if config["poolBudgetExceeded"]:
                print("pool.budget_warning plannedPools="
                      f"{config['plannedPools']} maxConnections={config['maxConnections']}",
                      file=log, flush=True)
            run(node(main, "migrate"), log, check=True, timeout=30)
            for item in config["roles"]:
                role = item["role"]
                logs.append((LOCAL / item["log"]).open("ab"))
                if role == "api" and release:
                    # The release API must resolve its own dist/uig (or standalone verified UIG),
                    # while worker and RSI keep the repository cwd for media scripts and Git.
                    ui_parent = uig_release["ui"].parent if uig_release else release["ui"].parent
                    api_env = {"AAP_UI_DIR": str(ui_parent)} | item["extra_env"]
                    for name in ("AAP_DATA_DIR", "AAP_ACP_RUN_ROOT"):
                        value = absolute_setting(name, settings)
                        if value:
                            api_env[name] = value
                    core.append(start(node(main, role), logs[-1], managed=True,
                                      cwd=release["folder"], extra_env=api_env))
                elif role == "api" and uig_release:
                    core.append(start(node(main, role), logs[-1], managed=True,
                                      extra_env={"AAP_UI_DIR": str(uig_release["ui"].parent)}
                                      | item["extra_env"]))
                else:
                    core.append(start(node(main, role), logs[-1], managed=True,
                                      extra_env=item["extra_env"] or None))
            if not release:
                print("Workbench services started", file=log, flush=True)
            else:
                print(f"Workbench services started on release {release['sha']}", file=log, flush=True)
            while not STOP.exists():
                if any(child.poll() is not None for child in core):
                    raise RuntimeError(describe_process_exit(worker_count))
                time.sleep(0.5)
        finally:
            for child in core:
                if child.poll() is None and child.stdin:
                    child.stdin.close()
            for child in core:
                try:
                    child.wait(timeout=24)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait()
            if database and database.poll() is None:
                run([PG / "pg_ctl.exe", "stop", "-D", PGDATA, "-m", "fast", "-w"], log, check=True, timeout=65)
                database.wait(timeout=5)
            for stream in logs:
                stream.close()
            STOP.unlink(missing_ok=True)

# Only ordinary launcher commands reach here; the hidden exec-argv / media-argv /
# tree-argv entries exit above and never create `.local/` or any log file. A bundled
# launcher invoked from an immutable release therefore leaves that release untouched.
ensure_local()
with (LOCAL / "launcher.log").open("a", encoding="utf-8") as log:
    try:
        mode = sys.argv[1] if len(sys.argv) > 1 else "start"
        if mode == "start":
            serve(log)
        elif mode == "stop":
            STOP.touch()
        elif mode == "build":
            run(node(ROOT / "node_modules/typescript/lib/tsc.js", "--build", "tsconfig.build.json"), log, check=True)
            run(node(ROOT / "node_modules/vite/bin/vite.js", "build", "--config", "apps/uig/vite.config.ts"), log, check=True)
        elif mode == "test":
            argv = shlex.split(json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["scripts"]["test"])
            if argv[:2] != ["node", "--test"]:
                raise RuntimeError("package.json test must use the Node test runner")
            run(node(*argv[1:]), log, check=True)
        elif mode == "release":
            run(node(ROOT / "scripts/aap-release.mjs", *sys.argv[2:]), log, check=True)
        elif mode in ("backup", "restore"):
            run(node(ROOT / "scripts/aap-backup.mjs", mode, *sys.argv[2:]), log, check=True)
        elif mode == "docs-check":
            run([NODE, ROOT / "scripts/check-docs.mjs"], log, check=True)
        elif mode == "harness-check":
            run([NODE, ROOT / "scripts/check-harness.mjs"], log, check=True)
        elif mode == "browser-test":
            run(node("tests/browser.e2e.ts"), log, check=True)
        elif mode == "check-config":
            # 只解析、不启动任何进程：让运维与回归能在拉起数据库之前确认
            # AAP_PG_MAX_CONNECTIONS / AAP_PG_SHARED_BUFFERS / AAP_WORKER_COUNT 的取值。
            try:
                resolved = launcher_config(env_settings())
            except Exception as error:
                emit(str(error), "stderr")
                sys.exit(2)
            emit(json.dumps(resolved, ensure_ascii=False, indent=2))
        else:
            raise ValueError(f"Unexpected command: {mode}")
    except Exception:
        traceback.print_exc(file=log)
        sys.exit(1)
