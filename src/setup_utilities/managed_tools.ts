/*
Copyright 2025-2026 mylonics
Author Rijesh Augustine

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
*/

/**
 * Small helper binaries that Zephyr IDE downloads itself (pinned version,
 * SHA-256 verified) into `~/.zephyr_ide/tools/` instead of asking the host
 * package manager for them:
 *
 *  - `uv`     — creates the west venv on a uv-managed CPython, so setup does
 *               not depend on the system Python (version, headers, venv, tk).
 *  - `7zr.exe` — Windows-only fallback extractor for SDK `.7z` archives when
 *               the built-in bsdtar cannot extract an entry.
 *
 * Nothing here needs admin rights or changes the user's PATH.
 */

import * as vscode from "vscode";
import * as fs from "fs-extra";
import * as os from "os";
import * as path from "path";
import * as cp from "child_process";
import { getToolsDir } from "./workspace-config";
import { downloadFile, computeSha256 } from "../utilities/download";
import { outputInfo, outputWarning, outputCommand, outputLine } from "../utilities/output";

// ---------------------------------------------------------------------------
// Backend selection
// ---------------------------------------------------------------------------

export type PythonBackend = "uv" | "system";

/** Read `zephyr-ide.pythonBackend`; anything other than "system" means uv. */
export function getPythonBackend(): PythonBackend {
  const value = vscode.workspace.getConfiguration().get<string>("zephyr-ide.pythonBackend");
  return value === "system" ? "system" : "uv";
}

// ---------------------------------------------------------------------------
// Pinned versions
// ---------------------------------------------------------------------------

export const UV_VERSION = "0.13.9";

/** SHA-256 of each uv release archive, keyed by Rust target triple. */
const UV_ASSET_SHA256: Record<string, string> = {
  "x86_64-pc-windows-msvc": "edd61f7f5728a56cc62455386661860bdfc7bab65872f39b0c25bdcc1d8e1beb",
  "aarch64-pc-windows-msvc": "72eed595983a4d7d22d79f21065b0f4479cc7e5c7a89104bb410c8f47559a878",
  "x86_64-unknown-linux-gnu": "a7fbaff2b9a271d85c1bdb540941090fd1ce011797b4abeb48e4dcd39c2471d5",
  "aarch64-unknown-linux-gnu": "0797542018e541a9288855df555c8077eed06f7a47d206362030480e8ecc9f3d",
  "x86_64-apple-darwin": "617a3211261b0fc739562f0071aa34e9739797c510208ede8e2977c30903d041",
  "aarch64-apple-darwin": "5aeca67f2283f75235de40d0bd9c0a5bbc5fce23b6d48b3bf9fa1b2db08382ca",
};

export const SEVEN_ZR_VERSION = "26.05";
const SEVEN_ZR_URL = `https://github.com/ip7z/7zip/releases/download/${SEVEN_ZR_VERSION}/7zr.exe`;
const SEVEN_ZR_SHA256 = "9bf582b894dfa665f852d7e9112b02290a1c303c2d95a21fcdc41ffcb03143b7";

/** Python version the uv backend creates venvs with. */
export const UV_PYTHON_VERSION = "3.12";

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/** Root folder for helper binaries: `~/.zephyr_ide/tools`. */
export function getManagedToolsDir(): string {
  return path.join(getToolsDir(), "tools");
}

/** Where uv stores the CPython builds it downloads: `~/.zephyr_ide/python`. */
export function getUvPythonInstallDir(): string {
  return path.join(getToolsDir(), "python");
}

/** uv's package/download cache: `~/.zephyr_ide/uv-cache`. */
export function getUvCacheDir(): string {
  return path.join(getToolsDir(), "uv-cache");
}

/**
 * Rust target triple for the uv release asset matching this host, or
 * undefined for unsupported platform/arch combinations.
 */
export function getUvTargetTriple(platform: NodeJS.Platform = os.platform(), arch: string = os.arch()): string | undefined {
  const cpu = arch === "x64" ? "x86_64" : arch === "arm64" ? "aarch64" : undefined;
  if (!cpu) {
    return undefined;
  }
  switch (platform) {
    case "win32": return `${cpu}-pc-windows-msvc`;
    case "linux": return `${cpu}-unknown-linux-gnu`;
    case "darwin": return `${cpu}-apple-darwin`;
    default: return undefined;
  }
}

/** Download URL and expected SHA-256 for the pinned uv on this host. */
export function getUvAsset(platform: NodeJS.Platform = os.platform(), arch: string = os.arch()): { url: string; sha256: string; fileName: string } | undefined {
  const triple = getUvTargetTriple(platform, arch);
  if (!triple) {
    return undefined;
  }
  const sha256 = UV_ASSET_SHA256[triple];
  if (!sha256) {
    return undefined;
  }
  const fileName = `uv-${triple}${platform === "win32" ? ".zip" : ".tar.gz"}`;
  return {
    url: `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/${fileName}`,
    sha256,
    fileName,
  };
}

/** Path the pinned uv binary is installed at (whether or not it exists yet). */
export function getUvBinaryPath(): string {
  return path.join(getManagedToolsDir(), "uv", UV_VERSION, os.platform() === "win32" ? "uv.exe" : "uv");
}

