"""Local AAP service supervisor and Windows hidden argv launcher."""
import ctypes
import hashlib
import hmac
import http.client
import json
import os
import re
import shlex
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
import traceback
import urllib.request
import uuid
from contextlib import ExitStack
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath
from urllib.parse import urlsplit

if os.name == "nt":
    import msvcrt
else:
    import fcntl

NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)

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
                                   creationflags=NO_WINDOW,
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
                                 creationflags=NO_WINDOW)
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

if len(sys.argv) > 1 and sys.argv[1] == "service-owned-child":
    # The supervisor attaches this process to a kill-on-close job before
    # opening the gate. EOF before the gate means the parent disappeared.
    try:
        if os.name != "nt" or len(sys.argv) < 4 or not Path(sys.argv[3]).is_absolute():
            raise ValueError("Invalid Windows service child invocation")
        if os.read(0, 1) != b"!":
            sys.exit(1)
        child = subprocess.Popen(sys.argv[3:], stdin=0, creationflags=NO_WINDOW)
        Path(sys.argv[2]).write_text(str(child.pid), encoding="ascii")
        sys.exit(child.wait())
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
        candidate = Path(configured)
        if not candidate.is_absolute() or not candidate.is_dir():
            raise RuntimeError("AAP_LAUNCHER_ROOT must be an existing absolute directory")
        here = candidate.resolve()
    else:
        here = Path(__file__).resolve().parents[1]
    if re.fullmatch(r"[a-f0-9]{40}", here.name):
        # .../<host>/.local/releases/<sha> → host is three levels up.
        releases = here.parent
        local = releases.parent
        if releases.name == "releases" and local.name == ".local":
            return local.parent
    return here


try:
    ROOT = resolve_root()
except RuntimeError as error:
    if len(sys.argv) > 1 and sys.argv[1] in ("service-start", "service-stop"):
        print(json.dumps({"ok": False, "status": "failed", "message": str(error)}))
    elif sys.stderr is not None:
        print(str(error), file=sys.stderr)
    sys.exit(1)
LOCAL = ROOT / ".local"


def ensure_local():
    """Create the writable state directory only when a subcommand really needs it."""
    LOCAL.mkdir(parents=True, exist_ok=True)
    return LOCAL


LEGACY_STOP = LOCAL / "stop.request"
SERVICE = LOCAL / "service"
SERVICE_LOCK = LOCAL / "launcher.lock"
CONTROL_LOCK = SERVICE / "control.lock"
CURRENT = SERVICE / "current.json"
SCRIPT = Path(__file__).resolve()
PYTHON = str(Path(sys.executable).resolve())
ENV = dict(os.environ)
if os.name == "nt":
    SYSTEM32 = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32"
    ENV.update({
        "PATH": str(SYSTEM32) + os.pathsep + os.environ.get("PATH", ""),
        "ComSpec": str(SYSTEM32 / "cmd.exe"),
        "PATHEXT": ".COM;.EXE;.BAT;.CMD",
        "PYTHONUTF8": "1",
        "AAP_RSI_PYTHONW": PYTHON,
    })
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


def active_release(verify):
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
    verifier = ROOT / "scripts" / "aap-release.mjs"
    if not verifier.is_file():
        raise RuntimeError("Release verifier is missing")
    verify(verifier, "verify", "--sha", sha)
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
    ui = release_file(folder, entry["ui"]) if entry.get("ui") else None
    return {"sha": sha, "folder": folder, "manifest": manifest, "main": main, "ui": ui}


def active_uig_release(verify):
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
    verifier = ROOT / "scripts" / "aap-release.mjs"
    if not verifier.is_file():
        raise RuntimeError("Release verifier is missing")
    verify(verifier, "uig-verify", "--bundle", bundle)
    folder = RELEASES / "uig" / bundle
    ui = release_file(folder, "dist/uig/index.html")
    return {"bundleSha256": bundle, "folder": folder, "ui": ui}


def run(args, log, *, env=ENV, **kwargs):
    return subprocess.run(args, cwd=ROOT, env=env, stdin=subprocess.DEVNULL,
                          stdout=log, stderr=subprocess.STDOUT,
                          creationflags=NO_WINDOW, **kwargs)


def node_command(config, *args):
    if not config["nodePath"]:
        raise RuntimeError("Node.js is required; configure nodePath or install Node.js")
    return [config["nodePath"], *map(str, args)]


def tool_node(config, *args):
    command = node_command(config, *args)
    if (ROOT / ".env").is_file():
        command.insert(1, f"--env-file={ROOT / '.env'}")
    return command

def env_settings():
    settings = {}
    try:
        lines = iter((ROOT / ".env").read_text(encoding="utf-8-sig").splitlines())
    except FileNotFoundError:
        return settings
    for line in lines:
        match = re.match(r"\s*(?:export\s+)?([A-Za-z_][A-Za-z_0-9]*)\s*=\s*(.*)", line)
        if not match:
            continue
        key, value = match.groups()
        if value and value[0] in "\"'`":
            quote = value[0]
            value = value[1:]
            while quote not in value:
                continuation = next(lines, None)
                if continuation is None:
                    raise RuntimeError(f"Unclosed .env value for {key}")
                value += "\n" + continuation
            value = value.split(quote, 1)[0]
            if quote == '"':
                value = value.replace("\\n", "\n")
        else:
            value = value.split("#", 1)[0].strip()
        settings[key] = value
    return settings

def host_path(value):
    path = Path(value)
    return (path if path.is_absolute() else ROOT / path).resolve()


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


LOG_ROTATE_MAX_BYTES = 20 * 1024 * 1024
LOG_ROTATE_BACKUPS = 5
DEFAULT_SUPERVISOR_MAX_RESTARTS = 5
DEFAULT_SUPERVISOR_RESTART_WINDOW_S = 600.0
DEFAULT_SUPERVISOR_BACKOFF_S = (1.0, 2.0, 5.0, 15.0, 30.0)


def parse_bool_flag(raw, default=True):
    if raw is None or str(raw).strip() == "":
        return default
    text = str(raw).strip().lower()
    if text in ("1", "true", "yes", "on"):
        return True
    if text in ("0", "false", "no", "off"):
        return False
    return default


def parse_backoff_schedule(raw):
    if raw is None or str(raw).strip() == "":
        return list(DEFAULT_SUPERVISOR_BACKOFF_S)
    values = []
    for part in str(raw).split(","):
        part = part.strip()
        if not part:
            continue
        try:
            sec = float(part)
        except ValueError:
            return list(DEFAULT_SUPERVISOR_BACKOFF_S)
        if sec < 0 or sec > 3600:
            return list(DEFAULT_SUPERVISOR_BACKOFF_S)
        values.append(sec)
    return values or list(DEFAULT_SUPERVISOR_BACKOFF_S)


