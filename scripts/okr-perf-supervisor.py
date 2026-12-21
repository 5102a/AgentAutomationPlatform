"""Detached supervisor for the AAP OKR Hub perf baseline.

Design goals (AAP-OKR-PERF-60M-01 recovery):

* The supervisor and the measured Node tree must not be tied to the worker
  session. ``--detach`` re-launches this script through WMI
  (``Win32_Process.Create``), so the new process is parented by ``WmiPrvSE``
  instead of the worker terminal and is therefore outside the worker job
  object. No console window is created anywhere in the chain.
* The measured child runs inside its own Win32 Job Object with
  ``KILL_ON_JOB_CLOSE`` so the whole tree can still be terminated on demand.
* Evidence is atomic: monitor/progress/exit-code files are written to a temp
  file and ``os.replace``d, and the final state is written even when the child
  dies unexpectedly or the supervisor hits an error.
* Sampling keeps PhysFree/CommitFree/CPU every ``--sample-interval`` seconds
  and adds a per-minute process-tree Commit/RSS plus vmmemWSL and host top
  commit consumers snapshot.
* Hard stop when PhysFree < 5 GiB (exit code 124), warning below 10 GiB.
* Formal runs (``--run-mode formal``) refuse to start unless PhysFree > 15 GiB and
  CommitFree > 20 GiB at preflight; diagnostic runs can never be frozen as the
  Q1 baseline. Monitor records ``runMode``/``freezeEligible``/``contamination``.
* Formal runs also refuse any ``--contamination-window-seconds`` /
  ``--contamination-cpu-mean-pct`` relaxation: the rule is fixed at 30 s / 40 %
  and an override fails hard (exit code 4, reason in stderr and monitor).
  Diagnostic runs may annotate with another rule; the freeze gate never uses a
  producer-declared rule.
* ``--detach`` waits for the pid file and Job Object readiness of the detached
  supervisor and returns non-zero when it never becomes ready.
* ``main()`` propagates the real final exit code (child failure, threshold stop
  124, missing result JSON 126, supervisor exception 125).
* Formal runs with a non-default contamination rule are refused before any
  measurement with exit code 4; the refusal is propagated through ``--detach``
  (exit code 4, not the generic detach-not-ready code 3). Non-finite
  ``--contamination-*`` parameters are rejected as usage errors (exit code 2)
  before any evidence file is written, and every emitted JSON forbids NaN.
* Host CPU sampling warms the ``GetSystemTimes`` counters up before the first
  recorded sample and retries a delta-less read a bounded number of times, so a
  normal run never records a null CPU value. Only a delta that stays
  unmeasurable after those retries is recorded as ``hostCpuBusyPct: null``;
  formal freeze reasons then include ``host_cpu_sample_unavailable`` (the freeze
  gate rejects such evidence too).
"""

import argparse
import ctypes
import hashlib
import json
import math
import msvcrt
import os
import subprocess
import sys
import time
import traceback
from datetime import datetime
from pathlib import Path

GIB = 1024 ** 3
DEFAULT_EVIDENCE = Path.home() / ".orca" / "bots" / "aap" / "okr-evidence"
DEFAULT_REPO = Path(__file__).resolve().parent.parent
DEFAULT_NODE = r"C:\Program Files\nodejs\node.exe"

CREATE_NO_WINDOW = 0x08000000
CREATE_SUSPENDED = 0x00000004
STARTF_USESTDHANDLES = 0x00000100
JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000
JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9
WAIT_OBJECT_0 = 0
WAIT_TIMEOUT = 0x00000102
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
PROCESS_VM_READ = 0x0010
TH32CS_SNAPPROCESS = 0x00000002
INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value

STOP_BYTES = 5 * GIB
WARN_BYTES = 10 * GIB
FORMAL_MIN_PHYS_FREE_BYTES = 15 * GIB
FORMAL_MIN_COMMIT_FREE_BYTES = 20 * GIB
DEFAULT_CONTAMINATION_WINDOW_SECONDS = 30.0
DEFAULT_CONTAMINATION_CPU_MEAN_PCT = 40.0
# GetSystemTimes only advances on system timer ticks (~15.6 ms), so a read taken
# right after the previous one can yield a zero delta. Warm-up is capped at
# 3 x 0.05 s; per-sample retries are capped at 20 x 0.05 s (> 60 ticks).
CPU_WARMUP_RETRY_LIMIT = 3
CPU_DELTA_RETRY_LIMIT = 20
CPU_DELTA_RETRY_INTERVAL_SECONDS = 0.05
STILL_ACTIVE = 259
EXIT_CODE_PREFLIGHT_FAILED = 3
EXIT_CODE_DETACH_NOT_READY = 3
EXIT_CODE_CONTAMINATION_RULE_RELAXED = 4
EXIT_CODE_MISSING_RESULT_JSON = 126
EXIT_CODE_SUPERVISOR_EXCEPTION = 125
EXIT_CODE_THRESHOLD_STOP = 124


class MEMORYSTATUSEX(ctypes.Structure):
    _fields_ = [
        ("dwLength", ctypes.c_uint32),
        ("dwMemoryLoad", ctypes.c_uint32),
        ("ullTotalPhys", ctypes.c_uint64),
        ("ullAvailPhys", ctypes.c_uint64),
        ("ullTotalPageFile", ctypes.c_uint64),
        ("ullAvailPageFile", ctypes.c_uint64),
        ("ullTotalVirtual", ctypes.c_uint64),
        ("ullAvailVirtual", ctypes.c_uint64),
        ("ullAvailExtendedVirtual", ctypes.c_uint64),
    ]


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


class _IoCounters(ctypes.Structure):
    _fields_ = [(name, ctypes.c_uint64) for name in (
        "ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
        "ReadTransferCount", "WriteTransferCount", "OtherTransferCount",
    )]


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


class PROCESSENTRY32W(ctypes.Structure):
    _fields_ = [
        ("dwSize", ctypes.c_uint32),
        ("cntUsage", ctypes.c_uint32),
        ("th32ProcessID", ctypes.c_uint32),
        ("th32DefaultHeapID", ctypes.c_void_p),
        ("th32ModuleID", ctypes.c_uint32),
        ("cntThreads", ctypes.c_uint32),
        ("th32ParentProcessID", ctypes.c_uint32),
        ("pcPriClassBase", ctypes.c_int32),
        ("dwFlags", ctypes.c_uint32),
        ("szExeFile", ctypes.c_wchar * 260),
    ]


class FILETIME(ctypes.Structure):
    _fields_ = [("dwLowDateTime", ctypes.c_uint32), ("dwHighDateTime", ctypes.c_uint32)]

    @property
    def value(self):
        return (self.dwHighDateTime << 32) | self.dwLowDateTime


