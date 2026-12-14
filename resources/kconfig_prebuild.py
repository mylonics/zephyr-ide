#!/usr/bin/env python3
# Copyright 2026 mylonics
# Author Rijesh Augustine
# SPDX-License-Identifier: Apache-2.0
"""
kconfig_prebuild.py - generate the files Zephyr's Kconfig tree needs when no
build exists yet ("all hardware" mode for the Kconfig language server).

Zephyr's root Kconfig sources files that CMake generates during configure
(board/SoC/arch lists, module Kconfig paths, devicetree-derived symbols).
This script generates the same files for *every* board, SoC and module,
mirroring what Zephyr's own CI compliance check does
(scripts/ci/check_compliance.py, KconfigCheck.parse_kconfig), so the full
symbol tree can be parsed before the first build.

usage: kconfig_prebuild.py ZEPHYR_BASE OUT_DIR [--west-topdir DIR] [--force]

Prints one JSON object on stdout:
    {"env": {...}, "cached": bool, "boards": N, "socs": N, "modules": N,
     "warnings": [...], "timings": {"modules": s, "boards": s, "devicetree": s}}
("timings" only when the inputs were generated, not reused.)
Exit status 2 means the Zephyr tree is too old for this mode (no hardware
model v2 scripts); the caller falls back to syntax-only support.

Runs Zephyr's scripts (list_boards, list_hardware, zephyr_module,
gen_driver_kconfig_dts) with the interpreter it was started with, which is
the Zephyr venv's Python when launched by the language server.
"""

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path
from typing import Dict, List

STAMP_VERSION = 1


def _git_head(repo: Path) -> str:
    """Commit of a git checkout without running git (best effort)."""
    git = repo / ".git"
    try:
        if git.is_file():  # worktree / submodule: "gitdir: <path>"
            git = (repo / git.read_text().split(":", 1)[1].strip()).resolve()
        head = (git / "HEAD").read_text().strip()
        if not head.startswith("ref:"):
            return head
        ref = head.split(" ", 1)[1]
        ref_file = git / ref
        if ref_file.is_file():
            return ref_file.read_text().strip()
        packed = git / "packed-refs"
        if packed.is_file():
            for line in packed.read_text().splitlines():
                if line.endswith(" " + ref):
                    return line.split(" ", 1)[0]
    except OSError:
        pass
    return ""


def _mtime(path: Path) -> float:
    try:
        return path.stat().st_mtime
    except OSError:
        return 0.0


def _west_manifest_files(topdir: Path) -> List[Path]:
    """The manifest file named in .west/config (if any)."""
    config = topdir / ".west" / "config"
    try:
        text = config.read_text()
    except OSError:
        return []
    path = re.search(r"^\s*path\s*=\s*(.+)$", text, re.MULTILINE)
    name = re.search(r"^\s*file\s*=\s*(.+)$", text, re.MULTILINE)
    if not path:
        return []
    return [topdir / path.group(1).strip() / (name.group(1).strip() if name else "west.yml")]


def _stamp(zephyr_base: Path, topdir: Path) -> str:
    """Changes when the set of boards, SoCs, bindings or modules can change."""
    parts = [str(STAMP_VERSION), str(zephyr_base), _git_head(zephyr_base),
             str(_mtime(zephyr_base / "VERSION"))]
    if topdir:
        parts += [str(_mtime(topdir / ".west" / "config"))]
        parts += [f"{p}:{_mtime(p)}" for p in _west_manifest_files(topdir)]
    return hashlib.sha256("\n".join(parts).encode()).hexdigest()


def _setting_roots(settings_file: Path, root: str) -> List[Path]:
    """Roots (board/soc/arch/dts) contributed by modules; see zephyr_module.py."""
    out: List[Path] = []
    try:
        lines = settings_file.read_text().splitlines()
    except OSError:
        return out
    prefix = f'"{root.upper()}_ROOT":'
    for line in lines:
        if line.startswith(prefix):
            out.append(Path(line[len(prefix):].strip().strip('"')))
    return out


def _write(path: Path, lines: List[str]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(lines), encoding="utf-8")