def supervisor_resilience_config(env):
    auto_restart = parse_bool_flag(env.get("AAP_SUPERVISOR_AUTO_RESTART"), default=True)
    try:
        max_restarts = max(0, min(100, int(str(env.get("AAP_SUPERVISOR_MAX_RESTARTS", DEFAULT_SUPERVISOR_MAX_RESTARTS)).strip())))
    except ValueError:
        max_restarts = DEFAULT_SUPERVISOR_MAX_RESTARTS
    try:
        window_s = max(1.0, min(86400.0, float(str(env.get("AAP_SUPERVISOR_RESTART_WINDOW_S", DEFAULT_SUPERVISOR_RESTART_WINDOW_S)).strip())))
    except ValueError:
        window_s = DEFAULT_SUPERVISOR_RESTART_WINDOW_S
    try:
        log_max_bytes = max(1024, int(str(env.get("AAP_LOG_MAX_BYTES", LOG_ROTATE_MAX_BYTES)).strip()))
    except ValueError:
        log_max_bytes = LOG_ROTATE_MAX_BYTES
    try:
        log_backups = max(1, min(20, int(str(env.get("AAP_LOG_BACKUPS", LOG_ROTATE_BACKUPS)).strip())))
    except ValueError:
        log_backups = LOG_ROTATE_BACKUPS
    return {
        "autoRestart": auto_restart,
        "maxRestarts": max_restarts,
        "restartWindowS": window_s,
        "backoffS": parse_backoff_schedule(env.get("AAP_SUPERVISOR_BACKOFF_S")),
        "logMaxBytes": log_max_bytes,
        "logBackups": log_backups,
        "alertWebhookUrls": [u.strip() for u in str(env.get("AAP_ALERT_WEBHOOK_URL", "")).split(",") if u.strip()],
        "alertWebhookSecret": str(env.get("AAP_ALERT_WEBHOOK_SECRET", "")).strip(),
    }


def emit_supervisor_alert(urls, secret, event, severity, title, summary, details=None, log=None):
    """Best-effort async webhook notification from the supervisor; never blocks the main loop."""
    if not urls:
        return
    payload_obj = {
        "event": event,
        "severity": severity,
        "timestamp": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "source": "aap-supervisor",
        "title": title,
        "summary": summary,
        "text": f"[AAP {severity.upper()}] {title}: {summary}",
        "details": details or {},
    }
    body = json.dumps(payload_obj, ensure_ascii=False).encode("utf-8")
    headers = {
        "Content-Type": "application/json; charset=utf-8",
        "User-Agent": "AAP-Supervisor/1.0",
        "X-AAP-Event": event,
    }
    if secret:
        sig = hmac.new(secret.encode("utf-8"), body, hashlib.sha256).hexdigest()
        headers["X-AAP-Signature-256"] = f"sha256={sig}"

    def _deliver():
        for url in urls:
            try:
                parsed = urlsplit(url)
                if parsed.scheme not in ("http", "https"):
                    continue
                req = urllib.request.Request(url, data=body, headers=headers, method="POST")
                with urllib.request.urlopen(req, timeout=3.0):
                    pass
            except Exception as err:
                if log is not None:
                    try:
                        print(f"supervisor.alert_failed url={url} error={err}", file=log, flush=True)
                    except Exception:
                        pass

    threading.Thread(target=_deliver, daemon=True).start()


def rotate_log_if_needed(path, max_bytes=LOG_ROTATE_MAX_BYTES, backups=LOG_ROTATE_BACKUPS):
    """Rotate oversized launcher/service logs before appending so api.log never grows unbounded."""
    try:
        if not path.exists() or path.stat().st_size < max_bytes:
            return
        oldest = path.with_name(f"{path.name}.{backups}")
        if oldest.exists():
            oldest.unlink()
        for idx in range(backups - 1, 0, -1):
            src = path.with_name(f"{path.name}.{idx}")
            dst = path.with_name(f"{path.name}.{idx + 1}")
            if src.exists():
                src.replace(dst)
        path.replace(path.with_name(f"{path.name}.1"))
    except OSError:
        pass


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


START_TIMEOUT_MS = 60_000
MAX_TIMEOUT_MS = 3_600_000
DEFAULT_WORKER_DRAIN_MS = 600_000
STOP_CLEANUP_MS = 15_000
POLL_SECONDS = 0.1
HAS_WAITID = all(hasattr(os, name) for name in ("waitid", "WNOWAIT", "CLD_EXITED"))
SERVICE_KEYS = {"nodePath", "postgresMode", "pgBinDir", "pgDataDir",
                "startTimeoutMs", "stopTimeoutMs"}
PLATFORM_KEYS = {"win32": "windows", "linux": "linux", "darwin": "macos"}
INSTANCE_ID = re.compile(r"[a-f0-9]{32}")


def parse_integer(name, value, minimum, maximum):
    if not POSITIVE_DECIMAL.fullmatch(str(value)) or not minimum <= int(value) <= maximum:
        raise RuntimeError(f"{name} must be an integer from {minimum} to {maximum}")
    return int(value)


def read_service_options():
    try:
        options = json.loads((ROOT / "aap.service.json").read_text(encoding="utf-8-sig"))
    except FileNotFoundError:
        return {}
    except ValueError as error:
        raise RuntimeError("aap.service.json is not valid JSON") from error
    if not isinstance(options, dict) or options.keys() - {"defaults", *PLATFORM_KEYS.values()}:
        raise RuntimeError("aap.service.json must contain defaults, windows, linux or macos sections")
    for name, section in options.items():
        if not isinstance(section, dict) or section.keys() - SERVICE_KEYS:
            raise RuntimeError(f"Invalid aap.service.json section: {name}")
        for key, value in section.items():
            if key.endswith("TimeoutMs"):
                if type(value) is not int:
                    raise RuntimeError(f"aap.service.json {key} must be an integer")
                parse_integer(key, value, 1, MAX_TIMEOUT_MS)
            elif not isinstance(value, str) or not value.strip() or "\x00" in value:
                raise RuntimeError(f"aap.service.json {key} must be a nonempty string")
            elif key == "postgresMode" and value not in ("auto", "portable", "external"):
                raise RuntimeError("postgresMode must be auto, portable or external")
    return options.get("defaults", {}) | options.get(PLATFORM_KEYS.get(sys.platform), {})


def resolve_node(options):
    if "nodePath" in options:
        return str(host_path(options["nodePath"]))
    executable = "node.exe" if os.name == "nt" else "node"
    if os.name == "nt":
        portable = LOCAL / "node-v26.13.1-win-x64" / executable
        if portable.is_file():
            return str(portable)
    cli_node = os.environ.get("AAP_SERVICE_CLI_NODE")
    if cli_node and Path(cli_node).is_absolute() and Path(cli_node).is_file():
        return str(Path(cli_node).resolve())
    located = shutil.which(executable, path=ENV.get("PATH"))
    return str(Path(located).resolve()) if located else None


def worker_drain_timeout(raw):
    # Match the Node Worker budget and pass its resolved numeric value to all
    # managed roles. Node's positiveIntegerEnv tolerates an invalid value.
    raw = raw.strip()
    if "_" in raw:
        return DEFAULT_WORKER_DRAIN_MS
    try:
        value = int(raw, 0) if re.match(r"^0[xXoObB]", raw) else float(raw)
        if 1 <= value <= 3_600_000 and int(value) == value:
            return int(value)
    except ValueError:
        pass
    return DEFAULT_WORKER_DRAIN_MS