class PROCESS_MEMORY_COUNTERS_EX(ctypes.Structure):
    _fields_ = [
        ("cb", ctypes.c_uint32),
        ("PageFaultCount", ctypes.c_uint32),
        ("PeakWorkingSetSize", ctypes.c_size_t),
        ("WorkingSetSize", ctypes.c_size_t),
        ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
        ("QuotaPagedPoolUsage", ctypes.c_size_t),
        ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
        ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
        ("PagefileUsage", ctypes.c_size_t),
        ("PeakPagefileUsage", ctypes.c_size_t),
        ("PrivateUsage", ctypes.c_size_t),
    ]


kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
kernel32.GlobalMemoryStatusEx.argtypes = [ctypes.POINTER(MEMORYSTATUSEX)]
kernel32.GlobalMemoryStatusEx.restype = ctypes.c_int
kernel32.CreateJobObjectW.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p]
kernel32.CreateJobObjectW.restype = ctypes.c_void_p
kernel32.SetInformationJobObject.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p, ctypes.c_uint32]
kernel32.SetInformationJobObject.restype = ctypes.c_int
kernel32.AssignProcessToJobObject.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
kernel32.AssignProcessToJobObject.restype = ctypes.c_int
kernel32.TerminateJobObject.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
kernel32.TerminateJobObject.restype = ctypes.c_int
kernel32.CreateProcessW.argtypes = [
    ctypes.c_wchar_p, ctypes.c_wchar_p, ctypes.c_void_p, ctypes.c_void_p,
    ctypes.c_int, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_wchar_p,
    ctypes.c_void_p, ctypes.c_void_p,
]
kernel32.CreateProcessW.restype = ctypes.c_int
kernel32.ResumeThread.argtypes = [ctypes.c_void_p]
kernel32.ResumeThread.restype = ctypes.c_uint32
kernel32.WaitForSingleObject.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
kernel32.WaitForSingleObject.restype = ctypes.c_uint32
kernel32.GetExitCodeProcess.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint32)]
kernel32.GetExitCodeProcess.restype = ctypes.c_int
kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
kernel32.CloseHandle.restype = ctypes.c_int
kernel32.GetStdHandle.argtypes = [ctypes.c_uint32]
kernel32.GetStdHandle.restype = ctypes.c_void_p
kernel32.GetCurrentProcess.argtypes = []
kernel32.GetCurrentProcess.restype = ctypes.c_void_p
kernel32.IsProcessInJob.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.POINTER(ctypes.c_int)]
kernel32.IsProcessInJob.restype = ctypes.c_int
kernel32.CreateToolhelp32Snapshot.argtypes = [ctypes.c_uint32, ctypes.c_uint32]
kernel32.CreateToolhelp32Snapshot.restype = ctypes.c_void_p
kernel32.Process32FirstW.argtypes = [ctypes.c_void_p, ctypes.POINTER(PROCESSENTRY32W)]
kernel32.Process32FirstW.restype = ctypes.c_int
kernel32.Process32NextW.argtypes = [ctypes.c_void_p, ctypes.POINTER(PROCESSENTRY32W)]
kernel32.Process32NextW.restype = ctypes.c_int
kernel32.OpenProcess.argtypes = [ctypes.c_uint32, ctypes.c_int, ctypes.c_uint32]
kernel32.OpenProcess.restype = ctypes.c_void_p
kernel32.K32GetProcessMemoryInfo.argtypes = [ctypes.c_void_p, ctypes.POINTER(PROCESS_MEMORY_COUNTERS_EX), ctypes.c_uint32]
kernel32.K32GetProcessMemoryInfo.restype = ctypes.c_int
kernel32.GetProcessTimes.argtypes = [
    ctypes.c_void_p, ctypes.POINTER(FILETIME), ctypes.POINTER(FILETIME),
    ctypes.POINTER(FILETIME), ctypes.POINTER(FILETIME),
]
kernel32.GetProcessTimes.restype = ctypes.c_int
kernel32.GetSystemTimes.argtypes = [
    ctypes.POINTER(FILETIME), ctypes.POINTER(FILETIME), ctypes.POINTER(FILETIME),
]
kernel32.GetSystemTimes.restype = ctypes.c_int


def iso_now():
    return datetime.now().astimezone().isoformat(timespec="milliseconds")


def gi(value):
    return round(value / GIB, 3)


def pct(value, total):
    return round(100.0 * value / total, 3) if total else None


def memory_snapshot():
    mem = MEMORYSTATUSEX()
    mem.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
    if not kernel32.GlobalMemoryStatusEx(ctypes.byref(mem)):
        raise ctypes.WinError(ctypes.get_last_error())
    return {
        "totalPhysBytes": int(mem.ullTotalPhys),
        "availPhysBytes": int(mem.ullAvailPhys),
        "totalPageFileBytes": int(mem.ullTotalPageFile),
        "availPageFileBytes": int(mem.ullAvailPageFile),
        "memoryLoadPct": round(float(mem.dwMemoryLoad), 2),
    }


def system_cpu_times():
    idle, kernel, user = FILETIME(), FILETIME(), FILETIME()
    if not kernel32.GetSystemTimes(ctypes.byref(idle), ctypes.byref(kernel), ctypes.byref(user)):
        raise ctypes.WinError(ctypes.get_last_error())
    return idle.value, kernel.value, user.value


def cpu_delta(previous_cpu, current_cpu):
    """Return (idle_delta, total_delta) between two GetSystemTimes readings.

    ``GetSystemTimes`` reports kernel time inclusive of idle time, so the busy
    share is ``(total_delta - idle_delta) / total_delta``.
    """
    idle_delta = current_cpu[0] - previous_cpu[0]
    total_delta = (current_cpu[1] + current_cpu[2]) - (previous_cpu[1] + previous_cpu[2])
    return idle_delta, total_delta


def warm_up_cpu_counters(previous_cpu, retry_limit=CPU_WARMUP_RETRY_LIMIT,
                         retry_interval=CPU_DELTA_RETRY_INTERVAL_SECONDS, sleep=time.sleep):
    """Consume one positive CPU delta before the first recorded sample.

    Without this, the baseline read and the first sample read can fall inside
    the same system timer tick, the delta is zero and the first sample records
    ``hostCpuBusyPct: null`` — which alone makes an otherwise clean formal run
    unfreezable. Returns the latest reading to use as the next baseline.
    """
    baseline = previous_cpu
    for _ in range(retry_limit):
        sleep(retry_interval)
        current = system_cpu_times()
        if cpu_delta(baseline, current)[1] > 0:
            return current
        baseline = current
    return system_cpu_times()


