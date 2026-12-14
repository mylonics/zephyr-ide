#!/usr/bin/env python3
# Copyright 2026 mylonics
# Author Rijesh Augustine
# SPDX-License-Identifier: Apache-2.0
"""
kconfig_lsp.py - Kconfig language server for Zephyr IDE.

Speaks the Language Server Protocol over stdio and uses only the Python
standard library plus `kconfiglib` (already part of the Zephyr venv).  The
Kconfig tree is loaded with the same code the Kconfig dashboard uses
(`kconfig_helper.Session`), so the editor and the dashboard always agree on
the build environment (BOARD, ARCH, module Kconfig paths, devicetree, ...).

Documents served
----------------
- Configuration fragments (`prj.conf`, `boards/*.conf`, `*_defconfig`,
  `zephyr/.config`): completion of symbol names and values, hover,
  go-to-definition and diagnostics.
- Kconfig sources (`Kconfig`, `Kconfig.*`): completion, hover,
  go-to-definition (symbols and `source` statements) and find-references.
- Workspace symbol search over every symbol in the tree.

Build context
-------------
The client supplies the active build through `initializationOptions.context`
and the custom `zephyr-ide/kconfig/setContext` notification:

    {
      "label": "app/build",            # shown in hovers and the status item
      "kconfigRoot": "/.../Kconfig",   # root Kconfig file
      "env": {...},                    # env derived from CMakeCache.txt
      "dotConfig": "/.../zephyr/.config",
      "buildDir": "/.../build",
      "appDir": "/.../app",
      "confFiles": ["/.../prj.conf", ...]
    }

`zephyr-ide/kconfig/reload` re-parses the current context.  The server
reports progress with the `zephyr-ide/kconfig/status` notification:
    {"state": "loading" | "ready" | "error" | "idle", "message", "label", "symbols"}

Parsing a full Zephyr tree takes a few seconds, so it runs on a worker
thread; requests that arrive meanwhile are answered from the previous tree
(or with empty results before the first load completes).
"""

import collections
import gc
import itertools
import json
import os
import queue
import re
import subprocess
import sys
import threading
import time
import traceback
import urllib.parse
from typing import Any, Dict, List, Optional, Tuple

# LSP traffic owns the real stdout.  Anything else that prints (kconfiglib
# warnings, stray prints in kconfigfunctions, ...) is redirected to stderr so
# it cannot corrupt the protocol stream.
_STDOUT = sys.stdout.buffer
_STDIN = sys.stdin.buffer
sys.stdout = sys.stderr

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import kconfig_helper as helper  # noqa: E402

SERVER_NAME = "zephyr-ide-kconfig"
SERVER_VERSION = "0.1.0"

STATUS_NOTIFICATION = "zephyr-ide/kconfig/status"
SET_CONTEXT_NOTIFICATION = "zephyr-ide/kconfig/setContext"
RELOAD_NOTIFICATION = "zephyr-ide/kconfig/reload"

# LSP constants
SEV_ERROR, SEV_WARNING, SEV_INFO = 1, 2, 3
CIK_PROPERTY, CIK_VALUE, CIK_KEYWORD, CIK_ENUM_MEMBER = 10, 12, 14, 20
SK_CONSTANT = 14
INSERT_SNIPPET = 2

# Completion lists are filtered on the server and capped: a full Zephyr tree
# has ~18k assignable symbols (~7 MiB of JSON if sent at once).  When the cap
# is hit the list is marked incomplete and VS Code asks again as the user
# types.
COMPLETION_LIMIT = 200
# Files whose lines are kept for locating names in definitions/workspace
# symbols.  Find-references streams files instead of caching them.
FILE_CACHE_SIZE = 64

KCONFIG_KEYWORDS = [
    "config", "menuconfig", "configdefault", "choice", "endchoice", "menu",
    "endmenu", "if", "endif", "source", "rsource", "osource", "orsource",
    "comment", "mainmenu", "bool", "tristate", "int", "hex", "string",
    "prompt", "default", "def_bool", "def_tristate", "def_int", "def_hex",
    "def_string", "depends on", "select", "imply", "range", "help",
    "visible if", "option", "modules", "transitional",
]

_CONF_ASSIGN_RE = re.compile(r"^(\s*)(CONFIG_([A-Za-z0-9_]+))\s*=\s*(.*?)\s*$")
_CONF_UNSET_RE = re.compile(r"^(\s*)#\s*(CONFIG_([A-Za-z0-9_]+)) is not set\s*$")
_IDENT_CHARS = re.compile(r"[A-Za-z0-9_]")
_SOURCE_RE = re.compile(r'^\s*(o?r?source)\s+"([^"]+)"')
_VAR_RE = re.compile(r"\$\(([A-Za-z0-9_]+)\)")


# ---------------------------------------------------------------------------
# Paths and URIs
# ---------------------------------------------------------------------------

def uri_to_path(uri: str) -> str:
    parsed = urllib.parse.urlparse(uri)
    path = urllib.parse.unquote(parsed.path)
    if os.name == "nt" and re.match(r"^/[A-Za-z]:", path):
        path = path[1:]
    return os.path.normpath(path)


def path_to_uri(path: str) -> str:
    path = os.path.abspath(path)
    if os.name == "nt":
        path = "/" + path.replace("\\", "/")
    return "file://" + urllib.parse.quote(path, safe="/:")


def norm(path: str) -> str:
    return os.path.normcase(os.path.normpath(os.path.abspath(path)))


def is_under(path: str, directory: Optional[str]) -> bool:
    if not directory:
        return False
    p, d = norm(path), norm(directory)
    return p == d or p.startswith(d.rstrip(os.sep) + os.sep)


def document_kind(path: str, language_id: str = "") -> str:
    """Returns 'kconfig', 'conf' or 'other' for a document."""
    base = os.path.basename(path)
    if language_id == "kconfig" or base == "Kconfig" or base.startswith("Kconfig."):
        return "kconfig"
    if base.endswith(".conf") or base.endswith("_defconfig") or base == ".config":
        return "conf"
    return "other"


def md_escape(text: str) -> str:
    return re.sub(r"([\\`*_{}\[\]<>()#+!|])", r"\\\1", text)


def word_at(line: str, character: int) -> Tuple[str, int, int]:
    """Returns (word, start, end) of the identifier around `character`."""
    start = character
    while start > 0 and _IDENT_CHARS.match(line[start - 1]):
        start -= 1
    end = character
    while end < len(line) and _IDENT_CHARS.match(line[end]):
        end += 1
    return line[start:end], start, end


# ---------------------------------------------------------------------------
# Conf-fragment parsing
# ---------------------------------------------------------------------------

class Assignment:
    __slots__ = ("line", "name", "raw", "value", "name_start", "name_end",
                 "value_start", "is_unset")

    def __init__(self, line: int, name: str, raw: str, value: str,
                 name_start: int, name_end: int, value_start: int, is_unset: bool):
        self.line = line
        self.name = name            # symbol name without CONFIG_
        self.raw = raw              # value text as written
        self.value = value          # value as passed to kconfiglib
        self.name_start = name_start
        self.name_end = name_end    # end of "CONFIG_NAME"
        self.value_start = value_start
        self.is_unset = is_unset