def service_config(settings):
    options = read_service_options()
    config = launcher_config(settings)
    env = settings | ENV
    drain_timeout = worker_drain_timeout(env.get("AAP_WORKER_DRAIN_DEADLINE_MS", ""))
    port = parse_integer("AAP_PORT", setting_text("AAP_PORT", settings) or "8786", 1, 65535)
    start_timeout = parse_integer("AAP_SERVICE_START_TIMEOUT_MS",
        setting_text("AAP_SERVICE_START_TIMEOUT_MS", settings)
        or options.get("startTimeoutMs", START_TIMEOUT_MS), 1, MAX_TIMEOUT_MS)
    stop_override = setting_text("AAP_SERVICE_STOP_TIMEOUT_MS", settings) or options.get("stopTimeoutMs")
    stop_timeout = (parse_integer("AAP_SERVICE_STOP_TIMEOUT_MS", stop_override, 1, MAX_TIMEOUT_MS)
                    if stop_override is not None else drain_timeout + STOP_CLEANUP_MS)
    pg_bin = setting_text("AAP_PG_BIN", settings) or options.get("pgBinDir")
    pg_bin = host_path(pg_bin) if pg_bin else LOCAL / "pgsql" / "bin"
    pg_data = host_path(options.get("pgDataDir", ".local/postgres"))
    pg_mode = options.get("postgresMode", "auto" if os.name == "nt" else "external")
    pg_tools = {name: pg_bin / (name + (".exe" if os.name == "nt" else ""))
                for name in ("postgres", "pg_ctl", "pg_isready")}
    pg_present = (pg_data / "PG_VERSION").is_file() and all(tool.is_file() for tool in pg_tools.values())
    config.update({"nodePath": resolve_node(options), "postgresMode": pg_mode,
                   "pgBinDir": str(pg_bin), "pgDataDir": str(pg_data), "port": port,
                   "startTimeoutMs": start_timeout, "stopTimeoutMs": stop_timeout,
                   "portablePostgresAvailable": pg_present})
    # Keep ordinary application environment settings, while pinning all inputs
    # read both by this process and by its Node children to one resolved value.
    for key in ("AAP_MANAGED", "AAP_SERVICE_INSTANCE_ID", "AAP_WORKER_ID",
                "AAP_RELEASE_SHA", "AAP_RELEASE_ROOT", "AAP_SERVICE_CLI_NODE"):
        env.pop(key, None)
    for key in ("AAP_RSI_ENABLED", "AAP_WORKER_CONCURRENCY"):
        if key in settings:
            env[key] = settings[key]
        else:
            env.pop(key, None)
    env.update({"AAP_DATABASE_URL": setting_text("AAP_DATABASE_URL", settings) or "",
                "AAP_PORT": str(port), "AAP_WORKER_COUNT": str(config["workerCount"]),
                "AAP_WORKER_DRAIN_DEADLINE_MS": str(drain_timeout),
                "AAP_PG_MAX_CONNECTIONS": str(config["maxConnections"]),
                "AAP_PG_SHARED_BUFFERS": config["sharedBuffers"],
                "AAP_SERVICE_START_TIMEOUT_MS": str(start_timeout),
                "AAP_SERVICE_STOP_TIMEOUT_MS": str(stop_timeout),
                "AAP_DATA_DIR": str(host_path(env.get("AAP_DATA_DIR") or ".local/data"))})
    if env.get("AAP_ACP_RUN_ROOT"):
        env["AAP_ACP_RUN_ROOT"] = str(host_path(env["AAP_ACP_RUN_ROOT"]))
    return config, env, pg_tools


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


def instance_path(instance_id, filename):
    if not isinstance(instance_id, str) or not INSTANCE_ID.fullmatch(instance_id):
        raise RuntimeError("Invalid service instance identity")
    return SERVICE / instance_id / filename


def write_state(path, value):
    temporary = path.with_name(f".{path.name}.{uuid.uuid4().hex}")
    try:
        temporary.write_text(json.dumps(value, ensure_ascii=False), encoding="utf-8")
        for attempt in range(10):
            try:
                temporary.replace(path)
                break
            except PermissionError:
                if os.name != "nt" or attempt == 9:
                    raise
                time.sleep(0.01)
    finally:
        temporary.unlink(missing_ok=True)


def read_state(path):
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None
    if not isinstance(value, dict):
        raise RuntimeError(f"Invalid service state: {path.name}")
    return value


def acquire_lock(path):
    lock = path.open("a+b")
    try:
        if os.name == "nt":
            lock.seek(0)
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except (BlockingIOError, PermissionError):
        lock.close()
        return None
    except OSError as error:
        lock.close()
        if os.name == "nt" and error.errno in (13, 36):
            return None
        raise
    return lock


def lock_held():
    lock = acquire_lock(SERVICE_LOCK)
    if lock is None:
        return True
    lock.close()
    return False


def linux_process(pid):
    try:
        return Path(f"/proc/{pid}/stat").read_text(encoding="utf-8", errors="replace").rsplit(")", 1)[1].split()
    except (FileNotFoundError, PermissionError, ProcessLookupError):
        return None


def process_token(pid):
    if sys.platform == "linux":
        stat = linux_process(pid)
        return stat[19] if stat and stat[0] not in ("Z", "X") else None
    if sys.platform == "darwin":
        info = subprocess.run(["/bin/ps", "-p", str(pid), "-o", "stat=", "-o", "lstart="],
            stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=2, check=False,
            env=ENV | {"LC_ALL": "C", "TZ": "UTC"})
        fields = info.stdout.split(maxsplit=1)
        return fields[1].strip() if len(fields) == 2 and not fields[0].startswith("Z") else None
    if os.name == "nt":
        from ctypes import wintypes
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel.OpenProcess.restype = wintypes.HANDLE
        kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        kernel.WaitForSingleObject.restype = wintypes.DWORD
        kernel.GetProcessTimes.argtypes = [wintypes.HANDLE, *[ctypes.POINTER(wintypes.FILETIME)] * 4]
        handle = kernel.OpenProcess(0x00101000, False, pid)  # SYNCHRONIZE | QUERY_LIMITED_INFORMATION
        if not handle:
            return None
        try:
            times = [wintypes.FILETIME() for _ in range(4)]
            if kernel.WaitForSingleObject(handle, 0) != 0x102 or not kernel.GetProcessTimes(
                    handle, *(ctypes.byref(value) for value in times)):
                return None
            return f"{times[0].dwHighDateTime}:{times[0].dwLowDateTime}"
        finally:
            kernel.CloseHandle(handle)
    raise RuntimeError(f"Unsupported service platform: {sys.platform}")


def state_owner(state):
    pid = state.get("pid")
    token = state.get("ownerToken")
    return type(pid) is int and pid > 0 and isinstance(token, str) and token == process_token(pid)


def current_state():
    current = read_state(CURRENT)
    if current is None:
        return None
    instance_id = current.get("instanceId")
    state = read_state(instance_path(instance_id, "state.json"))
    if state is None or state.get("instanceId") != instance_id or state.get("pid") != current.get("pid"):
        raise RuntimeError("Active service state does not match its owner")
    return state


def unconfirmed_cleanup(state):
    return state is not None and state["status"] in ("starting", "ready", "stopping", "residual")


def portable_postmaster(data, expected_port):
    try:
        raw = (Path(data) / "postmaster.pid").read_bytes()
        try:
            fields = raw.decode("utf-8").splitlines()
        except UnicodeDecodeError:
            fields = (raw.decode("mbcs") if os.name == "nt" else os.fsdecode(raw)).splitlines()
        pid = int(fields[0])
        if pid <= 0 or Path(fields[1]).resolve() != Path(data) or int(fields[3]) != expected_port:
            raise ValueError("wrong directory or port")
        return pid
    except (OSError, ValueError, IndexError):
        raise RuntimeError("Portable PostgreSQL data directory and port could not be verified") from None


