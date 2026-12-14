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

import * as vscode from "vscode";
import * as fs from "fs-extra";
import { executeTaskHelper, getPlatformArch, getPlatformNameAsync, executeShellCommand, logDual } from "../utilities/utils";
import { outputInfo, outputWarning, outputError, notifyWarning } from "../utilities/output";
import manifestData from "./host-tools-manifest.json";
import { getPythonBackend } from "./managed_tools";

// Interfaces for the manifest structure
export interface PackageManager {
  check_command: string;
  install_command?: string;
  post_install_setup?: Array<{
    architectures: string[];
    command: string;
    notes: string;
  }>;
  install_url?: string;
}

export interface PythonVersionCheck {
  /** Minimum required version, e.g. "3.12". */
  minimum: string;
  /**
   * Ordered list of executable commands to probe. The first candidate that
   * exists AND meets the minimum version is selected. Candidates may include
   * the literal token `$(brew --prefix)`, which is resolved once per process.
   * Multi-token forms like `py -3` are supported as-is.
   */
  candidates: string[];
}

/**
 * Version floor for a tool other than Python. A tool below it still counts as
 * available: older Zephyr releases accept it, and reinstalling from the same
 * package manager would not upgrade it. The check reports a warning instead.
 */
export interface MinimumVersionAdvisory {
  /** Minimum version, e.g. "3.28". */
  minimum: string;
  /** First Zephyr release that requires the minimum, e.g. "4.5". */
  zephyr: string;
  /** How to upgrade on this platform; written to the output log. */
  upgrade_hint: string;
}

export interface PlatformPackage {
  name: string;
  package: string;
  /**
   * Shell command whose success means the package is present. The token
   * `{python}` is replaced with the interpreter selected by the platform's
   * Python `version_check` entry, so checks such as "are the headers
   * installed" run against the same Python the venv is built from.
   */
  check_command: string;
  /**
   * Only needed when the workspace venv is built from the system Python
   * (`zephyr-ide.pythonBackend: "system"`). With the default uv backend the
   * venv uses a uv-managed Python, so these entries are not required.
   */
  system_python_only?: boolean;
  /** winget only: install scope (`user` avoids a UAC prompt). */
  install_scope?: "user" | "machine";
  architectures?: string[];
  post_install_step?: string;
  /**
   * For Python packages: structured version probing that picks a specific
   * interpreter from a prioritised candidate list rather than relying on
   * whatever `python3`/`python` resolves first on PATH.
   */
  version_check?: PythonVersionCheck;
  /**
   * Minimum version recent Zephyr releases need, compared against the version
   * `check_command` prints.
   */
  min_version?: MinimumVersionAdvisory;
}

export interface HostToolsManifest {
  supported_architectures: string[];
  package_managers: { [key: string]: PackageManager };
  platforms: { [key: string]: { manager: string } };
  platform_packages: { [key: string]: PlatformPackage[] };
}

export interface PackageStatus {
  name: string;
  package: string;
  available: boolean;
  installing?: boolean;
  pendingRestart?: boolean;
  error?: string;
  /** Set when the package is available but older than its `min_version`. */
  warning?: string;
}



/**
 * Refresh PATH environment variable on Windows to pick up newly installed tools
 * This updates the current process's PATH with the latest from the registry
 */
export async function refreshWindowsPath(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }

  try {
    logDual("[HOST TOOLS] Refreshing Windows PATH environment variable...");

    // Fetch Machine and User PATH in a single spawn. executeShellCommand
    // already runs commands through powershell.exe on Windows, so wrapping
    // the expression in an extra "powershell -Command" (as before) launched
    // a redundant nested PowerShell process per call, twice per refresh.
    const cmd = `"$([System.Environment]::GetEnvironmentVariable('Path','Machine'))|$([System.Environment]::GetEnvironmentVariable('Path','User'))"`;
    const result = await executeShellCommand(cmd, '', false);
    const [machinePath = '', userPath = ''] = (result.stdout || '').trim().split('|');

    // Combine Machine and User paths
    const registryPath = machinePath + (userPath ? ';' + userPath : '');

    if (registryPath) {
      // Merge registry paths with existing process PATH to preserve any
      // paths added at the process level (e.g. GITHUB_PATH in CI, or
      // paths added by the VS Code extension host).
      const registryEntries = registryPath.split(';').filter(Boolean);
      const currentEntries = (process.env.PATH || '').split(';').filter(Boolean);

      // Build a set of registry entries (lowercased) for deduplication
      const registrySet = new Set(registryEntries.map(e => e.toLowerCase()));

      // Keep any current PATH entries that are NOT in the registry
      // (these were added at the process level and should be preserved)
      const extraEntries = currentEntries.filter(e => !registrySet.has(e.toLowerCase()));

      // Final PATH: registry paths first, then any extra process-level paths
      const mergedPath = [...registryEntries, ...extraEntries].join(';');
      process.env.PATH = mergedPath;
      logDual("[HOST TOOLS] ✅ Windows PATH refreshed successfully");
      if (extraEntries.length > 0) {
        logDual(`[HOST TOOLS]    Preserved ${extraEntries.length} process-level PATH entries`);
      }
    }
  } catch (error) {
    logDual(`[HOST TOOLS] Warning: Failed to refresh Windows PATH: ${error}`);
  }
}

let manifestCache: HostToolsManifest | null = null;

/**
 * Load and parse the host tools manifest file
 */
export function loadHostToolsManifest(): HostToolsManifest {
  if (manifestCache) {
    return manifestCache;
  }

  try {
    // Use the imported manifest data directly
    manifestCache = manifestData as HostToolsManifest;

    if (!manifestCache) {
      throw new Error("Host tools manifest is empty or invalid");
    }

    return manifestCache;
  } catch (error) {
    outputError("Host Tools", `Error loading manifest: ${error}`);
    throw new Error(`Failed to load host tools manifest: ${error}`);
  }
}

/** All Linux distro families that can be returned by detectLinuxDistro(). */
export const LINUX_DISTRO_FAMILIES = ["apt", "fedora", "arch", "clear"] as const;
export type LinuxDistroFamily = typeof LINUX_DISTRO_FAMILIES[number];

/**
 * In-flight / resolved detection promise.  Undefined means no detection has
 * been started yet.  Caching the Promise (rather than a boolean flag) prevents
 * concurrent callers from racing and each independently falling back to "apt"
 * before the first probe completes.
 */
