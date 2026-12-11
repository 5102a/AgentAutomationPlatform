import ctypes, msvcrt, os, subprocess, sys

kernel32 = ctypes.windll.kernel32
kernel32.GetStdHandle.argtypes = [ctypes.c_uint32]
kernel32.GetStdHandle.restype = ctypes.c_void_p
kernel32.CreateJobObjectW.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p]
kernel32.CreateJobObjectW.restype = ctypes.c_void_p
kernel32.SetInformationJobObject.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p, ctypes.c_uint32]
kernel32.SetInformationJobObject.restype = ctypes.c_int
kernel32.AssignProcessToJobObject.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
kernel32.AssignProcessToJobObject.restype = ctypes.c_int
kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
kernel32.CloseHandle.restype = ctypes.c_int

INVALID_HANDLES = {None, 0, -1, 0xFFFFFFFF, (1 << 64) - 1}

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

def standard_stream(stream, handle_id, mode):
    if stream is not None:
        return stream
    handle = kernel32.GetStdHandle(ctypes.c_uint32(handle_id))
    if handle in INVALID_HANDLES:
        return subprocess.DEVNULL
    try:
        fd = msvcrt.open_osfhandle(int(handle), os.O_BINARY)
        return os.fdopen(fd, mode)
    except OSError:
        return subprocess.DEVNULL

def attach_kill_on_close_job(proc):
    job = kernel32.CreateJobObjectW(None, None)
    if job in INVALID_HANDLES:
        return None
    limits = _ExtendedLimits()
    limits.BasicLimitInformation.LimitFlags = 0x00002000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if not kernel32.SetInformationJobObject(job, 9, ctypes.byref(limits), ctypes.sizeof(limits)):
        kernel32.CloseHandle(job)
        return None
    if not kernel32.AssignProcessToJobObject(job, ctypes.c_void_p(int(proc._handle))):
        kernel32.CloseHandle(job)
        return None
    return job

job_handle = None
try:
    with subprocess.Popen(
        sys.argv[1:],
        stdin=standard_stream(sys.stdin, -10, "rb"),
        stdout=standard_stream(sys.stdout, -11, "wb"),
        stderr=standard_stream(sys.stderr, -12, "wb"),
        creationflags=subprocess.CREATE_NO_WINDOW,
    ) as process:
        job_handle = attach_kill_on_close_job(process)
        sys.exit(process.wait())
finally:
    if job_handle not in INVALID_HANDLES:
        kernel32.CloseHandle(job_handle)