class WindowsJob:
    """One job per owned process tree, with no breakaway flags."""

    def __init__(self):
        from ctypes import wintypes

        class BasicLimits(ctypes.Structure):
            _fields_ = [("process_time", ctypes.c_int64), ("job_time", ctypes.c_int64),
                        ("flags", wintypes.DWORD), ("minimum", ctypes.c_size_t),
                        ("maximum", ctypes.c_size_t), ("process_limit", wintypes.DWORD),
                        ("affinity", ctypes.c_size_t), ("priority", wintypes.DWORD),
                        ("scheduling", wintypes.DWORD)]

        class ExtendedLimits(ctypes.Structure):
            _fields_ = [("basic", BasicLimits), ("io", ctypes.c_uint64 * 6),
                        ("memory", ctypes.c_size_t * 4)]

        class Accounting(ctypes.Structure):
            _fields_ = [("times", ctypes.c_int64 * 4), ("faults", wintypes.DWORD),
                        ("total", wintypes.DWORD), ("active", wintypes.DWORD),
                        ("terminated", wintypes.DWORD)]

        self.accounting = Accounting
        self.kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        self.kernel.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
        self.kernel.CreateJobObjectW.restype = wintypes.HANDLE
        for name in ("SetInformationJobObject", "QueryInformationJobObject"):
            getattr(self.kernel, name).argtypes = [
                wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD,
                *([ctypes.c_void_p] if name == "QueryInformationJobObject" else []),
            ]
        self.kernel.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
        self.kernel.TerminateJobObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        self.kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        self.handle = self.kernel.CreateJobObjectW(None, None)
        if not self.handle:
            raise ctypes.WinError(ctypes.get_last_error())
        limits = ExtendedLimits()
        limits.basic.flags = 0x00002000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if not self.kernel.SetInformationJobObject(self.handle, 9, ctypes.byref(limits), ctypes.sizeof(limits)):
            error = ctypes.WinError(ctypes.get_last_error())
            self.close()
            raise error

    def attach(self, process):
        if not self.kernel.AssignProcessToJobObject(self.handle, int(process._handle)):
            raise ctypes.WinError(ctypes.get_last_error())

    def quiet(self):
        info = self.accounting()
        if not self.kernel.QueryInformationJobObject(self.handle, 1, ctypes.byref(info), ctypes.sizeof(info), None):
            raise ctypes.WinError(ctypes.get_last_error())
        return info.active == 0

    def kill(self):
        if not self.kernel.TerminateJobObject(self.handle, 1):
            raise ctypes.WinError(ctypes.get_last_error())

    def close(self):
        if self.handle:
            self.kernel.CloseHandle(self.handle)
            self.handle = None


def posix_group_alive(group):
    try:
        os.killpg(group, 0)
    except ProcessLookupError:
        return False
    if sys.platform == "linux":
        # A detached orphan can remain a zombie in a container with a PID 1
        # that does not reap. It no longer owns resources or listens on ports.
        for entry in Path("/proc").iterdir():
            if not entry.name.isdecimal():
                continue
            info = linux_process(entry.name)
            if info and info[2] == str(group) and info[0] not in ("Z", "X"):
                return True
        return False
    if sys.platform == "darwin":
        info = subprocess.run(["/bin/ps", "-ax", "-o", "pgid=", "-o", "stat="],
            stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=2, check=True)
        return any(len(fields) == 2 and fields[0] == str(group) and not fields[1].startswith("Z")
                   for fields in (line.split() for line in info.stdout.splitlines()))
    return True