let linuxDetectionPromise: Promise<string> | undefined = undefined;

/**
 * Detect the Linux distribution family by reading /etc/os-release.
 * Returns one of: "fedora" (dnf-based), "arch" (pacman-based),
 * "clear" (swupd-based), or "apt" (Debian/Ubuntu and other apt-based distros).
 *
 * The result is cached: concurrent callers all await the same Promise, so the
 * probe runs at most once per process lifetime (or after resetLinuxDistroCache).
 */
export async function detectLinuxDistro(): Promise<string> {
  if (linuxDetectionPromise !== undefined) {
    return linuxDetectionPromise;
  }

  linuxDetectionPromise = (async (): Promise<string> => {
    try {
      const result = await executeShellCommand("cat /etc/os-release", "", false);
      if (!result.stdout) {
        return "apt";
      }

      const text = result.stdout.toString();
      const lines = text.split("\n");

      const getValue = (key: string): string | undefined => {
        const line = lines.find(l => l.startsWith(`${key}=`));
        return line?.slice(key.length + 1).trim().replace(/^"|"$/g, "").toLowerCase();
      };

      const id = getValue("ID") ?? "";
      const idLike = getValue("ID_LIKE") ?? "";

      // Check for Clear Linux first (unique ID)
      if (id === "clear-linux-os") {
        return "clear";
      }

      // Check for Arch-based distros
      const archIds = new Set(["arch", "manjaro", "endeavouros", "artix", "garuda"]);
      if (archIds.has(id) || idLike.split(/\s+/).filter(l => l).some(l => l === "arch")) {
        return "arch";
      }

      // Check for Fedora/RHEL/CentOS-based distros
      const fedoraIds = new Set(["fedora", "rhel", "centos", "rocky", "almalinux", "ol"]);
      if (fedoraIds.has(id) || idLike.split(/\s+/).filter(l => l).some(l => l === "fedora" || l === "rhel")) {
        return "fedora";
      }

      // Default: treat as apt-based (Debian/Ubuntu and derivatives)
      return "apt";
    } catch {
      return "apt";
    }
  })();

  return linuxDetectionPromise;
}

/**
 * Reset the Linux distro detection cache (used for testing).
 */
export function resetLinuxDistroCache(): void {
  linuxDetectionPromise = undefined;
}

/**
 * Override the cached Linux distro family (used for testing only).
 * Has no effect outside of test code.
 */
export function setLinuxDistroForTesting(distro: string): void {
  linuxDetectionPromise = Promise.resolve(distro);
}

/**
 * Resolve the manifest platform key for the current Linux distribution.
 * Returns "linux" (apt), "linux-fedora" (dnf), "linux-arch" (pacman), or "linux-clear" (swupd).
 */
async function getLinuxPlatformKeyAsync(): Promise<string> {
  const distro = await detectLinuxDistro();
  switch (distro) {
    case "fedora": return "linux-fedora";
    case "arch": return "linux-arch";
    case "clear": return "linux-clear";
    default: return "linux";
  }
}

/**
 * Resolve a package manager from a manifest platform key string.
 */
function getPackageManagerFromPlatformKey(platformKey: string): { name: string; config: PackageManager } | null {
  const manifest = loadHostToolsManifest();

  const platformConfig = manifest.platforms[platformKey];
  if (!platformConfig) {
    return null;
  }

  const managerName = platformConfig.manager;
  const managerConfig = manifest.package_managers[managerName];

  if (!managerConfig) {
    return null;
  }

  return { name: managerName, config: managerConfig };
}

/**
 * Get the package manager for the current platform (async version with remote detection).
 * On Linux, performs distribution detection to select the correct package manager.
 */
export async function getPackageManagerForPlatformAsync(): Promise<{ name: string; config: PackageManager } | null> {
  const platformName = await getPlatformNameAsync();

  let platformKey: string;
  switch (platformName) {
    case "linux":
      platformKey = await getLinuxPlatformKeyAsync();
      break;
    case "macos":
      platformKey = "mac";
      break;
    case "windows":
      platformKey = "windows";
      break;
    default:
      return null;
  }

  return getPackageManagerFromPlatformKey(platformKey);
}

/**
 * Check if a package manager is available
 */
export async function checkPackageManagerAvailable(): Promise<boolean> {
  const manager = await getPackageManagerForPlatformAsync();
  if (!manager) {
    return false;
  }

  try {
    const result = await executeShellCommand(manager.config.check_command, "", true);
    // Command succeeded if stdout is not undefined (even if empty)
    return result.stdout !== undefined;
  } catch (error) {
    return false;
  }
}

/**
 * Install the package manager
 */
export async function installPackageManager(): Promise<boolean> {
  const manager = await getPackageManagerForPlatformAsync();
  if (!manager) {
    outputInfo("Host Tools", "No package manager found for this platform");
    return false;
  }

  if (!manager.config.install_command) {
    outputInfo("Host Tools", `${manager.name} requires manual installation`);
    if (manager.config.install_url) {
      outputInfo("Host Tools", `Please install from: ${manager.config.install_url}`);
    }
    return false;
  }

  outputInfo("Host Tools", `Installing ${manager.name}...`);
  const result = await executeTaskHelper(
    `Install ${manager.name}`,
    manager.config.install_command,
    ""
  );

  if (!result) {
    outputError("Host Tools", `Failed to install ${manager.name}`);
    return false;
  }

  // Run post-install setup if needed
  if (manager.config.post_install_setup) {
    const arch = getPlatformArch();
    for (const setup of manager.config.post_install_setup) {
      if (setup.architectures.includes(arch)) {
        outputInfo("Host Tools", `Running post-install setup: ${setup.notes}`);
        const setupResult = await executeTaskHelper(
          `Setup ${manager.name}`,
          setup.command,
          ""
        );
        if (!setupResult) {
          outputWarning("Host Tools", `Post-install setup failed`);
        }
      }
    }
  }

  return true;
}

/**
 * Detect the active python3 minor version and return the matching
 * `python3.X-venv` apt package name (e.g. "python3.12-venv"). Returns
 * undefined if python3 is not available or the version cannot be parsed.
 */
