"""Project-local Windows launcher. Double-click to start."""
import json
import msvcrt
import os
import re
import shlex
import shutil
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
RELEASES = LOCAL / "releases"
ACTIVE = RELEASES / "active.json"
SHA40 = re.compile(r"^[a-f0-9]{40}$")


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
            or manifest.get("version") != 1 or manifest.get("sha") != sha:
        raise RuntimeError("Active release manifest does not match its SHA")
    entry = manifest.get("entry")
    if not isinstance(entry, dict):
        raise RuntimeError("Active release manifest has no entry points")
    main = release_file(folder, entry.get("main"))
    ui = release_file(folder, entry.get("ui"))
    return {"sha": sha, "folder": folder, "manifest": manifest, "main": main, "ui": ui}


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
        if release:
            main = release["main"]
            ENV["AAP_RELEASE_SHA"] = release["sha"]
            ENV["AAP_RELEASE_ROOT"] = str(release["folder"])
            print(f"Starting release {release['sha']}", file=log, flush=True)
        else:
            main = MAIN
            if not main.is_file():
                raise RuntimeError("Run build before starting the workbench")
        core = []
        database = None
        logs = []
        try:
            settings = env_settings()
            if (PGDATA / "PG_VERSION").is_file() and (PG / "postgres.exe").is_file():
                address = urlsplit(settings["AAP_DATABASE_URL"])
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
            run(node(main, "migrate"), log, check=True, timeout=30)
            roles = ("api", "worker", "rsi") if settings.get("AAP_RSI_ENABLED") == "1" else ("api", "worker")
            for role in roles:
                logs.append((LOCAL / f"{role}.log").open("ab"))
                if role == "api" and release:
                    # The release API must resolve its own dist/uig, while worker
                    # and RSI keep the repository cwd for media scripts and Git.
                    api_env = {"AAP_UI_DIR": str(release["ui"].parent)}
                    for name in ("AAP_DATA_DIR", "AAP_ACP_RUN_ROOT"):
                        value = absolute_setting(name, settings)
                        if value:
                            api_env[name] = value
                    core.append(start(node(main, role), logs[-1], managed=True,
                                      cwd=release["folder"], extra_env=api_env))
                else:
                    core.append(start(node(main, role), logs[-1], managed=True))
            if not release:
                print("Workbench services started", file=log, flush=True)
            else:
                print(f"Workbench services started on release {release['sha']}", file=log, flush=True)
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
        else:
            raise ValueError(f"Unexpected command: {mode}")
    except Exception:
        traceback.print_exc(file=log)
        sys.exit(1)
