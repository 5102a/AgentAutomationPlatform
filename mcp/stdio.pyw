import ctypes, msvcrt, os, subprocess, sys
get_handle = ctypes.windll.kernel32.GetStdHandle
get_handle.restype = ctypes.c_void_p
def standard_stream(stream, handle_id, mode):
    if stream is not None:
        return stream
    fd = msvcrt.open_osfhandle(get_handle(handle_id), os.O_BINARY)
    return os.fdopen(fd, mode)
with subprocess.Popen(sys.argv[1:], stdin=standard_stream(sys.stdin,-10,"rb"), stdout=standard_stream(sys.stdout,-11,"wb"), stderr=standard_stream(sys.stderr,-12,"wb"), creationflags=subprocess.CREATE_NO_WINDOW) as process:
    sys.exit(process.wait())