def parse_conf(text: str) -> Tuple[List[Assignment], List[Tuple[int, str]]]:
    """Parses a Kconfig fragment.  Returns (assignments, malformed lines)."""
    assignments: List[Assignment] = []
    malformed: List[Tuple[int, str]] = []
    for lineno, line in enumerate(text.splitlines()):
        m = _CONF_ASSIGN_RE.match(line)
        if m:
            raw = m.group(4)
            name_start = len(m.group(1))
            value_start = line.find("=", name_start) + 1
            while value_start < len(line) and line[value_start] in " \t":
                value_start += 1
            assignments.append(Assignment(
                lineno, m.group(3), raw, raw, name_start,
                name_start + len(m.group(2)), value_start, False))
            continue
        m = _CONF_UNSET_RE.match(line)
        if m:
            name_start = line.index("CONFIG_")
            assignments.append(Assignment(
                lineno, m.group(3), "n", "n", name_start,
                name_start + len(m.group(2)), len(line), True))
            continue
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        malformed.append((lineno, line))
    return assignments, malformed


def unquote_string(raw: str) -> Optional[str]:
    """Decodes a Kconfig string value ("..." with \\ escapes)."""
    if len(raw) < 2 or raw[0] != '"' or raw[-1] != '"':
        return None
    body = raw[1:-1]
    out = []
    i = 0
    while i < len(body):
        ch = body[i]
        if ch == "\\" and i + 1 < len(body):
            out.append(body[i + 1])
            i += 2
            continue
        if ch == '"':
            return None
        out.append(ch)
        i += 1
    return "".join(out)


# ---------------------------------------------------------------------------
# Loaded tree
# ---------------------------------------------------------------------------

class Model:
    """A parsed Kconfig tree plus the build context it was loaded for."""

    def __init__(self, ctx: Dict[str, Any], session: "helper.Session", kl: Any):
        self.session = session
        self.kconf = session.kconf
        self.kl = kl
        self.srctree = self.kconf.srctree or os.path.dirname(ctx["kconfigRoot"])
        self.set_ctx(ctx)
        self._file_lines: "collections.OrderedDict[str, List[str]]" = collections.OrderedDict()
        self._kconfig_files: Optional[List[str]] = None
        # (MATCH_KEY, item) pairs sorted by key; see completion_candidates().
        self._conf_candidates: Optional[List[Tuple[str, Dict[str, Any]]]] = None
        self._kconfig_candidates: Optional[List[Tuple[str, Dict[str, Any]]]] = None

    def set_ctx(self, ctx: Dict[str, Any]) -> None:
        """Applies a (possibly updated) context without re-parsing."""
        self.ctx = ctx
        self.label = ctx.get("label") or ""
        self.all_hardware = ctx.get("mode") == "allHardware"
        # In all-hardware mode every board's and arch's options are loaded at
        # once, so evaluated values are not meaningful for any real build.
        self.show_values = not self.all_hardware
        self.has_build = bool(ctx.get("buildDir")) and bool(
            ctx.get("dotConfig") and os.path.isfile(ctx["dotConfig"]))
        self.conf_files = {norm(p) for p in ctx.get("confFiles") or []}

    # -- lookup -------------------------------------------------------------

    def sym(self, name: str) -> Any:
        sym = self.kconf.syms.get(name)
        if sym is not None and sym.nodes:
            return sym
        return None

    def choice(self, name: str) -> Any:
        return self.kconf.named_choices.get(name)

    def resolve(self, filename: str) -> str:
        if os.path.isabs(filename):
            return os.path.normpath(filename)
        return os.path.normpath(os.path.join(self.srctree, filename))

    def lines_of(self, path: str) -> List[str]:
        key = norm(path)
        lines = self._file_lines.get(key)
        if lines is None:
            lines = read_text(path).splitlines()
            self._file_lines[key] = lines
            if len(self._file_lines) > FILE_CACHE_SIZE:
                self._file_lines.popitem(last=False)
        else:
            self._file_lines.move_to_end(key)
        return lines

    def node_location(self, node: Any, name: Optional[str] = None) -> Dict[str, Any]:
        path = self.resolve(node.filename)
        line = max(node.linenr - 1, 0)
        start, end = 0, 0
        lines = self.lines_of(path)
        if line < len(lines):
            text = lines[line]
            end = len(text)
            if name:
                m = re.search(r"(?<![A-Za-z0-9_])" + re.escape(name) + r"(?![A-Za-z0-9_])", text)
                if m:
                    start, end = m.start(), m.end()
        return {
            "uri": path_to_uri(path),
            "range": {"start": {"line": line, "character": start},
                      "end": {"line": line, "character": end}},
        }

    def kconfig_files(self) -> List[str]:
        if self._kconfig_files is None:
            seen = set()
            files = []
            for fn in self.kconf.kconfig_filenames:
                path = self.resolve(fn)
                key = norm(path)
                if key not in seen and os.path.isfile(path):
                    seen.add(key)
                    files.append(path)
            self._kconfig_files = files
        return self._kconfig_files

    def is_build_fragment(self, path: str) -> bool:
        """True when `path` is one of the fragments the active build merged.

        Other fragments (for example `boards/<other_board>.conf`) are checked
        for syntax only: the active build's tree says nothing reliable about
        a different board or configuration.
        """
        return self.has_build and norm(path) in self.conf_files

    # -- descriptions -------------------------------------------------------

    def type_str(self, sym: Any) -> str:
        return self.kl.TYPE_TO_STR.get(sym.orig_type, "unknown") or "unknown"

    def prompt_of(self, item: Any) -> str:
        for node in item.nodes:
            if node.prompt:
                return node.prompt[0]
        return ""

    def help_of(self, item: Any) -> str:
        return "\n\n".join(n.help.strip() for n in item.nodes if n.help)

    def expr(self, e: Any) -> str:
        return self.kl.expr_str(e)

    def unmet_deps(self, sym: Any, need: int) -> List[str]:
        """Operands of the symbol's dependencies that are below `need`."""
        kl = self.kl
        out: List[str] = []
        seen = set()
        exprs = [sym.direct_dep]
        for node in sym.nodes:
            if node.prompt and node.prompt[1] is not self.kconf.y:
                exprs.append(node.prompt[1])
        for e in exprs:
            for op in kl.split_expr(e, kl.AND):
                if kl.expr_value(op) < need:
                    s = self.expr(op)
                    if s not in seen:
                        seen.add(s)
                        out.append(s)
        return out

    def hover_markdown(self, item: Any) -> str:
        kl = self.kl
        is_choice = isinstance(item, kl.Choice)
        title = item.name if is_choice else "CONFIG_" + item.name
        kind = "choice" if is_choice else self.type_str(item)
        parts = [f"**{md_escape(title or '<choice>')}** · `{kind}`"]
        prompt = self.prompt_of(item)
        if prompt:
            parts.append(f"*{md_escape(prompt)}*")
        help_text = self.help_of(item)
        if help_text:
            parts.append(md_escape(help_text))

        facts: List[str] = []
        where = f" ({md_escape(self.label)})" if self.label else ""
        if not self.show_values:
            if not prompt and not is_choice:
                facts.append("No prompt: set only through `select`, `imply` or defaults")
        elif is_choice:
            sel = item.selection
            facts.append(f"Selection{where}: `{sel.name if sel else 'none'}`")
        else:
            value = item.str_value
            shown = f'"{value}"' if item.orig_type == kl.STRING else (value or "n")
            facts.append(f"Value{where}: `{shown}`")
            if not prompt:
                facts.append("No prompt: set only through `select`, `imply` or defaults")
        dep = self.expr(item.direct_dep)
        if dep and dep != "y":
            facts.append(f"Depends on: `{dep}`")
        if not is_choice:
            rev = self.expr(item.rev_dep)
            if rev and rev != "n":
                facts.append(f"Selected by: `{rev}`")
            weak = self.expr(item.weak_rev_dep)
            if weak and weak != "n":
                facts.append(f"Implied by: `{weak}`")
            if item.ranges:
                # Index rather than unpack: upstream kconfiglib stores
                # (low, high, cond) but Zephyr's fork appends the location.
                rng = ", ".join(f"[{self.expr(r[0])}, {self.expr(r[1])}]" for r in item.ranges)
                facts.append(f"Range: `{rng}`")
        if facts:
            parts.append("  \n".join(facts))

        locs = []
        for node in item.nodes[:8]:
            path = self.resolve(node.filename)
            rel = os.path.relpath(path, self.srctree) if is_under(path, self.srctree) else path
            target = path_to_uri(path) + f"#L{node.linenr}"
            locs.append(f"[{md_escape(rel)}:{node.linenr}]({target})")
        if locs:
            parts.append("Defined in: " + ", ".join(locs))
        return "\n\n".join(parts)

    # -- completion ---------------------------------------------------------

    def conf_candidates(self) -> List[Tuple[str, Dict[str, Any]]]:
        if self._conf_candidates is None:
            kl = self.kl
            items = []
            for sym in self.kconf.unique_defined_syms:
                prompt = self.prompt_of(sym)
                if not prompt:
                    continue  # assignments to promptless symbols are ignored
                t = sym.orig_type
                name = "CONFIG_" + sym.name
                if t in (kl.BOOL, kl.TRISTATE):
                    choices = "y,n" if t == kl.BOOL else "y,m,n"
                    snippet = f"{name}=${{1|{choices}|}}"
                elif t == kl.STRING:
                    snippet = f'{name}="$1"'
                else:
                    snippet = f"{name}=$1"
                items.append((sym.name.upper(), {
                    "label": name,
                    "kind": CIK_PROPERTY,
                    "detail": f"{self.type_str(sym)} · {prompt}",
                    "insertTextFormat": INSERT_SNIPPET,
                    "newText": snippet,
                }))
            items.sort(key=lambda kv: kv[0])
            self._conf_candidates = items
        return self._conf_candidates

    def kconfig_candidates(self) -> List[Tuple[str, Dict[str, Any]]]:
        if self._kconfig_candidates is None:
            items = []
            for sym in self.kconf.unique_defined_syms:
                prompt = self.prompt_of(sym)
                detail = self.type_str(sym) + (f" · {prompt}" if prompt else "")
                items.append((sym.name.upper(), {"label": sym.name, "kind": CIK_PROPERTY,
                                                 "detail": detail, "newText": sym.name}))
            for name in self.kconf.named_choices:
                items.append((name.upper(), {"label": name, "kind": CIK_ENUM_MEMBER,
                                             "detail": "choice", "newText": name}))
            items.sort(key=lambda kv: kv[0])
            self._kconfig_candidates = items
        return self._kconfig_candidates