def _modules(zb: Path, out: Path, topdir: Path, warnings: List[str]) -> int:
    """Generates Kconfig.modules & friends with Zephyr's zephyr_module.py."""
    modules_file = out / "Kconfig.modules"
    cmd = [sys.executable, str(zb / "scripts" / "zephyr_module.py"),
           "--zephyr-base", str(zb),
           "--kconfig-out", str(modules_file),
           "--sysbuild-kconfig-out", str(out / "Kconfig.sysbuild.modules"),
           "--settings-out", str(out / "settings_file.txt")]
    env = dict(os.environ, ZEPHYR_BASE=str(zb))
    try:
        subprocess.run(cmd, check=True, cwd=str(topdir or zb), env=env, stdin=subprocess.DEVNULL,
                       stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=120)
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired, OSError) as exc:
        detail = getattr(exc, "output", b"") or b""
        warnings.append("Module discovery failed; module symbols are unavailable: "
                        + (detail.decode("utf-8", "replace").strip()[-400:] or str(exc)))
        for name in ("Kconfig.modules", "Kconfig.sysbuild.modules", "settings_file.txt",
                     "kconfig_module_dirs.env"):
            (out / name).write_text("")
        return 0

    # Modules whose Kconfig lives in zephyr/modules/<name>/Kconfig are
    # referenced as $(ZEPHYR_<NAME>_KCONFIG), a variable CMake normally
    # sets.  Define them as Kconfig preprocessor variables, as the compliance
    # check does.
    content = modules_file.read_text(encoding="utf-8")
    defs = []
    modules_dir = zb / "modules"
    if modules_dir.is_dir():
        for name in sorted(os.listdir(modules_dir)):
            kconfig = modules_dir / name / "Kconfig"
            if kconfig.is_file():
                var = "ZEPHYR_" + re.sub(r"[^a-zA-Z0-9]", "_", name).upper() + "_KCONFIG"
                defs.append(f"{var} = {kconfig.as_posix()}\n")
    modules_file.write_text("".join(defs) + content, encoding="utf-8")
    return len(re.findall(r'^menu "', content, re.MULTILINE))


def _hardware(zb: Path, out: Path) -> Dict[str, int]:
    """Board/SoC/arch Kconfig lists for every board (hardware model v2)."""
    sys.path.insert(0, str(zb / "scripts"))
    import list_boards  # type: ignore  # noqa: E402
    import list_hardware  # type: ignore  # noqa: E402

    settings = out / "settings_file.txt"
    board_roots = [zb] + _setting_roots(settings, "board")
    soc_roots = [zb] + _setting_roots(settings, "soc")
    arch_roots = [zb] + _setting_roots(settings, "arch")

    args = argparse.Namespace(board_roots=board_roots, soc_roots=soc_roots,
                              board=None, board_dir=[])
    boards = list(list_boards.find_v2_boards(args).values())
    norm = lambda s: re.sub(r"[^a-zA-Z0-9_]", "_", s).upper()  # noqa: E731

    _write(out / "boards" / "Kconfig.defconfig",
           [f'osource "{(d / "Kconfig.defconfig").as_posix()}"\n' for b in boards for d in b.directories])
    _write(out / "boards" / "Kconfig.sysbuild",
           [f'osource "{(d / "Kconfig.sysbuild").as_posix()}"\n' for b in boards for d in b.directories])
    lines = []
    for b in boards:
        lines.append(f"config  BOARD_{norm(b.name)}\n\t bool\n")
        for q in list_boards.board_v2_qualifiers(b):
            lines.append(f"config  BOARD_{norm(b.name + '/' + q)}\n\t bool\n")
        lines.append(f'source "{(b.directories[0] / ("Kconfig." + b.name)).as_posix()}"\n')
        for d in b.directories[1:]:
            lines.append(f'osource "{(d / ("Kconfig." + b.name)).as_posix()}"\n')
    _write(out / "boards" / "Kconfig.boards", lines)
    _write(out / "boards" / "Kconfig",
           [f'osource "{(d / "Kconfig").as_posix()}"\n' for b in boards for d in b.directories])

    systems = list_hardware.find_v2_systems(argparse.Namespace(soc_roots=soc_roots))
    folders = sorted({f for s in systems.get_socs() for f in s.folder})
    _write(out / "soc" / "Kconfig.defconfig",
           [f'osource "{Path(f, "Kconfig.defconfig").as_posix()}"\n' for f in folders])
    _write(out / "soc" / "Kconfig.sysbuild",
           [f'osource "{Path(f, "Kconfig.sysbuild").as_posix()}"\n' for f in folders])
    _write(out / "soc" / "Kconfig.soc", [f'source "{Path(f, "Kconfig.soc").as_posix()}"\n' for f in folders])
    _write(out / "soc" / "Kconfig", [f'source "{Path(f, "Kconfig").as_posix()}"\n' for f in folders])

    archs = list_hardware.find_v2_archs(argparse.Namespace(arch_roots=arch_roots, arch=None))
    _write(out / "arch" / "Kconfig",
           [f'source "{(Path(a["path"]) / "Kconfig").as_posix()}"\n' for a in archs["archs"]])
    return {"boards": len(boards), "socs": len(folders)}


