#!/usr/bin/env python3
"""Compatibility entry point for memory-lifecycle installers.

Auto-detects the target environment and forwards:
  ~/.claude/settings.json exists  -> Claude Code installer (.claude/install.py)
  else $CODEX_HOME / ~/.codex     -> Codex installer (.codex/install.py)
  else ~/.zcode exists            -> ZCode installer (.zcode/install.py)
Use --claude / --codex / --zcode to force a specific end. With no target,
prints usage.

Use --dsh [--profile web] to install the DSH bundles (hook + bridge) into a
dsh profile. This is NOT auto-detected (dsh coexists with the other ends).
"""

import argparse
import json
import os
import shutil
import subprocess
import sys

SKILL_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _run(installer_path):
    print(f"Forwarding to {installer_path}")
    return subprocess.call([sys.executable, installer_path])


def dsh_profile_path(profile, env=None):
    """Path to a dsh profile dir: $DSH_HOME/profiles/<name>, else ~/.dsh/profiles/<name>."""
    env = env if env is not None else os.environ
    dsh_home = env.get("DSH_HOME")
    if dsh_home:
        base = os.path.expanduser(dsh_home)
    else:
        user_home = env.get("HOME") or env.get("USERPROFILE") or os.path.expanduser("~")
        base = os.path.join(os.path.expanduser(user_home), ".dsh")
    return os.path.join(base, "profiles", profile)


def profile_has_dsh_mnemon(profile_dir):
    """True when the profile package.json already lists dsh-mnemon as a dependency or bundle."""
    pkg_path = os.path.join(profile_dir, "package.json")
    if not os.path.exists(pkg_path):
        return False
    try:
        with open(pkg_path, encoding="utf-8") as f:
            pkg = json.load(f)
    except (ValueError, OSError):
        return False
    deps = pkg.get("dependencies") or {}
    bundles = (pkg.get("dsh") or {}).get("profile", {}).get("bundles") or []
    return "dsh-mnemon" in deps or "dsh-mnemon" in bundles

def mnemon_cli_path(env=None):
    """Locate the mnemon CLI the same way the bridge's findMnemonCommand does.

    The bridge (`.dsh/bridge/lib/cli.js`) does not rely on PATH alone — it also
    checks the MNEMON_CLI_PATH override and common install roots (Go bin,
    homebrew, etc.). This keeps the --dsh preflight from false-failing when
    mnemon is installed but not on PATH (e.g. ~/go/bin/mnemon.exe on Windows).
    Returns the executable path, or None.
    """
    env = env if env is not None else os.environ

    def executable(path):
        if os.name == "nt":
            return os.path.isfile(path)
        return os.path.isfile(path) and os.access(path, os.X_OK)

    # 1. explicit MNEMON_CLI_PATH override
    env_path = (env.get("MNEMON_CLI_PATH") or "").strip()
    if env_path:
        env_path = os.path.expanduser(env_path)
        if executable(env_path):
            return env_path

    # 2. PATH (shutil.which already honors PATHEXT on Windows)
    found = shutil.which("mnemon", path=env.get("PATH") or env.get("Path") or "")
    if found:
        return found

    # 3. common install roots (mirrors bridge findMnemonCommand)
    home = os.path.expanduser(env.get("HOME") or env.get("USERPROFILE") or "~")
    candidates = []
    if os.name == "nt":
        gobin = (env.get("GOBIN") or "").strip()
        if gobin and os.path.isabs(gobin):
            candidates.append(os.path.join(gobin, "mnemon.exe"))
        gopath = (env.get("GOPATH") or "").strip()
        go_root = gopath.split(os.pathsep)[0] if gopath else os.path.join(home, "go")
        candidates.append(os.path.join(go_root, "bin", "mnemon.exe"))
        local_app_data = (env.get("LOCALAPPDATA") or "").strip()
        if local_app_data and os.path.isabs(local_app_data):
            candidates.append(os.path.join(local_app_data, "Programs", "mnemon", "mnemon.exe"))
        program_files = (env.get("ProgramFiles") or "").strip()
        if program_files and os.path.isabs(program_files):
            candidates.append(os.path.join(program_files, "mnemon", "mnemon.exe"))
    else:
        for p in ("~/.local/bin/mnemon", "/opt/homebrew/bin/mnemon", "/usr/local/bin/mnemon", "/usr/bin/mnemon"):
            candidates.append(os.path.expanduser(p))
    for candidate in candidates:
        if executable(candidate):
            return candidate
    return None