def read_text(path: str) -> str:
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            return f.read()
    except OSError:
        return ""


def filter_candidates(candidates: List[Tuple[str, Dict[str, Any]]], query: str,
                      limit: int = COMPLETION_LIMIT) -> Tuple[List[Dict[str, Any]], bool]:
    """
    Returns (items, truncated).  Keeps candidates whose key contains the
    query's characters in order (a superset of what VS Code's fuzzy filter
    accepts), ranking prefix matches, then substring matches, then the rest.
    """
    q = query.upper()
    if not q:
        return [item for _, item in candidates[:limit]], len(candidates) > limit
    subsequence = re.compile(".*?".join(map(re.escape, q)))
    scored = []
    for key, item in candidates:
        if key.startswith(q):
            rank = 0
        elif q in key:
            rank = 1
        elif subsequence.search(key):
            rank = 2
        else:
            continue
        scored.append((rank, len(key), key, item))
    scored.sort(key=lambda t: t[:3])
    return [t[3] for t in scored[:limit]], len(scored) > limit


# ---------------------------------------------------------------------------
# Conf diagnostics
# ---------------------------------------------------------------------------

def _range(line: int, start: int, end: int) -> Dict[str, Any]:
    return {"start": {"line": line, "character": start},
            "end": {"line": line, "character": max(end, start)}}


def _diag(line: int, start: int, end: int, severity: int, message: str,
          code: str) -> Dict[str, Any]:
    return {"range": _range(line, start, end), "severity": severity,
            "message": message, "source": "kconfig", "code": code}


def _with_edit(items: List[Dict[str, Any]], rng: Dict[str, Any]) -> List[Dict[str, Any]]:
    out = []
    for base in items:
        item = {k: v for k, v in base.items() if k != "newText"}
        item["textEdit"] = {"range": rng, "newText": base["newText"]}
        out.append(item)
    return out


def check_value_form(model: Model, sym: Any, a: Assignment) -> Optional[str]:
    """Validates the textual form of a value; sets `a.value`.  Returns an error."""
    kl = model.kl
    t = sym.orig_type
    raw = a.raw
    if t == kl.BOOL:
        if raw not in ("y", "n"):
            return f"CONFIG_{sym.name} is a bool: expected y or n, got '{raw}'"
    elif t == kl.TRISTATE:
        if raw not in ("y", "m", "n"):
            return f"CONFIG_{sym.name} is a tristate: expected y, m or n, got '{raw}'"
    elif t == kl.INT:
        if not re.fullmatch(r"[-+]?[0-9]+", raw):
            return f"CONFIG_{sym.name} is an int: '{raw}' is not a decimal integer"
    elif t == kl.HEX:
        if not re.fullmatch(r"(0[xX])?[0-9a-fA-F]+", raw):
            return f"CONFIG_{sym.name} is a hex value: '{raw}' is not hexadecimal"
    elif t == kl.STRING:
        value = unquote_string(raw)
        if value is None:
            return f'CONFIG_{sym.name} is a string: the value must be in double quotes'
        a.value = value
    return None


def _values_equal(model: Model, sym: Any, want: str, got: str) -> bool:
    kl = model.kl
    if sym.orig_type in (kl.INT, kl.HEX):
        try:
            base = 10 if sym.orig_type == kl.INT else 16
            return int(want, base) == int(got, base)
        except ValueError:
            return want == got
    if sym.orig_type in (kl.BOOL, kl.TRISTATE):
        return (want or "n") == (got or "n")
    return want == got