def read_host_cpu_busy_pct(previous_cpu, retry_limit=CPU_DELTA_RETRY_LIMIT,
                           retry_interval=CPU_DELTA_RETRY_INTERVAL_SECONDS, sleep=time.sleep):
    """Return ``(busy_pct_or_None, current_cpu)`` for one sampling interval.

    A zero total delta means the counters have not advanced yet, not that the
    host CPU is unmeasurable: retry a bounded number of times instead of
    recording null. Only a delta that is still zero after the retries yields
    ``None`` (counted as an unavailable sample by the caller).
    """
    current = system_cpu_times()
    idle_delta, total_delta = cpu_delta(previous_cpu, current)
    attempt = 0
    while total_delta <= 0 and attempt < retry_limit:
        attempt += 1
        sleep(retry_interval)
        current = system_cpu_times()
        idle_delta, total_delta = cpu_delta(previous_cpu, current)
    if total_delta <= 0:
        return None, current
    return round(100.0 * (total_delta - idle_delta) / total_delta, 3), current


def read_process_table():
    rows = []
    snap = kernel32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
    if not snap or snap == INVALID_HANDLE_VALUE:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        entry = PROCESSENTRY32W()
        entry.dwSize = ctypes.sizeof(PROCESSENTRY32W)
        if not kernel32.Process32FirstW(snap, ctypes.byref(entry)):
            return rows
        while True:
            rows.append({
                "pid": int(entry.th32ProcessID),
                "ppid": int(entry.th32ParentProcessID),
                "name": entry.szExeFile or "",
            })
            if not kernel32.Process32NextW(snap, ctypes.byref(entry)):
                break
    finally:
        kernel32.CloseHandle(snap)
    return rows


def process_metrics(pid):
    handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, 0, pid)
    if not handle:
        return None
    try:
        mem = PROCESS_MEMORY_COUNTERS_EX()
        mem.cb = ctypes.sizeof(PROCESS_MEMORY_COUNTERS_EX)
        if not kernel32.K32GetProcessMemoryInfo(handle, ctypes.byref(mem), mem.cb):
            return None
        creation, exit_time, kernel_time, user_time = FILETIME(), FILETIME(), FILETIME(), FILETIME()
        cpu_ms = None
        if kernel32.GetProcessTimes(handle, ctypes.byref(creation), ctypes.byref(exit_time),
                                    ctypes.byref(kernel_time), ctypes.byref(user_time)):
            cpu_ms = (kernel_time.value + user_time.value) / 10000.0
        return {
            "rssBytes": int(mem.WorkingSetSize),
            "commitBytes": int(mem.PrivateUsage or mem.PagefileUsage),
            "cpuTimeMs": cpu_ms,
        }
    finally:
        kernel32.CloseHandle(handle)


def process_snapshot(root_pid):
    rows = read_process_table()
    by_pid = {row["pid"]: row for row in rows}
    snapshot = {
        "at": iso_now(),
        "rootAlive": root_pid in by_pid,
        "tree": {"processCount": 0, "rssBytes": None, "commitBytes": None, "cpuTimeMs": None,
                 "pids": [], "unavailableProcessCount": 0},
        "vmmemWsl": {"processCount": 0, "rssBytes": None, "commitBytes": None},
        "topCommitConsumers": [],
    }
    tree = {root_pid}
    changed = True
    while changed:
        changed = False
        for row in rows:
            if row["ppid"] in tree and row["pid"] not in tree:
                tree.add(row["pid"])
                changed = True

    tree_rss = tree_commit = tree_cpu = 0
    tree_pids = []
    unavailable = 0
    metric_cache = {}

    def metrics_for(pid):
        if pid not in metric_cache:
            metric_cache[pid] = process_metrics(pid)
        return metric_cache[pid]

    for pid in sorted(tree):
        row = by_pid.get(pid)
        if row is None:
            continue
        if row["name"].lower() in ("conhost.exe", "openconsole.exe"):
            continue
        metrics = metrics_for(pid)
        if metrics is None:
            unavailable += 1
            continue
        tree_rss += metrics["rssBytes"]
        tree_commit += metrics["commitBytes"]
        tree_cpu += metrics["cpuTimeMs"] or 0
        tree_pids.append(pid)
    if tree_pids:
        snapshot["tree"] = {
            "processCount": len(tree_pids),
            "rssBytes": tree_rss,
            "commitBytes": tree_commit,
            "cpuTimeMs": round(tree_cpu, 3),
            "pids": tree_pids,
            "unavailableProcessCount": unavailable,
        }

    vmmem_rss = vmmem_commit = vmmem_count = 0
    all_consumers = []
    for row in rows:
        name = row["name"].lower()
        metrics = metrics_for(row["pid"])
        if metrics is None:
            continue
        all_consumers.append((metrics["commitBytes"], row["pid"], row["name"], metrics["rssBytes"]))
        if name in ("vmmemwsl", "vmmem"):
            vmmem_count += 1
            vmmem_rss += metrics["rssBytes"]
            vmmem_commit += metrics["commitBytes"]
    if vmmem_count:
        snapshot["vmmemWsl"] = {
            "processCount": vmmem_count,
            "rssBytes": vmmem_rss,
            "commitBytes": vmmem_commit,
        }
    all_consumers.sort(reverse=True)
    snapshot["topCommitConsumers"] = [
        {
            "pid": pid,
            "name": name,
            "commitBytes": commit,
            "commitGiB": gi(commit),
            "rssBytes": rss,
        }
        for commit, pid, name, rss in all_consumers[:5]
    ]
    return snapshot