async function detectVersionedPythonVenvPackage(): Promise<string | undefined> {
  const minor = await detectPython3MinorVersion();
  if (minor === undefined) { return undefined; }
  return `python3.${minor}-venv`;
}

/**
 * Return the active python3 minor version number (e.g. 12 for 3.12).
 * Returns undefined if python3 is unavailable or the version cannot be parsed.
 *
 * Uses the same prioritised candidate-list logic as `pickPythonExecutable`,
 * preferring `python3.12` over a generic `python3` in mixed-Python
 * environments. This matches what the deadsnakes-based install registers as
 * the default and avoids resolving against an older system python that may
 * still be on PATH after install.
 */
async function detectPython3MinorVersion(): Promise<number | undefined> {
  // Probe candidates in priority order; pick the first one that runs and
  // reports a parseable Python 3.x version, regardless of the floor. We need
  // *some* version here even on systems where the floor isn't met yet.
  const picked = await pickPythonExecutable(["python3.12", "python3"], [3, 0]);
  if (picked.valid && picked.version) {
    const parts = picked.version.split(".");
    const minor = parseInt(parts[1], 10);
    return isNaN(minor) ? undefined : minor;
  }
  return undefined;
}

/**
 * On distros where Python 3.12 is not in the default apt repositories
 * (e.g. Ubuntu 22.04 Jammy Jellyfish) add the deadsnakes PPA and refresh
 * the package cache so that `python3.12` and its supporting packages become
 * available for installation.
 *
 * The function is a no-op when python3.12 is already known to apt.
 * Returns true on success (PPA already present or successfully added).
 */
async function addDeadsnakesPPAIfNeeded(): Promise<boolean> {
  // Quick check: is python3.12 already in the apt package index?
  const probe = await executeShellCommand("apt-cache show python3.12", "", true);
  if (probe.stdout !== undefined) {
    // python3.12 is already available — nothing to do.
    return true;
  }

  outputInfo("Host Tools", "python3.12 not found in default apt repos — adding deadsnakes PPA...");

  // Keep this in one task so sudo prompts at most once for this PPA flow
  // (interactive sudo caches credentials for the TTY for a few minutes, so
  // three sequential conditionalSudoCmd() calls here still only prompt once).
  // Each step is wrapped individually rather than the whole chain so that
  // root-without-sudo containers (no `sudo` binary installed) work too —
  // wrapping the full "A && B && C" chain in one `sudo (...)` would only
  // apply sudo to the first command.
  const ppaOk = await executeTaskHelper(
    "Configure deadsnakes PPA for Python 3.12",
    `${conditionalSudoCmd("apt install -y --no-install-recommends software-properties-common")} && ${conditionalSudoCmd("add-apt-repository -y ppa:deadsnakes/ppa")} && ${conditionalSudoCmd("apt-get update -qq")}`,
    ""
  );
  if (!ppaOk) {
    outputError("Host Tools", "Failed to configure deadsnakes/ppa");
    return false;
  }

  outputInfo("Host Tools", "deadsnakes PPA added — python3.12 packages are now available");
  return true;
}

/**
 * Host tools required for the current platform and Python backend. Entries
 * marked `system_python_only` are left out under the uv backend, so the
 * panel, headless install/check and tools validation don't ask for a system
 * Python the workspace won't use.
 */
export async function getPlatformPackages(): Promise<PlatformPackage[]> {
  const packages = await getAllPlatformPackages();
  if (getPythonBackend() === "system") {
    return packages;
  }
  return packages.filter(pkg => !pkg.system_python_only);
}

/**
 * Every manifest package for the current platform, including the system
 * Python entries. Used to locate the system interpreter (for the system
 * backend, the uv fallback and `{python}` checks).
 */
async function getAllPlatformPackages(): Promise<PlatformPackage[]> {
  const manifest = loadHostToolsManifest();
  const manager = await getPackageManagerForPlatformAsync();

  if (!manager) {
    return [];
  }

  const packages = manifest.platform_packages[manager.name] || [];
  const arch = getPlatformArch();

  // Filter packages by architecture if specified
  return packages.filter(pkg => {
    if (!pkg.architectures) {
      return true;
    }
    return pkg.architectures.includes(arch);
  });
}

/**
 * Parse a "Python X.Y.Z" string into a [major, minor, patch] tuple. Returns
 * undefined if the string cannot be parsed (e.g. empty output from the
 * Microsoft Store python.exe stub, or unrelated output).
 */
function parsePythonVersion(rawOutput: string): [number, number, number] | undefined {
  const versionMatch = rawOutput.match(/Python\s+(\d+)\.(\d+)\.(\d+)/i);
  if (!versionMatch) {
    return undefined;
  }
  return [parseInt(versionMatch[1], 10), parseInt(versionMatch[2], 10), parseInt(versionMatch[3], 10)];
}

/**
 * Heuristic: detect when running `python` resolves to the Microsoft Store
 * python.exe stub on Windows. The stub either prints nothing on `--version`
 * or emits a "was not found" / "Microsoft Store" notice instead of a real
 * Python version banner. We treat both as "not installed" so the version
 * picker falls through to the next candidate (typically `py -3`).
 */
function isMicrosoftStorePythonStub(stdout: string, stderr: string): boolean {
  const combined = `${stdout || ""}${stderr || ""}`.trim();
  if (combined === "") {
    return true;
  }
  const lowered = combined.toLowerCase();
  return (
    lowered.includes("microsoft store") ||
    lowered.includes("was not found") ||
    lowered.includes("manage app execution aliases")
  );
}

/** Cached resolved path for `$(brew --prefix)`. `null` means "tried, failed". */
let brewPrefixCache: string | null | undefined;

/**
 * Resolve the literal token `$(brew --prefix)` inside a candidate string by
 * running `brew --prefix` once per process and substituting the result.
 * Returns undefined if the token is present but `brew` is unavailable.
 */
async function resolveBrewPrefix(candidate: string): Promise<string | undefined> {
  if (!candidate.includes("$(brew --prefix)")) {
    return candidate;
  }
  if (brewPrefixCache === undefined) {
    try {
      const result = await executeShellCommand("brew --prefix", "", false);
      const prefix = (result.stdout || "").trim();
      brewPrefixCache = prefix.length > 0 ? prefix : null;
    } catch {
      brewPrefixCache = null;
    }
  }
  if (!brewPrefixCache) {
    return undefined;
  }
  return candidate.split("$(brew --prefix)").join(brewPrefixCache);
}

