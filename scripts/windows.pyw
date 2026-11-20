"""Project-local Windows launcher. Double-click to start."""
import msvcrt
import os
import shutil
import subprocess
import sys
import time
import traceback
from pathlib import Path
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

ROOT = Path(__file__).resolve().parents[1]
LOCAL = ROOT / ".local"
LOCAL.mkdir(exist_ok=True)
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

def run(args, log, **kwargs):
    return subprocess.run(args, cwd=ROOT, env=ENV, stdin=subprocess.DEVNULL,
                          stdout=log, stderr=subprocess.STDOUT,
                          creationflags=subprocess.CREATE_NO_WINDOW, **kwargs)

def start(args, log, *, managed=False):
    return subprocess.Popen(args, cwd=ROOT, env=ENV | ({"AAP_MANAGED": "1"} if managed else {}),
                            stdin=subprocess.PIPE if managed else subprocess.DEVNULL,
                            stdout=log, stderr=subprocess.STDOUT,
                            creationflags=subprocess.CREATE_NO_WINDOW)

def node(*args):
    if not NODE:
        raise RuntimeError("Node.js 26 LTS is required")
    return [NODE, "--env-file=.env", *map(str, args)]

def serve(log):
    if not MAIN.is_file():
        raise RuntimeError("Run build before starting the workbench")
    with (LOCAL / "launcher.lock").open("a+b") as lock:
        lock.seek(0)
        try:
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError:
            print("Workbench is already running", file=log, flush=True)
            return
        STOP.unlink(missing_ok=True)
        core = []
        database = None
        logs = []
        try:
            if (PGDATA / "PG_VERSION").is_file() and (PG / "postgres.exe").is_file():
                settings = dict(line.split("=", 1) for line in (ROOT / ".env").read_text(encoding="utf-8").splitlines()
                                if line and not line.startswith("#") and "=" in line)
                address = urlsplit(settings["AAP_DATABASE_URL"].strip().strip('"'))
                if address.hostname != "127.0.0.1" or not address.port:
                    raise RuntimeError("The portable PostgreSQL instance requires an explicit loopback port")
                running = run([PG / "pg_ctl.exe", "status", "-D", PGDATA], log).returncode == 0
                if not running:
                    logs.append((LOCAL / "postgres.log").open("ab"))
                    database = start([PG / "postgres.exe", "-D", PGDATA, "-h", "127.0.0.1",
                                      "-p", str(address.port), "-c", "shared_buffers=32MB",
                                      "-c", "max_connections=24"], logs[-1])
                for _ in range(50):
                    if run([PG / "pg_isready.exe", "-q", "-h", "127.0.0.1", "-p", str(address.port)], log).returncode == 0:
                        break
                    if database and database.poll() is not None:
                        raise RuntimeError("Portable PostgreSQL exited during startup")
                    time.sleep(0.2)
                else:
                    raise RuntimeError("PostgreSQL did not become ready")
            run(node(MAIN, "migrate"), log, check=True, timeout=30)
            settings = (ROOT / ".env").read_text(encoding="utf-8").splitlines()
            roles = ("api", "worker", "rsi") if "AAP_RSI_ENABLED=1" in settings else ("api", "worker")
            for role in roles:
                logs.append((LOCAL / f"{role}.log").open("ab"))
                core.append(start(node(MAIN, role), logs[-1], managed=True))
            print("Workbench services started", file=log, flush=True)
            while not STOP.exists():
                if any(child.poll() is not None for child in core):
                    raise RuntimeError("Workbench process exited. See api.log and worker.log.")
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
            run(node("--test", "--test-isolation=none", "tests/core.test.ts", "tests/postgres.test.ts",
                     "tests/delivery.test.ts", "tests/rsi.test.ts", "tests/executor.test.ts", "tests/herdr-batch.test.ts",
                     "tests/roadmap.test.ts", "tests/ledger.test.ts", "tests/ledger-executor.test.ts"), log, check=True)
        elif mode == "browser-test":
            run(node("tests/browser.e2e.ts"), log, check=True)
        else:
            raise ValueError(f"Unexpected command: {mode}")
    except Exception:
        traceback.print_exc(file=log)
        sys.exit(1)
