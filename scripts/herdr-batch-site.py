"""Trusted Herdr batch site hook.

Copied verbatim by the AAP RSI Node side into an isolated job directory and placed
on that directory's PYTHONPATH. Herdr's [terminal] default_shell is an absolute
pythonw.exe, so this module is imported once at interpreter startup, in the job
directory, where it reads args.json.

It is deliberately small and credential-free:
  * only runs when args.json sits next to this file and sys.argv carries no script,
  * executes a fixed absolute argv list (never a shell string),
  * keeps stdin closed, captures stdout, and hides the child window,
  * writes running/completed/failed receipts with atomic replace and the real
    exit code, then waits briefly so the workspace can be reconciled,
  * never writes credentials to disk or onto a command line.
"""
import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

_JOB = Path(__file__).resolve().parent
_ARGS = _JOB / "args.json"
_RECEIPT = _JOB / "receipt.json"
_STARTED = _JOB / "started.pid"
_VERSIONS = (1,)

# The wire contract stores the bare model; the runner may use either that bare
# name or the opendesign-go/ qualified form as one --model argument.
_MODEL = "deepseek-v4.1-flash"
_MODEL_PROVIDER = "opendesign-go/"
_MODELS = (_MODEL, _MODEL_PROVIDER + _MODEL)
_MODEL_FLAG = "--model"
# A bounded child timeout. A valid wire timeout (milliseconds) takes precedence.
_DEFAULT_TIMEOUT_SECONDS = 900
_MAX_TIMEOUT_SECONDS = 3600
# These variables only injected this hook into the interpreter; the child must
# never inherit them or another interpreter would run the job again.
_DROP_ENV = ("PYTHONPATH", "PYTHONDONTWRITEBYTECODE")


def _write(name, payload):
    text = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
    handle, temp = tempfile.mkstemp(dir=str(_JOB), prefix=name + ".", suffix=".tmp")
    try:
        with os.fdopen(handle, "w", encoding="utf-8") as stream:
            stream.write(text)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, _JOB / name)
    except BaseException:
        if os.path.exists(temp):
            os.unlink(temp)
        raise


def _publish(payload):
    _write("receipt.json", payload)
    # Re-open the finished receipt so a later inspect always reads real JSON.
    with _RECEIPT.open("r", encoding="utf-8") as stream:
        json.load(stream)


def _model_value(argv):
    """Return the single --model value, or None when the shape is not verified."""
    value = None
    index = 0
    while index < len(argv):
        item = argv[index]
        if item == _MODEL_FLAG:
            if index + 1 >= len(argv):
                return None
            candidate = argv[index + 1]
            if candidate.startswith("-") or value is not None:
                return None
            value = candidate
            index += 2
            continue
        if item.startswith(_MODEL_FLAG + "="):
            candidate = item[len(_MODEL_FLAG) + 1:]
            if not candidate or value is not None:
                return None
            value = candidate
        elif item.startswith(_MODEL_FLAG):
            return None
        index += 1
    return value


def _child_env():
    dropped = {name.upper() for name in _DROP_ENV}
    return {
        key: value
        for key, value in os.environ.items()
        if key.upper() not in dropped
    }


def _timeout(job):
    value = job.get("timeoutMs")
    if isinstance(value, (int, float)) and not isinstance(value, bool) and value > 0:
        return min(value / 1000.0, _MAX_TIMEOUT_SECONDS)
    return _DEFAULT_TIMEOUT_SECONDS


def _claim():
    # The workspace shell must be a bare interpreter. A child interpreter would
    # re-import this hook, so argument-carrying launches are rejected before any
    # claim is taken.
    if len(sys.argv) > 1:
        return False
    if not _ARGS.is_file():
        return False
    try:
        descriptor = os.open(str(_STARTED), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    except OSError:
        return False
    with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
        stream.write(str(os.getpid()))
    return True


def _valid(job):
    if not isinstance(job, dict):
        return False
    if job.get("version") not in _VERSIONS:
        return False
    if job.get("provider") != "herdr-batch":
        return False
    # The persisted contract model is bare. The argv may use either form.
    if job.get("model") != _MODEL:
        return False
    argv = job.get("argv")
    if not isinstance(argv, list) or not argv:
        return False
    if any(not isinstance(item, str) for item in argv):
        return False
    # First element is always an absolute program; an optional absolute runner
    # script (absolute node + absolute cli.js) stays a separate fixed argv item.
    if not os.path.isabs(argv[0]):
        return False
    if _model_value(argv) not in _MODELS:
        return False
    cwd = job.get("cwd")
    if not isinstance(cwd, str) or not os.path.isabs(cwd):
        return False
    return True


def _receipt(job, status, **extra):
    payload = {
        "version": 1,
        "jobId": job["jobId"],
        "workOrderId": job["workOrderId"],
        "stage": job["stage"],
        "label": job["label"],
        "cwd": job["cwd"],
        "model": job["model"],
        "argvHash": job["argvHash"],
        "status": status,
        "startedAt": job["startedAt"],
    }
    payload.update(extra)
    return payload


def _run():
    try:
        with _ARGS.open("r", encoding="utf-8") as stream:
            job = json.load(stream)
    except Exception:
        return
    if not _valid(job):
        return
    # Exactly one interpreter per job directory may execute the argv. The claim
    # is exclusive on disk, so a later startup can never run the job twice.
    if not _claim():
        return
    started = job.get("startedAt") or time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    job["startedAt"] = started
    try:
        _publish(_receipt(job, "running"))
        completed = subprocess.run(
            list(job["argv"]),
            cwd=job["cwd"],
            env=_child_env(),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=_timeout(job),
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        status = "completed" if completed.returncode == 0 else "failed"
        _publish(_receipt(
            job, status,
            endedAt=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            exitCode=int(completed.returncode),
        ))
    except Exception as error:
        # The terminal receipt is published and read back even after a timeout or
        # a missing child, so inspect never loses the final truth.
        _publish(_receipt(
            job, "failed",
            endedAt=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            error=type(error).__name__,
        ))
    # Stay briefly so Herdr can observe the finished workspace before it closes.
    time.sleep(1.0)


if __name__ == "__main__":
    _run()
else:
    _run()