/** Reset the cached `brew --prefix` result. Intended for tests. */
export function _resetBrewPrefixCacheForTest(): void {
  brewPrefixCache = undefined;
}

export interface PythonVersionResult {
  valid: boolean;
  version?: string;
  executable?: string;
  error?: string;
}

/**
 * Probe a single candidate executable command, e.g. `python3.12`,
 * `/opt/homebrew/opt/python@3/bin/python3`, or `py -3`. Returns the parsed
 * version and pass/fail relative to the [major, minor] floor.
 */
async function checkPythonVersion(
  pythonCommand: string,
  minimum: [number, number]
): Promise<PythonVersionResult> {
  try {
    // On Windows the probe runs through PowerShell, which reports a missing
    // command as CLIXML progress/error records on stderr. Silence progress
    // output so nothing but Python's own banner comes back.
    const probe = process.platform === "win32"
      ? `$ProgressPreference='SilentlyContinue'; ${pythonCommand} --version`
      : `${pythonCommand} --version`;
    const result = await executeShellCommand(probe, "", false);

    // The shell command failed (e.g. command not found). Python 2 prints its
    // banner on stderr, so only treat stderr as meaningful if it has one.
    if (result.stdout === undefined && !parsePythonVersion(result.stderr || "")) {
      return { valid: false, executable: pythonCommand, error: "Executable not found" };
    }

    const stdout = result.stdout || "";
    const stderr = result.stderr || "";

    // Special-case the Windows Microsoft Store stub which produces empty or
    // promotional output instead of a real version banner.
    if (isMicrosoftStorePythonStub(stdout, stderr)) {
      return { valid: false, executable: pythonCommand, error: "Microsoft Store python stub (no version reported)" };
    }

    // Some Python builds (especially older Windows ones) write to stderr.
    const rawOutput = stdout || stderr;
    const parsed = parsePythonVersion(rawOutput);
    if (!parsed) {
      return { valid: false, executable: pythonCommand, error: "Could not parse Python version" };
    }

    const [major, minor, patch] = parsed;
    const versionStr = `${major}.${minor}.${patch}`;
    const [minMajor, minMinor] = minimum;

    if (major < minMajor || (major === minMajor && minor < minMinor)) {
      return {
        valid: false,
        version: versionStr,
        executable: pythonCommand,
        error: `Python ${versionStr} found at ${pythonCommand}, but version >= ${minMajor}.${minMinor} is required`,
      };
    }

    return { valid: true, version: versionStr, executable: pythonCommand };
  } catch (error) {
    return { valid: false, executable: pythonCommand, error: String(error) };
  }
}

/**
 * Iterate the supplied candidate executables in priority order, returning the
 * first one that runs and meets the minimum [major, minor] version. Candidates
 * may include the `$(brew --prefix)` token, which is resolved on demand.
 *
 * If no candidate satisfies the floor, the result with the highest reported
 * version is returned (so callers can produce a precise error message such as
 * "Python 3.10.6 found, but >= 3.12 is required") — matching the historical
 * single-candidate behaviour.
 */
export async function pickPythonExecutable(
  candidates: string[],
  minimum: [number, number]
): Promise<PythonVersionResult> {
  if (candidates.length === 0) {
    return { valid: false, error: "No Python candidates configured" };
  }

  const attempts: PythonVersionResult[] = [];
  for (const rawCandidate of candidates) {
    const resolved = await resolveBrewPrefix(rawCandidate);
    if (resolved === undefined) {
      attempts.push({ valid: false, executable: rawCandidate, error: "Could not resolve $(brew --prefix)" });
      continue;
    }
    const attempt = await checkPythonVersion(resolved, minimum);
    if (attempt.valid) {
      return attempt;
    }
    attempts.push(attempt);
  }

  // Pick the attempt with the highest parsed version, if any, for the most
  // helpful error. Otherwise return the first failure.
  const versioned = attempts.filter(a => !!a.version);
  if (versioned.length > 0) {
    versioned.sort((a, b) => comparePythonVersions(b.version!, a.version!));
    return versioned[0];
  }
  return attempts[0];
}

/** Compare two "X.Y.Z" version strings; returns negative/zero/positive. */
function comparePythonVersions(a: string, b: string): number {
  const pa = a.split(".").map(n => parseInt(n, 10));
  const pb = b.split(".").map(n => parseInt(n, 10));
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) {
      return diff;
    }
  }
  return 0;
}

/** Parse a "X.Y" minimum string into a [major, minor] tuple. */
function parseMinimumVersion(s: string): [number, number] {
  const m = s.match(/^(\d+)\.(\d+)/);
  if (!m) {
    // Defensive default; manifest is authored, so this shouldn't fire.
    return [3, 12];
  }
  return [parseInt(m[1], 10), parseInt(m[2], 10)];
}

/**
 * Probe the platform-appropriate Python candidates from the host tools manifest
 * and return the executable of the first one that meets the minimum version
 * requirement. Falls back to the platform default ("python3" / "python") if no
 * candidate in the manifest satisfies the floor.
 *
 * This is the function that should be used when creating a virtual environment
 * so that the venv is seeded with the required Python version rather than
 * whatever generic `python3` resolves to on PATH.
 */
export async function getDefaultPythonExecutable(): Promise<string> {
  const packages = await getAllPlatformPackages();
  const pythonPkg = packages.find(p => p.version_check !== undefined);

  if (pythonPkg?.version_check) {
    const minimum = parseMinimumVersion(pythonPkg.version_check.minimum);
    const result = await pickPythonExecutable(pythonPkg.version_check.candidates, minimum);
    if (result.valid && result.executable) {
      outputInfo("Python Setup", `Selected Python executable for venv creation: ${result.executable} (${result.version})`);
      return result.executable;
    }
    outputWarning(
      "Python Setup",
      `No Python candidate met the minimum requirement (${pythonPkg.version_check.minimum}); falling back to platform default. ${result.error ?? ""}`
    );
  }

  // Fallback: use the same platform default as the pre-existing logic
  const platformName = await getPlatformNameAsync();
  return platformName === "linux" || platformName === "macos" ? "python3" : "python";
}

const PYTHON_PLACEHOLDER = "{python}";

