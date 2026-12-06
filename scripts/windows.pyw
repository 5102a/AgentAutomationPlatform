"""Windows hidden argv launcher and Win32 Job Object process-tree runner.

零常驻服务、零数据库守护。只负责：
1. `exec-argv`  ：无控制台窗口同步执行绝对路径可执行文件（无 shell 解析）；
2. `media-argv` ：带取消标记与超时的媒体子进程执行器；
3. `tree-argv`  ：将子进程挂入 Win32 Job Object（KILL_ON_JOB_CLOSE），超时或取消时零残留强杀整棵父子孙树；
4. 仓库开发辅助隐藏命令：`build`、`check`、`test`、`test:mcp-unit`、`test:browser-mcp`、`test:computer-mcp`、`docs-check`、`harness-check`。
"""
import ctypes
import json
import os
import shlex
import shutil
import subprocess
import sys
import time
import traceback
from pathlib import Path

if os.name == "nt":
    import msvcrt

NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)

# Internal argv executor. Runs before any log handling and never parses a shell
# string: timeout, cwd, absolute executable and argv arrive as separate args.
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

# Cancellable media variant: restricted argv contract plus a cancel marker file.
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
        if os.path.exists(marker):
            sys.stderr.write("media-argv cancelled before start\n")
            sys.exit(124)
        started = time.monotonic()
        cancelled = timed_out = False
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

# Process-tree variant: child starts suspended inside a Win32 Job Object with
# KILL_ON_JOB_CLOSE so cancel or timeout terminates the whole descendant tree.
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
            stdin_device = open(os.devnull, "r+b")
            os.set_inheritable(stdin_device.fileno(), True)
            startup = _StartupInfo()
            startup.cb = ctypes.sizeof(_StartupInfo)
            startup.dwFlags = STARTF_USESTDHANDLES
            startup.hStdInput = msvcrt.get_osfhandle(stdin_device.fileno())
            stdout = kernel32.GetStdHandle(ctypes.c_uint32(-11).value)
            stderr = kernel32.GetStdHandle(ctypes.c_uint32(-12).value)
            out_copy, err_copy = inheritable(stdout), inheritable(stderr)
            inherited.extend(handle for handle in (out_copy, err_copy) if handle)
            startup.hStdOutput = out_copy or startup.hStdInput
            startup.hStdError = err_copy or startup.hStdInput
            command = ctypes.create_unicode_buffer(
                subprocess.list2cmdline([executable, *sys.argv[6:]]))
            info = _ProcessInformation()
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

ROOT = Path(__file__).resolve().parents[1]
LOCAL = ROOT / ".local"


def resolve_node():
    configured = os.environ.get("AAP_NODE_EXE", "").strip()
    if configured and Path(configured).is_file():
        return configured
    exe_name = "node.exe" if os.name == "nt" else "node"
    if LOCAL.is_dir():
        for candidate in sorted(LOCAL.glob(f"node-v26*/{exe_name}"), reverse=True):
            if candidate.is_file():
                return str(candidate)
    found = shutil.which("node")
    if found:
        return found
    raise RuntimeError("Node executable not found")


def run_repo_tool(mode, log):
    node = resolve_node()
    env = dict(os.environ)
    env["PATH"] = str(Path(node).parent) + os.pathsep + env.get("PATH", "")
    if os.name == "nt" and sys.executable.lower().endswith("pythonw.exe"):
        env.setdefault("AAP_PYTHONW", sys.executable)

    if mode == "build":
        cmd = [node, str(ROOT / "node_modules/typescript/lib/tsc.js"), "--build", "tsconfig.build.json"]
    elif mode == "check":
        cmd = [node, str(ROOT / "node_modules/typescript/lib/tsc.js"), "-p", "tsconfig.json"]
    elif mode in ("docs-check", "harness-check"):
        cmd = [node, str(ROOT / f"scripts/check-{mode.removesuffix('-check')}.mjs")]
    elif mode == "test:mcp-unit":
        scripts = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["scripts"]
        parts = [part.strip() for part in scripts[mode].split("&&")]
        for part in parts:
            argv = shlex.split(part)
            if not argv or argv[0] != "node":
                raise RuntimeError(f"package.json {mode} must invoke node commands")
            step = subprocess.run([node, *argv[1:]], cwd=ROOT, env=env, stdin=subprocess.DEVNULL,
                                  stdout=log, stderr=subprocess.STDOUT,
                                  creationflags=NO_WINDOW)
            if step.returncode != 0:
                return step.returncode
        return 0
    elif mode in ("test", "test:browser-mcp", "test:computer-mcp"):
        scripts = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["scripts"]
        argv = shlex.split(scripts[mode])
        if argv[:2] != ["node", "--test"]:
            raise RuntimeError(f"package.json {mode} must use the Node test runner")
        cmd = [node, *argv[1:]]
    else:
        raise ValueError(f"Unexpected command: {mode}")

    completed = subprocess.run(cmd, cwd=ROOT, env=env, stdin=subprocess.DEVNULL,
                               stdout=log, stderr=subprocess.STDOUT,
                               creationflags=NO_WINDOW)
    return completed.returncode


def main():
    if len(sys.argv) < 2:
        sys.stderr.write("Usage: pythonw.exe scripts/windows.pyw <exec-argv|media-argv|tree-argv|build|check|test|test:mcp-unit|test:browser-mcp|test:computer-mcp|docs-check|harness-check>\n")
        return 2
    mode = sys.argv[1]
    LOCAL.mkdir(parents=True, exist_ok=True)
    with (LOCAL / "launcher.log").open("a", encoding="utf-8") as log:
        try:
            return run_repo_tool(mode, log)
        except Exception:
            traceback.print_exc(file=log)
            return 1


if __name__ == "__main__":
    sys.exit(main())