def simulate(model: Model, checks: List[Tuple[Assignment, Any]]) -> List[Dict[str, Any]]:
    """
    Applies the fragment's assignments on top of the active build's state
    (board defconfig + .config), reports assignments that would not take
    effect, then restores the previous user values.
    """
    kl = model.kl
    diags: List[Dict[str, Any]] = []
    saved_syms: Dict[Any, Any] = {}
    saved_choices: Dict[Any, Tuple[Any, Any]] = {}
    try:
        for a, sym in checks:
            if sym not in saved_syms:
                saved_syms[sym] = sym.user_value
            if sym.choice is not None and sym.choice not in saved_choices:
                saved_choices[sym.choice] = (sym.choice.user_value, sym.choice.user_selection)
            sym.set_value(a.value)

        last: Dict[Any, Assignment] = {}
        for a, sym in checks:
            last[sym] = a
        for sym, a in last.items():
            got = sym.str_value
            if _values_equal(model, sym, a.value, got):
                continue
            name = "CONFIG_" + sym.name
            where = f" in {model.label}" if model.label else ""
            if sym.orig_type == kl.STRING:
                msg = f'{name} is assigned {a.raw} but gets "{got}"{where}.'
            elif sym.orig_type in (kl.BOOL, kl.TRISTATE) or got:
                msg = f"{name} is assigned {a.raw} but gets {got or 'n'}{where}."
            else:
                msg = f"{name} is assigned {a.raw} but has no value{where}."
            if not model.prompt_of(sym):
                rev = model.expr(sym.rev_dep)
                msg = (f"{name} has no prompt, so assignments in configuration files "
                       f"have no effect on it.")
                if rev and rev != "n":
                    msg += f" It is selected by: {rev}."
            elif sym.orig_type in (kl.BOOL, kl.TRISTATE):
                want = kl.STR_TO_TRI.get(a.value, 0)
                if want > sym.tri_value:
                    unmet = model.unmet_deps(sym, want)
                    if unmet:
                        msg += " Unsatisfied dependencies: " + ", ".join(unmet) + "."
                    elif sym.choice is not None:
                        msg += " Another option of the same choice is selected."
                elif want < sym.tri_value:
                    rev = model.expr(sym.rev_dep)
                    if kl.expr_value(sym.rev_dep) > want and rev != "n":
                        msg += f" It is forced by select from: {rev}."
                    elif kl.expr_value(sym.weak_rev_dep) > want:
                        msg += f" It is implied by: {model.expr(sym.weak_rev_dep)}."
            else:
                if sym.visibility == 0:
                    unmet = model.unmet_deps(sym, 1)
                    if unmet:
                        msg += " Unsatisfied dependencies: " + ", ".join(unmet) + "."
                elif sym.ranges:
                    for r in sym.ranges:  # (low, high, cond[, loc]): see hover_markdown
                        if kl.expr_value(r[2]):
                            msg += f" Allowed range: [{model.expr(r[0])}, {model.expr(r[1])}]."
                            break
            diags.append(_diag(a.line, a.name_start, a.name_end, SEV_WARNING, msg,
                               "not-applied"))
    finally:
        for sym, value in saved_syms.items():
            if value is None:
                sym.unset_value()
            else:
                sym.set_value(value)
        for ch, (value, selection) in saved_choices.items():
            if ch.user_value != value or ch.user_selection is not selection:
                ch.unset_value()
                if value is not None:
                    ch.set_value(value)
                if selection is not None:
                    selection.set_value(2)
    return diags


def conf_diagnostics(model: Optional[Model], path: str, text: str) -> List[Dict[str, Any]]:
    assignments, malformed = parse_conf(text)
    diags: List[Dict[str, Any]] = []
    if not assignments:
        # Not a Kconfig fragment (the client matches every *.conf file, which
        # includes unrelated formats): stay silent.
        return diags
    for lineno, line in malformed:
        diags.append(_diag(lineno, len(line) - len(line.lstrip()), len(line), SEV_ERROR,
                           "Expected CONFIG_<NAME>=<value>, a comment or a blank line",
                           "malformed"))

    seen: Dict[str, int] = {}
    for a in assignments:
        if a.name in seen:
            diags.append(_diag(
                a.line, a.name_start, a.name_end, SEV_INFO,
                f"CONFIG_{a.name} is also assigned on line {seen[a.name] + 1}; "
                "the last assignment wins", "duplicate"))
        seen[a.name] = a.line

    if model is None:
        return diags

    in_build = model.is_build_fragment(path)
    checks: List[Tuple[Assignment, Any]] = []
    for a in assignments:
        sym = model.sym(a.name)
        if sym is None:
            if model.choice(a.name) is None:
                if in_build:
                    diags.append(_diag(
                        a.line, a.name_start, a.name_end, SEV_ERROR,
                        f"Undefined symbol CONFIG_{a.name} in the Kconfig tree of "
                        f"{model.label or 'the active build'}", "undefined"))
                elif model.all_hardware:
                    diags.append(_diag(
                        a.line, a.name_start, a.name_end, SEV_WARNING,
                        f"CONFIG_{a.name} is not defined by Zephyr, any board or SoC, or "
                        "any module of this workspace.", "undefined"))
                else:
                    tree = model.label or "Zephyr base"
                    diags.append(_diag(
                        a.line, a.name_start, a.name_end, SEV_WARNING,
                        f"CONFIG_{a.name} is not defined in the Kconfig tree of {tree}. "
                        "It may belong to another board, module or configuration.",
                        "undefined"))
            continue
        if a.is_unset and sym.orig_type not in (model.kl.BOOL, model.kl.TRISTATE):
            continue
        error = None if a.is_unset else check_value_form(model, sym, a)
        if error:
            end = a.value_start + len(a.raw)
            diags.append(_diag(a.line, a.value_start, end, SEV_ERROR, error, "invalid-value"))
            continue
        checks.append((a, sym))

    if checks and in_build:
        try:
            diags.extend(simulate(model, checks))
        except Exception as exc:  # noqa: BLE001 - never fail diagnostics wholesale
            log(f"Simulation failed for {path}: {exc}\n{traceback.format_exc()}")
    return diags


# ---------------------------------------------------------------------------
# Transport
# ---------------------------------------------------------------------------

_write_lock = threading.Lock()


def send(msg: Dict[str, Any]) -> None:
    msg["jsonrpc"] = "2.0"
    body = json.dumps(msg, separators=(",", ":")).encode("utf-8")
    with _write_lock:
        _STDOUT.write(f"Content-Length: {len(body)}\r\n\r\n".encode("ascii"))
        _STDOUT.write(body)
        _STDOUT.flush()


def notify(method: str, params: Any) -> None:
    send({"method": method, "params": params})


def log(message: str, level: int = 4) -> None:
    """window/logMessage (1=error, 2=warning, 3=info, 4=log)."""
    notify("window/logMessage", {"type": level, "message": message})


def _helper_log(level: str, message: str) -> None:
    log(f"[kconfig] {message}", {"error": 1, "warn": 2}.get(level, 3))


# kconfig_helper writes its own log events to stdout; route them to the client.
helper._log = _helper_log


def read_message() -> Optional[Dict[str, Any]]:
    length = None
    while True:
        line = _STDIN.readline()
        if not line:
            return None
        line = line.strip()
        if not line:
            break
        key, _, value = line.decode("ascii", "replace").partition(":")
        if key.strip().lower() == "content-length":
            length = int(value.strip())
    if length is None:
        return {}
    body = _STDIN.read(length)
    if len(body) < length:
        return None
    return json.loads(body.decode("utf-8"))


# ---------------------------------------------------------------------------
# Server
# ---------------------------------------------------------------------------

DEFERRED = object()  # a handler's response is sent later
CANCELLED = "cancelled"  # "loaded" error: the load was skipped, nothing needs the tree any more
UNKNOWN_SESSION = -32001


class RpcError(Exception):
    def __init__(self, code: int, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def tree_key(ctx: Dict[str, Any]) -> str:
    """Identity of a parsed tree: same root + build directory => same tree."""
    build = ctx.get("buildDir")
    return json.dumps([ctx.get("mode") or "build", norm(ctx["kconfigRoot"]),
                       norm(build) if build else ""])


class TreeEntry:
    def __init__(self, key: str, ctx: Dict[str, Any]):
        self.key = key
        self.ctx = ctx
        self.session: Any = None          # kconfig_helper.Session
        self.model: Optional[Model] = None
        self.error: Optional[str] = None
        self.notes: List[str] = []        # warnings from the all-hardware generator
        self.refs: set = set()            # "editor" and dashboard session ids
        self.loading = False
        self.gen = 0
        self.waiters: List[Any] = []      # callables(entry) run when a load finishes
        self.pending: Optional[Dict[str, bool]] = None

    def edits(self) -> Dict[str, str]:
        """The dashboard's unsaved edits: symbols set through the session."""
        session = self.session
        if session is None or session.kconf is None:
            return {}
        out = {}
        for name in session.user_set_syms:
            sym = session.kconf.syms.get(name)
            if sym is not None:
                out[name] = sym.str_value
        return out


PREBUILD_SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "kconfig_prebuild.py")