def _devicetree(zb: Path, out: Path, warnings: List[str]) -> None:
    """DT_HAS_*_ENABLED / DT_COMPAT_* symbols for every binding."""
    bindings = [zb / "dts" / "bindings"]
    bindings += [p / "dts" / "bindings" for p in _setting_roots(out / "settings_file.txt", "dts")]
    cmd = [sys.executable, str(zb / "scripts" / "dts" / "gen_driver_kconfig_dts.py"),
           "--kconfig-out", str(out / "Kconfig.dts"), "--bindings-dirs",
           *[str(b) for b in bindings if b.is_dir()]]
    try:
        subprocess.run(cmd, check=True, stdin=subprocess.DEVNULL,
                       stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=120)
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired, OSError) as exc:
        warnings.append(f"Devicetree symbols unavailable: {exc}")
        (out / "Kconfig.dts").write_text("")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("zephyr_base")
    parser.add_argument("out_dir")
    parser.add_argument("--west-topdir", default="")
    parser.add_argument("--force", action="store_true")
    args = parser.parse_args()

    zb = Path(args.zephyr_base).resolve()
    out = Path(args.out_dir).resolve()
    topdir = Path(args.west_topdir).resolve() if args.west_topdir else None
    if topdir is not None and not (topdir / ".west").is_dir():
        topdir = None

    required = [zb / "Kconfig", zb / "scripts" / "list_boards.py",
                zb / "scripts" / "list_hardware.py", zb / "scripts" / "zephyr_module.py"]
    if not all(p.is_file() for p in required):
        print(json.dumps({"error": "Zephyr tree has no hardware model v2 scripts"}))
        return 2

    env = {
        "ZEPHYR_BASE": str(zb), "srctree": str(zb),
        "SOC_DIR": "soc/", "ARCH_DIR": "arch/", "BOARD": "boards", "ARCH": "*",
        "KCONFIG_BINARY_DIR": str(out), "KCONFIG_BOARD_DIR": str(out / "boards"),
        "HWM_SCHEME": "v2", "DEVICETREE_CONF": "dummy", "GENERATED_DTS_BOARD_CONF": "dummy",
        "TOOLCHAIN_HAS_NEWLIB": "y",
    }

    stamp = _stamp(zb, topdir)
    stamp_file = out / "stamp.json"
    result: Dict = {"cached": False, "warnings": []}
    try:
        previous = json.loads(stamp_file.read_text())
    except (OSError, ValueError):
        previous = {}
    if not args.force and previous.get("stamp") == stamp:
        result.update(previous.get("summary", {}))
        result["cached"] = True
    else:
        out.mkdir(parents=True, exist_ok=True)
        warnings: List[str] = []
        timings: Dict[str, float] = {}
        started = time.monotonic()

        def lap(step: str) -> None:
            nonlocal started
            now = time.monotonic()
            timings[step] = round(now - started, 2)
            started = now

        modules = _modules(zb, out, topdir, warnings)
        lap("modules")
        summary = _hardware(zb, out)
        lap("boards")
        _devicetree(zb, out, warnings)
        lap("devicetree")
        summary.update({"modules": modules, "warnings": warnings})
        stamp_file.write_text(json.dumps({"stamp": stamp, "summary": summary}))
        result.update(summary)
        result["timings"] = timings

    # ZEPHYR_<NAME>_MODULE_DIR variables for the module Kconfig files.
    try:
        for line in (out / "kconfig_module_dirs.env").read_text().splitlines():
            key, sep, value = line.partition("=")
            if sep and key.strip():
                env[key.strip()] = value.strip()
    except OSError:
        pass
    result["env"] = env
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    sys.exit(main())