/**
 * Replace the `{python}` token in a check command. Multi-token commands such
 * as `py -3.12` are inserted as-is; paths with spaces are quoted.
 */
export function substitutePythonPlaceholder(command: string, python: string): string {
  const needsQuotes = /\s/.test(python) && !/^py\s+-\d/.test(python);
  const value = needsQuotes ? (process.platform === "win32" ? `& "${python}"` : `"${python}"`) : python;
  return command.split(PYTHON_PLACEHOLDER).join(value);
}

/**
 * The interpreter the platform's Python `version_check` entry selects, used
 * to evaluate `{python}` checks. Falls back to whatever passes the floor-less
 * probe so a check can still run (and fail meaningfully) on an old Python.
 */
async function getSelectedPythonForChecks(): Promise<string | undefined> {
  const packages = await getAllPlatformPackages();
  const pythonPkg = packages.find(p => p.version_check !== undefined);
  if (!pythonPkg?.version_check) {
    return undefined;
  }
  const minimum = parseMinimumVersion(pythonPkg.version_check.minimum);
  const picked = await pickPythonExecutable(pythonPkg.version_check.candidates, minimum);
  if (picked.valid && picked.executable) {
    return picked.executable;
  }
  const any = await pickPythonExecutable(pythonPkg.version_check.candidates, [3, 0]);
  return any.valid ? any.executable : undefined;
}

/**
 * Build the winget install command. Packages are always matched by exact id
 * (`--id <id> --exact`): bare names are resolved by winget's search, which
 * can match nothing or the wrong package (e.g. `python` stopped resolving
 * once Python.PythonInstallManager was published).
 */
export function buildWingetInstallCommand(pkg: Pick<PlatformPackage, "package" | "install_scope">): string {
  const scope = pkg.install_scope ? ` --scope ${pkg.install_scope}` : "";
  return `winget install --id ${pkg.package} --exact${scope} --accept-package-agreements --accept-source-agreements`;
}

/**
 * dnf: headers must match the interpreter the venv is built from. When the
 * selected Python is a versioned binary (e.g. `python3.12` next to a newer
 * default `python3`), install `python3.12-devel` instead of `python3-devel`.
 */
async function resolveDnfPackage(pkg: PlatformPackage): Promise<string> {
  if (pkg.package !== "python3-devel") {
    return pkg.package;
  }
  const python = await getSelectedPythonForChecks();
  const m = python?.match(/python3\.(\d+)$/);
  return m ? `python3.${m[1]}-devel` : pkg.package;
}

/** Packages whose minimum-version warning has already been shown this session. */
const minimumVersionNotified = new Set<string>();

/**
 * Compare the first version number in a check command's output with the
 * package's minimum version. Returns the warning when it is older, logging it
 * every time and showing it as a notification once per session; returns
 * undefined when it is new enough or no version can be read.
 */
function checkMinimumVersion(name: string, advisory: MinimumVersionAdvisory, output: string): string | undefined {
  const found = output.match(/(\d+)\.(\d+)(?:\.\d+)?/);
  if (!found) {
    return undefined;
  }
  const [minMajor, minMinor] = parseMinimumVersion(advisory.minimum);
  const major = parseInt(found[1], 10);
  const minor = parseInt(found[2], 10);
  if (major > minMajor || (major === minMajor && minor >= minMinor)) {
    return undefined;
  }

  const warning = vscode.l10n.t(
    "{0} {1} is installed, but building Zephyr {2} or later requires {0} {3} or newer.",
    name, found[0], advisory.zephyr, advisory.minimum
  );
  outputWarning("Host Tools", warning, !minimumVersionNotified.has(name));
  outputInfo("Host Tools", advisory.upgrade_hint);
  minimumVersionNotified.add(name);
  return warning;
}

/**
 * Check if a single package is available
 */
export async function checkPackageAvailable(pkg: PlatformPackage): Promise<PackageStatus> {
  try {
    // Structured Python version check (preferred): probe a prioritised
    // candidate list and report the *specific* interpreter that was selected.
    // This is the authoritative check for these packages, so skip
    // pkg.check_command entirely rather than spawning it just to discard the
    // result.
    if (pkg.version_check) {
      const minimum = parseMinimumVersion(pkg.version_check.minimum);
      const picked = await pickPythonExecutable(pkg.version_check.candidates, minimum);

      if (!picked.valid) {
        const detail = picked.error || `Python version < ${pkg.version_check.minimum}`;
        outputWarning("Host Tools", `${pkg.name}: ${detail}`);
        return {
          name: pkg.name,
          package: pkg.package,
          available: false,
          error: detail,
        };
      }

      outputInfo(
        "Host Tools",
        `${pkg.name} ${picked.version} detected via ${picked.executable} (>= ${pkg.version_check.minimum} required)`
      );
      return {
        name: pkg.name,
        package: pkg.package,
        available: true,
      };
    }

    let checkCommand = pkg.check_command;
    if (checkCommand.includes(PYTHON_PLACEHOLDER)) {
      const python = await getSelectedPythonForChecks();
      if (!python) {
        return { name: pkg.name, package: pkg.package, available: false, error: "Python not found" };
      }
      checkCommand = substitutePythonPlaceholder(checkCommand, python);
    }

    const result = await executeShellCommand(checkCommand, "", false);
    // Command succeeded if stdout is not undefined (even if empty)
    const available = result.stdout !== undefined;
    const warning = available && pkg.min_version
      ? checkMinimumVersion(pkg.name, pkg.min_version, result.stdout ?? "")
      : undefined;

    return {
      name: pkg.name,
      package: pkg.package,
      available,
      error: available ? undefined : "Not found",
      warning,
    };
  } catch (error) {
    return {
      name: pkg.name,
      package: pkg.package,
      available: false,
      error: String(error)
    };
  }
}

/**
 * Check all platform packages (runs checks in parallel)
 */
export async function checkAllPackages(): Promise<PackageStatus[]> {
  const packages = await getPlatformPackages();
  return Promise.all(packages.map(pkg => checkPackageAvailable(pkg)));
}

interface AptInstallPlan {
  aptPackages: string[];
  postAptSteps: Array<{ label: string; command: string }>;
}

