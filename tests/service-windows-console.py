"""Verify that the live Windows service processes have no attached console."""

import ctypes
from ctypes import wintypes
import json
import sys


class ProcessEntry(ctypes.Structure):
    _fields_ = [
        ("dwSize", wintypes.DWORD),
        ("cntUsage", wintypes.DWORD),
        ("th32ProcessID", wintypes.DWORD),
        ("th32DefaultHeapID", ctypes.c_size_t),
        ("th32ModuleID", wintypes.DWORD),
        ("cntThreads", wintypes.DWORD),
        ("th32ParentProcessID", wintypes.DWORD),
        ("pcPriClassBase", wintypes.LONG),
        ("dwFlags", wintypes.DWORD),
        ("szExeFile", wintypes.WCHAR * 260),
    ]


def main():
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
    kernel.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    for read in (kernel.Process32FirstW, kernel.Process32NextW):
        read.argtypes = [wintypes.HANDLE, ctypes.POINTER(ProcessEntry)]
        read.restype = wintypes.BOOL
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel.AttachConsole.argtypes = [wintypes.DWORD]
    kernel.AttachConsole.restype = wintypes.BOOL

    snapshot = kernel.CreateToolhelp32Snapshot(0x00000002, 0)  # TH32CS_SNAPPROCESS
    if snapshot == ctypes.c_void_p(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    entry = ProcessEntry(dwSize=ctypes.sizeof(ProcessEntry))
    processes = {}
    try:
        if not kernel.Process32FirstW(snapshot, ctypes.byref(entry)):
            raise ctypes.WinError(ctypes.get_last_error())
        while True:
            processes[entry.th32ProcessID] = (entry.th32ParentProcessID, entry.szExeFile)
            if not kernel.Process32NextW(snapshot, ctypes.byref(entry)):
                break
        if ctypes.get_last_error() != 18:  # ERROR_NO_MORE_FILES
            raise ctypes.WinError(ctypes.get_last_error())
    finally:
        kernel.CloseHandle(snapshot)

    roots = {int(pid) for pid in sys.argv[1:]}
    if not roots or not roots.issubset(processes):
        raise RuntimeError(f"Missing managed processes: {sorted(roots - processes.keys())}")
    tree = roots.copy()
    while True:
        children = {pid for pid, (parent, _) in processes.items() if parent in tree} - tree
        if not children:
            break
        tree.update(children)

    kernel.FreeConsole()
    evidence = []
    for pid in sorted(tree):
        if kernel.AttachConsole(pid):
            kernel.FreeConsole()
            raise RuntimeError(f"Process {pid} ({processes[pid][1]}) has an attached console")
        error = ctypes.get_last_error()
        if error != 6:  # ERROR_INVALID_HANDLE: target has no console
            raise ctypes.WinError(error)
        evidence.append({"pid": pid, "image": processes[pid][1], "hasConsole": False})
    print(json.dumps(evidence))


if __name__ == "__main__":
    main()