def write_json_atomic(path, payload):
    tmp = Path(str(path) + ".tmp")
    with open(tmp, "w", encoding="utf-8", newline="\n") as handle:
        json.dump(payload, handle, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
        handle.write("\n")
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(tmp, path)


def write_text_atomic(path, text):
    tmp = Path(str(path) + ".tmp")
    with open(tmp, "w", encoding="utf-8", newline="\n") as handle:
        handle.write(text)
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(tmp, path)


def process_exit_code(handle):
    code = ctypes.c_uint32(0)
    if not kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
        raise ctypes.WinError(ctypes.get_last_error())
    return int(code.value)


def result_json_info(path):
    if not path.is_file():
        return None
    data = path.read_bytes()
    return {"path": str(path), "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}


def supervisor_in_job():
    in_job = ctypes.c_int(0)
    if not kernel32.IsProcessInJob(kernel32.GetCurrentProcess(), None, ctypes.byref(in_job)):
        return None
    return bool(in_job.value)


def process_is_running(pid):
    """Return True/False, or None when the process exists but cannot be inspected."""
    handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, int(pid))
    if not handle:
        error = ctypes.get_last_error()
        if error == 5:  # ERROR_ACCESS_DENIED: process exists but is not inspectable
            return None
        return False
    try:
        code = ctypes.c_uint32(0)
        if not kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
            return False
        return int(code.value) == STILL_ACTIVE
    finally:
        kernel32.CloseHandle(handle)


def contamination_windows(samples, window_seconds=DEFAULT_CONTAMINATION_WINDOW_SECONDS,
                          mean_cpu_pct=DEFAULT_CONTAMINATION_CPU_MEAN_PCT):
    """Merge samples where the trailing host CPU busy mean reaches ``mean_cpu_pct``.

    Pure function over monitor samples (``elapsedSeconds``, ``hostCpuBusyPct``, ``at``).
    A window only starts once the trailing span covers ``window_seconds`` so a short
    run cannot be flagged from a single hot sample.
    """
    points = [
        (float(sample["elapsedSeconds"]), float(sample["hostCpuBusyPct"]), sample.get("at"))
        for sample in samples
        if sample.get("hostCpuBusyPct") is not None and sample.get("elapsedSeconds") is not None
    ]
    windows = []
    current = None
    left = 0
    total = 0.0
    for index, (t, cpu, at) in enumerate(points):
        total += cpu
        while left < index and points[left][0] < t - window_seconds:
            total -= points[left][1]
            left += 1
        count = index - left + 1
        span = t - points[left][0]
        mean = total / count if count else 0.0
        if span >= window_seconds - 1e-9 and mean >= mean_cpu_pct:
            if current is None:
                current = {
                    "startElapsedSeconds": t,
                    "endElapsedSeconds": t,
                    "startAt": at,
                    "endAt": at,
                    "sampleCount": 0,
                    "maxWindowMeanCpuPct": round(mean, 3),
                    "maxCpuPct": round(cpu, 3),
                    "windowSamples": count,
                }
            current["endElapsedSeconds"] = t
            current["endAt"] = at
            current["sampleCount"] += 1
            current["maxWindowMeanCpuPct"] = max(current["maxWindowMeanCpuPct"], round(mean, 3))
            current["maxCpuPct"] = max(current["maxCpuPct"], round(cpu, 3))
            current["windowSamples"] = count
        elif current is not None:
            windows.append(current)
            current = None
    if current is not None:
        windows.append(current)
    return windows


def build_contamination(samples, warnings, triggered_stop, window_seconds, mean_cpu_pct):
    windows = contamination_windows(samples, window_seconds, mean_cpu_pct)
    reasons = []
    if windows:
        reasons.append("host_cpu_rolling_mean_above_threshold")
    if warnings:
        reasons.append("phys_free_below_warn_threshold")
    if triggered_stop:
        reasons.append("phys_free_below_stop_threshold")
    fixed_rule = (float(window_seconds) == DEFAULT_CONTAMINATION_WINDOW_SECONDS
                  and float(mean_cpu_pct) == DEFAULT_CONTAMINATION_CPU_MEAN_PCT)
    return {
        "detected": bool(reasons),
        "reasons": reasons,
        "windows": windows,
        "rule": {
            "rollingCpuWindowSeconds": window_seconds,
            "rollingCpuMeanPct": mean_cpu_pct,
            "fixed": fixed_rule,
            "physFreeWarnBelowBytes": WARN_BYTES,
            "physFreeWarnBelowGiB": gi(WARN_BYTES),
            "physFreeStopBelowBytes": STOP_BYTES,
            "physFreeStopBelowGiB": gi(STOP_BYTES),
            "note": "A sample is hot when the trailing host CPU busy mean over window_seconds reaches mean_cpu_pct; hot windows or threshold warnings make a run ineligible for formal freeze. Formal runs must use the fixed 30 s / 40 % rule; the freeze gate recomputes with that rule regardless of what is declared here.",
        },
    }


def formal_contamination_override_reason(args):
    """Return a refusal reason when a formal run asks for a relaxed rule."""
    if args.run_mode != "formal":
        return None
    window = float(args.contamination_window_seconds)
    mean = float(args.contamination_cpu_mean_pct)
    if (window == DEFAULT_CONTAMINATION_WINDOW_SECONDS
            and mean == DEFAULT_CONTAMINATION_CPU_MEAN_PCT):
        return None
    return (
        "formal runs must use the fixed contamination rule "
        f"(rollingCpuWindowSeconds={DEFAULT_CONTAMINATION_WINDOW_SECONDS}, "
        f"rollingCpuMeanPct={DEFAULT_CONTAMINATION_CPU_MEAN_PCT}); refused "
        f"--contamination-window-seconds={window} --contamination-cpu-mean-pct={mean}"
    )


def finite_or_none(value):
    """Return a JSON-safe float, or None for non-finite values (never emit NaN)."""
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def refuse_formal_contamination_override(args, monitor_path, exit_path, reason):
    """Fail hard before any measurement when a formal run relaxes the rule."""
    now = iso_now()
    requested_window = finite_or_none(args.contamination_window_seconds)
    requested_mean = finite_or_none(args.contamination_cpu_mean_pct)
    payload = {
        "schema": "aap.okr.perf-supervisor",
        "schemaVersion": 4,
        "scope": args.label,
        "runMode": args.run_mode,
        "freezeEligible": False,
        "freezeReasons": ["formal_contamination_rule_override_refused"],
        "contamination": {
            "detected": False,
            "reasons": [],
            "windows": [],
            "rule": {
                "rollingCpuWindowSeconds": DEFAULT_CONTAMINATION_WINDOW_SECONDS,
                "rollingCpuMeanPct": DEFAULT_CONTAMINATION_CPU_MEAN_PCT,
                "fixed": True,
                "note": "Fixed rule for formal runs; the requested override was refused.",
            },
            "requestedRule": {
                "rollingCpuWindowSeconds": requested_window,
                "rollingCpuMeanPct": requested_mean,
            },
        },
        "status": "formal-contamination-rule-refused",
        "exitCode": EXIT_CODE_CONTAMINATION_RULE_RELAXED,
        "exitCodeSource": "supervisor-formal-contamination-rule-refused",
        "refusal": {
            "reason": reason,
            "requestedWindowSeconds": requested_window,
            "requestedMeanPct": requested_mean,
            "fixedWindowSeconds": DEFAULT_CONTAMINATION_WINDOW_SECONDS,
            "fixedMeanPct": DEFAULT_CONTAMINATION_CPU_MEAN_PCT,
        },
        "idleSeconds": args.idle_seconds,
        "runs": args.runs,
        "detached": True,
        "supervisorPid": os.getpid(),
        "supervisorParentPid": os.getppid(),
        "supervisorInJob": supervisor_in_job(),
        "childPid": None,
        "jobObjectAttached": False,
        "jobTerminateReturn": None,
        "startedAt": now,
        "finishedAt": now,
        "lastHeartbeatAt": now,
        "thresholds": {
            "physFreeStopBelowBytes": STOP_BYTES,
            "physFreeStopBelowGiB": gi(STOP_BYTES),
            "physFreeWarnBelowBytes": WARN_BYTES,
            "physFreeWarnBelowGiB": gi(WARN_BYTES),
        },
        "summary": {
            "sampleCount": 0,
            "processSampleCount": 0,
            "warningSampleCount": 0,
            "stopTriggered": False,
        },
        "resultJson": None,
        "processSamples": [],
        "samples": [],
    }
    write_json_atomic(monitor_path, payload)
    write_text_atomic(exit_path, f"{EXIT_CODE_CONTAMINATION_RULE_RELAXED}\n")
    sys.stderr.write(f"refusing formal contamination rule override: {reason}\n")
    return EXIT_CODE_CONTAMINATION_RULE_RELAXED


def evaluate_freeze_reasons(run_mode, status, final_exit_code, triggered_stop, job_attached,
                            result_json_present, contamination, cpu_unavailable_count=0):
    reasons = []
    if run_mode != "formal":
        reasons.append(f"run_mode_{run_mode}")
    if contamination.get("detected"):
        reasons.append("contamination_detected")
        for reason in contamination.get("reasons", []):
            if reason not in reasons:
                reasons.append(reason)
    if cpu_unavailable_count > 0:
        reasons.append("host_cpu_sample_unavailable")
    if triggered_stop:
        reasons.append("supervisor_triggered_stop")
    if final_exit_code != 0:
        reasons.append("non_zero_exit_code")
    if status != "completed":
        reasons.append(f"status_{status}")
    if not job_attached:
        reasons.append("job_object_not_attached")
    if not result_json_present:
        reasons.append("result_json_missing")
    return reasons


def run_preflight(args):
    """Formal runs require PhysFree > 15 GiB and CommitFree > 20 GiB before starting."""
    mem = memory_snapshot()
    required = args.run_mode == "formal"
    gates = {
        "physFreeAboveMin": int(mem["availPhysBytes"]) > FORMAL_MIN_PHYS_FREE_BYTES,
        "commitFreeAboveMin": int(mem["availPageFileBytes"]) > FORMAL_MIN_COMMIT_FREE_BYTES,
    }
    passed = (not required) or (gates["physFreeAboveMin"] and gates["commitFreeAboveMin"])
    return {
        "required": required,
        "checkedAt": iso_now(),
        "passed": passed,
        "availPhysBytes": int(mem["availPhysBytes"]),
        "availPhysGiB": gi(mem["availPhysBytes"]),
        "availCommitBytes": int(mem["availPageFileBytes"]),
        "availCommitGiB": gi(mem["availPageFileBytes"]),
        "minPhysFreeBytes": FORMAL_MIN_PHYS_FREE_BYTES,
        "minPhysFreeGiB": gi(FORMAL_MIN_PHYS_FREE_BYTES),
        "minCommitFreeBytes": FORMAL_MIN_COMMIT_FREE_BYTES,
        "minCommitFreeGiB": gi(FORMAL_MIN_COMMIT_FREE_BYTES),
        "gates": gates,
        "note": "Fixed preflight gate for formal runs; it is not overridable from the command line.",
    }


def wait_for_detach_ready(supervisor_pid, pid_path, monitor_path, exit_path, timeout,
                          poll_interval=0.1, alive_check=None, monotonic=None, sleep=None):
    """Wait until a detached supervisor is really running its measured child.

    Ready means: the pid file names ``supervisor_pid``, the monitor reports the
    same supervisor pid, ``jobObjectAttached`` is true and a ``childPid`` exists.
    """
    alive_check = alive_check or process_is_running
    monotonic = monotonic or time.monotonic
    sleep = sleep or time.sleep
    deadline = monotonic() + max(0.0, float(timeout))

    def read_monitor():
        if not monitor_path.is_file():
            return None
        try:
            return json.loads(monitor_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None

    while True:
        pid_file_ok = False
        try:
            pid_file_ok = pid_path.is_file() and pid_path.read_text(encoding="utf-8").strip() == str(supervisor_pid)
        except OSError:
            pid_file_ok = False
        monitor = read_monitor()
        info = {"pidFile": pid_file_ok, "monitor": monitor is not None}

        def refusal_result():
            return {
                "ready": False,
                "refused": True,
                "exitCode": EXIT_CODE_CONTAMINATION_RULE_RELAXED,
                "reason": "detached supervisor refused the formal contamination rule override",
                **info,
            }

        if monitor is not None and monitor.get("supervisorPid") == supervisor_pid:
            status = monitor.get("status")
            if status == "supervisor-error":
                return {"ready": False, "reason": "detached supervisor reported supervisor-error", **info}
            if status == "preflight-failed":
                return {"ready": False, "reason": "detached supervisor failed the formal preflight gate", **info}
            if status == "formal-contamination-rule-refused":
                return refusal_result()
            if pid_file_ok and monitor.get("jobObjectAttached") is True and monitor.get("childPid"):
                return {"ready": True, "childPid": monitor.get("childPid"), "status": status, **info}
        if alive_check(supervisor_pid) is False:
            monitor = read_monitor()
            if monitor is not None and monitor.get("supervisorPid") == supervisor_pid:
                if monitor.get("status") == "formal-contamination-rule-refused":
                    info["monitor"] = True
                    return refusal_result()
            if (monitor is not None and monitor.get("supervisorPid") == supervisor_pid
                    and monitor.get("jobObjectAttached") is True and monitor.get("childPid")):
                return {"ready": True, "childPid": monitor.get("childPid"),
                        "status": monitor.get("status"), "pidFile": pid_file_ok, "monitor": True}
            reason = f"detached supervisor process {supervisor_pid} exited before becoming ready"
            if exit_path.is_file():
                try:
                    code = exit_path.read_text(encoding="utf-8").strip()
                except OSError:
                    code = ""
                if code:
                    reason += f" (exit code {code})"
            return {"ready": False, "reason": reason, **info}
        if monotonic() >= deadline:
            return {"ready": False, "reason": f"timed out after {timeout}s waiting for detached supervisor readiness", **info}
        sleep(poll_interval)


def start_child_in_job(argv, cwd, json_file, stderr_file):
    job = kernel32.CreateJobObjectW(None, None)
    if not job:
        raise ctypes.WinError(ctypes.get_last_error())
    limits = _ExtendedLimits()
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if not kernel32.SetInformationJobObject(job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
                                            ctypes.byref(limits), ctypes.sizeof(limits)):
        err = ctypes.get_last_error()
        kernel32.CloseHandle(job)
        raise ctypes.WinError(err)

    nul = open(os.devnull, "r+b", buffering=0)
    os.set_inheritable(nul.fileno(), True)
    os.set_inheritable(json_file.fileno(), True)
    os.set_inheritable(stderr_file.fileno(), True)

    startup = _StartupInfo()
    startup.cb = ctypes.sizeof(_StartupInfo)
    startup.dwFlags = STARTF_USESTDHANDLES
    startup.hStdInput = msvcrt.get_osfhandle(nul.fileno())
    startup.hStdOutput = msvcrt.get_osfhandle(json_file.fileno())
    startup.hStdError = msvcrt.get_osfhandle(stderr_file.fileno())

    command = ctypes.create_unicode_buffer(subprocess.list2cmdline(argv))
    info = _ProcessInformation()
    ok = kernel32.CreateProcessW(
        argv[0], command, None, None, True,
        CREATE_SUSPENDED | CREATE_NO_WINDOW, None, str(cwd),
        ctypes.byref(startup), ctypes.byref(info),
    )
    nul.close()
    if not ok:
        err = ctypes.get_last_error()
        kernel32.CloseHandle(job)
        raise ctypes.WinError(err)

    attached = False
    try:
        if not kernel32.AssignProcessToJobObject(job, info.hProcess):
            raise ctypes.WinError(ctypes.get_last_error())
        attached = True
        if kernel32.ResumeThread(info.hThread) == 0xFFFFFFFF:
            raise ctypes.WinError(ctypes.get_last_error())
    except Exception:
        kernel32.TerminateJobObject(job, 1)
        kernel32.CloseHandle(info.hThread)
        kernel32.CloseHandle(info.hProcess)
        kernel32.CloseHandle(job)
        raise
    kernel32.CloseHandle(info.hThread)
    return job, info.hProcess, int(info.dwProcessId), attached


def detach_via_wmi(command_line):
    """Re-launch through WMI so the process is not a child of the worker session."""
    script = Path(os.environ.get("TEMP", str(Path.home()))) / f"aap-perf-detach-{os.getpid()}.ps1"
    escaped = command_line.replace("'", "''")
    script.write_text(
        "$ErrorActionPreference = 'Stop'\n"
        "$result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create "
        f"-Arguments @{{ CommandLine = '{escaped}' }}\n"
        "if (-not $result.ReturnValue -eq 0) { throw ('Win32_Process.Create failed: ' + $result.ReturnValue) }\n"
        "$result.ProcessId\n",
        encoding="utf-8",
    )
    try:
        completed = subprocess.run(
            ["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive",
             "-WindowStyle", "Hidden", "-File", str(script)],
            stdin=subprocess.DEVNULL, capture_output=True, text=True,
            creationflags=CREATE_NO_WINDOW, timeout=120,
        )
        if completed.returncode != 0:
            raise RuntimeError(f"detach failed (exit={completed.returncode}): {completed.stderr.strip()}")
        pid_text = completed.stdout.strip().splitlines()[-1] if completed.stdout.strip() else ""
        return int(pid_text)
    finally:
        try:
            script.unlink()
        except OSError:
            pass


def build_argv(args):
    argv = [
        args.node,
        str(Path(args.repo) / "scripts" / "okr-perf-baseline.mjs"),
        "--json",
        "--runs", str(args.runs),
        "--idle-seconds", str(args.idle_seconds),
        "--startup-timeout-ms", str(args.startup_timeout_ms),
        "--shutdown-timeout-ms", str(args.shutdown_timeout_ms),
        "--progress-path", str(Path(str(args.prefix) + ".progress.json")),
        "--progress-interval-ms", str(args.progress_interval_ms),
        "--output-path", str(Path(str(args.prefix) + ".json")),
        "--run-mode", str(args.run_mode),
    ]
    if args.hub_path:
        argv.extend(["--hub-path", args.hub_path])
    return argv


def parse_args(argv):
    parser = argparse.ArgumentParser(description="Detached supervisor for the AAP OKR perf baseline")
    parser.add_argument("--prefix", required=True, help="Evidence file prefix (absolute, outside the repo)")
    parser.add_argument("--label", default="perf-baseline", help="Scope label stored in the monitor")
    parser.add_argument("--repo", default=str(DEFAULT_REPO))
    parser.add_argument("--node", default=DEFAULT_NODE)
    parser.add_argument("--hub-path", default=None)
    parser.add_argument("--runs", type=int, default=15)
    parser.add_argument("--idle-seconds", type=float, default=3600)
    parser.add_argument("--startup-timeout-ms", type=int, default=60000)
    parser.add_argument("--shutdown-timeout-ms", type=int, default=30000)
    parser.add_argument("--progress-interval-ms", type=int, default=10000)
    parser.add_argument("--sample-interval", type=float, default=2.0)
    parser.add_argument("--process-sample-interval", type=float, default=60.0)
    parser.add_argument("--monitor-write-interval", type=float, default=10.0)
    parser.add_argument("--run-mode", choices=["formal", "diagnostic"], default="diagnostic",
                        help="formal runs are preflight-gated and freeze-eligible only when uncontaminated; diagnostic runs can never be frozen")
    parser.add_argument("--contamination-window-seconds", type=float, default=DEFAULT_CONTAMINATION_WINDOW_SECONDS,
                        help="Trailing host CPU window used for contamination detection")
    parser.add_argument("--contamination-cpu-mean-pct", type=float, default=DEFAULT_CONTAMINATION_CPU_MEAN_PCT,
                        help="Trailing host CPU busy mean percentage that marks a contaminated window")
    parser.add_argument("--detach-ready-timeout", type=float, default=30.0,
                        help="Seconds to wait for the detached supervisor pid file and Job Object readiness")
    parser.add_argument("--detach", action="store_true", help="Re-launch detached through WMI and exit")
    parsed = parser.parse_args(argv)
    if not math.isfinite(parsed.contamination_window_seconds):
        parser.error("--contamination-window-seconds must be a finite number")
    if not math.isfinite(parsed.contamination_cpu_mean_pct):
        parser.error("--contamination-cpu-mean-pct must be a finite number")
    return parsed


def main(argv):
    args = parse_args(argv)
    prefix = Path(args.prefix).resolve()
    evidence_dir = prefix.parent
    evidence_dir.mkdir(parents=True, exist_ok=True)

    json_path = Path(str(prefix) + ".json")
    stderr_path = Path(str(prefix) + ".stderr.txt")
    exit_path = Path(str(prefix) + ".exitcode.txt")
    monitor_path = Path(str(prefix) + ".monitor.json")
    error_path = Path(str(prefix) + ".supervisor-error.txt")
    progress_path = Path(str(prefix) + ".progress.json")
    pid_path = Path(str(prefix) + ".supervisor.pid.txt")

    if args.detach:
        forwarded = [arg for arg in argv if arg != "--detach"]
        # pythonw keeps the detached supervisor windowless; WMI parenting keeps it
        # outside the worker session and outside the worker job object.
        pythonw = Path(sys.executable).with_name("pythonw.exe")
        interpreter = str(pythonw) if pythonw.is_file() else sys.executable
        command_line = subprocess.list2cmdline([interpreter, str(Path(__file__).resolve()), *forwarded])
        try:
            child_pid = detach_via_wmi(command_line)
        except Exception as error:
            sys.stderr.write(json.dumps({
                "detached": False, "ready": False, "prefix": str(prefix), "reason": f"detach failed: {error}",
            }) + "\n")
            return EXIT_CODE_DETACH_NOT_READY
        # The detached supervisor owns every evidence file, including its own pid
        # file; this process only waits for its readiness proof.
        readiness = wait_for_detach_ready(
            child_pid, pid_path, monitor_path, exit_path, args.detach_ready_timeout,
        )
        if not readiness.get("ready"):
            sys.stderr.write(json.dumps({
                "detached": True, "ready": False, "supervisorPid": child_pid,
                "prefix": str(prefix), "reason": readiness.get("reason"),
                "pidFile": readiness.get("pidFile"), "monitor": readiness.get("monitor"),
                "refused": bool(readiness.get("refused")),
            }) + "\n")
            if readiness.get("refused"):
                return EXIT_CODE_CONTAMINATION_RULE_RELAXED
            return EXIT_CODE_DETACH_NOT_READY
        print(json.dumps({
            "detached": True, "ready": True, "supervisorPid": child_pid,
            "childPid": readiness.get("childPid"), "prefix": str(prefix),
        }))
        return 0

    for target in (json_path, stderr_path, exit_path, monitor_path, error_path, progress_path, pid_path):
        if target.exists():
            sys.stderr.write(f"refusing to overwrite existing evidence target: {target}\n")
            return 2

    override_reason = formal_contamination_override_reason(args)
    if override_reason is not None:
        return refuse_formal_contamination_override(args, monitor_path, exit_path, override_reason)

    started_at = iso_now()
    started_mono = time.monotonic()
    baseline_mem = memory_snapshot()
    child_argv = build_argv(args)
    preflight = None
    job = process = None
    samples = []
    process_samples = []
    warnings = []
    triggered_stop = False
    trigger = None
    cpu_unavailable_count = 0
    job_terminate_return = None
    last_monitor_write = 0.0
    last_process_sample = -10 ** 9
    previous_cpu = system_cpu_times()
    status = "running"
    finished_at = None
    final_exit_code = None
    exit_code_source = None
    observed_exit_code = None
    child_pid = None
    job_attached = False

    def build_monitor():
        min_phys = min(samples, key=lambda item: item["availPhysBytes"]) if samples else None
        min_commit = min(samples, key=lambda item: item["availPageFileBytes"]) if samples else None
        contamination = build_contamination(
            samples, warnings, triggered_stop,
            args.contamination_window_seconds, args.contamination_cpu_mean_pct,
        )
        freeze_reasons = evaluate_freeze_reasons(
            args.run_mode, status, final_exit_code, triggered_stop, job_attached,
            json_path.is_file(), contamination, cpu_unavailable_count,
        )
        return {
            "schema": "aap.okr.perf-supervisor",
            "schemaVersion": 4,
            "scope": args.label,
            "runMode": args.run_mode,
            "freezeEligible": not freeze_reasons,
            "freezeReasons": freeze_reasons,
            "contamination": contamination,
            "preflight": preflight,
            "idleSeconds": args.idle_seconds,
            "runs": args.runs,
            "detached": True,
            "supervisorPid": os.getpid(),
            "supervisorParentPid": os.getppid(),
            "supervisorInJob": supervisor_in_job(),
            "childPid": child_pid,
            "command": " ".join(child_argv),
            "cwd": str(args.repo),
            "evidence": {
                "json": str(json_path),
                "stderr": str(stderr_path),
                "exitCode": str(exit_path),
                "monitor": str(monitor_path),
                "progress": str(progress_path),
                "error": str(error_path),
            },
            "startedAt": started_at,
            "finishedAt": finished_at,
            "lastHeartbeatAt": iso_now(),
            "elapsedSeconds": round(time.monotonic() - started_mono, 3),
            "status": status,
            "exitCode": final_exit_code,
            "exitCodeSource": exit_code_source,
            "observedProcessExitCode": observed_exit_code,
            "supervisorTriggeredStop": triggered_stop,
            "jobObjectAttached": job_attached,
            "jobTerminateReturn": job_terminate_return,
            "sampleIntervalSeconds": args.sample_interval,
            "processSampleIntervalSeconds": args.process_sample_interval,
            "monitorWriteIntervalSeconds": args.monitor_write_interval,
            "thresholds": {
                "physFreeStopBelowBytes": STOP_BYTES,
                "physFreeStopBelowGiB": gi(STOP_BYTES),
                "physFreeWarnBelowBytes": WARN_BYTES,
                "physFreeWarnBelowGiB": gi(WARN_BYTES),
                "note": "Available physical memory from GlobalMemoryStatusEx ullAvailPhys; binary GiB thresholds are stricter than decimal GB.",
            },
            "baselineMemory": {
                **baseline_mem,
                "totalPhysGiB": gi(baseline_mem["totalPhysBytes"]),
                "availPhysGiB": gi(baseline_mem["availPhysBytes"]),
                "availPageFileGiB": gi(baseline_mem["availPageFileBytes"]),
                "availPhysPct": pct(baseline_mem["availPhysBytes"], baseline_mem["totalPhysBytes"]),
                "capturedAt": started_at,
            },
            "summary": {
                "sampleCount": len(samples),
                "cpuUnavailableSampleCount": cpu_unavailable_count,
                "processSampleCount": len(process_samples),
                "minAvailPhysSample": min_phys,
                "minAvailCommitSample": min_commit,
                "warningSampleCount": len(warnings),
                "firstWarning": warnings[0] if warnings else None,
                "lastWarning": warnings[-1] if warnings else None,
                "stopTriggered": triggered_stop,
            },
            "trigger": trigger,
            "resultJson": result_json_info(json_path),
            "processSamples": process_samples,
            "samples": samples,
        }

    def write_monitor(force=False):
        nonlocal last_monitor_write
        now = time.monotonic()
        if force or now - last_monitor_write >= args.monitor_write_interval:
            write_json_atomic(monitor_path, build_monitor())
            last_monitor_write = now

    preflight = run_preflight(args)
    if preflight["required"] and not preflight["passed"]:
        status = "preflight-failed"
        finished_at = iso_now()
        final_exit_code = EXIT_CODE_PREFLIGHT_FAILED
        exit_code_source = "supervisor-preflight-failed"
        write_text_atomic(exit_path, f"{final_exit_code}\n")
        write_monitor(force=True)
        sys.stderr.write(
            "formal preflight failed: "
            f"PhysFree {preflight['availPhysGiB']} GiB (need > {preflight['minPhysFreeGiB']} GiB), "
            f"CommitFree {preflight['availCommitGiB']} GiB (need > {preflight['minCommitFreeGiB']} GiB)\n"
        )
        return EXIT_CODE_PREFLIGHT_FAILED

    write_text_atomic(pid_path, f"{os.getpid()}\n")

    try:
        # The child writes its own result JSON atomically via --output-path, so
        # stdout is not needed for evidence; stderr is kept for diagnostics.
        with open(os.devnull, "r+b", buffering=0) as stdout_file, \
                open(stderr_path, "xb", buffering=0) as stderr_file:
            job, process, child_pid, job_attached = start_child_in_job(
                child_argv, args.repo, stdout_file, stderr_file)
            write_monitor(force=True)

            stop_requested = False
            # Consume one CPU delta first so the first recorded sample always
            # carries a finite hostCpuBusyPct.
            previous_cpu = warm_up_cpu_counters(previous_cpu)
            next_tick = time.monotonic()
            while True:
                if kernel32.WaitForSingleObject(process, 0) == WAIT_OBJECT_0:
                    break
                now_mono = time.monotonic()
                if now_mono < next_tick:
                    time.sleep(min(next_tick - now_mono, 0.25))
                    continue
                next_tick += args.sample_interval
                if next_tick < now_mono:
                    next_tick = now_mono + args.sample_interval

                mem = memory_snapshot()
                cpu_busy_pct, previous_cpu = read_host_cpu_busy_pct(previous_cpu)

                sample = {
                    "sequence": len(samples) + 1,
                    "elapsedSeconds": round(time.monotonic() - started_mono, 3),
                    "at": iso_now(),
                    **mem,
                    "availPhysGiB": gi(mem["availPhysBytes"]),
                    "availCommitGiB": gi(mem["availPageFileBytes"]),
                    "availPhysPct": pct(mem["availPhysBytes"], mem["totalPhysBytes"]),
                    "hostCpuBusyPct": cpu_busy_pct,
                    "belowWarnThreshold": mem["availPhysBytes"] < WARN_BYTES,
                    "belowStopThreshold": mem["availPhysBytes"] < STOP_BYTES,
                }
                samples.append(sample)
                if cpu_busy_pct is None:
                    cpu_unavailable_count += 1
                if sample["belowWarnThreshold"]:
                    warnings.append({
                        "sequence": sample["sequence"],
                        "elapsedSeconds": sample["elapsedSeconds"],
                        "at": sample["at"],
                        "availPhysBytes": mem["availPhysBytes"],
                        "availPhysGiB": sample["availPhysGiB"],
                    })
                if now_mono - last_process_sample >= args.process_sample_interval:
                    last_process_sample = now_mono
                    try:
                        process_samples.append({
                            "sequence": len(process_samples) + 1,
                            "elapsedSeconds": sample["elapsedSeconds"],
                            **process_snapshot(child_pid),
                        })
                    except Exception as error:  # sampling must never kill the run
                        process_samples.append({
                            "sequence": len(process_samples) + 1,
                            "elapsedSeconds": sample["elapsedSeconds"],
                            "at": iso_now(),
                            "error": str(error),
                        })
                if sample["belowStopThreshold"]:
                    stop_requested = True
                    triggered_stop = True
                    trigger = {
                        "triggered": True,
                        "reason": "phys_free_below_5GiB",
                        "at": sample["at"],
                        "sample": sample,
                    }
                    job_terminate_return = int(kernel32.TerminateJobObject(job, 124))
                    if kernel32.WaitForSingleObject(process, 10000) != WAIT_OBJECT_0:
                        taskkill = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32" / "taskkill.exe"
                        if taskkill.is_file():
                            subprocess.run(
                                [str(taskkill), "/PID", str(child_pid), "/T", "/F"],
                                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL, creationflags=CREATE_NO_WINDOW,
                            )
                        kernel32.WaitForSingleObject(process, 5000)
                    break
                write_monitor()

            if kernel32.WaitForSingleObject(process, 5000) != WAIT_OBJECT_0:
                kernel32.TerminateJobObject(job, 1)
                kernel32.WaitForSingleObject(process, 5000)
            observed_exit_code = process_exit_code(process)
            final_exit_code = EXIT_CODE_THRESHOLD_STOP if stop_requested else observed_exit_code
            exit_code_source = "supervisor-threshold-124" if stop_requested else "child-process"
            status = "stopped-memory-threshold" if stop_requested else "completed"
            if not json_path.is_file():
                status = f"{status}-missing-result-json"
                if final_exit_code == 0:
                    final_exit_code = EXIT_CODE_MISSING_RESULT_JSON
                    exit_code_source = "supervisor-missing-result-json"
            finished_at = iso_now()
            write_text_atomic(exit_path, f"{final_exit_code}\n")
            write_monitor(force=True)
    except Exception:
        status = "supervisor-error"
        finished_at = iso_now()
        error_text = traceback.format_exc()
        try:
            write_text_atomic(error_path, error_text)
        except Exception:
            pass
        final_exit_code = EXIT_CODE_SUPERVISOR_EXCEPTION
        exit_code_source = "supervisor-exception"
        try:
            if job:
                kernel32.TerminateJobObject(job, 1)
        except Exception:
            pass
        try:
            write_text_atomic(exit_path, f"{final_exit_code}\n")
        except Exception:
            pass
        try:
            write_monitor(force=True)
        except Exception:
            pass
        if sys.stderr is not None:
            sys.stderr.write(error_text)
        return EXIT_CODE_SUPERVISOR_EXCEPTION
    finally:
        try:
            if process:
                kernel32.CloseHandle(process)
        except Exception:
            pass
        try:
            if job:
                kernel32.CloseHandle(job)
        except Exception:
            pass

    return final_exit_code


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except SystemExit:
        raise
    except Exception:
        if sys.stderr is not None:
            traceback.print_exc(file=sys.stderr)
        sys.exit(1)