def _install_dsh(profile):
    """Install the memory-lifecycle DSH bundles (hook + bridge) into a dsh profile.

    Blocking preconditions (fail with an actionable message, not silently):
      1. the mnemon CLI must be discoverable (PATH, MNEMON_CLI_PATH, or common install roots);
      2. dsh-mnemon must already be a dependency of the profile (it provides the
         Memory Space the bridge syncs into).
    """
    if mnemon_cli_path() is None:
        print("ERROR: mnemon CLI not found (checked PATH, MNEMON_CLI_PATH, and common install roots).", file=sys.stderr)
        print("  Install it first (the bridge invokes mnemon import/link/forget).", file=sys.stderr)
        return 1

    profile_dir = dsh_profile_path(profile)
    if not profile_has_dsh_mnemon(profile_dir):
        print(f"ERROR: profile {profile!r} has no dsh-mnemon dependency.", file=sys.stderr)
        print(f"  Install it first: dsh plugin --profile {profile} add dsh-mnemon", file=sys.stderr)
        print("  dsh-mnemon provides the Memory Space the bridge syncs into.", file=sys.stderr)
        return 1

    dsh = shutil.which("dsh")
    if dsh is None:
        print("ERROR: dsh CLI not found on PATH.", file=sys.stderr)
        return 1

    hook = os.path.join(SKILL_ROOT, ".dsh")
    bridge = os.path.join(SKILL_ROOT, ".dsh", "bridge")
    print(f"Installing into dsh profile {profile!r}:")
    print(f"  {dsh} plugin --profile {profile} add link:{hook}")
    rc = subprocess.call([dsh, "plugin", "--profile", profile, "add", f"link:{hook}"])
    if rc != 0:
        print("ERROR: failed to install the .dsh hook bundle.", file=sys.stderr)
        return rc
    if os.path.isdir(bridge):
        print(f"  {dsh} plugin --profile {profile} add link:{bridge}")
        rc = subprocess.call([dsh, "plugin", "--profile", profile, "add", f"link:{bridge}"])
        if rc != 0:
            print("ERROR: failed to install the bridge bundle.", file=sys.stderr)
            return rc
    else:
        print("  (bridge/ not found in this checkout; expected only in the monorepo layout)", file=sys.stderr)
    print("Done. Restart the dsh web profile for the new bundles to take effect.")
    return 0


def common_codex_home():
    env = os.environ.get("CODEX_HOME")
    if env:
        return os.path.expanduser(env)
    return os.path.expanduser("~/.codex")


def main():
    parser = argparse.ArgumentParser(description="memory-lifecycle installer (compat entry)")
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--claude", action="store_true", help="Force the Claude Code installer")
    group.add_argument("--codex", action="store_true", help="Force the Codex installer")
    group.add_argument("--zcode", action="store_true", help="Force the ZCode installer")
    group.add_argument("--dsh", action="store_true", help="Install the DSH bundles (hook + bridge) into a dsh profile")
    parser.add_argument("--profile", default="web", help="dsh profile name for --dsh (default: web)")
    args = parser.parse_args()

    if args.dsh:
        return _install_dsh(args.profile)

    claude_installer = os.path.join(SKILL_ROOT, ".claude", "install.py")
    codex_installer = os.path.join(SKILL_ROOT, ".codex", "install.py")
    zcode_installer = os.path.join(SKILL_ROOT, ".zcode", "install.py")

    if args.claude:
        return _run(claude_installer)
    if args.codex:
        return _run(codex_installer)
    if args.zcode:
        return _run(zcode_installer)

    if os.path.exists(os.path.expanduser("~/.claude/settings.json")):
        return _run(claude_installer)

    if os.path.isdir(common_codex_home()):
        return _run(codex_installer)

    if os.path.isdir(os.path.expanduser("~/.zcode")):
        return _run(zcode_installer)

    print("No target environment detected (no ~/.claude/settings.json, no Codex home, no ~/.zcode).")
    print("Usage:")
    print(f"  python {claude_installer}   # Claude Code")
    print(f"  python {codex_installer}    # Codex")
    print(f"  python {zcode_installer}    # ZCode")
    print(f"  python {os.path.join(SKILL_ROOT, 'scripts', 'install.py')} --dsh [--profile web]   # DSH")
    return 1


if __name__ == "__main__":
    sys.exit(main())