def run_prebuild(ctx: Dict[str, Any], regenerate: bool, env: Dict[str, str]) -> Optional[Dict[str, Any]]:
    """
    Generates the all-hardware Kconfig inputs (see kconfig_prebuild.py).
    Returns its JSON result, or None when the Zephyr tree does not support
    the mode (no hardware model v2 scripts), in which case the root Kconfig
    is parsed as is.
    """
    zephyr_base = ((ctx.get("env") or {}).get("ZEPHYR_BASE") or ctx.get("srctree")
                   or os.path.dirname(ctx["kconfigRoot"]))
    cmd = [sys.executable, PREBUILD_SCRIPT, zephyr_base, ctx["workDir"]]
    if ctx.get("westTopdir"):
        cmd += ["--west-topdir", ctx["westTopdir"]]
    if regenerate:
        cmd.append("--force")
    # stdin=DEVNULL: the server's stdin is the LSP pipe, which the reader
    # thread is always blocked on.  On Windows a child that inherits it
    # stalls during Python startup until VS Code sends the next message.
    started = time.monotonic()
    proc = subprocess.run(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, env=env, timeout=300)
    elapsed = time.monotonic() - started
    if proc.returncode == 2:
        return None
    if proc.returncode != 0:
        raise RuntimeError("Generating the Kconfig tree failed: "
                           + proc.stderr.decode("utf-8", "replace").strip()[-600:])
    result = json.loads(proc.stdout.decode("utf-8"))
    # The total includes Python startup, which the steps do not.
    steps = ", ".join(f"{step} {secs:.1f} s" for step, secs in (result.get("timings") or {}).items())
    log(f"All-hardware Kconfig inputs {'reused' if result.get('cached') else 'generated'} "
        f"in {elapsed:.1f} s{f' ({steps})' if steps else ''}: "
        f"{result.get('boards')} boards, {result.get('socs')} SoC folders, "
        f"{result.get('modules')} modules", 3)
    for warning in result.get("warnings") or []:
        log(f"All-hardware Kconfig inputs: {warning}", 2)
    return result


class Document:
    def __init__(self, uri: str, text: str, language_id: str):
        self.uri = uri
        self.path = uri_to_path(uri)
        self.text = text
        self.kind = document_kind(self.path, language_id)

    def line(self, n: int) -> str:
        lines = self.text.splitlines()
        return lines[n] if 0 <= n < len(lines) else ""


