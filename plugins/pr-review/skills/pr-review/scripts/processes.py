"""Run a command so that a timeout stops everything it started, and delete trees Git has written.

subprocess.run(timeout=...) kills only the process it started. What an agent CLI has started would
keep running, keep using tokens and keep the output pipes open, which blocks the caller too.
"""
from __future__ import annotations

import os
import shutil
import signal
import stat
import subprocess
import sys
import threading
import time
from pathlib import Path

_running: set[_Tree] = set()
_lock = threading.Lock()
_stopping = False


class _Tree:
    """A process and all its descendants: a process group on POSIX, a job object on Windows."""

    def __init__(self, cmd: list[str], env: dict[str, str] | None, cwd: Path | None, log) -> None:
        self.job = None
        options = {"start_new_session": True}
        if os.name == "nt":
            # Suspended until it is in the job, so that no child can start outside it. A job is needed
            # because Git Bash processes do not keep the parent IDs that `taskkill /T` follows.
            options = {"creationflags": 0x00000004}  # CREATE_SUSPENDED
        self.process = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=log or subprocess.PIPE,
                                        stderr=subprocess.STDOUT if log else subprocess.PIPE, text=True,
                                        encoding="utf-8", errors="replace", env=env, cwd=cwd, **options)
        if os.name == "nt":
            try:
                self._contain()
            except BaseException:
                self.process.kill()
                self.process.communicate()
                self.close()
                raise

    def _contain(self) -> None:
        import ctypes
        from ctypes import wintypes
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.CreateJobObjectW.restype = wintypes.HANDLE
        kernel.CreateJobObjectW.argtypes = [wintypes.LPVOID, wintypes.LPCWSTR]
        kernel.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
        kernel.TerminateJobObject.argtypes = [wintypes.HANDLE, wintypes.UINT]
        kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        self.kernel = kernel
        kernel.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, wintypes.LPVOID, wintypes.DWORD]

        class Limits(ctypes.Structure):  # JOBOBJECT_EXTENDED_LIMIT_INFORMATION
            _fields_ = [("times", ctypes.c_int64 * 2), ("flags", wintypes.DWORD), ("working_set", ctypes.c_size_t * 2),
                        ("processes", wintypes.DWORD), ("affinity", ctypes.c_size_t), ("classes", wintypes.DWORD * 2),
                        ("io", ctypes.c_uint64 * 6), ("memory", ctypes.c_size_t * 4)]

        # Windows closes the job when this process ends in any way, and then stops the agents too.
        limits = Limits(flags=0x2000)  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        self.job = kernel.CreateJobObjectW(None, None)
        handle = int(self.process._handle)
        if (not self.job or not kernel.SetInformationJobObject(self.job, 9, ctypes.byref(limits), ctypes.sizeof(limits))
                or not kernel.AssignProcessToJobObject(self.job, handle)):
            raise ctypes.WinError(ctypes.get_last_error())
        resume = ctypes.WinDLL("ntdll").NtResumeProcess
        resume.argtypes = [wintypes.HANDLE]
        if resume(handle) != 0:
            raise OSError("could not resume the process")

    def kill(self) -> None:
        if os.name == "nt":
            if self.job:
                self.kernel.TerminateJobObject(self.job, 1)
            return
        try:
            os.killpg(self.process.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass  # already gone

    def close(self) -> None:
        if self.job:
            self.kernel.CloseHandle(self.job)
            self.job = None


def run_tree(cmd: list[str], timeout: float, env: dict[str, str] | None = None, cwd: Path | None = None,
             log: Path | None = None) -> subprocess.CompletedProcess:
    """Like subprocess.run with captured UTF-8 text, but a timeout stops the whole process tree.

    With `log`, all output goes to that file as it is written.
    """
    if log:
        with log.open("wb") as handle:
            return _run(cmd, timeout, env, cwd, handle)
    return _run(cmd, timeout, env, cwd, None)


def _run(cmd, timeout, env, cwd, log) -> subprocess.CompletedProcess:
    with _lock:
        if _stopping:
            raise OSError("the review is being stopped")
        tree = _Tree(cmd, env, cwd, log)
        _running.add(tree)
    if _stopping:  # stop_all ran while the process was being created, and missed it
        tree.kill()
    try:
        try:
            out, err = tree.process.communicate(timeout=timeout)
        except BaseException as error:
            tree.kill()
            out, err = tree.process.communicate()
            if isinstance(error, subprocess.TimeoutExpired):
                error.output, error.stderr = out, err  # as text; what was printed may tell why it took so long
            raise
        return subprocess.CompletedProcess(cmd, tree.process.returncode, out or "", err or "")
    finally:
        with _lock:
            _running.discard(tree)
            tree.close()


def stop_all() -> None:
    """Stop every running tree and refuse new ones. Only processes started by run_tree are affected."""
    global _stopping
    _stopping = True
    for tree in list(_running):
        tree.kill()


def pause(seconds: float) -> bool:
    """Wait; return False as soon as the review is being stopped, so that waiting never delays an interrupt."""
    end = time.monotonic() + seconds
    while not _stopping and time.monotonic() < end:
        time.sleep(min(0.25, max(0.0, end - time.monotonic())))
    return not _stopping


def stop_on_signals() -> None:
    """Ctrl-C, SIGTERM and a closed terminal stop the agents too; in their own sessions they get no signal."""
    def handler(signum, frame):
        stop_all()
        raise KeyboardInterrupt
    for name in ("SIGINT", "SIGTERM", "SIGHUP"):  # Windows has no SIGHUP
        number = getattr(signal, name, None)
        # An ignored signal stays ignored: nohup relies on that to keep a review running.
        if number is not None and signal.getsignal(number) != signal.SIG_IGN:
            signal.signal(number, handler)


def remove_tree(path: Path) -> bool:
    """Delete a directory, including Git's read-only object files. Returns whether it is gone.

    Windows refuses to delete a read-only file, and Git writes every object and pack read-only.
    """
    def retry(function, name, _error):
        try:
            if os.name == "nt" and not os.path.islink(name):  # chmod would follow a link out of the tree
                os.chmod(name, stat.S_IWRITE)
                function(name)
        except OSError:
            pass  # keep deleting the rest; the return value reports what is left

    if os.path.lexists(path):
        shutil.rmtree(path, **{"onexc" if sys.version_info >= (3, 12) else "onerror": retry})
    return not os.path.lexists(path)