class OwnedProcess:
    def __init__(self, args, stream, env, cwd, service_lock, pid_path, managed):
        self.job = WindowsJob() if os.name == "nt" else None
        self.pid_path = pid_path
        self.process = None
        self.confirmed_quiet = False
        options = {"cwd": cwd, "env": env, "stdout": stream, "stderr": subprocess.STDOUT}
        args = list(map(str, args))
        try:
            if self.job:
                self.process = subprocess.Popen([PYTHON, SCRIPT, "service-owned-child", pid_path, *args],
                    stdin=subprocess.PIPE, creationflags=NO_WINDOW, **options)
                self.job.attach(self.process)
                self.process.stdin.write(b"!")
                self.process.stdin.flush()
                if not managed:
                    self.close_input()
            else:
                # The inherited lock keeps new starts out even if the supervisor
                # is killed before all of its owned processes have exited.
                self.process = subprocess.Popen(args, stdin=subprocess.PIPE if managed else subprocess.DEVNULL,
                    start_new_session=True, pass_fds=(service_lock.fileno(),), **options)
        except Exception:
            if self.process is not None:
                self.process.kill()
                self.process.wait()
            if self.job:
                self.job.close()
            raise

    def export_pid(self):
        if self.job:
            try:
                return int(self.pid_path.read_text(encoding="ascii"))
            except (FileNotFoundError, ValueError):
                pass
        return self.process.pid

    def poll(self):
        if self.job or not HAS_WAITID or self.process.returncode is not None:
            return self.process.poll()
        # Hold the leader's PID through group cleanup, even after it exited.
        # WNOWAIT keeps the child waitable until quiet() reaps it.
        info = os.waitid(os.P_PID, self.process.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT)
        if info is None:
            return None
        return info.si_status if info.si_code == os.CLD_EXITED else -info.si_status

    def close_input(self):
        if self.process.stdin is not None:
            try:
                self.process.stdin.close()
            except BrokenPipeError:
                pass

    def quiet(self):
        if self.confirmed_quiet:
            return True
        if self.poll() is None:
            return False
        quiet = self.job.quiet() if self.job else not posix_group_alive(self.process.pid)
        if quiet:
            self.process.poll()
            self.confirmed_quiet = True
        return quiet

    def kill(self):
        if self.job:
            self.job.kill()
        elif self.process.returncode is None and (HAS_WAITID or self.poll() is None):
            # The unreaped PID cannot be reused while signaling this group.
            # Never signal a persisted PID or a group whose leader was reaped.
            try:
                os.killpg(self.process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass

    def signal_postgres(self):
        # PostgreSQL uses SIGINT for fast shutdown on Unix. The Popen handle
        # refers to this launch's postmaster, even if its PID file changed.
        self.process.send_signal(signal.SIGINT)

    def close(self):
        self.close_input()
        if self.job:
            self.job.close()


class StartupStopped(Exception):
    pass


class StartupTimeout(Exception):
    pass


def health_probe(state, timeout):
    port = state["port"]
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    try:
        connection.request("GET", "/api/v1/health")
        response = connection.getresponse()
        instance_id = response.getheader("x-aap-service-instance")
        health = json.loads(response.read(1024 * 1024))
        if response.status != 200 or not isinstance(health, dict) or health.get("ok") is not True:
            return None
        if instance_id != state["instanceId"]:
            if instance_id is not None or not legacy_api_listening(state, health):
                return None
        connection.request("GET", "/api/v1/workers")
        response = connection.getresponse()
        workers = json.loads(response.read(16 * 1024 * 1024))
        if response.status != 200 or not isinstance(workers, dict) or not isinstance(workers.get("workers"), list):
            return None
        active = {worker.get("workerId") for worker in workers["workers"]
                  if isinstance(worker, dict) and worker.get("status") == "active" and worker.get("alive") is True}
        if not set(state["workerIds"]).issubset(active):
            return None
        return health
    except (OSError, ValueError, http.client.HTTPException):
        return None
    finally:
        connection.close()


def legacy_api_listening(state, health):
    # Historical verified releases did not emit an instance header. Use only
    # this launch's successful Fastify listen record and the verified SHA.
    release = state.get("release")
    offset = state.get("apiLogOffset")
    api_pid = next((child["pid"] for child in state["children"] if child["role"] == "api"), None)
    if not release or release != health.get("release") or offset is None or api_pid is None:
        return False
    message = f"Server listening at http://127.0.0.1:{state['port']}"
    try:
        with (LOCAL / "api.log").open("rb") as stream:
            stream.seek(offset)
            for line in stream.read(1024 * 1024).splitlines():
                if not line.startswith(b"{"):
                    continue
                try:
                    record = json.loads(line)
                except ValueError:
                    continue
                if isinstance(record, dict) and record.get("msg") == message and record.get("pid") == api_pid:
                    return True
    except OSError:
        pass
    return False


class Supervisor:
    def __init__(self, instance_id, lock, log, resources, legacy):
        self.lock = lock
        self.log = log
        self.resources = resources
        self.legacy = legacy
        self.stop_signal = False
        self.children = []
        self.database = None
        self.state_path = instance_path(instance_id, "state.json")
        self.request_path = instance_path(instance_id, "stop.json")
        self.state_path.parent.mkdir(parents=True, exist_ok=True)
        self.state = {"instanceId": instance_id, "pid": os.getpid(),
                      "ownerToken": process_token(os.getpid()), "status": "starting"}
        self.config, self.env, self.pg = service_config(env_settings())
        self.resilience = supervisor_resilience_config(self.env)
        self.role_specs = {}
        self.child_streams = {}
        self.restart_history = {}
        self.restart_totals = {}
        self.pending_restarts = {}
        self.start_deadline = time.monotonic() + self.config["startTimeoutMs"] / 1000
        self.state.update({"port": self.config["port"], "stopTimeoutMs": self.config["stopTimeoutMs"],
                           "startTimeoutMs": self.config["startTimeoutMs"],
                           "autoRestart": self.resilience["autoRestart"],
                           "restarts": {},
                           "workerIds": [f"aap-{instance_id}-{ordinal}" for ordinal in
                                         range(1, self.config["workerCount"] + 1)]})
        self.env["AAP_SERVICE_INSTANCE_ID"] = instance_id

    def refresh_children(self):
        self.state["children"] = [{**metadata, "pid": child.export_pid()} for metadata, child in self.children]
        self.state["restarts"] = dict(self.restart_totals)
        if self.pending_restarts:
            self.state["pendingRestarts"] = sorted(self.pending_restarts.keys())
        else:
            self.state.pop("pendingRestarts", None)

    def update(self, **values):
        self.state.update(values)
        self.refresh_children()
        write_state(self.state_path, self.state)

    def spawn(self, args, role, *, cwd=ROOT, stream=None, managed=False, extra_env=None, spec_key=None):
        metadata = {"role": role}
        if spec_key:
            metadata["specKey"] = spec_key
        worker_id = (extra_env or {}).get("AAP_WORKER_ID")
        if worker_id:
            metadata["workerId"] = worker_id
            metadata["ordinal"] = int(worker_id.rsplit("-", 1)[1])
        pid_path = self.state_path.parent / f"child-{uuid.uuid4().hex}.pid"
        env = self.env | (extra_env or {}) | ({"AAP_MANAGED": "1"} if managed else {})
        child = OwnedProcess(args, stream or self.log, env, cwd, self.lock, pid_path, managed)
        self.resources.callback(child.close)
        if stream is not None and stream is not self.log:
            self.child_streams[id(child)] = stream
        self.children.append((metadata, child))
        self.update()
        return child

    def _close_child_stream(self, child):
        stream = self.child_streams.pop(id(child), None)
        if stream is not None:
            try:
                stream.close()
            except OSError:
                pass

    def stop_requested(self):
        return self.stop_signal or self.request_path.is_file()

    def check_start(self):
        if self.stop_requested():
            raise StartupStopped("Stop requested during startup")
        if time.monotonic() >= self.start_deadline:
            raise StartupTimeout("Service startup timed out; see .local/launcher.log")

    def startup_run(self, args, role, accepted=(0,)):
        self.check_start()
        child = self.spawn(args, role)
        while child.poll() is None:
            self.check_start()
            time.sleep(POLL_SECONDS)
        if not child.quiet():
            raise RuntimeError(f"{role} left residual processes")
        self.children = [(info, item) for info, item in self.children if item is not child]
        child.close()
        child.pid_path.unlink(missing_ok=True)
        self.update()
        if child.poll() not in accepted:
            raise RuntimeError(f"{role} exited with code {child.poll()}; see .local/launcher.log")
        return child.poll()

    def configure_release(self):
        def verify(*args):
            self.startup_run(node_command(self.config, *args), "release verification")

        release = active_release(verify)
        # A standalone bundle only overrides a backend that declares a UI entry.
        uig_release = active_uig_release(verify) if release and release["ui"] else None
        self.env.pop("AAP_UI_DIR", None)
        if release:
            self.env.update({"AAP_RELEASE_SHA": release["sha"], "AAP_RELEASE_ROOT": str(release["folder"])})
            self.state["release"] = release["sha"]
            print(f"Starting release {release['sha']}", file=self.log, flush=True)
        if not release and not MAIN.is_file():
            raise RuntimeError("Run build before starting the workbench")
        if uig_release:
            print(f"Using standalone UIG release {uig_release['bundleSha256']}", file=self.log, flush=True)
        return release, uig_release

    def configure_database(self):
        config = self.config
        try:
            address = urlsplit(self.env["AAP_DATABASE_URL"])
            port = address.port
        except ValueError:
            raise RuntimeError("AAP_DATABASE_URL is invalid") from None
        if address.scheme not in ("postgres", "postgresql"):
            raise RuntimeError("AAP_DATABASE_URL must be a PostgreSQL connection URL")
        mode = config["postgresMode"]
        portable = mode == "portable" or (mode == "auto" and config["portablePostgresAvailable"])
        applied = False
        if portable:
            if not config["portablePostgresAvailable"]:
                raise RuntimeError("Portable PostgreSQL requires initialized pgDataDir and tools in pgBinDir")
            if address.hostname != "127.0.0.1" or not port:
                raise RuntimeError("Portable PostgreSQL requires an explicit 127.0.0.1 port in AAP_DATABASE_URL")
            data = config["pgDataDir"]
            status = self.startup_run([self.pg["pg_ctl"], "status", "-D", data],
                                      "portable PostgreSQL status", accepted=(0, 3))
            if status == 0:
                self.verify_portable_postmaster(data, port)
            else:
                with socket.socket() as probe:
                    probe.settimeout(.25)
                    if probe.connect_ex(("127.0.0.1", port)) == 0:
                        raise RuntimeError("Portable PostgreSQL port is already in use")
                pg_log_path = LOCAL / "postgres.log"
                rotate_log_if_needed(pg_log_path, self.resilience["logMaxBytes"], self.resilience["logBackups"])
                stream = pg_log_path.open("ab")
                tcp_only = ["-c", "unix_socket_directories="] if os.name != "nt" else []
                pg_args = [self.pg["postgres"], "-D", data, "-h", "127.0.0.1", "-p", str(port),
                           *config["postgresArgs"], *tcp_only]
                self.role_specs["postgres"] = {
                    "role": "postgres",
                    "args": pg_args,
                    "log": "postgres.log",
                    "cwd": ROOT,
                    "managed": False,
                    "extra_env": {},
                    "pgData": data,
                    "pgPort": port,
                }
                self.database = self.spawn(pg_args, "postgres", stream=stream, spec_key="postgres")
                applied = True
            while True:
                if self.database is not None and self.database.poll() is not None:
                    raise RuntimeError("Portable PostgreSQL exited during startup; see .local/postgres.log")
                result = self.startup_run([self.pg["pg_isready"], "-q", "-h", "127.0.0.1", "-p", str(port)],
                                          "portable PostgreSQL readiness", accepted=(0, 1, 2))
                if result == 0:
                    self.verify_portable_postmaster(data, port)
                    break
                time.sleep(POLL_SECONDS)
        print(json.dumps({**config["postgresParameters"], "applied": applied}, ensure_ascii=False),
              file=self.log, flush=True)
        if not applied:
            reason = ("portable database already running with its own startup parameters" if portable
                      else "no portable PostgreSQL configured")
            print(f"postgres.parameters deferred: {reason}", file=self.log, flush=True)
        if config["poolBudgetExceeded"]:
            print("pool.budget_warning plannedPools="
                  f"{config['plannedPools']} maxConnections={config['maxConnections']}", file=self.log, flush=True)

    def verify_portable_postmaster(self, data, port):
        pid = portable_postmaster(data, port)
        if self.database is None:
            if process_token(pid) is None:
                raise RuntimeError("Portable PostgreSQL reported a stale postmaster")
        elif pid != self.database.export_pid():
            raise RuntimeError("Portable PostgreSQL listener is not this launch's postmaster")
        return pid

    def start_roles(self):
        self.check_start()
        with socket.socket() as probe:
            probe.settimeout(.25)
            if probe.connect_ex(("127.0.0.1", self.config["port"])) == 0:
                raise RuntimeError("AAP_PORT is already in use")
        release, uig_release = self.configure_release()
        self.configure_database()
        main = release["main"] if release else MAIN
        self.startup_run(node_command(self.config, main, "migrate"), "Database migration")
        for item in self.config["roles"]:
            self.check_start()
            role = item["role"]
            env = {}
            cwd = ROOT
            path = LOCAL / item["log"]
            rotate_log_if_needed(path, self.resilience["logMaxBytes"], self.resilience["logBackups"])
            stream = path.open("ab")
            spec_key = role
            if role == "worker":
                env["AAP_WORKER_ID"] = self.state["workerIds"][item["ordinal"] - 1]
                spec_key = f"worker-{item['ordinal']}"
            if role == "api":
                self.state["apiLogOffset"] = stream.tell()
                ui_release = uig_release or release
                if ui_release and ui_release.get("ui"):
                    env["AAP_UI_DIR"] = str(ui_release["ui"].parent)
                if release:
                    cwd = release["folder"]
            cmd = node_command(self.config, main, role)
            self.role_specs[spec_key] = {
                "role": role,
                "args": cmd,
                "log": item["log"],
                "cwd": cwd,
                "managed": True,
                "extra_env": dict(env),
            }
            self.spawn(cmd, role, stream=stream, cwd=cwd, managed=True, extra_env=env, spec_key=spec_key)

    def children_running(self):
        for info, child in self.children:
            if child.poll() is not None:
                raise RuntimeError(f"{info['role']} exited with code {child.poll()}; "
                                   f"{describe_process_exit(self.config['workerCount'])}")

    def _restart_role(self, spec_key):
        spec = self.role_specs[spec_key]
        path = LOCAL / spec["log"]
        rotate_log_if_needed(path, self.resilience["logMaxBytes"], self.resilience["logBackups"])
        stream = path.open("ab")
        if spec["role"] == "api":
            self.state["apiLogOffset"] = stream.tell()
        if spec["role"] == "postgres":
            # Ensure no stale postmaster is occupying the port before relaunching portable PG.
            with socket.socket() as probe:
                probe.settimeout(.25)
                if probe.connect_ex(("127.0.0.1", spec["pgPort"])) == 0:
                    stream.close()
                    raise RuntimeError("Portable PostgreSQL port is already in use during auto-restart")
            child = self.spawn(spec["args"], "postgres", stream=stream, spec_key=spec_key)
            self.database = child
        else:
            child = self.spawn(spec["args"], spec["role"], stream=stream, cwd=spec["cwd"],
                               managed=spec["managed"], extra_env=spec["extra_env"], spec_key=spec_key)
        count = self.restart_totals.get(spec_key, 0)
        print(f"supervisor.restarted role={spec_key} pid={child.export_pid()} totalRestarts={count}",
              file=self.log, flush=True)
        emit_supervisor_alert(
            self.resilience["alertWebhookUrls"],
            self.resilience["alertWebhookSecret"],
            "service.recovered",
            "info",
            f"AAP 子进程 {spec_key} 已自动重启恢复",
            f"角色 {spec_key} 已重新拉起（新 PID={child.export_pid()}，累计重启 {count} 次）。",
            {"role": spec["role"], "specKey": spec_key, "pid": child.export_pid(), "totalRestarts": count},
            log=self.log,
        )

    def supervise_running(self):
        """Run-phase monitor: isolate and auto-restart crashed roles with exponential backoff."""
        if not self.resilience["autoRestart"]:
            self.children_running()
            return

        now = time.monotonic()
        exited = [(info, child) for info, child in self.children if child.poll() is not None]
        for info, child in exited:
            code = child.poll()
            spec_key = info.get("specKey") or info["role"]
            # Clean up residual processes and file handles for the exited child only.
            if not child.quiet():
                try:
                    child.kill()
                except OSError:
                    pass
            child.close()
            child.pid_path.unlink(missing_ok=True)
            self._close_child_stream(child)
            self.children = [(m, c) for m, c in self.children if c is not child]
            if child is self.database:
                self.database = None

            if spec_key not in self.role_specs:
                self.update()
                raise RuntimeError(f"{info['role']} exited with code {code}; "
                                   f"{describe_process_exit(self.config['workerCount'])}")

            window = self.resilience["restartWindowS"]
            max_restarts = self.resilience["maxRestarts"]
            history = [ts for ts in self.restart_history.get(spec_key, []) if now - ts <= window]
            history.append(now)
            self.restart_history[spec_key] = history
            self.restart_totals[spec_key] = self.restart_totals.get(spec_key, 0) + 1

            if len(history) > max_restarts:
                reason = (f"{spec_key} crash-looped ({len(history)} exits within {int(window)}s, "
                          f"last exit code {code}); circuit breaker tripped")
                print(f"supervisor.crash_loop {reason}", file=self.log, flush=True)
                self.state["crashLoop"] = {"specKey": spec_key, "count": len(history),
                                           "windowSeconds": window, "lastExitCode": code}
                self.update()
                emit_supervisor_alert(
                    self.resilience["alertWebhookUrls"],
                    self.resilience["alertWebhookSecret"],
                    "service.degraded",
                    "critical",
                    f"AAP 子进程 {spec_key} 触发崩溃循环熔断",
                    reason,
                    {"role": info["role"], "specKey": spec_key, "exitCode": code,
                     "recentRestarts": len(history), "maxRestarts": max_restarts},
                    log=self.log,
                )
                raise RuntimeError(reason)

            schedule = self.resilience["backoffS"]
            delay_s = schedule[min(len(history) - 1, len(schedule) - 1)]
            self.pending_restarts[spec_key] = {
                "dueAt": now + delay_s,
                "exitCode": code,
                "attempt": len(history),
            }
            print(f"supervisor.role_exited role={spec_key} exitCode={code} "
                  f"restartingIn={delay_s:.2f}s recent={len(history)}/{max_restarts}",
                  file=self.log, flush=True)
            self.update()
            emit_supervisor_alert(
                self.resilience["alertWebhookUrls"],
                self.resilience["alertWebhookSecret"],
                "service.degraded",
                "warning",
                f"AAP 子进程 {spec_key} 异常退出，正在自动恢复",
                f"角色 {spec_key} 退出码 {code}，将在 {delay_s:.1f}s 后隔离重启（窗口内第 {len(history)}/{max_restarts} 次）。",
                {"role": info["role"], "specKey": spec_key, "exitCode": code,
                 "delaySeconds": delay_s, "recentRestarts": len(history), "maxRestarts": max_restarts},
                log=self.log,
            )

        due_keys = [key for key, item in self.pending_restarts.items() if now >= item["dueAt"]]
        for spec_key in due_keys:
            self.pending_restarts.pop(spec_key, None)
            if self.stop_requested():
                break
            self._restart_role(spec_key)
            self.update()

    def start(self):
        self.start_roles()
        while True:
            if self.legacy and time.monotonic() >= self.start_deadline and not self.stop_requested():
                print("Workbench services started without a readiness receipt", file=self.log, flush=True)
                break
            self.check_start()
            self.children_running()
            self.refresh_children()
            health = health_probe(self.state, max(.01, min(.35, self.start_deadline - time.monotonic())))
            if health is not None:
                self.check_start()
                self.update(status="ready", health=health)
                print("Workbench services ready", file=self.log, flush=True)
                break
            time.sleep(POLL_SECONDS)
        while not self.stop_requested():
            self.supervise_running()
            time.sleep(POLL_SECONDS)

    def stop(self, *, graceful):
        self.pending_restarts.clear()
        request = read_state(self.request_path) or {}
        stop_seconds = self.config["stopTimeoutMs"] / 1000
        deadline = time.monotonic() + (stop_seconds if graceful else min(stop_seconds, 8))
        self.update(status="stopping", requested=bool(request) or self.stop_signal)
        core = [child for _, child in self.children if child is not self.database]
        for child in core:
            child.close_input()
        # Workbench roles drain in parallel. Startup helpers do not consume stdin.
        helpers = [child for info, child in self.children
                   if info["role"] not in ("api", "worker", "rsi", "postgres")]
        forced = False
        for child in helpers:
            if not child.quiet():
                child.kill()
        end = deadline if graceful else min(deadline, time.monotonic() + 2)
        while any(not child.quiet() for child in core) and time.monotonic() < end:
            time.sleep(POLL_SECONDS)
        for child in core:
            if not child.quiet():
                forced = True
                child.kill()
            elif child not in helpers and child.poll() != 0:
                forced = True
        if self.database is not None and self.database.poll() is None:
            try:
                if os.name == "nt":
                    # The Windows pg_ctl fast-stop path reads postmaster.pid.
                    # Confirm this data directory still belongs to our job.
                    data = self.config["pgDataDir"]
                    pg_port = urlsplit(self.env["AAP_DATABASE_URL"]).port
                    self.verify_portable_postmaster(data, pg_port)
                    if self.database.poll() is not None:
                        raise RuntimeError("Portable PostgreSQL PID changed during cleanup")
                    remain = max(1, int(deadline - time.monotonic()))
                    pg_ctl = run([self.pg["pg_ctl"], "stop", "-D", data, "-m", "fast", "-w", "-t", str(remain)],
                                 self.log, timeout=remain + 1)
                    forced |= pg_ctl.returncode != 0
                else:
                    self.database.signal_postgres()
                    while not self.database.quiet() and time.monotonic() < deadline:
                        time.sleep(POLL_SECONDS)
                if self.database.poll() not in (None, 0):
                    forced = True
            except (OSError, RuntimeError, ValueError, subprocess.TimeoutExpired):
                traceback.print_exc(file=self.log)
                forced = True
        remaining = [child for _, child in self.children]
        # pg_ctl waits for the postmaster to shut down. Allow a brief interval
        # for the platform's process handle to report exit as well.
        end = min(max(deadline, time.monotonic() + .3), time.monotonic() + 2)
        while any(not child.quiet() for child in remaining) and time.monotonic() < end:
            time.sleep(POLL_SECONDS)
        for child in remaining:
            if not child.quiet():
                forced = True
                child.kill()
        end = time.monotonic() + 2
        while any(not child.quiet() for child in remaining) and time.monotonic() < end:
            time.sleep(POLL_SECONDS)
        for child in remaining:
            self._close_child_stream(child)
        for stream in list(self.child_streams.values()):
            try:
                stream.close()
            except OSError:
                pass
        self.child_streams.clear()
        if any(not child.quiet() for child in remaining):
            return "residual", "A service process tree is still present; see .local/launcher.log"
        if forced:
            return "forced", "Service required forced or incomplete shutdown; see .local/launcher.log"
        return "stopped", "Service stopped"


def serve(log, instance_id, legacy=False, admission=None):
    lock = acquire_lock(SERVICE_LOCK)
    if lock is None:
        print("Workbench is already running", file=log, flush=True)
        return 0
    with lock, ExitStack() as resources:
        try:
            if unconfirmed_cleanup(current_state()):
                raise RuntimeError("Previous service cleanup was not confirmed; see .local/launcher.log")
            supervisor = Supervisor(instance_id, lock, log, resources, legacy)
        except Exception as error:
            traceback.print_exc(file=log)
            path = instance_path(instance_id, "state.json")
            path.parent.mkdir(parents=True, exist_ok=True)
            write_state(path, {"instanceId": instance_id, "pid": os.getpid(), "status": "failed",
                               "message": str(error)})
            return 1

        def request_stop(_number, _frame):
            supervisor.stop_signal = True

        signal.signal(signal.SIGINT, request_stop)
        signal.signal(signal.SIGTERM, request_stop)
        supervisor.update()
        write_state(CURRENT, {"instanceId": instance_id, "pid": os.getpid()})
        if admission is not None:
            admission.close()
        failure = None
        try:
            supervisor.start()
        except StartupStopped:
            pass
        except StartupTimeout as error:
            failure = ("timeout", str(error))
        except Exception as error:
            failure = ("failed", str(error))
            traceback.print_exc(file=log)
        try:
            outcome, message = supervisor.stop(graceful=failure is None)
        except Exception:
            traceback.print_exc(file=log)
            outcome, message = "residual", "Service cleanup failed; see .local/launcher.log"
            for _, child in supervisor.children:
                try:
                    child.kill()
                except OSError:
                    traceback.print_exc(file=log)
        if failure is not None and outcome != "residual":
            outcome, message = failure
        supervisor.update(status=outcome, message=message)
        print(message, file=log, flush=True)
        return 0 if outcome == "stopped" else 1


def service_arguments(args):
    no_wait = False
    wait_ms = None
    i = 0
    while i < len(args):
        arg = args[i]
        if arg == "--no-wait" and not no_wait:
            no_wait = True
        elif arg == "--wait-ms" and wait_ms is None and i + 1 < len(args):
            i += 1
            wait_ms = parse_integer("--wait-ms", args[i], 1, MAX_TIMEOUT_MS)
        else:
            raise RuntimeError(f"Invalid service argument: {arg}")
        i += 1
    return no_wait, wait_ms


TERMINAL = {"stopped", "failed", "timeout", "forced", "residual"}


def receipt(ok, status, state=None, **fields):
    result = {"ok": ok, "status": status, **fields}
    if state:
        for key in ("pid", "instanceId", "message"):
            if key in state:
                result.setdefault(key, state[key])
    return result


def controller_lock(deadline):
    while True:
        lock = acquire_lock(CONTROL_LOCK)
        if lock is not None:
            return lock
        if time.monotonic() >= deadline:
            return None
        time.sleep(POLL_SECONDS)


def detach_supervisor(instance_id, log):
    args = [PYTHON, SCRIPT, "service-supervise", instance_id]
    options = {"creationflags": NO_WINDOW} if os.name == "nt" else {"start_new_session": True}
    return subprocess.Popen(list(map(str, args)), cwd=ROOT, env=ENV, stdin=subprocess.DEVNULL,
                            stdout=log, stderr=subprocess.STDOUT, **options)


def launch_accepted(candidate, instance_id, deadline):
    path = instance_path(instance_id, "state.json")
    while True:
        state = read_state(path)
        if state is not None:
            if state["status"] in TERMINAL:
                return state
            current = current_state()
            if current is not None and current["instanceId"] == instance_id:
                return state
        if candidate.poll() is not None:
            # A legacy direct launcher can win the service lock concurrently.
            current = current_state() if lock_held() else None
            if current and state_owner(current):
                return current
            return state or {"status": "failed", "pid": candidate.pid, "instanceId": instance_id,
                             "message": "Service supervisor exited before accepting launch; see .local/launcher.log"}
        if time.monotonic() >= deadline:
            return {"status": "timeout", "pid": candidate.pid, "instanceId": instance_id,
                    "message": "Service launch acceptance timed out; see .local/launcher.log"}
        time.sleep(POLL_SECONDS)


def start_service(no_wait, wait_ms, log):
    now = time.monotonic()
    guard = controller_lock(now + (wait_ms or START_TIMEOUT_MS) / 1000)
    if guard is None:
        return receipt(False, "timeout", message="Timed out waiting for another service operation")
    with guard:
        state = current_state()
        if lock_held():
            if state is None or not state_owner(state):
                return receipt(False, "residual", state,
                               message="Service lock is held without a verified supervisor; see .local/launcher.log")
            if state["status"] == "stopping" or instance_path(state["instanceId"], "stop.json").exists():
                return receipt(False, "stopping", state, message="Service shutdown is in progress")
            deadline = now + (wait_ms or state.get("startTimeoutMs", START_TIMEOUT_MS)) / 1000
        else:
            if unconfirmed_cleanup(state):
                return receipt(False, "residual", state,
                               message="Previous service cleanup was not confirmed; see .local/launcher.log")
            config, _, _ = service_config(env_settings())
            deadline = now + (wait_ms or config["startTimeoutMs"]) / 1000
            instance_id = uuid.uuid4().hex
            instance_path(instance_id, "state.json").parent.mkdir(exist_ok=False)
            candidate = detach_supervisor(instance_id, log)
            state = launch_accepted(candidate, instance_id, deadline)
            if state["status"] == "timeout" and candidate.poll() is None:
                write_state(instance_path(instance_id, "stop.json"), {"instanceId": instance_id})
            if state["status"] in TERMINAL:
                return receipt(False, state["status"], state, ready=False)
    if no_wait:
        if state["status"] not in ("starting", "ready"):
            return receipt(False, state["status"], state, ready=False)
        return receipt(True, state["status"], state, started=True, ready=state["status"] == "ready",
                       requested=True, detached=True)
    path = instance_path(state["instanceId"], "state.json")
    while True:
        state = read_state(path) or state
        if state["status"] in TERMINAL or state["status"] == "stopping":
            return receipt(False, state["status"], state, ready=False)
        if not state_owner(state):
            return receipt(False, "failed", state, ready=False, message="Service supervisor exited before readiness")
        if state["status"] == "ready":
            health = health_probe(state, max(.01, min(.35, deadline - time.monotonic())))
            if health is not None:
                return receipt(True, "ready", state, started=True, ready=True, requested=True, detached=True,
                               health=health)
        if time.monotonic() >= deadline:
            return receipt(False, "timeout", state, ready=False,
                           message="Timed out waiting for API and Worker readiness; see .local/launcher.log")
        time.sleep(POLL_SECONDS)


def stop_service(no_wait, wait_ms, *, legacy=False):
    now = time.monotonic()
    guard = controller_lock(now + (wait_ms or START_TIMEOUT_MS) / 1000)
    if guard is None:
        return receipt(False, "timeout", message="Timed out waiting for another service operation")
    with guard:
        state = current_state()
        if not lock_held():
            if unconfirmed_cleanup(state):
                return receipt(False, "residual", state,
                               message="Service supervisor exited without confirming cleanup; see .local/launcher.log")
            return receipt(True, "already_stopped", stopped=True, requested=False)
        if state is None or not state_owner(state):
            if legacy:
                LEGACY_STOP.touch()
                return receipt(True, "stopping", requested=True, stopped=False)
            return receipt(False, "residual", state,
                           message="Service lock is held without a verified supervisor; see .local/launcher.log")
        instance_id = state["instanceId"]
        request = instance_path(instance_id, "stop.json")
        if state["status"] not in TERMINAL and not request.exists():
            write_state(request, {"instanceId": instance_id})
        if legacy:
            return receipt(True, "stopping", state, requested=True, stopped=False)
    deadline = now + (wait_ms or state["stopTimeoutMs"] + 3000) / 1000
    path = instance_path(instance_id, "state.json")
    while True:
        state = read_state(path) or state
        if state["status"] in TERMINAL:
            if not lock_held() or (current_state() or {}).get("instanceId") != instance_id:
                return receipt(state["status"] == "stopped", state["status"], state,
                               stopped=state["status"] == "stopped", requested=state.get("requested", True))
        elif no_wait and state["status"] == "stopping" and state.get("requested"):
            return receipt(True, "stopping", state, stopped=False, requested=True)
        elif not state_owner(state):
            return receipt(False, "residual", state, stopped=False, requested=True,
                           message="Service supervisor exited without confirming cleanup; see .local/launcher.log")
        if time.monotonic() >= deadline:
            return receipt(False, "timeout", state, stopped=False, requested=True,
                           message="Timed out waiting for service shutdown; see .local/launcher.log")
        time.sleep(POLL_SECONDS)


def run_tool(mode, args, log):
    config = {"nodePath": resolve_node(read_service_options())}
    if mode == "build":
        run(tool_node(config, ROOT / "node_modules/typescript/lib/tsc.js", "--build", "tsconfig.build.json"),
            log, check=True)
    elif mode in ("test", "test:browser-mcp"):
        argv = shlex.split(json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["scripts"][mode])
        if argv[:2] != ["node", "--test"]:
            raise RuntimeError("package.json test must use the Node test runner")
        test_env = {**ENV, "AAP_RSI_PYTHONW": sys.executable} if mode == "test:browser-mcp" else ENV
        run(tool_node(config, *argv[1:]), log, env=test_env, check=True)
    elif mode == "release":
        run(tool_node(config, ROOT / "scripts/aap-release.mjs", *args), log, check=True)
    elif mode in ("backup", "restore"):
        run(tool_node(config, ROOT / "scripts/aap-backup.mjs", mode, *args), log, check=True)
    elif mode in ("docs-check", "harness-check"):
        run(node_command(config, ROOT / f"scripts/check-{mode.removesuffix('-check')}.mjs"), log, check=True)
    else:
        raise ValueError(f"Unexpected command: {mode}")


def main():
    mode, *args = sys.argv[1:] or ["start"]
    control = mode in ("service-start", "service-stop")
    try:
        ensure_local()
        rotate_log_if_needed(LOCAL / "launcher.log")
        with (LOCAL / "launcher.log").open("a", encoding="utf-8") as log:
            if control or mode in ("start", "stop", "service-supervise", "service-foreground"):
                SERVICE.mkdir(exist_ok=True)
            try:
                if control:
                    no_wait, wait_ms = service_arguments(args)
                    outcome = start_service(no_wait, wait_ms, log) if mode == "service-start" \
                        else stop_service(no_wait, wait_ms)
                    emit(json.dumps(outcome, ensure_ascii=False))
                    return 0 if outcome["ok"] else 1
                if mode == "start":
                    admission = controller_lock(time.monotonic() + START_TIMEOUT_MS / 1000)
                    if admission is None:
                        return 1
                    with admission:
                        return serve(log, uuid.uuid4().hex, legacy=True, admission=admission)
                if mode == "service-foreground":
                    admission = controller_lock(time.monotonic() + START_TIMEOUT_MS / 1000)
                    if admission is None:
                        return 1
                    with admission:
                        return serve(log, uuid.uuid4().hex, legacy=False, admission=admission)
                if mode == "service-supervise":
                    if len(args) != 1 or not INSTANCE_ID.fullmatch(args[0]):
                        raise ValueError("Invalid service supervisor invocation")
                    return serve(log, args[0])
                if mode == "stop":
                    return 0 if stop_service(True, None, legacy=True)["ok"] else 1
                if mode == "check-config":
                    try:
                        config, _, _ = service_config(env_settings())
                    except Exception as error:
                        emit(str(error), "stderr")
                        return 2
                    emit(json.dumps(config, ensure_ascii=False, indent=2))
                    return 0
                run_tool(mode, args, log)
                return 0
            except Exception:
                traceback.print_exc(file=log)
                raise
    except Exception as error:
        if control:
            emit(json.dumps(receipt(False, "failed", message=str(error)), ensure_ascii=False))
        return 1


if __name__ == "__main__":
    sys.exit(main())