/**
 * Resolve apt install targets and post-install actions for a package.
 * Keeps Python 3.12/deadsnakes behavior consistent across single and batch installs.
 *
 * @param pkg - The package to resolve.
 * @param minorVersionOverride - When set, used as the Python minor version for
 *   version-matched packages (python3-dev, python3-venv, python3-tk) instead of
 *   detecting the currently installed version. Pass this in batch installs where
 *   the Python3 entry (which installs 3.12) is resolved before the others.
 */
async function resolveAptInstallPlan(pkg: PlatformPackage, minorVersionOverride?: number): Promise<AptInstallPlan> {
  let aptPackages = [pkg.package];
  const postAptSteps: Array<{ label: string; command: string }> = [];

  if (pkg.version_check) {
    // The Python interpreter entry. Ensure python3.12 is reachable via apt
    // (adds deadsnakes PPA on 22.04) and install it together with its headers.
    const ppaOk = await addDeadsnakesPPAIfNeeded();
    if (!ppaOk) {
      outputWarning("Host Tools", "Could not ensure python3.12 apt availability; falling back to python3 and python3-dev");
      aptPackages = [pkg.package, "python3-dev"];
    } else {
      aptPackages = ["python3.12", "python3.12-dev"];
      // After install, make `python3` point to the new 3.12 binary.
      postAptSteps.push({
        label: vscode.l10n.t("Register python3.12 as default python3"),
        command: "sudo update-alternatives --install /usr/bin/python3 python3 /usr/bin/python3.12 1",
      });
    }
  } else if (pkg.package === "python3-dev") {
    // Headers must match the interpreter the venv is built from: install the
    // version-matched package as well (e.g. python3.12-dev from deadsnakes).
    const minor = minorVersionOverride ?? await detectPython3MinorVersion();
    if (minor !== undefined) {
      aptPackages = [pkg.package, `python3.${minor}-dev`];
    }
  } else if (pkg.package === "python3-venv") {
    // Plain `python3-venv` may not include ensurepip on all distros; use
    // the version-matched package to be safe.
    const minor = minorVersionOverride ?? await detectPython3MinorVersion();
    if (minor !== undefined) {
      aptPackages = [pkg.package, `python3.${minor}-venv`];
    }
  } else if (pkg.package === "python3-tk") {
    // Install the version-matched tkinter so it works with the active
    // python3.12 interpreter set up by the python3-dev step.
    const minor = minorVersionOverride ?? await detectPython3MinorVersion();
    if (minor !== undefined) {
      aptPackages = [pkg.package, `python3.${minor}-tk`];
    }
  }

  return { aptPackages, postAptSteps };
}

/**
 * Build a shell command that uses `sudo` only when necessary.
 *
 * - If `sudo` is present in PATH, prefix the command with it (handles a normal
 *   user account where privilege escalation is required).
 * - If `sudo` is absent but the process is already running as root (UID 0),
 *   run the command directly (common inside Docker containers such as the CI
 *   `archlinux:latest` or `fedora:latest` images).
 * - Otherwise, print an error and exit non-zero.
 *
 * Using this instead of unconditional `sudo` fixes failures in minimal distro
 * containers where `sudo` is not installed.
 */
function conditionalSudoCmd(cmd: string): string {
  return `if command -v sudo >/dev/null 2>&1; then sudo ${cmd}; elif [ "$(id -u)" -eq 0 ]; then ${cmd}; else echo "sudo is required but not installed" >&2; exit 1; fi`;
}

/**
 * Install a single package.
 * @param pkg - The package to install.
 * @param resolvedManager - Pre-resolved package manager; if omitted, looked up from the platform.
 *   Callers that install multiple packages in a loop should resolve this once and pass it in to
 *   avoid repeated async platform-detection calls.
 */
export async function installPackage(pkg: PlatformPackage, resolvedManager?: { name: string; config: PackageManager }): Promise<boolean> {
  const manager = resolvedManager ?? await getPackageManagerForPlatformAsync();
  if (!manager) {
    outputWarning("Host Tools", "No package manager found for this platform");
    return false;
  }

  let installCommand: string;
  const postAptSteps: Array<{ label: string; command: string }> = [];
  switch (manager.name) {
    case "homebrew":
      installCommand = `brew install ${pkg.package}`;
      break;
    case "apt": {
      const plan = await resolveAptInstallPlan(pkg);
      postAptSteps.push(...plan.postAptSteps);
      // conditionalSudoCmd() uses interactive sudo when present (password
      // prompts work on Ubuntu setups that scope sudo timestamp credentials
      // per terminal/TTY) and falls back to running directly when already
      // root without sudo installed (e.g. minimal container images).
      // Run apt-get update first to ensure package lists are current.
      installCommand = `${conditionalSudoCmd("apt-get update")} && ${conditionalSudoCmd(`apt install -y --no-install-recommends ${plan.aptPackages.join(" ")}`)}`;
      break;
    }
    case "dnf":
      installCommand = conditionalSudoCmd(`dnf install -y ${await resolveDnfPackage(pkg)}`);
      break;
    case "pacman":
      installCommand = conditionalSudoCmd(`pacman -S --noconfirm ${pkg.package}`);
      break;
    case "swupd":
      installCommand = conditionalSudoCmd(`swupd bundle-add ${pkg.package}`);
      break;
    case "winget":
      installCommand = buildWingetInstallCommand(pkg);
      break;
    default:
      outputWarning("Host Tools", `Unknown package manager: ${manager.name}`);
      return false;
  }

  outputInfo("Host Tools", `Installing ${pkg.name}...`);
  const result = await executeTaskHelper(
    `Install ${pkg.name}`,
    installCommand,
    ""
  );

  if (!result) {
    outputError("Host Tools", `Failed to install ${pkg.name}`);
    return false;
  }

  // Run any post-apt steps (e.g. update-alternatives after python3.12 install)
  for (const step of postAptSteps) {
    outputInfo("Host Tools", `Running: ${step.label}...`);
    const stepOk = await executeTaskHelper(step.label, step.command, "");
    if (!stepOk) {
      outputWarning("Host Tools", `${step.label} failed — manual configuration may be required`);
    }
  }

  // Run post-install step if specified
  if (pkg.post_install_step) {
    outputInfo("Host Tools", `Running post-install step for ${pkg.name}...`);
    const postInstallResult = await executeTaskHelper(
      `Post-install ${pkg.name}`,
      pkg.post_install_step,
      ""
    );
    if (!postInstallResult) {
      outputWarning("Host Tools", `Post-install step failed for ${pkg.name}`);
    }
  }

  outputInfo("Host Tools", `Successfully installed ${pkg.name}`);

  // Verify the package is now available
  const status = await checkPackageAvailable(pkg);
  if (!status.available) {
    outputWarning("Host Tools", `${pkg.name} was installed but is not yet available. A VS Code restart may be required.`);
  }

  return true;
}

