"""Run a command so that a timeout stops everything it started, and delete trees Git has written.

subprocess.run(timeout=...) kills only the process it started. An agent CLI runs below Bash, so it
would keep running, keep using tokens and keep the output pipes open, which blocks the caller too.
"""
from __future__ import annotations

import os
import shutil
import signal
import stat
import subprocess
import sys
import threading
from pathlib import Path

_running: set[_Tree] = set()
_lock = threading.Lock()
_stopping = False


class _Tree:
    """A process and all its descendants: a process group on POSIX, a job object on Windows."""

    def __init__(self, cmd: list[str], env: dict[str, str] | None) -> None:
        self.job = None
        options = {"start_new_session": True}
        if os.name == "nt":
            # Suspended until it is in the job, so that no child can start outside it. A job is needed
            # because Git Bash processes do not keep the parent IDs that `taskkill /T` follows.
            options = {"creationflags": 0x00000004}  # CREATE_SUSPENDED
        self.process = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                                        encoding="utf-8", errors="replace", env=env, **options)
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
        self.job = kernel.CreateJobObjectW(None, None)
        handle = int(self.process._handle)
        if not self.job or not kernel.AssignProcessToJobObject(self.job, handle):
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


def run_tree(cmd: list[str], timeout: float, env: dict[str, str] | None = None) -> subprocess.CompletedProcess:
    """Like subprocess.run with captured UTF-8 text, but a timeout stops the whole process tree."""
    with _lock:
        if _stopping:
            raise OSError("the review is being stopped")
        tree = _Tree(cmd, env)
        _running.add(tree)
    try:
        try:
            out, err = tree.process.communicate(timeout=timeout)
        except BaseException:
            tree.kill()
            tree.process.communicate()
            raise
        return subprocess.CompletedProcess(cmd, tree.process.returncode, out, err)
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


def stop_on_signals() -> None:
    """Ctrl-C and SIGTERM stop the agents too; in their own sessions they do not get the signal themselves."""
    def handler(signum, frame):
        stop_all()
        raise KeyboardInterrupt
    signal.signal(signal.SIGINT, handler)
    signal.signal(signal.SIGTERM, handler)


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
