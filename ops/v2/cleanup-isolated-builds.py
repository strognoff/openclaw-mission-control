#!/usr/bin/env python3
"""Reclaim only ignored, regenerable build output in isolated Mission Control worktrees."""
import argparse
import fcntl
import os
import shutil
import subprocess
import time
from pathlib import Path
from urllib.parse import urlsplit

RELATIVE = ("node_modules", "apps/dashboard/.next")
MAX_CACHE_BYTES = 8 * 1024 ** 3
REPOSITORY = "strognoff/openclaw-mission-control"

def git(root, *args):
    return subprocess.run(["git", "-C", str(root), *args], text=True,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=8)

def repository_matches(url):
    if url.startswith("git@github.com:"):
        path = url.removeprefix("git@github.com:")
    else:
        p = urlsplit(url)
        if p.scheme not in ("https", "ssh") or p.hostname != "github.com":
            return False
        path = p.path.lstrip("/")
    return path.rstrip("/").removesuffix(".git") == REPOSITORY

def candidate_roots(home):
    parents = ((home / ".openclaw/workspace/.orion-worktrees", "mc-"), (Path("/tmp"), "orion-mc-"))
    for parent, prefix in parents:
        if not parent.is_dir() or parent.is_symlink():
            continue
        for root in parent.iterdir():
            if not root.name.startswith(prefix) or root.is_symlink() or not root.is_dir():
                continue
            if root.resolve() != root or not (root / ".git").exists():
                continue
            actual = git(root, "rev-parse", "--show-toplevel")
            remote = git(root, "remote", "get-url", "origin")
            if actual.returncode == remote.returncode == 0 and actual.stdout.strip() == str(root) and repository_matches(remote.stdout.strip()):
                yield root

def active_paths():
    """Read same-user processes only; unknown process details are treated conservatively."""
    own = os.getuid()
    result = []
    for proc in Path("/proc").iterdir():
        if not proc.name.isdecimal() or int(proc.name) == os.getpid():
            continue
        try:
            if proc.stat().st_uid != own:
                continue
            args = (proc / "cmdline").read_bytes().decode(errors="replace").replace("\x00", " ").strip()
            cwd = str((proc / "cwd").readlink())
            result.append((cwd, args))
        except (FileNotFoundError, ProcessLookupError, PermissionError):
            continue
    return result

def in_use(root, processes):
    prefix = str(root) + "/"
    return any(cwd == str(root) or cwd.startswith(prefix) or prefix in args or str(root) + " " in args
               for cwd, args in processes)

def safe_generated(root, relative):
    path = root / relative
    if not path.is_dir() or path.is_symlink() or path.resolve() != path or os.path.ismount(path):
        return None
    tracked = git(root, "ls-files", "--", relative)
    ignored = git(root, "check-ignore", "--", relative)
    if tracked.returncode or tracked.stdout.strip() or ignored.returncode != 0:
        return None
    return path

def bytes_used(path):
    result = subprocess.run(["du", "-sx", "-B1", str(path)], capture_output=True, text=True, timeout=120)
    if result.returncode:
        return None
    return int(result.stdout.split()[0])

def recently_built(root, path, now, min_age):
    markers = [path, root, root / "node_modules/.package-lock.json", root / "apps/dashboard/.next/BUILD_ID"]
    newest = max(p.stat().st_mtime for p in markers if p.exists())
    return now - newest < min_age * 3600

def main():
    p = argparse.ArgumentParser()
    p.add_argument("--apply", action="store_true", help="otherwise print a dry-run")
    p.add_argument("--min-age-hours", type=float, default=24)
    p.add_argument("--clean-npm-cache", action="store_true", help="clear disposable npm content cache only above cap and no active npm install")
    args = p.parse_args()
    if args.min_age_hours < 0: p.error("minimum age cannot be negative")
    home = Path.home()
    lock = home / ".cache/orion-mc-build-retention.lock"
    lock.parent.mkdir(exist_ok=True)
    fd = os.open(lock, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w") as handle:
        try: fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print("retention already running; skipped"); return
        roots = sorted(candidate_roots(home), key=lambda x: x.stat().st_mtime, reverse=True)
        # Always preserve the newest candidate containing actual dashboard build output.
        latest = next((r for r in roots if (r/"apps/dashboard/.next/BUILD_ID").is_file()), None)
        total = 0; removed = 0
        for root in roots:
            if root == latest or in_use(root, active_paths()):
                print("KEEP active/latest", root.name); continue
            for relative in RELATIVE:
                path = safe_generated(root, relative)
                if path is None or recently_built(root, path, time.time(), args.min_age_hours):
                    continue
                # Re-check the exact target and process use immediately before mutating.
                size = bytes_used(path)
                if size is None or in_use(root, active_paths()) or safe_generated(root, relative) != path:
                    continue
                print("REMOVE" if args.apply else "WOULD REMOVE", root.name, relative, round(size/1024**3, 2), "GiB", flush=True)
                if args.apply: shutil.rmtree(path)
                total += size; removed += 1
        if args.clean_npm_cache:
            cache = home/".npm/_cacache"
            if cache.is_dir() and not cache.is_symlink() and cache.resolve()==cache:
                size=bytes_used(cache)
                # Persistent npm run start does not install packages. Defer on any
                # npm/npx/cache installer or test building from a worktree.
                busy = any("npm install" in arg or "npm ci" in arg or "npm exec" in arg or
                           "npm cache" in arg or "npx " in arg or "next build" in arg or
                           "playwright test" in arg for _,arg in active_paths())
                if size is not None and size > MAX_CACHE_BYTES and not busy:
                    print("CLEAN NPM CONTENT CACHE" if args.apply else "WOULD CLEAN NPM CONTENT CACHE", round(size/1024**3,2), "GiB", flush=True)
                    if args.apply:
                        subprocess.run(["npm", "cache", "clean", "--force", "--cache", str(home/".npm")], check=True, timeout=600)
                    total+=size
                elif busy: print("KEEP npm cache: installer/build active")
        print("TOTAL", "removed" if args.apply else "eligible", round(total/1024**3, 2), "GiB", removed, "generated directories")

if __name__ == "__main__":
    main()