/**
 * Install multiple packages with a single apt invocation when possible.
 * This reduces repeated sudo password prompts during bulk installs.
 */
export async function installPackagesBatch(packages: PlatformPackage[], resolvedManager?: { name: string; config: PackageManager }): Promise<boolean> {
  if (packages.length === 0) {
    return true;
  }

  const manager = resolvedManager ?? await getPackageManagerForPlatformAsync();
  if (!manager) {
    outputWarning("Host Tools", "No package manager found for this platform");
    return false;
  }

  if (manager.name === "dnf" || manager.name === "pacman") {
    // Batch install with a single command for dnf and pacman
    const packageList = manager.name === "dnf"
      ? (await Promise.all(packages.map(p => resolveDnfPackage(p)))).join(" ")
      : packages.map(p => p.package).join(" ");
    const installCmd = manager.name === "dnf"
      ? `dnf install -y ${packageList}`
      : `pacman -S --noconfirm ${packageList}`;
    const batchCmd = conditionalSudoCmd(installCmd);
    outputInfo("Host Tools", `Installing ${packages.length} package(s) in a single ${manager.name} command...`);
    const ok = await executeTaskHelper(`Install missing host tools (${manager.name})`, batchCmd, "");
    if (!ok) {
      outputError("Host Tools", `Batch ${manager.name} install failed`);
      return false;
    }
    // Run per-package post-install steps
    for (const pkg of packages) {
      if (!pkg.post_install_step) { continue; }
      outputInfo("Host Tools", `Running post-install step for ${pkg.name}...`);
      const postInstallResult = await executeTaskHelper(`Post-install ${pkg.name}`, pkg.post_install_step, "");
      if (!postInstallResult) {
        outputWarning("Host Tools", `Post-install step failed for ${pkg.name}`);
      }
    }
    return true;
  } else if (manager.name !== "apt") {
    // Sequential installs for other managers (swupd, winget)
    let ok = true;
    for (const pkg of packages) {
      const success = await installPackage(pkg, manager);
      if (!success) {
        ok = false;
      }
    }
    return ok;
  }

  const aptPackageSet = new Set<string>();
  const postAptSteps: Array<{ label: string; command: string }> = [];
  // Tracks the Python minor version selected by the Python3 step so that
  // subsequent python3-dev / python3-venv / python3-tk resolutions use the same version
  // rather than the pre-install system Python (which may be older on 22.04).
  let resolvedPythonMinor: number | undefined;

  for (const pkg of packages) {
    const plan = await resolveAptInstallPlan(pkg, resolvedPythonMinor);
    // If the Python entry resolved to python3.12, track version for dev/venv/tk.
    if (pkg.version_check && plan.aptPackages.includes("python3.12-dev")) {
      resolvedPythonMinor = 12;
    }
    for (const aptPkg of plan.aptPackages) {
      aptPackageSet.add(aptPkg);
    }
    postAptSteps.push(...plan.postAptSteps);
  }

  const aptPackages = Array.from(aptPackageSet);
  if (aptPackages.length === 0) {
    return true;
  }

  outputInfo("Host Tools", `Installing ${packages.length} package(s) in a single apt command...`);
  // See installPackage()'s apt case for why each step is wrapped individually.
  const installCommand = `${conditionalSudoCmd("apt-get update")} && ${conditionalSudoCmd(`apt install -y --no-install-recommends ${aptPackages.join(" ")}`)}`;
  const installOk = await executeTaskHelper("Install missing host tools (apt)", installCommand, "");

  if (!installOk) {
    outputError("Host Tools", "Batch apt install failed");
    return false;
  }

  const seenStepCommands = new Set<string>();
  for (const step of postAptSteps) {
    if (seenStepCommands.has(step.command)) {
      continue;
    }
    seenStepCommands.add(step.command);
    outputInfo("Host Tools", `Running: ${step.label}...`);
    const stepOk = await executeTaskHelper(step.label, step.command, "");
    if (!stepOk) {
      outputWarning("Host Tools", `${step.label} failed — manual configuration may be required`);
    }
  }

  for (const pkg of packages) {
    if (!pkg.post_install_step) {
      continue;
    }
    outputInfo("Host Tools", `Running post-install step for ${pkg.name}...`);
    const postInstallResult = await executeTaskHelper(
      `Post-install ${pkg.name}`,
      pkg.post_install_step,
      ""
    );
    if (!postInstallResult) {
      outputWarning("Host Tools", `Post-install step failed for ${pkg.name}`);
    }
  }

  return true;
}

/**
 * Install all missing packages
 */
export async function installAllMissingPackages(): Promise<boolean> {
  const statuses = await checkAllPackages();
  const missingPackages = statuses.filter(s => !s.available);

  if (missingPackages.length === 0) {
    outputInfo("Host Tools", "All packages are already installed");
    return true;
  }

  outputInfo("Host Tools", `Found ${missingPackages.length} missing packages`);

  const packages = await getPlatformPackages();
  const manager = await getPackageManagerForPlatformAsync();

  const missingPkgs = missingPackages
    .map(s => packages.find(p => p.name === s.name))
    .filter((p): p is PlatformPackage => !!p);

  const allSuccess = await installPackagesBatch(missingPkgs, manager ?? undefined);

  if (allSuccess) {
    outputInfo("Host Tools", "All missing packages installed successfully");
    void vscode.window.showInformationMessage(
      vscode.l10n.t("Host tools installed successfully. You may need to restart VS Code for changes to take effect.")
    );
  } else {
    outputWarning("Host Tools", "Some packages failed to install");
    notifyWarning("Host Tools",
      vscode.l10n.t("Some host tools failed to install. Check the output for details.")
    );
  }

  return allSuccess;
}

/**
 * Install package manager only (for multi-step CI workflows)
 * Returns true if package manager is available, false if it was installed and needs restart
 */