class Server:
    def __init__(self) -> None:
        self.inbox: "queue.Queue[Tuple[str, Any]]" = queue.Queue()
        self.docs: Dict[str, Document] = {}
        self.context: Optional[Dict[str, Any]] = None
        self.entries: Dict[str, TreeEntry] = {}
        self.editor_key: Optional[str] = None
        self.sessions: Dict[str, str] = {}  # dashboard session id -> tree key
        self.next_session = 1
        # Parses waiting for the worker: (priority, seq, job, prebuild result).
        # Build trees (priority 0) go before the all-hardware tree (1).
        self.jobs: "queue.PriorityQueue[Tuple[int, int, Tuple[str, int, Dict[str, Any], Dict[str, str], bool], Any]]" = queue.PriorityQueue()
        self._job_seq = itertools.count()
        # One all-hardware generator at a time: they share the output folder.
        self._prebuild_lock = threading.Lock()
        self._current_id: Any = None
        self.shutdown_requested = False
        self.base_env = dict(os.environ)

    # -- trees ---------------------------------------------------------------
    #
    # One parsed tree per build directory (TreeEntry), shared by every user of
    # that build: the editor ("editor" ref) and the build's dashboard (one
    # ref per dashboard session).  A tree is freed when its last user leaves.

    @property
    def model(self) -> Optional[Model]:
        entry = self.entries.get(self.editor_key) if self.editor_key else None
        return entry.model if entry else None

    def _entry(self, ctx: Dict[str, Any]) -> "TreeEntry":
        key = tree_key(ctx)
        entry = self.entries.get(key)
        if entry is None:
            entry = TreeEntry(key, ctx)
            self.entries[key] = entry
        return entry

    def load(self, entry: "TreeEntry", preserve: bool, regenerate: bool = False) -> None:
        """(Re)parses an entry on the worker thread.

        preserve=True re-applies the dashboard's unsaved edits to the new tree
        (reloads the editor triggers); False discards them (dashboard reload).
        """
        if entry.loading:
            pending = entry.pending or {"preserve": True, "regenerate": False}
            entry.pending = {"preserve": pending["preserve"] and preserve,
                             "regenerate": pending["regenerate"] or regenerate}
            return
        edits = entry.edits() if preserve else {}
        entry.loading = True
        entry.gen += 1
        # Free the previous tree before parsing the next one: kconfiglib's
        # object graph is cyclic, so without an explicit collection both trees
        # are alive during the parse and the process keeps ~2x the memory.
        if entry.session is not None:
            entry.session = None
            entry.model = None
            gc.collect()
        if entry.key == self.editor_key:
            label = entry.ctx.get("label") or entry.ctx["kconfigRoot"]
            self.status("loading", f"Loading Kconfig tree for {label}")
        job = (entry.key, entry.gen, dict(entry.ctx), edits, regenerate)
        if entry.ctx.get("mode") == "allHardware":
            # Generating the all-hardware inputs runs Zephyr's scripts over
            # every board, which takes minutes on Windows when nothing is
            # cached.  It runs off the worker so that build trees (the editor
            # after the first build, dashboards) do not wait for it.
            threading.Thread(target=self._prebuild, args=(job,), daemon=True).start()
        else:
            self.jobs.put((0, next(self._job_seq), job, None))

    def _wanted(self, key: str, gen: int) -> bool:
        """Whether a load is still needed: its tree has users and no newer load.

        Called from the loader threads; the entries belong to the main
        thread.  A user added right after this check is handled by
        _on_loaded, which loads a skipped tree again when it has users.
        """
        entry = self.entries.get(key)
        return entry is not None and entry.gen == gen and bool(entry.refs)

    def _prebuild(self, job: Tuple[str, int, Dict[str, Any], Dict[str, str], bool]) -> None:
        key, gen, ctx, _edits, regenerate = job
        with self._prebuild_lock:
            if not self._wanted(key, gen):
                self.inbox.put(("loaded", (key, gen, None, None, CANCELLED, [])))
                return
            try:
                pre = run_prebuild(ctx, regenerate, self.base_env)
            except Exception as exc:  # noqa: BLE001
                detail = f"{type(exc).__name__}: {exc} [Python: {sys.executable}]"
                log(f"Kconfig load failed: {detail}\n{traceback.format_exc()}", 1)
                self.inbox.put(("loaded", (key, gen, None, None, detail, [])))
                return
        self.jobs.put((1, next(self._job_seq), job, pre))

    def _worker(self) -> None:
        # Parses run one at a time: they modify os.environ.
        while True:
            _priority, _seq, (key, gen, ctx, edits, _regenerate), pre = self.jobs.get()
            if not self._wanted(key, gen):
                self.inbox.put(("loaded", (key, gen, None, None, CANCELLED, [])))
                continue
            notes: List[str] = []
            try:
                os.environ.clear()
                os.environ.update(self.base_env)
                env = dict(ctx.get("env") or {})
                kconfig_root = ctx["kconfigRoot"]
                if pre is not None:
                    env.update(pre["env"])
                    notes = pre.get("warnings") or []
                started = time.monotonic()
                session = helper.Session()
                session.init({"kconfig_root": kconfig_root, "env": env,
                              "dot_config": ctx.get("dotConfig"),
                              # Zephyr parses with srctree=ZEPHYR_BASE even
                              # when the root is the application's Kconfig.
                              "srctree": ctx.get("srctree")})
                for name, value in edits.items():
                    sym = session.kconf.syms.get(name)
                    if sym is not None and sym.set_value(value):
                        session.user_set_syms.add(name)
                log(f"Parsed the Kconfig tree for {ctx.get('label') or kconfig_root} in "
                    f"{time.monotonic() - started:.1f} s "
                    f"({len(session.kconf.unique_defined_syms)} symbols)", 3)
                self.inbox.put(("loaded", (key, gen, session, helper.kconfiglib, None, notes)))
            except Exception as exc:  # noqa: BLE001
                detail = f"{type(exc).__name__}: {exc} [Python: {sys.executable}]"
                log(f"Kconfig load failed: {detail}\n{traceback.format_exc()}", 1)
                self.inbox.put(("loaded", (key, gen, None, None, detail, notes)))

    def _on_loaded(self, key: str, gen: int, session: Any, kl: Any,
                   error: Optional[str], notes: List[str]) -> None:
        entry = self.entries.get(key)
        if entry is None or gen != entry.gen:
            return
        entry.loading = False
        if error == CANCELLED:
            # Skipped because nothing needed the tree; load it after all when
            # a user came back meanwhile.
            pending, entry.pending = entry.pending, None
            if entry.refs:
                self.load(entry, **(pending or {"preserve": False, "regenerate": False}))
            else:
                self._drop(entry)
            return
        if session is not None:
            entry.session = session
            entry.model = Model(entry.ctx, session, kl)
            entry.error = None
        else:
            entry.error = error or "Kconfig load failed"
        entry.notes = notes
        if entry.pending is not None and entry.refs:
            pending, entry.pending = entry.pending, None
            self.load(entry, pending["preserve"], pending["regenerate"])
            return
        waiters, entry.waiters = entry.waiters, []
        for waiter in waiters:
            waiter(entry)
        if not entry.refs:
            self._drop(entry)
            return
        if key == self.editor_key:
            self._editor_status(entry)
            self.refresh_diagnostics()

    def _drop(self, entry: "TreeEntry") -> None:
        self.entries.pop(entry.key, None)
        entry.session = None
        entry.model = None
        gc.collect()

    def release(self, key: str, ref: str) -> None:
        entry = self.entries.get(key)
        if entry is None:
            return
        entry.refs.discard(ref)
        if not entry.refs and not entry.loading:
            self._drop(entry)

    def set_editor_context(self, ctx: Optional[Dict[str, Any]], reload: bool = False,
                           regenerate: bool = False) -> None:
        self.context = ctx
        old = self.editor_key
        new = tree_key(ctx) if ctx and ctx.get("kconfigRoot") else None
        if old and old != new:
            self.release(old, "editor")
        self.editor_key = new
        if new is None:
            self.status("idle", "No Zephyr build or Zephyr base available")
            self.refresh_diagnostics()
            return
        assert ctx is not None
        entry = self._entry(ctx)
        entry.refs.add("editor")
        # The editor's context (label, fragments) takes precedence over a
        # dashboard's for a shared tree.
        entry.ctx = ctx
        if entry.model is not None:
            entry.model.set_ctx(ctx)
        if entry.loading or entry.model is None or reload:
            if not entry.loading and entry.model is None and entry.error and not reload:
                self._editor_status(entry)  # already failed for this context
                self.refresh_diagnostics()
                return
            self.load(entry, preserve=True, regenerate=regenerate)
            if entry.loading:
                label = ctx.get("label") or ctx["kconfigRoot"]
                self.status("loading", f"Loading Kconfig tree for {label}")
            return
        self._editor_status(entry)
        self.refresh_diagnostics()

    def _editor_status(self, entry: "TreeEntry") -> None:
        if entry.model is not None:
            count = len(entry.model.kconf.unique_defined_syms)
            message = f"{count} symbols"
            if entry.ctx.get("mode") == "allHardware":
                message += " (all boards and modules; values need a build)"
            if entry.notes:
                message += ". " + " ".join(entry.notes)
            self.status("ready", message, symbols=count)
        elif not entry.ctx.get("buildDir"):
            # Zephyr's tree without a build lacks the generated files and
            # env (board, arch, modules) some Kconfig statements need.
            self.status("idle", "Build the active project to load its Kconfig tree "
                        f"({entry.error or 'Kconfig load failed'})")
        else:
            self.status("error", entry.error or "Kconfig load failed")

    def status(self, state: str, message: str, symbols: int = 0) -> None:
        label = (self.context or {}).get("label") or ""
        notify(STATUS_NOTIFICATION, {"state": state, "message": message,
                                     "label": label, "symbols": symbols})

    # -- dashboard sessions -------------------------------------------------

    def on_zephyr_ide_kconfig_session(self, params: Dict[str, Any]) -> Any:
        """
        Kconfig dashboard sessions on the shared trees.

        {"op": "open", "context": {...}, "fresh": bool} -> {"session", "symbols", ...}
            fresh=True re-parses the tree (the dashboard's Reload), dropping
            the dashboard's unsaved edits.
        {"op": "call", "session", "method", "params"} -> kconfig_helper result
            method: tree | symbol | set | diff | save | search
        {"op": "close", "session"}
        """
        op = params.get("op")
        rid = self._current_id
        if op == "open":
            ctx = params.get("context") or {}
            if not ctx.get("kconfigRoot"):
                raise RpcError(-32602, "open requires context.kconfigRoot")
            entry = self._entry(ctx)
            sid = f"dashboard-{self.next_session}"
            self.next_session += 1
            entry.refs.add(sid)
            self.sessions[sid] = entry.key

            def opened(e: "TreeEntry") -> None:
                if e.model is None:
                    self.sessions.pop(sid, None)
                    self.release(e.key, sid)
                    send({"id": rid, "error": {"code": -32603, "message": e.error or "load failed"}})
                else:
                    send({"id": rid, "result": self._session_info(sid, e)})

            if params.get("fresh") or entry.model is None:
                self.load(entry, preserve=False)
            if entry.loading:
                entry.waiters.append(opened)
                return DEFERRED
            if entry.model is None:
                opened(entry)
                return DEFERRED
            return self._session_info(sid, entry)

        sid = str(params.get("session") or "")
        key = self.sessions.get(sid)
        if op == "close":
            if key is not None:
                del self.sessions[sid]
                self.release(key, sid)
            return {"ok": True}
        if op != "call":
            raise RpcError(-32602, f"unknown op {op!r}")
        entry = self.entries.get(key) if key else None
        if entry is None:
            raise RpcError(UNKNOWN_SESSION, f"unknown Kconfig session {sid!r}")
        method = params.get("method")
        if method not in ("tree", "symbol", "set", "diff", "save", "search"):
            raise RpcError(-32602, f"unsupported session method {method!r}")
        request = {"method": method, "params": params.get("params") or {}}

        def call(e: "TreeEntry") -> Any:
            if e.session is None:
                raise RpcError(-32603, e.error or "Kconfig tree is not loaded")
            result = helper._dispatch(e.session, request)
            if method == "set" and e.key == self.editor_key:
                self.refresh_diagnostics()  # dashboard edits change "not applied" checks
            return result

        if entry.loading:
            entry.waiters.append(lambda e: self._respond(rid, call, e))
            return DEFERRED
        return call(entry)

    def _session_info(self, sid: str, entry: "TreeEntry") -> Dict[str, Any]:
        session = entry.session
        assert session is not None and session.kconf is not None
        return {
            "session": sid,
            "symbols": len(session.kconf.unique_defined_syms),
            "kconfig_root": session.kconfig_root,
            "dot_config_loaded": bool(session.dot_config and os.path.isfile(session.dot_config)),
            "shared_with_editor": entry.key == self.editor_key,
        }

    def _respond(self, rid: Any, fn: Any, entry: "TreeEntry") -> None:
        try:
            send({"id": rid, "result": fn(entry)})
        except RpcError as exc:
            send({"id": rid, "error": {"code": exc.code, "message": exc.message}})
        except Exception as exc:  # noqa: BLE001
            send({"id": rid, "error": {"code": -32603, "message": f"{type(exc).__name__}: {exc}"}})

    # -- diagnostics --------------------------------------------------------

    def publish(self, doc: Document) -> None:
        diags: List[Dict[str, Any]] = []
        if doc.kind == "conf":
            try:
                diags = conf_diagnostics(self.model, doc.path, doc.text)
            except Exception as exc:  # noqa: BLE001
                log(f"Diagnostics failed for {doc.path}: {exc}\n{traceback.format_exc()}", 1)
        notify("textDocument/publishDiagnostics", {"uri": doc.uri, "diagnostics": diags})

    def refresh_diagnostics(self) -> None:
        for doc in self.docs.values():
            self.publish(doc)

    # -- dispatch -----------------------------------------------------------

    def run(self) -> int:
        threading.Thread(target=self._reader, daemon=True).start()
        threading.Thread(target=self._worker, daemon=True).start()
        while True:
            kind, payload = self.inbox.get()
            if kind == "eof":
                return 0 if self.shutdown_requested else 1
            if kind == "loaded":
                self._on_loaded(*payload)
                continue
            msg = payload
            method = msg.get("method")
            if method == "exit":
                return 0 if self.shutdown_requested else 1
            try:
                self.handle(msg)
            except RpcError as exc:
                if "id" in msg and method:
                    send({"id": msg["id"], "error": {"code": exc.code, "message": exc.message}})
            except Exception as exc:  # noqa: BLE001
                log(f"{method} failed: {exc}\n{traceback.format_exc()}", 1)
                if "id" in msg and method:
                    send({"id": msg["id"],
                          "error": {"code": -32603, "message": f"{type(exc).__name__}: {exc}"}})

    def _reader(self) -> None:
        while True:
            try:
                msg = read_message()
            except Exception as exc:  # noqa: BLE001
                log(f"Invalid message: {exc}", 1)
                continue
            if msg is None:
                self.inbox.put(("eof", None))
                return
            if msg:
                self.inbox.put(("msg", msg))

    def handle(self, msg: Dict[str, Any]) -> None:
        method = msg.get("method")
        params = msg.get("params") or {}
        if method is None:
            return  # response to a server->client request; none are sent today
        attr = "on_" + re.sub(r"[^A-Za-z0-9]", "_", method)
        handler = getattr(self, attr, None)
        if "id" in msg:
            if handler is None:
                send({"id": msg["id"],
                      "error": {"code": -32601, "message": f"Unhandled method {method}"}})
                return
            self._current_id = msg["id"]
            result = handler(params)
            if result is not DEFERRED:
                send({"id": msg["id"], "result": result})
        elif handler is not None:
            handler(params)

    # -- lifecycle ----------------------------------------------------------

    def on_initialize(self, params: Dict[str, Any]) -> Dict[str, Any]:
        opts = params.get("initializationOptions") or {}
        self.context = opts.get("context")
        return {
            "capabilities": {
                "textDocumentSync": {"openClose": True, "change": 1,
                                     "save": {"includeText": False}},
                "completionProvider": {"triggerCharacters": ["="], "resolveProvider": True},
                "hoverProvider": True,
                "definitionProvider": True,
                "referencesProvider": True,
                "workspaceSymbolProvider": True,
            },
            "serverInfo": {"name": SERVER_NAME, "version": SERVER_VERSION},
        }

    def on_initialized(self, _params: Dict[str, Any]) -> None:
        log(f"Kconfig language server {SERVER_VERSION} on Python "
            f"{sys.version.split()[0]} ({sys.executable})", 3)
        self.set_editor_context(self.context)

    def on_shutdown(self, _params: Dict[str, Any]) -> None:
        self.shutdown_requested = True
        return None

    def on_zephyr_ide_kconfig_setContext(self, params: Dict[str, Any]) -> None:
        # reload=True: the build's .config changed, re-parse (keeping any
        # unsaved dashboard edits on a shared tree).
        self.set_editor_context(params.get("context"), reload=bool(params.get("reload")))

    def on_zephyr_ide_kconfig_reload(self, _params: Dict[str, Any]) -> None:
        # Explicit "Reload Kconfig Tree": also regenerates the all-hardware files.
        self.set_editor_context(self.context, reload=True, regenerate=True)

    # -- documents ----------------------------------------------------------

    def on_textDocument_didOpen(self, params: Dict[str, Any]) -> None:
        td = params["textDocument"]
        doc = Document(td["uri"], td.get("text", ""), td.get("languageId", ""))
        self.docs[doc.uri] = doc
        self.publish(doc)

    def on_textDocument_didChange(self, params: Dict[str, Any]) -> None:
        uri = params["textDocument"]["uri"]
        doc = self.docs.get(uri)
        changes = params.get("contentChanges") or []
        if doc is None or not changes:
            return
        doc.text = changes[-1].get("text", doc.text)
        self.publish(doc)

    def on_textDocument_didClose(self, params: Dict[str, Any]) -> None:
        uri = params["textDocument"]["uri"]
        self.docs.pop(uri, None)
        notify("textDocument/publishDiagnostics", {"uri": uri, "diagnostics": []})

    def on_textDocument_didSave(self, params: Dict[str, Any]) -> None:
        doc = self.docs.get(params["textDocument"]["uri"])
        if doc is None or doc.kind != "kconfig" or self.model is None:
            return
        # Editing a Kconfig file that belongs to the tree changes symbol
        # definitions: re-parse so hovers and diagnostics stay accurate.
        if any(norm(p) == norm(doc.path) for p in self.model.kconfig_files()):
            self.set_editor_context(self.context, reload=True)

    # -- language features --------------------------------------------------

    def _lookup(self, doc: Document, pos: Dict[str, int]) -> Tuple[Any, str]:
        """Returns (symbol-or-choice, name) under the cursor, or (None, word)."""
        line = doc.line(pos["line"])
        word, _, _ = word_at(line, pos["character"])
        if not word or self.model is None:
            return None, word
        name = word[7:] if word.startswith("CONFIG_") else word
        item = self.model.sym(name) or self.model.choice(name)
        if item is None and doc.kind == "kconfig":
            item = self.model.sym(word)
            name = word
        return item, name

    def on_textDocument_hover(self, params: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        doc = self.docs.get(params["textDocument"]["uri"])
        if doc is None or self.model is None:
            return None
        item, _ = self._lookup(doc, params["position"])
        if item is None:
            return None
        return {"contents": {"kind": "markdown", "value": self.model.hover_markdown(item)}}

    def on_textDocument_definition(self, params: Dict[str, Any]) -> Any:
        doc = self.docs.get(params["textDocument"]["uri"])
        if doc is None or self.model is None:
            return None
        pos = params["position"]
        if doc.kind == "kconfig":
            target = self._source_target(doc, pos)
            if target:
                return {"uri": path_to_uri(target),
                        "range": _range(0, 0, 0)}
        item, name = self._lookup(doc, pos)
        if item is None:
            return None
        return [self.model.node_location(n, name) for n in item.nodes]

    def _source_target(self, doc: Document, pos: Dict[str, int]) -> Optional[str]:
        m = _SOURCE_RE.match(doc.line(pos["line"]))
        if not m or self.model is None:
            return None
        env = dict(os.environ)
        env.update(self.model.ctx.get("env") or {})
        expanded = _VAR_RE.sub(lambda v: env.get(v.group(1), ""), m.group(2))
        if "$(" in expanded:
            return None
        if m.group(1).endswith("rsource"):
            base = os.path.dirname(doc.path)
        else:
            base = self.model.srctree
        target = os.path.normpath(os.path.join(base, expanded))
        if any(ch in target for ch in "*?["):
            import glob
            matches = sorted(glob.glob(target))
            return matches[0] if matches else None
        return target if os.path.isfile(target) else None

    def on_textDocument_references(self, params: Dict[str, Any]) -> Any:
        doc = self.docs.get(params["textDocument"]["uri"])
        if doc is None or self.model is None:
            return None
        item, name = self._lookup(doc, params["position"])
        if item is None or not name:
            return None
        pattern = re.compile(r"(?<![A-Za-z0-9_])(?:CONFIG_)?" + re.escape(name) + r"(?![A-Za-z0-9_])")
        results: List[Dict[str, Any]] = []
        seen_paths = set()

        def scan(path: str, text: str) -> None:
            if name not in text:  # cheap pre-check; most files never mention it
                return
            uri = path_to_uri(path)
            for i, line in enumerate(text.splitlines()):
                for m in pattern.finditer(line):
                    results.append({"uri": uri, "range": _range(i, m.start(), m.end())})

        for d in self.docs.values():
            seen_paths.add(norm(d.path))
            scan(d.path, d.text)
        for path in self.model.kconfig_files():
            if norm(path) not in seen_paths:
                scan(path, read_text(path))
        return results[:5000]

    def on_textDocument_completion(self, params: Dict[str, Any]) -> Any:
        doc = self.docs.get(params["textDocument"]["uri"])
        if doc is None or self.model is None:
            return None
        pos = params["position"]
        prefix = doc.line(pos["line"])[:pos["character"]]
        if doc.kind == "conf":
            m = re.match(r"^\s*CONFIG_([A-Za-z0-9_]+)\s*=\s*(\S*)$", prefix)
            if m:
                return self._value_items(m.group(1), pos, len(m.group(2)))
            if re.match(r"^\s*[A-Za-z0-9_]*$", prefix):
                typed = prefix.lstrip()
                upper = typed.upper()
                if upper.startswith("CONFIG_"):
                    query = typed[7:]
                elif "CONFIG_".startswith(upper):
                    query = ""
                else:
                    query = typed
                items, truncated = filter_candidates(self.model.conf_candidates(), query)
                rng = _range(pos["line"], pos["character"] - len(typed), pos["character"])
                return {"isIncomplete": truncated, "items": _with_edit(items, rng)}
            return None
        if doc.kind == "kconfig":
            if prefix.count('"') % 2 == 1:
                return None  # inside a prompt or path string
            m = re.search(r"[A-Za-z0-9_]*$", prefix)
            typed = m.group(0) if m else ""
            rng = _range(pos["line"], pos["character"] - len(typed), pos["character"])
            items, truncated = filter_candidates(self.model.kconfig_candidates(), typed)
            items = _with_edit(items, rng)
            if re.match(r"^[a-z_]*$", prefix.lstrip()):
                keywords = [{"label": kw, "kind": CIK_KEYWORD,
                             "textEdit": {"range": rng, "newText": kw}}
                            for kw in KCONFIG_KEYWORDS if kw.startswith(typed)]
                items = keywords + items
            return {"isIncomplete": truncated, "items": items}
        return None

    def _value_items(self, name: str, pos: Dict[str, int], typed: int) -> Any:
        assert self.model is not None
        kl = self.model.kl
        sym = self.model.sym(name)
        if sym is None:
            return None
        current = sym.str_value
        rng = _range(pos["line"], pos["character"] - typed, pos["character"])
        values: List[Tuple[str, str]] = []
        if sym.orig_type == kl.BOOL:
            values = [("y", "enable"), ("n", "disable")]
        elif sym.orig_type == kl.TRISTATE:
            values = [("y", "enable"), ("m", "module"), ("n", "disable")]
        elif not self.model.show_values:
            values = []
        elif sym.orig_type == kl.STRING:
            values = [('"' + current.replace("\\", "\\\\").replace('"', '\\"') + '"', "current value")]
        else:
            values = [(current, "current value")] if current else []
        items = []
        for i, (value, detail) in enumerate(values):
            if (self.model.show_values and sym.orig_type in (kl.BOOL, kl.TRISTATE)
                    and value == (current or "n")):
                detail += f" · current value{' in ' + self.model.label if self.model.label else ''}"
            items.append({"label": value, "kind": CIK_VALUE, "detail": detail,
                          "sortText": f"{i:02d}",
                          "textEdit": {"range": rng, "newText": value}})
        return {"isIncomplete": False, "items": items}

    def on_completionItem_resolve(self, item: Dict[str, Any]) -> Dict[str, Any]:
        if self.model is None or item.get("kind") not in (CIK_PROPERTY, CIK_ENUM_MEMBER):
            return item
        label = item.get("label") or ""
        name = label[7:] if label.startswith("CONFIG_") else label
        target = self.model.sym(name) or self.model.choice(name)
        if target is not None:
            item["documentation"] = {"kind": "markdown",
                                     "value": self.model.hover_markdown(target)}
        return item

    def on_workspace_symbol(self, params: Dict[str, Any]) -> Any:
        if self.model is None:
            return []
        query = (params.get("query") or "").upper()
        if query.startswith("CONFIG_"):
            query = query[7:]
        if not query:
            return []
        hits = []
        for sym in self.model.kconf.unique_defined_syms:
            if query in sym.name:
                hits.append(sym)
        hits.sort(key=lambda s: (not s.name.startswith(query), len(s.name), s.name))
        return [{
            "name": "CONFIG_" + sym.name,
            "kind": SK_CONSTANT,
            "containerName": self.model.prompt_of(sym),
            "location": self.model.node_location(sym.nodes[0], sym.name),
        } for sym in hits[:200]]


def main() -> int:
    code = Server().run()
    # The stdin reader thread may still be blocked in read(); a normal
    # interpreter shutdown would then abort while finalizing the buffered
    # stdin.  Flush and leave immediately instead.
    try:
        _STDOUT.flush()
        sys.stderr.flush()
    finally:
        os._exit(code)


if __name__ == "__main__":
    main()