/** Path the pinned 7zr.exe is installed at (whether or not it exists yet). */
export function get7zrBinaryPath(): string {
  return path.join(getManagedToolsDir(), "7zip", SEVEN_ZR_VERSION, "7zr.exe");
}

// ---------------------------------------------------------------------------
// Process helper
// ---------------------------------------------------------------------------

export interface ProcessResult { code: number; stdout: string; stderr: string }

/**
 * Spawn a process without a shell (no quoting issues across bash/PowerShell)
 * and stream its output to the Zephyr IDE output channel.
 */
export function runManagedProcess(
  cmd: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; label?: string; quiet?: boolean } = {}
): Promise<ProcessResult> {
  return new Promise((resolve) => {
    if (!options.quiet) {
      outputCommand(options.label ?? path.basename(cmd), [cmd, ...args].map(a => (/\s/.test(a) ? `"${a}"` : a)).join(" "));
    }
    let proc: cp.ChildProcess;
    try {
      proc = cp.spawn(cmd, args, {
        cwd: options.cwd || undefined,
        env: options.env ?? process.env,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      resolve({ code: 1, stdout: "", stderr: String(err) });
      return;
    }
    let stdout = "";
    let stderr = "";
    const echo = (text: string) => {
      if (options.quiet) { return; }
      for (const line of text.split(/\r?\n/)) {
        if (line.trim()) { outputLine(line); }
      }
    };
    proc.stdout?.on("data", (d: Buffer) => { const t = d.toString(); stdout += t; echo(t); });
    proc.stderr?.on("data", (d: Buffer) => { const t = d.toString(); stderr += t; echo(t); });
    proc.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    proc.on("error", (err) => resolve({ code: 1, stdout, stderr: stderr + String(err) }));
  });
}

// ---------------------------------------------------------------------------
// Download + verify
// ---------------------------------------------------------------------------

/**
 * Download `url` into `destPath` atomically, verifying its SHA-256. The file
 * only appears at `destPath` once the digest matches.
 */
async function downloadVerified(url: string, destPath: string, sha256: string): Promise<void> {
  await fs.ensureDir(path.dirname(destPath));
  const tmpPath = `${destPath}.${process.pid}.download`;
  try {
    await downloadFile(url, tmpPath);
    const actual = await computeSha256(tmpPath);
    if (actual.toLowerCase() !== sha256.toLowerCase()) {
      throw new Error(`SHA-256 mismatch for ${url}: expected ${sha256}, got ${actual}`);
    }
    await fs.move(tmpPath, destPath, { overwrite: true });
  } finally {
    await fs.remove(tmpPath).catch(() => undefined);
  }
}

/** De-duplicate concurrent installs of the same tool within one extension host. */
const inflight = new Map<string, Promise<string | undefined>>();

function once(key: string, fn: () => Promise<string | undefined>): Promise<string | undefined> {
  const existing = inflight.get(key);
  if (existing) {
    return existing;
  }
  const p = fn().finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

async function isUsableBinary(binPath: string, versionArgs: string[]): Promise<boolean> {
  // Bare names (e.g. "uv") are resolved through PATH by spawn.
  if (path.isAbsolute(binPath) && !(await fs.pathExists(binPath))) {
    return false;
  }
  const res = await runManagedProcess(binPath, versionArgs, { quiet: true });
  return res.code === 0;
}

/**
 * Make sure the pinned uv is installed under `~/.zephyr_ide/tools/uv/<ver>/`
 * and return its path, or undefined if it could not be installed (offline,
 * unsupported platform, checksum mismatch, ...). Failures are logged, never
 * thrown, so callers can fall back to the system Python.
 */
export function ensureUv(): Promise<string | undefined> {
  return once("uv", async () => {
    const binPath = getUvBinaryPath();
    if (await isUsableBinary(binPath, ["--version"])) {
      return binPath;
    }

    const asset = getUvAsset();
    if (!asset) {
      outputWarning("uv", `No pinned uv build for ${os.platform()}/${os.arch()}; using system Python instead.`);
      return undefined;
    }

    const installDir = path.dirname(binPath);
    const archivePath = path.join(getManagedToolsDir(), "uv", asset.fileName);
    const stagingDir = `${installDir}.${process.pid}.staging`;
    try {
      outputInfo("uv", `Downloading uv ${UV_VERSION} (${asset.fileName})...`);
      await downloadVerified(asset.url, archivePath, asset.sha256);

      await fs.remove(stagingDir);
      await fs.ensureDir(stagingDir);
      // Windows 10+ tar.exe (bsdtar) handles .zip; Linux/macOS tar handles .tar.gz.
      const tar = await runManagedProcess("tar", ["-xf", archivePath, "-C", stagingDir], { quiet: true });
      if (tar.code !== 0) {
        throw new Error(`Failed to extract ${asset.fileName}: ${tar.stderr || tar.stdout}`);
      }

      // The .tar.gz has a top-level `uv-<triple>/` folder; the .zip does not.
      const exeName = path.basename(binPath);
      const candidates = [path.join(stagingDir, exeName), path.join(stagingDir, asset.fileName.replace(/\.(zip|tar\.gz)$/, ""), exeName)];
      const extracted = candidates.find(c => fs.pathExistsSync(c));
      if (!extracted) {
        throw new Error(`uv binary not found in ${asset.fileName}`);
      }
      const extractedDir = path.dirname(extracted);

      await fs.remove(installDir);
      await fs.move(extractedDir, installDir, { overwrite: true });
      if (os.platform() !== "win32") {
        await fs.chmod(binPath, 0o755);
      }
      if (!(await isUsableBinary(binPath, ["--version"]))) {
        throw new Error(`Installed uv at ${binPath} does not run`);
      }
      outputInfo("uv", `uv ${UV_VERSION} installed at ${binPath}`);
      return binPath;
    } catch (err) {
      outputWarning("uv", `Could not install uv: ${err instanceof Error ? err.message : String(err)}`);
      // Offline or blocked download: use a uv already on PATH (e.g. baked into
      // a devcontainer image), if there is one.
      if (await isUsableBinary("uv", ["--version"])) {
        outputInfo("uv", "Using the uv found on PATH instead.");
        return "uv";
      }
      return undefined;
    } finally {
      await fs.remove(stagingDir).catch(() => undefined);
      await fs.remove(archivePath).catch(() => undefined);
    }
  });
}

/**
 * Windows only: make sure the pinned standalone `7zr.exe` is installed under
 * `~/.zephyr_ide/tools/7zip/<ver>/` and return its path, or undefined on
 * failure. 7zr only handles `.7z` archives, which is what the SDK ships.
 */
export function ensure7zr(): Promise<string | undefined> {
  return once("7zr", async () => {
    if (os.platform() !== "win32") {
      return undefined;
    }
    const binPath = get7zrBinaryPath();
    if (await fs.pathExists(binPath)) {
      return binPath;
    }
    try {
      outputInfo("7-Zip", `Downloading 7zr.exe ${SEVEN_ZR_VERSION}...`);
      await downloadVerified(SEVEN_ZR_URL, binPath, SEVEN_ZR_SHA256);
      outputInfo("7-Zip", `7zr.exe installed at ${binPath}`);
      return binPath;
    } catch (err) {
      outputWarning("7-Zip", `Could not download 7zr.exe: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  });
}

// ---------------------------------------------------------------------------
// uv venv
// ---------------------------------------------------------------------------

/** Environment variables that keep uv's state inside `~/.zephyr_ide`. */
export function getUvEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...base,
    UV_PYTHON_INSTALL_DIR: getUvPythonInstallDir(),
    UV_CACHE_DIR: getUvCacheDir(),
  };
}

/**
 * Build the `uv venv` arguments. With no explicit interpreter, uv provides a
 * managed CPython `UV_PYTHON_VERSION` (downloaded on first use; it ships with
 * headers and tkinter). `--seed` installs pip, which `west packages pip` and
 * the existing `pip install` steps rely on.
 */
export function buildUvVenvArgs(venvPath: string, pythonOverride?: string): string[] {
  const args = ["venv", venvPath, "--seed", "--system-certs", "--no-progress"];
  if (pythonOverride) {
    args.push("--python", pythonOverride);
  } else {
    args.push("--python", UV_PYTHON_VERSION, "--managed-python");
  }
  return args;
}

/**
 * Create `venvPath` with uv. Returns true on success. Returns false (after
 * logging) if uv is unavailable or venv creation fails, so the caller can
 * fall back to `python -m venv`.
 */
export async function createVenvWithUv(venvPath: string, cwd: string, pythonOverride?: string): Promise<boolean> {
  const uv = await ensureUv();
  if (!uv) {
    return false;
  }
  outputInfo("uv", pythonOverride
    ? `Creating Python environment with uv using ${pythonOverride}...`
    : `Creating Python environment with uv (managed CPython ${UV_PYTHON_VERSION}; downloaded on first use)...`);
  const res = await runManagedProcess(uv, buildUvVenvArgs(venvPath, pythonOverride), { cwd, env: getUvEnv(), label: "uv venv" });
  if (res.code !== 0) {
    outputWarning("uv", `uv venv failed (exit ${res.code}).`);
    await fs.remove(venvPath).catch(() => undefined);
    return false;
  }
  return true;
}

/**
 * If `venvPath` is a venv whose base interpreter folder (`home` in
 * pyvenv.cfg) no longer exists — e.g. `~/.zephyr_ide/python` was deleted or
 * moved — return that missing folder. Returns undefined for healthy venvs,
 * non-venvs and unreadable files.
 */
export async function findMissingVenvHome(venvPath: string): Promise<string | undefined> {
  try {
    const cfg = await fs.readFile(path.join(venvPath, "pyvenv.cfg"), "utf8");
    const m = cfg.match(/^\s*home\s*=\s*(.+?)\s*$/m);
    if (!m) {
      return undefined;
    }
    return (await fs.pathExists(m[1])) ? undefined : m[1];
  } catch {
    return undefined;
  }
}