export async function installPackageManagerHeadless(): Promise<boolean> {
  const manager = await getPackageManagerForPlatformAsync();
  if (!manager) {
    logDual("[HOST TOOLS] No package manager configuration found for this platform");
    return false;
  }

  const pmAvailable = await checkPackageManagerAvailable();
  if (pmAvailable) {
    logDual(`✅ ${manager.name} found`);
    return true;
  }

  logDual(`⚠️  ${manager.name} not found`);

  const pmSuccess = await installPackageManager();
  if (!pmSuccess) {
    logDual(`❌ Failed to install ${manager.name}`);
    return false;
  }

  logDual(`✅ Installed ${manager.name}`);

  // On Windows, refresh PATH after installing package manager
  if (process.platform === 'win32') {
    await refreshWindowsPath();

    // Check if package manager is now available after PATH refresh
    const pmNowAvailable = await checkPackageManagerAvailable();
    if (pmNowAvailable) {
      logDual(`✅ ${manager.name} is now available`);
      return true;
    }
  }

  // Return false on non-Windows or if PATH refresh didn't make package manager available
  return false; // macOS/Linux may need restart for PATH updates
}

/**
 * Install host packages only (assumes package manager is available)
 * Returns true if all packages are available, false if they were installed and need restart
 */
export async function installHostPackagesHeadless(): Promise<boolean> {
  // First verify package manager is available
  const pmAvailable = await checkPackageManagerAvailable();
  if (!pmAvailable) {
    logDual("[HOST TOOLS] Package manager not available - run install-package-manager-headless first");
    return false;
  }

  // Check all packages and log status
  const statuses = await checkAllPackages();
  const allAvailable = statuses.every(s => s.available);

  if (allAvailable) {
    // All packages already available - log each one
    for (const status of statuses) {
      logDual(`✅ ${status.name} found`);
    }
    return true;
  }

  // Log available packages and collect missing ones for batch install.
  const packages = await getPlatformPackages();
  const manager = await getPackageManagerForPlatformAsync();

  const missingPkgs: PlatformPackage[] = [];
  for (const status of statuses) {
    if (status.available) {
      logDual(`✅ ${status.name} found`);
    } else {
      logDual(`⚠️  ${status.name} not found`);
      const pkg = packages.find(p => p.name === status.name);
      if (pkg) {
        missingPkgs.push(pkg);
      }
    }
  }

  const batchOk = await installPackagesBatch(missingPkgs, manager ?? undefined);
  const packagesWereInstalled = batchOk;

  if (!batchOk) {
    logDual(`❌ Some packages failed to install`);
  } else {
    for (const pkg of missingPkgs) {
      logDual(`✅ Installed ${pkg.name}`);
    }
  }

  // On Windows, refresh PATH after installing packages so they become available immediately
  if (packagesWereInstalled && process.platform === 'win32') {
    await refreshWindowsPath();
  }

  // Verify all packages are now available on PATH
  const finalStatuses = await checkAllPackages();
  const finalAllAvailable = finalStatuses.every(s => s.available);

  if (finalAllAvailable) {
    return true;
  } else {
    return false; // Return false to indicate restart needed for PATH updates
  }
}

/**
 * Install host tools (package manager + packages)
 * Returns true only when ALL packages are available on PATH
 * Returns false when package manager was installed or packages were installed but not yet available
 */
export async function installHostToolsHeadless(): Promise<boolean> {
  outputInfo("Host Tools", "Starting headless host tools installation...");

  // Ensure package manager is available first
  const pmReady = await installPackageManagerHeadless();
  if (!pmReady) {
    outputWarning("Host Tools", "Package manager not available after install attempt — restart may be needed");
    return false;
  }

  // Delegate to installHostPackagesHeadless which handles check → install → verify
  return installHostPackagesHeadless();
}

/**
 * Check if all host tools are available (for Step 3 verification)
 * Logs the status of each tool
 */
export async function checkHostToolsHeadless(): Promise<boolean> {
  const statuses = await checkAllPackages();

  // Log each package status
  for (const status of statuses) {
    if (status.available) {
      logDual(`✅ ${status.name} found`);
    } else {
      logDual(`❌ ${status.name} not found`);
    }
  }

  return statuses.every(s => s.available);
}

/**
 * Load a vendor-supplied host-tools.json and return the packages applicable
 * to the current platform and CPU architecture.
 *
 * The vendor file must follow the same schema as the bundled
 * `host-tools-manifest.json` (same `HostToolsManifest` shape).  Packages
 * whose `architectures` array does not include the current architecture are
 * filtered out, matching the behaviour of `getPlatformPackages()`.
 *
 * @param hostToolsPath Absolute path to the vendor's host-tools.json.
 * @returns Array of applicable `PlatformPackage` objects, or an empty array on
 *   any error (parse failure, missing file, unknown platform).
 */
export async function loadVendorHostToolsManifest(hostToolsPath: string): Promise<PlatformPackage[]> {
  try {
    const raw = await fs.readFile(hostToolsPath, "utf-8");
    const manifest = JSON.parse(raw) as HostToolsManifest;

    const manager = await getPackageManagerForPlatformAsync();
    if (!manager) {
      return [];
    }

    const packages: PlatformPackage[] = manifest.platform_packages?.[manager.name] ?? [];
    const arch = getPlatformArch();

    return packages.filter(pkg => !pkg.architectures || pkg.architectures.includes(arch));
  } catch (error) {
    outputWarning("Vendor Host Tools", `Failed to load vendor host tools manifest at ${hostToolsPath}: ${error}`);
    return [];
  }
}

/**
 * Show an information message listing the vendor tool names and ask the user
 * whether to install them.
 *
 * @param packages The vendor packages that would be installed.
 * @returns `true` if the user clicked **Allow**, `false` if they clicked **Skip**
 *   or dismissed the dialog.
 */
export async function confirmVendorToolsInstall(packages: PlatformPackage[]): Promise<boolean> {
  if (packages.length === 0) {
    return false;
  }

  const toolNames = packages.map(p => p.name).join(", ");
  const choice = await vscode.window.showInformationMessage(
    vscode.l10n.t("The selected vendor configuration requires the following additional tools: {0}. Would you like to install them now?", toolNames),
    vscode.l10n.t("Allow"),
    vscode.l10n.t("Skip")
  );
  return choice === vscode.l10n.t("Allow");
}