/*
Copyright 2024-2026 mylonics 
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
import * as path from "upath";
import * as util from "util";
import * as cp from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as yaml from 'js-yaml';
import { LoggedTaskTerminal } from "./build-log";

import { SetupState, WorkspaceConfig } from "../setup_utilities/types";
import { getToolchainDir, resolveToolchainDirPath } from "../setup_utilities/workspace-config";
import { initOutputChannel, getOutputChannel, outputCommand, outputError, outputInfo, outputLine, outputWarning, type ShellCommandResult } from "./output";
import {
  CORTEX_DEBUG_RUNNERS,
  WEST_DEBUG_RUNNERS,
  clearDiscoveredRunners,
  getAllWestRunners,
  setActiveDiscoveredRunnerKey,
  setDiscoveredRunners,
} from "../project_utilities/runner_selector";
export type { ShellCommandResult } from "./output";

/**
 * Returns true when the resolved toolchain directory actually contains an
 * installed Zephyr SDK (a `zephyr-sdk-*` subdirectory with a `sdk_version`
 * file).  Used to gate injection of `ZEPHYR_SDK_INSTALL_DIR` into spawned
 * shells — we only want to override CMake's SDK discovery when the extension
 * has actually installed an SDK at that location.  Otherwise, users who
 * installed the Zephyr SDK manually elsewhere (and rely on CMake's
 * `~/zephyr-sdk-*` / package-registry auto-detection) would have that
 * discovery suppressed by an empty extension-managed directory.
 */
function hasInstalledSDKSync(): boolean {
  try {
    const dir = resolveToolchainDirPath();
    if (!fs.existsSync(dir)) { return false; }
    const entries = fs.readdirSync(dir);
    for (const entry of entries) {
      if (!entry.startsWith("zephyr-sdk-")) { continue; }
      if (fs.existsSync(path.join(dir, entry, "sdk_version"))) {
        return true;
      }
    }
  } catch {
    // Treat scan errors as "no SDK present" — fall back to CMake auto-detection.
  }
  return false;
}

/**
 * Resolve the ZEPHYR_BASE value that should be injected into spawned shells
 * and terminals, honoring the `zephyr-ide.disableZephyrBaseInjection` and
 * `zephyr-ide.zephyrBaseOverride` settings. Returns undefined when
 * ZEPHYR_BASE must not be injected at all (disabled, or no zephyr dir known
 * yet — e.g. a workspace that was marked complete without a west scan).
 */
export function getEffectiveZephyrBase(setupState: SetupState): string | undefined {
  const cfg = vscode.workspace.getConfiguration();
  if (cfg.get<boolean>("zephyr-ide.disableZephyrBaseInjection", false)) {
    return undefined;
  }

  const override = cfg.get<string | null>("zephyr-ide.zephyrBaseOverride", null);
  if (override && override.trim()) {
    const overridePath = override.trim();
    if (path.isAbsolute(overridePath)) {
      return overridePath;
    }
    const base = setupState.setupPath && setupState.setupPath.trim()
      ? setupState.setupPath
      : vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    return base ? path.resolve(base, overridePath) : path.resolve(overridePath);
  }

  return setupState.zephyrDir && setupState.zephyrDir.trim() ? setupState.zephyrDir : undefined;
}

/**
 * Populate VIRTUAL_ENV, ZEPHYR_BASE, and ZEPHYR_SDK_INSTALL_DIR on `env` from
 * the given setupState. These vars are normally exposed to integrated
 * terminals via VS Code's `environmentVariableCollection`, but that does not
 * reliably reach child_process or task shells in all environments, so we
 * inject them directly. ZEPHYR_SDK_INSTALL_DIR is only overridden when the
 * extension has actually installed an SDK at the resolved toolchain dir
 * (otherwise CMake's auto-detection of manually installed SDKs is preserved).
 */
function applyPythonShellEnv(env: { [key: string]: string | undefined }, setupState: SetupState): void {
  if (setupState.env["VIRTUAL_ENV"]) {
    env["VIRTUAL_ENV"] = setupState.env["VIRTUAL_ENV"];
  }
  const zephyrBase = getEffectiveZephyrBase(setupState);
  if (zephyrBase) {
    env["ZEPHYR_BASE"] = zephyrBase;
  }
  if (!process.env.ZEPHYR_SDK_INSTALL_DIR && hasInstalledSDKSync()) {
    env["ZEPHYR_SDK_INSTALL_DIR"] = getToolchainDir();
  }
}

/**
 * Set the output channel for dual logging
 * This should be called once during extension activation
 */
export function setOutputChannel(channel: vscode.OutputChannel): void {
  // Wire up the centralised output module
  initOutputChannel(channel);
}

/**
 * Helper function to log messages to both output channel and console
 * Useful for messages that need to appear in both Extension Host output and test console
 */
export function logDual(message: string): void {
  const channel = getOutputChannel();
  if (channel) {
    channel.appendLine(message);
  }
  console.log(message);
}

/**
 * Encode a dynamic string for use in a VS Code TreeItem `id`.
 *
 * VS Code's internal tree-handle construction splits on `/`, so any
 * forward- or back-slash inside an ID segment creates phantom
 * parent/child relationships and incorrect indentation.
 *
 * Uses underscore-based escaping instead of percent-encoding to avoid
 * any chance of VS Code decoding `%2F` back to `/` internally.
 * The escape character `_` is doubled first to keep the mapping
 * collision-free, then `/`, `\`, and `:` are replaced with two-char
 * sequences that can never appear in another encoded segment.
 */
export function sanitizeTreeId(segment: string): string {
  return segment
    .replace(/_/g, '__')
    .replace(/\//g, '_s')
    .replace(/\\/g, '_b')
    .replace(/:/g, '_c');
}

/**
 * Canonicalize a filesystem path for comparison and deduplication.
 * Normalizes separators (via upath) and strips any trailing slashes so that
 * `/ws/foo` and `/ws/foo/` resolve to the same key.
 *
 * Root paths (`/` on POSIX, `C:/` on Windows) are left intact so that
 * `isWorkspaceLocal` cannot incorrectly match every path via a bare `''`
 * or drive-letter prefix (e.g. `'C:'`).
 */
export function canonicalizePath(p: string): string {
  const normalized = path.normalize(p);
  const stripped = normalized.replace(/\/+$/, '');
  // Guard: don't collapse a root path to '' (POSIX) or a bare drive letter
  // like 'C:' (Windows).  Either would make startsWith() match every sub-path.
  if (stripped === '' || /^[A-Za-z]:$/.test(stripped)) {
    return normalized;
  }
  return stripped;
}

/**
 * Returns true when `installPath` is considered "local" relative to the
 * currently open VS Code folder (`rootPath`).
 *
 * A workspace is local when:
 * - it exactly equals `rootPath`, OR
 * - `rootPath` is nested inside it (the open folder lives within the workspace).
 *
 * Both paths are canonicalized (normalized + trailing-slash stripped) before
 * comparison so platform differences and cosmetic slash variants don't matter.
 */
export function isWorkspaceLocal(rootPath: string, installPath: string): boolean {
  const normalizedRoot = canonicalizePath(rootPath);
  const normalizedInstall = canonicalizePath(installPath);
  return normalizedInstall === normalizedRoot || normalizedRoot.startsWith(normalizedInstall + '/');
}

/**
 * Compare two workspace install paths for sorting relative to the currently
 * open VS Code folder (`rootPath`).
 *
 * A path is considered "local" when:
 * - it exactly equals `rootPath`, OR
 * - `rootPath` starts with the install path followed by a separator (i.e.
 *   the open folder is *inside* that workspace directory).
 *
 * Trailing slashes are stripped after normalization so double-slash false
 * negatives cannot occur.  When both paths are local (nested workspaces),
 * the longer/more-specific path wins; when neither matches, the order is
 * preserved (return 0).
 *
 * @param rootPath - The open VS Code folder (wsConfig.rootPath)
 * @param aInstallPath - First workspace install path to compare
 * @param bInstallPath - Second workspace install path to compare
 * @returns Negative if `a` should sort before `b`, positive if `b` first, 0 if equal rank
 */
export function compareWorkspacePathsByLocality(rootPath: string, aInstallPath: string, bInstallPath: string): number {
  const aIsLocal = isWorkspaceLocal(rootPath, aInstallPath);
  const bIsLocal = isWorkspaceLocal(rootPath, bInstallPath);
  if (aIsLocal && !bIsLocal) { return -1; }
  if (!aIsLocal && bIsLocal) { return 1; }
  // Both match (nested workspaces): prefer the more specific (longer) path
  if (aIsLocal && bIsLocal) { return canonicalizePath(bInstallPath).length - canonicalizePath(aInstallPath).length; }
  return 0;
}

/**
 * Load and parse a YAML file if it exists.
 * Returns the parsed document, or undefined if the file does not exist.
 */
export function loadYamlFile(filePath: string): any | undefined {
  if (fs.existsSync(filePath)) {
    return yaml.load(fs.readFileSync(filePath, 'utf-8'));
  }
  return undefined;
}

/**
 * Twister's test definition files, in the order Twister reads them. Zephyr 4.5
 * renamed every sample.yaml and testcase.yaml to tests.yaml; older releases and
 * out-of-tree modules still use the old names.
 */
export const TEST_DEFINITION_FILENAMES = ["testcase.yaml", "tests.yaml", "sample.yaml"];

/** Files that can describe a sample (a top-level `sample:` key), in lookup order. */
export const SAMPLE_DEFINITION_FILENAMES = ["tests.yaml", "sample.yaml"];

/** Path of the first of `names` that exists in `dir`, or undefined when none does. */
export function findDefinitionFile(dir: string, names: readonly string[] = TEST_DEFINITION_FILENAMES): string | undefined {
  return names.map(name => path.join(dir, name)).find(filePath => fs.existsSync(filePath));
}

// Platform
const platform: NodeJS.Platform = os.platform();

// Arch
const arch: string = os.arch();

// Cache for remote platform detection
let remotePlatformCache: string | undefined = undefined;
let remotePlatformDetected = false;

/**
 * Detect the actual platform when running in a remote environment (WSL, SSH, etc.)
 * This is necessary because os.platform() returns the local OS, not the remote OS
 */
async function detectRemotePlatform(): Promise<string | undefined> {
  if (remotePlatformDetected) {
    return remotePlatformCache;
  }

  remotePlatformDetected = true;

  try {
    // Check if we're in a remote environment
    const remoteName = vscode.env.remoteName;
    if (!remoteName) {
      // Not in a remote environment, use local platform
      remotePlatformCache = undefined;
      return undefined;
    }

    // We're in a remote environment, detect the actual OS
    // Run uname to detect the OS (works on Linux/macOS)
    const result = await executeShellCommand("uname -s", "", false);
    if (result.stdout) {
      const uname = result.stdout.toString().trim().toLowerCase();
      if (uname === "linux") {
        remotePlatformCache = "linux";
        return "linux";
      } else if (uname === "darwin") {
        remotePlatformCache = "darwin";
        return "darwin";
      }
    }

    // If uname fails, try to detect Windows (though unlikely in remote)
    const winResult = await executeShellCommand("ver", "", false);
    if (winResult.stdout && winResult.stdout.toString().toLowerCase().includes("windows")) {
      remotePlatformCache = "win32";
      return "win32";
    }
  } catch (error) {
    // If detection fails, log and fall back to local platform
    outputInfo("Platform Detection", `Remote platform detection failed: ${error}`);
  }

  remotePlatformCache = undefined;
  return undefined;
}

/**
 * Map a Node.js process.platform string to a user-friendly platform name.
 */
function mapPlatformString(platformStr: string): string | undefined {
  switch (platformStr) {
    case "darwin":
      return "macos";
    case "linux":
      return "linux";
    case "win32":
      return "windows";
  }
  return undefined;
}

export function getPlatformName() {
  // For remote environments, use the cached value if available
  if (remotePlatformCache !== undefined) {
    return mapPlatformString(remotePlatformCache);
  }

  // Fall back to local platform
  return mapPlatformString(platform);
}

/**
 * Async version of getPlatformName that detects remote platform
 */
export async function getPlatformNameAsync(): Promise<string | undefined> {
  const remotePlatform = await detectRemotePlatform();
  if (remotePlatform !== undefined) {
    const mapped = mapPlatformString(remotePlatform);
    if (mapped) {
      return mapped;
    }
  }

  // Fall back to local platform
  return getPlatformName();
}

export function getPlatformArch() {
  switch (arch) {
    case "x64":
      return "x86_64";
    case "arm64":
      return "aarch64";
  }
  return arch;
}

export function isMacOS() {
  return platform === "darwin";
}

export function isWindows() {
  return platform === "win32";
}

/** Cached result of the LongPathsEnabled registry check. undefined = not yet read. */
let _longPathsEnabledCache: boolean | undefined = undefined;

/**
 * Check whether the Windows LongPathsEnabled registry key is set to 1.
 * The result is cached for the lifetime of the extension process to avoid
 * repeated PowerShell round-trips. The cache is cleared when
 * enableWindowsLongPaths() writes the registry key.
 * Returns false when not on Windows or when the check cannot be performed.
 */
export async function checkWindowsLongPathsEnabled(): Promise<boolean> {
  if (platform !== "win32") {
    return false;
  }
  if (_longPathsEnabledCache !== undefined) {
    return _longPathsEnabledCache;
  }
  try {
    // executeShellCommand already uses powershell.exe on Windows, so pass the
    // script directly without an extra "powershell -Command" wrapper.
    const cmd = `(Get-ItemProperty -Path 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\FileSystem' -Name LongPathsEnabled -ErrorAction SilentlyContinue).LongPathsEnabled`;
    const result = await executeShellCommand(cmd, "", false);
    _longPathsEnabledCache = result.stdout?.trim() === "1";
    return _longPathsEnabledCache;
  } catch {
    _longPathsEnabledCache = false;
    return false;
  }
}

/**
 * Enable Windows long path support by setting the LongPathsEnabled registry
 * key to 1.  Requires administrator privileges; the PowerShell process is
 * launched with -Verb RunAs so the user sees a UAC prompt.
 * Returns true if the registry write succeeded, false otherwise.
 */
export async function enableWindowsLongPaths(): Promise<boolean> {
  if (platform !== "win32") {
    return false;
  }
  try {
    // executeShellCommand already uses powershell.exe on Windows, so pass the
    // Start-Process command directly without an extra "powershell -Command" wrapper.
    // The key takes effect immediately for new processes — no restart needed.
    const cmd = `Start-Process powershell -Verb RunAs -Wait -ArgumentList '-Command Set-ItemProperty -Path HKLM:\\SYSTEM\\CurrentControlSet\\Control\\FileSystem -Name LongPathsEnabled -Value 1'`;
    await executeShellCommand(cmd, "", false);
    // Invalidate the cache so checkWindowsLongPathsEnabled() does a fresh read.
    _longPathsEnabledCache = undefined;
    // Verify the key was actually set (UAC deny or other failures leave it unset)
    const enabled = await checkWindowsLongPathsEnabled();
    if (!enabled) {
      outputInfo("Long Paths", "LongPathsEnabled registry write did not take effect — UAC may have been denied or the process lacked privileges.");
    }
    return enabled;
  } catch (error) {
    outputInfo("Long Paths", `Failed to enable Windows long paths: ${error}`);
    return false;
  }
}

export function isWSL() {
  return vscode.env.remoteName === "wsl";
}

export async function getPythonVenvBinaryFolder(setupState: SetupState) {
  if (setupState.env["VIRTUAL_ENV"]) {
    const platformName = await getPlatformNameAsync();
    if (platformName === "windows") {
      return path.join(setupState.env["VIRTUAL_ENV"], `Scripts`);
    }
    return path.join(setupState.env["VIRTUAL_ENV"], `bin`);
  }
  return '';
}

export async function getRootPathFs(first = false) {
  const rootPath = await getRootPath(first);
  if (rootPath && rootPath.fsPath) {
    return rootPath.fsPath;
  }
  return undefined;
}

export async function getRootPath(first = false) {
  const rootPaths = vscode.workspace.workspaceFolders;
  if (rootPaths === undefined) {
    return;
  } else if (rootPaths.length > 1) {
    if (first) {
      return rootPaths[0].uri;
    }

    const pickOptions: vscode.QuickPickOptions = {
      ignoreFocusOut: true,
      placeHolder: vscode.l10n.t("Select Workspace Root"),
    };
    const roots: vscode.QuickPickItem[] = rootPaths.map(x => ({ label: x.name, description: x.uri.fsPath }));

    const selectedRoot = await vscode.window.showQuickPick(roots, pickOptions);
    if (selectedRoot && selectedRoot.description) {
      return vscode.Uri.file(selectedRoot.description);
    }
  } else {
    return rootPaths[0].uri;
  }
}

export async function getLaunchConfigurationByName(wsConfig: WorkspaceConfig, configName: string, folderName?: string) {
  const configurations = await getLaunchConfigurations(wsConfig);
  if (!configurations) {
    return;
  }

  // When a folder is specified, require an exact name+folder match.
  // Falling back to a name-only match across folders would silently start the
  // wrong configuration in a multi-root workspace where two folders define
  // configs of the same name (issue #17).
  if (folderName) {
    for (const config of configurations) {
      if (config.name === configName && config.workspaceFolder === folderName) {
        return config;
      }
    }
    return undefined;
  }

  // No folder recorded — accept the first name match (workspace/global scope).
  for (const config of configurations) {
    if (config.name === configName) {
      return config;
    }
  }
}

/**
 * Resolve `${input:...}` variable references in a debug configuration.
 *
 * VS Code only resolves input variables for configs it looks up by name from a
 * settings source (launch.json / .code-workspace).  Configs passed as inline
 * `DebugConfiguration` objects to `startDebugging` bypass that resolution.
 * This function fills that gap by collecting the `inputs` array from the
 * appropriate launch scope and resolving each reference.  When a
 * `scopeFolderUri` is provided the folder's inputs take priority, followed
 * by workspace-level inputs and finally global inputs — mirroring VS Code's
 * own resolution order.  When no folder is given (workspace-level config)
 * only workspace and global inputs are consulted.
 *
 * Supports `command`, `promptString`, and `pickString` input types.
 *
 * Returns `undefined` if a referenced input is missing or the user cancels a
 * prompt.
 */
export async function resolveConfigInputs(
  config: vscode.DebugConfiguration,
  scopeFolderUri?: vscode.Uri
): Promise<vscode.DebugConfiguration | undefined> {
  // Collect all ${input:...} ids referenced in the config.
  const inputRefs = new Set<string>();
  (function walk(obj: any) {
    if (typeof obj === 'string') {
      for (const m of obj.matchAll(/\$\{input:([^}]+)\}/g)) {
        inputRefs.add(m[1]);
      }
    } else if (Array.isArray(obj)) {
      obj.forEach(walk);
    } else if (obj && typeof obj === 'object') {
      Object.values(obj).forEach(walk);
    }
  })(config);

  if (inputRefs.size === 0) {
    return config;
  }

  // Gather input definitions scoped the same way VS Code does:
  // folder-level first (only if a scope folder is given), then workspace, then global.
  const allInputs: any[] = [];
  if (scopeFolderUri) {
    allInputs.push(
      ...(vscode.workspace.getConfiguration("launch", scopeFolderUri)
        .inspect<any[]>("inputs")?.workspaceFolderValue ?? [])
    );
  }
  const inspect = vscode.workspace.getConfiguration("launch").inspect<any[]>("inputs");
  allInputs.push(...(inspect?.workspaceValue ?? []), ...(inspect?.globalValue ?? []));

  // First-wins: higher-priority scopes (folder) shadow lower ones (workspace/global).
  const inputById = new Map<string, any>();
  for (const i of allInputs) {
    if (i?.id && !inputById.has(i.id)) {
      inputById.set(i.id, i);
    }
  }

  // Resolve each referenced input to a concrete value.
  const resolved = new Map<string, string>();
  for (const id of inputRefs) {
    const def = inputById.get(id);
    if (!def) {
      vscode.window.showErrorMessage(
        vscode.l10n.t("Undefined input variable '{0}' in launch configuration.", id)
      );
      return undefined;
    }

    let value: string | undefined;
    switch (def.type) {
      case 'command':
        value = await vscode.commands.executeCommand<string>(def.command, def.args);
        break;
      case 'promptString':
        value = await vscode.window.showInputBox({
          prompt: def.description,
          value: def.default,
          password: def.password,
        });
        break;
      case 'pickString': {
        const rawOptions: any[] = def.options ?? [];
        const items: vscode.QuickPickItem[] = rawOptions.map((opt: any) =>
          typeof opt === 'string'
            ? { label: opt }
            : { label: opt.label ?? opt.value, description: opt.label ? opt.value : undefined }
        );
        const picked = await new Promise<vscode.QuickPickItem | undefined>(resolve => {
          const qp = vscode.window.createQuickPick();
          qp.items = items;
          qp.placeholder = def.description;
          if (def.default) {
            const defaultItem = items.find(item => item.label === def.default || item.description === def.default);
            if (defaultItem) {
              qp.activeItems = [defaultItem];
            }
          }
          qp.onDidAccept(() => { resolve(qp.activeItems[0]); qp.dispose(); });
          qp.onDidHide(() => { resolve(undefined); qp.dispose(); });
          qp.show();
        });
        if (picked) {
          const match = rawOptions.find((opt: any) =>
            typeof opt === 'string'
              ? opt === picked.label
              : (opt.label ?? opt.value) === picked.label
          );
          value = typeof match === 'string' ? match : match?.value;
        }
        break;
      }
      default:
        vscode.window.showWarningMessage(
          vscode.l10n.t("Unsupported input type '{0}' for input '{1}' in launch configuration.", String(def.type), id)
        );
        return undefined;
    }

    if (value === undefined) {
      return undefined; // user cancelled or command returned nothing
    }
    resolved.set(id, value);
  }

  // Substitute resolved values into all string properties.
  function substitute(obj: any): any {
    if (typeof obj === 'string') {
      return obj.replace(
        /\$\{input:([^}]+)\}/g,
        (_match, id) => resolved.get(id) ?? _match
      );
    }
    if (Array.isArray(obj)) {
      return obj.map(substitute);
    }
    if (obj && typeof obj === 'object') {
      const out: any = {};
      for (const [k, v] of Object.entries(obj)) {
        out[k] = substitute(v);
      }
      return out;
    }
    return obj;
  }

  return substitute(config);
}

/**
 * Format a launch target name for display.  In multi-root workspaces the
 * originating workspace folder is appended so the user can distinguish
 * identically-named configurations from different folders.
 */
export function getLaunchTargetDisplayName(targetName: string, targetFolder: string | undefined, fallback: string): string {
  // A "runner:xxx" target is pinned to a Zephyr runner; render it as
  // "Auto (runner: xxx)" so users don't see the raw magic prefix in the UI.
  if (targetName && targetName.startsWith(RUNNER_TARGET_PREFIX)) {
    const runnerName = targetName.slice(RUNNER_TARGET_PREFIX.length);
    return `Auto via runners.yaml — runner: ${runnerName}`;
  }
  const label = targetName || fallback;
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length <= 1 || !targetFolder) {
    return label;
  }
  return `${label} (${targetFolder})`;
}

/** Prefix used to store a runner-pinned target in a RunnerBind's `launch` slot or in the legacy launchTarget / attachTarget string. */
/** Legacy prefix, kept for backward-compat with old stored local-bind values. */
export const RUNNER_TARGET_PREFIX = "runner:";
/** Prefix for flash local-bind values (mirrors RunnerProfile "west-flash" kind). */
export const WEST_FLASH_PREFIX = "west-flash:";
/** Prefix for cortex-debug (auto-config) local-bind values. */
export const CORTEX_DEBUG_PREFIX = "cortex-debug:";
/** Prefix for west debugserver bridge local-bind values. */
export const WEST_DEBUG_PREFIX = "west-debug:";

const _RUNNER_ICON_PREFIX = "$(plug) ";
const _WEST_LABEL_SUFFIX = " (west)";

export async function selectLaunchConfiguration(
  wsConfig: WorkspaceConfig,
  defaultLabel?: string,
  /**
   * Issue #23: when supplied, runners not present in this list are demoted to
   * "(not in board's runners.yaml)" so the user understands which runners the
   * active build actually supports.
   */
  availableRunners?: string[],
  /**
   * Bind kind being picked.
   * - "flash": lists every known west runner under a "west flash" section.
   *   No launch.json (not valid for flashing).
   * - "debug" (default): shows launch.json configs first, then all
   *   debug-capable runners under both "cortex-debug (auto-config)" and
   *   "west debugserver bridge" sections — matching the Runner Profiles editor.
   */
  mode: "flash" | "debug" = "debug",
): Promise<{ name: string; workspaceFolder?: string; isDefault?: boolean; isRunner?: boolean } | undefined> {
  const configurations = mode === "flash" ? undefined : await getLaunchConfigurations(wsConfig);

  const pickOptions: vscode.QuickPickOptions = {
    ignoreFocusOut: true,
    placeHolder: mode === "flash" ? vscode.l10n.t("Select Flash Runner") : vscode.l10n.t("Select Launch Configuration"),
  };
  const isMultiRoot = (vscode.workspace.workspaceFolders?.length ?? 0) > 1;
  const items: vscode.QuickPickItem[] = [];

  if (defaultLabel) {
    items.push({
      label: defaultLabel,
      detail: mode === "flash"
        ? vscode.l10n.t("Use the default flash runner from runners.yaml")
        : vscode.l10n.t("Use Zephyr IDE automatic debug configuration (runners.yaml)"),
    });
  }

  const availableSet = availableRunners ? new Set(availableRunners) : undefined;

  if (mode === "flash") {
    // All west runners, categorised under "west flash".
    const allWestRunners = getAllWestRunners();
    const sortedRunners = availableSet
      ? [...allWestRunners.filter(r => availableSet.has(r)), ...allWestRunners.filter(r => !availableSet.has(r))]
      : allWestRunners;
    items.push({ label: "west flash", kind: vscode.QuickPickItemKind.Separator });
    items.push(...sortedRunners.map(r => ({
      label: `${_RUNNER_ICON_PREFIX}${r}`,
      description: !availableSet || availableSet.has(r) ? vscode.l10n.t("flash") : vscode.l10n.t("(not in board's runners.yaml)"),
      detail: vscode.l10n.t("Use the {0} runner for flashing.", r),
    } as vscode.QuickPickItem)));
  } else {
    // Debug/Attach: launch.json first, then two runner sections mirroring the
    // Runner Profile editor (cortex-debug auto-config + west debugserver bridge).
    // Sort available runners first, then runners not listed in this build's runners.yaml.
    const sortList = (list: string[]) => availableSet
      ? [...list.filter(r => availableSet.has(r)), ...list.filter(r => !availableSet.has(r))]
      : list;
    const sortedCortexRunners = sortList(CORTEX_DEBUG_RUNNERS);
    const sortedWestRunners = sortList(WEST_DEBUG_RUNNERS);

    if (configurations && configurations.length > 0) {
      items.push({ label: "launch.json", kind: vscode.QuickPickItemKind.Separator });
      items.push(...configurations.map(x => ({
        label: x.name,
        description: isMultiRoot ? x.workspaceFolder : undefined,
      })));
    }

    items.push({ label: vscode.l10n.t("cortex-debug (auto-config)"), kind: vscode.QuickPickItemKind.Separator });
    items.push(...sortedCortexRunners.map(r => ({
      label: `${_RUNNER_ICON_PREFIX}${r}`,
      description: !availableSet || availableSet.has(r) ? "auto-config" : vscode.l10n.t("(not in board's runners.yaml)"),
      detail: vscode.l10n.t("Pin to the {0} runner; cortex-debug config is generated from runners.yaml.", r),
    } as vscode.QuickPickItem)));

    items.push({ label: vscode.l10n.t("west debugserver bridge"), kind: vscode.QuickPickItemKind.Separator });
    items.push(...sortedWestRunners.map(r => ({
      label: `${_RUNNER_ICON_PREFIX}${r}${_WEST_LABEL_SUFFIX}`,
      description: !availableSet || availableSet.has(r) ? "west debugserver" : vscode.l10n.t("(not in board's runners.yaml)"),
      detail: vscode.l10n.t("Always use west debugserver bridge with the {0} runner.", r),
    } as vscode.QuickPickItem)));
  }

  const selected = await vscode.window.showQuickPick(items, pickOptions);
  if (!selected) { return undefined; }

  if (defaultLabel && selected.label === defaultLabel) {
    return { name: "", isDefault: true };
  }

  if (selected.label.startsWith(_RUNNER_ICON_PREFIX)) {
    const withoutIcon = selected.label.slice(_RUNNER_ICON_PREFIX.length);
    if (mode === "flash") {
      return { name: `${WEST_FLASH_PREFIX}${withoutIcon}`, isRunner: true };
    }
    if (withoutIcon.endsWith(_WEST_LABEL_SUFFIX)) {
      const runnerName = withoutIcon.slice(0, -_WEST_LABEL_SUFFIX.length);
      return { name: `${WEST_DEBUG_PREFIX}${runnerName}`, isRunner: true };
    }
    return { name: `${CORTEX_DEBUG_PREFIX}${withoutIcon}`, isRunner: true };
  }

  // launch.json pick — name is the label; description is the folder in multi-root.
  return { name: selected.label, workspaceFolder: selected.description };
}

export async function getLaunchConfigurations(wsConfig: WorkspaceConfig) {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    return;
  }

  const allConfigurations: any[] = [];

  // Step 1: Collect per-folder configs (.vscode/launch.json), tagged with the folder name.
  // Process these first so that in a single-folder workspace (where WorkspaceFolder-scoped
  // settings also appear in workspaceValue) folder entries always win over workspace entries.
  const folderLevelNames = new Set<string>();
  const seenFolderConfigs = new Set<string>();
  for (const folder of folders) {
    const folderConfigs = vscode.workspace.getConfiguration("launch", folder.uri)
      .inspect<any[]>("configurations")?.workspaceFolderValue ?? [];
    for (const cfg of folderConfigs) {
      const key = `${folder.name}\0${cfg.name}`;
      if (cfg.name && !seenFolderConfigs.has(key)) {
        seenFolderConfigs.add(key);
        folderLevelNames.add(cfg.name);
        allConfigurations.push({ ...cfg, workspaceFolder: folder.name });
      }
    }
  }

  // Step 2: Collect workspace-level (.code-workspace) then global (user settings) configs.
  // Skip any entry whose name was already collected from a folder scope — this prevents
  // duplicates in a single-folder workspace where both scopes read the same settings file.
  const inspect = vscode.workspace.getConfiguration("launch").inspect<any[]>("configurations");
  const seenNonFolderNames = new Set<string>();
  for (const cfg of [...(inspect?.workspaceValue ?? []), ...(inspect?.globalValue ?? [])]) {
    if (cfg.name && !seenNonFolderNames.has(cfg.name) && !folderLevelNames.has(cfg.name)) {
      seenNonFolderNames.add(cfg.name);
      allConfigurations.push({ ...cfg });
    }
  }

  return allConfigurations.length > 0 ? allConfigurations : undefined;
}


export const output = vscode.window.createOutputChannel("Zephyr IDE");

// Initialize output channel for dual logging
setOutputChannel(output);

export function closeTerminals(names: string[]) {
  const terminals = vscode.window.terminals;
  for (const terminal of terminals) {
    if (names.includes(terminal.name)) {
      terminal.dispose();
    }
  }
}

async function executeTask(task: vscode.Task) {
  // Register the listener BEFORE executing the task to avoid a race condition
  // where the task completes before the listener is set up.
  // Match by task definition (type + command) rather than name to avoid
  // conflicts when multiple tasks share the same display name.
  const taskType = (task.definition as any).type;
  const taskCommand = (task.definition as any).command;
  const taskDone = new Promise<number | undefined>(resolve => {
    const disposable = vscode.tasks.onDidEndTaskProcess(e => {
      const def = e.execution.task.definition as any;
      if (def.type === taskType && def.command === taskCommand) {
        disposable.dispose();
        resolve(e.exitCode);
      }
    });
  });

  const execution = await vscode.tasks.executeTask(task);
  outputLine("Starting Task: " + task.name);

  return taskDone;
}

export async function executeTaskHelperInPythonEnv(setupState: SetupState | undefined, taskName: string, cmd: string, cwd: string | undefined, overrideTempOnWindows: boolean = false, logFile?: string, extraEnv?: { [key: string]: string }) {
  // VS Code's environmentVariableCollection doesn't reliably propagate to task
  // shells in all environments (macOS, WSL, Windows CI/headless).  Inject the
  // required env vars directly into the task shell options instead.
  if (!setupState) {
    return await executeTaskHelper(taskName, cmd, cwd, extraEnv, logFile);
  }

  const win = isWindows();
  const pathSep = win ? ";" : ":";
  const pathKey = win ? "Path" : "PATH";
  const existingPath = process.env["PATH"] || process.env["Path"] || "";

  const env: { [key: string]: string } = { ...extraEnv };

  const venvBin = await getPythonVenvBinaryFolder(setupState);
  if (venvBin) {
    env[pathKey] = venvBin + pathSep + existingPath;
  }
  applyPythonShellEnv(env, setupState);

  if (win && overrideTempOnWindows) {
    // Redirect TMPDIR/TEMP/TMP to a short path so pip build isolation
    // directories don't exceed the MAX_PATH (260 chars) limit.
    const systemDrive = process.env.SYSTEMDRIVE || "C:";
    const shortTempDir = `${systemDrive}\\Temp`;
    try {
      if (!fs.existsSync(shortTempDir)) {
        fs.mkdirSync(shortTempDir, { recursive: true });
      }
      env["TMPDIR"] = shortTempDir;
      env["TEMP"] = shortTempDir;
      env["TMP"] = shortTempDir;
    } catch {
      // Proceed without overriding TEMP; paths may be longer than ideal.
    }
  }

  return await executeTaskHelper(taskName, cmd, cwd, env, logFile);
}

/** The shell that VS Code runs tasks in on Windows. */
function windowsTaskShell(): string {
  const profile = vscode.workspace.getConfiguration("terminal.integrated").get<{ path?: string | string[]; source?: string } | null>("automationProfile.windows");
  return String(profile?.path ?? profile?.source ?? vscode.env.shell);
}

/**
 * VS Code runs `powershell -Command <command>` without escaping the command. The double quotes are
 * then gone before PowerShell reads it, so "C:/My Files" turns into two arguments.
 */
export function quoteForPowerShell(cmd: string, shell: string): string {
  if (!cmd.includes('"') || !/powershell|pwsh/i.test(shell)) { return cmd; }
  // Backslashes only have to be doubled in front of a quote.
  return `"${cmd.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, "$&$&")}"`;
}

export async function executeTaskHelper(taskName: string, cmd: string, cwd: string | undefined, env?: { [key: string]: string }, logFile?: string) {
  outputCommand(taskName, cmd);
  if (logFile) {
    const terminal = new LoggedTaskTerminal(cmd, cwd, env, logFile);
    const result = new Promise<number>(resolve => terminal.onDidClose(resolve));
    const task = new vscode.Task(
      { type: "zephyr-ide:" + taskName, command: taskName },
      vscode.TaskScope.Workspace,
      taskName,
      "zephyr-ide",
      new vscode.CustomExecution(async () => terminal)
    );
    await vscode.tasks.executeTask(task);
    return (await result) === 0;
  }
  const options: vscode.ShellExecutionOptions = {
    // Coerce empty strings to undefined — VS Code's ShellExecution rejects
    // an empty-string cwd and emits "An unknown error occurred".
    cwd: cwd || undefined,
    ...(env && { env }),
  };

  const exec = new vscode.ShellExecution(isWindows() ? quoteForPowerShell(cmd, windowsTaskShell()) : cmd, options);

  // Task
  const task = new vscode.Task(
    { type: "zephyr-ide:" + taskName, command: taskName },
    vscode.TaskScope.Workspace,
    taskName,
    "zephyr-ide",
    exec
  );

  const res = await executeTask(task);
  return (res !== undefined && res === 0);
}

export async function executeShellCommandInPythonEnv(cmd: string, cwd: string, setupState: SetupState, display_error = true, timeoutMs?: number): Promise<ShellCommandResult> {
  // Build environment with venv PATH prepended
  const env = { ...process.env };

  if (setupState.env["PATH"]) {
    // On Windows, process.env spreads as "Path" (title-case).  Find the
    // actual key so we prepend onto the right entry; executeShellCommand's
    // Windows PATH consolidation will then merge any duplicates.
    const existingKey = Object.keys(env).find(k => k.toLowerCase() === "path") || "PATH";
    const existingPath = env[existingKey] || "";
    env[existingKey] = setupState.env["PATH"] + existingPath;
  }

  applyPythonShellEnv(env, setupState);

  return executeShellCommand(cmd, cwd, display_error, env, timeoutMs);
};

export async function executeShellCommand(cmd: string, cwd: string, display_error = true, env?: NodeJS.ProcessEnv, timeoutMs?: number): Promise<ShellCommandResult> {
  const exec = util.promisify(cp.exec);
  const effectiveEnv = env ?? process.env;
  const execOptions: cp.ExecOptions = {
    cwd: cwd,
    encoding: 'utf8',  // Ensure stdout and stderr are strings, not Buffers
  };

  // Optional hard timeout — used by best-effort background probes (e.g.
  // dynamic runner discovery) that must never hang the extension host
  // waiting on a slow/broken Python environment. cp.exec kills the process
  // and rejects once the timeout elapses.
  if (timeoutMs) {
    execOptions.timeout = timeoutMs;
  }

  // Use provided environment or default to process.env
  if (env) {
    execOptions.env = env;
  }

  // On Windows, use PowerShell instead of the default cmd.exe. cmd.exe has
  // subtle quoting and environment-propagation issues that break Python-based
  // CLI tools like west (e.g. "manifest file not found: None"). PowerShell
  // matches the behaviour of VS Code's integrated terminal and task execution.
  // Note: commands that conflict with PowerShell aliases (e.g. wget) should
  // use the explicit .exe extension (e.g. wget.exe) to bypass aliases.
  if (os.platform() === "win32") {
    execOptions.shell = "powershell.exe";

    // process.env is case-insensitive on Windows, but spreading it into a
    // plain object can produce both "PATH" and "Path" keys.  PowerShell
    // reads "Path", so consolidate all PATH-like keys into a single "Path"
    // entry.  This also handles 7-Zip injection in the same pass.
    if (!execOptions.env) {
      execOptions.env = { ...effectiveEnv };
    }
    const envObj = execOptions.env as Record<string, string | undefined>;

    // Gather and remove all PATH-like keys, merging their values
    const pathValues: string[] = [];
    for (const key of Object.keys(envObj)) {
      if (key.toLowerCase() === "path") {
        if (envObj[key]) {
          pathValues.push(envObj[key] as string);
        }
        delete envObj[key];
      }
    }
    const consolidatedPath = pathValues.join(";");

    // Ensure 7-Zip is on PATH so that west/sdk operations that shell out to
    // 7z.exe work immediately.  The directory may be missing from PATH when
    // refreshWindowsPath() rebuilds it from the registry before the
    // post-install step has persisted the entry, or in CI environments.
    const sevenZipDir = "C:\\Program Files\\7-Zip";
    const hasSevenZip = consolidatedPath.split(";").some(
      entry => entry.toLowerCase() === sevenZipDir.toLowerCase()
    );
    if (!hasSevenZip && fs.existsSync(sevenZipDir)) {
      envObj["Path"] = `${sevenZipDir};${consolidatedPath}`;
    } else {
      envObj["Path"] = consolidatedPath;
    }
  }

  const res = await exec(cmd, execOptions).then(

    value => {
      return { stdout: value.stdout as string, stderr: value.stderr as string, cmd, cwd, env: effectiveEnv, exitCode: 0 };
    },
    reason => {
      const exitCode: number | undefined = reason.code ?? undefined;
      if (display_error) {
        outputError("Shell Command", `Command failed: ${cmd}`, {
          command: cmd,
          detail: vscode.l10n.t("Exit code: {0} | cwd: {1}", exitCode ?? 'unknown', cwd || '(not set)'),
          stdout: reason.stdout as string | undefined,
          stderr: reason.stderr as string | undefined,
        });
      }
      return { stdout: undefined, failedStdout: reason.stdout as string | undefined, stderr: reason.stderr as string | undefined, cmd, cwd, env: effectiveEnv, exitCode };
    }
  );
  return res;
};

/**
 * Python one-liner (written to a temp file to sidestep shell-quoting issues)
 * that enumerates every `ZephyrBinaryRunner` subclass registered in the
 * west Python environment — including out-of-tree/custom runners the user
 * has registered in their own `runners/__init__.py` — and prints their
 * names as a JSON array on stdout.
 *
 * This mirrors "Option B" from issue mylonics/zephyr-ide#631: dynamic
 * discovery via west's own runner registry, as a best-effort complement to
 * the static `WEST_RUNNERS` list and the `zephyr-ide.extraRunners` setting.
 */
const RUNNER_DISCOVERY_SCRIPT = `
import json
import os
import sys


def _main():
    zephyr_base = os.environ.get('ZEPHYR_BASE')
    if not zephyr_base:
        return
    west_commands_dir = os.path.join(zephyr_base, 'scripts', 'west_commands')
    if west_commands_dir not in sys.path:
        sys.path.insert(0, west_commands_dir)
    try:
        import runners
    except Exception:
        return
    for name in list(getattr(runners, '_names', None) or ()):
        try:
            runners._import_runner_module(name)
        except Exception:
            pass
    try:
        from runners.core import ZephyrBinaryRunner
    except Exception:
        return
    names = set()
    for cls in ZephyrBinaryRunner.__subclasses__():
        try:
            if hasattr(cls, 'name') and callable(cls.name):
                names.add(cls.name())
        except Exception:
            pass
    print(json.dumps(sorted(names)))


_main()
`;

/** Hard cap on how long the background discovery probe may run before being killed. */
const RUNNER_DISCOVERY_TIMEOUT_MS = 15000;

/** Shared in-flight promises, keyed by the effective Zephyr base. */
const runnerDiscoveryPromises = new Map<string, Promise<void>>();

export function getRunnerDiscoveryKey(setupState: SetupState | undefined): string | undefined {
  if (!setupState) {
    return undefined;
  }
  const zephyrBase = getEffectiveZephyrBase(setupState);
  return zephyrBase && zephyrBase.trim().length > 0 ? zephyrBase : undefined;
}

export function syncActiveRunnerDiscoveryKey(setupState: SetupState | undefined): void {
  setActiveDiscoveredRunnerKey(getRunnerDiscoveryKey(setupState));
}

/**
 * Kicks off a non-blocking, best-effort scan of the west Python environment
 * for every registered runner (built-in and out-of-tree) and feeds the
 * result into `runner_selector.ts` via `setDiscoveredRunners()` so it shows
 * up in the flash/debug runner pickers alongside `WEST_RUNNERS` and
 * `zephyr-ide.extraRunners`.
 *
 * Callers must NOT `await` this from a code path that needs to stay
 * responsive — it is intended to be fired with `void discoverRunnersAsync(...)`
 * so it never adds startup latency. Any failure (ZEPHYR_BASE not resolved
 * yet, west venv not initialized, python missing, timeout, ...) is logged
 * and otherwise silently ignored; the pickers simply fall back to the
 * static list.
 */
export function discoverRunnersAsync(setupState: SetupState | undefined): Promise<void> {
  const runnerDiscoveryKey = getRunnerDiscoveryKey(setupState);
  if (!setupState || !setupState.zephyrDir || !runnerDiscoveryKey) {
    return Promise.resolve();
  }
  syncActiveRunnerDiscoveryKey(setupState);
  const inFlight = runnerDiscoveryPromises.get(runnerDiscoveryKey);
  if (inFlight) {
    return inFlight;
  }

  const scan = (async () => {
    let scriptPath: string | undefined;
    try {
      scriptPath = path.join(os.tmpdir(), `zephyr-ide-runner-discovery-${process.pid}-${Date.now()}.py`);
      fs.writeFileSync(scriptPath, RUNNER_DISCOVERY_SCRIPT, "utf8");
      const cmd = `python "${scriptPath}"`;
      const result = await executeShellCommandInPythonEnv(
        cmd,
        setupState.setupPath || os.tmpdir(),
        setupState,
        false,
        RUNNER_DISCOVERY_TIMEOUT_MS
      );
      if (result.exitCode !== 0) {
        outputWarning("Runner Discovery", `Skipping dynamic runner discovery after probe exit code ${result.exitCode ?? "unknown"}.`);
        return;
      }
      let names: string[] = [];
      const lastLine = (result.stdout ?? "").trim().split(/\r?\n/).pop() ?? "";
      if (lastLine) {
        const parsed: unknown = JSON.parse(lastLine);
        if (Array.isArray(parsed)) {
          names = parsed.filter((r): r is string => typeof r === "string");
        }
      }
      setDiscoveredRunners(names, runnerDiscoveryKey);
      void vscode.commands.executeCommand("zephyr-ide.update-web-view");
      outputInfo("Runner Discovery", `Discovered ${names.length} runner(s) from the west Python environment.`);
    } catch (err) {
      // Non-fatal: dynamic discovery is a best-effort enhancement, not a
      // requirement — the static WEST_RUNNERS list + extraRunners setting
      // still work if this probe fails or times out.
      clearDiscoveredRunners(runnerDiscoveryKey);
      void vscode.commands.executeCommand("zephyr-ide.update-web-view");
      outputWarning("Runner Discovery", `Skipping dynamic runner discovery: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (scriptPath) {
        try { fs.unlinkSync(scriptPath); } catch { /* best-effort cleanup */ }
      }
    }
  })();

  // Only dedupe concurrent/overlapping calls: once the scan settles, clear
  // the shared reference so a later legitimate rescan (e.g. after another
  // West Update changes which runners are available) is not permanently
  // suppressed for the lifetime of the extension host.
  const scanPromise: Promise<void> = scan.finally(() => {
    if (runnerDiscoveryPromises.get(runnerDiscoveryKey) === scanPromise) {
      runnerDiscoveryPromises.delete(runnerDiscoveryKey);
    }
  });
  runnerDiscoveryPromises.set(runnerDiscoveryKey, scanPromise);

  return scanPromise;
}

/** Test-only: clears the shared discovery promise so a fresh scan can be triggered. */
export function _resetRunnerDiscoveryForTests(): void {
  runnerDiscoveryPromises.clear();
  clearDiscoveredRunners();
}

export function reloadEnvironmentVariables(context: vscode.ExtensionContext, setupState: SetupState | undefined) {
  context.environmentVariableCollection.persistent = false;
  context.environmentVariableCollection.clear();

  // If no setup state, use system environment variables
  if (!setupState) {
    context.environmentVariableCollection.description = vscode.l10n.t("Using system environment variables");
    return;
  }

  // If setup state exists, IDE will always manage environment variables (no distinction between IDE-managed and external setups)
  // Only set ZEPHYR_SDK_INSTALL_DIR if not already set by user
  // The description is one translated sentence with a list of names, so word order works in every language.
  const userSdkDir = Boolean(process.env.ZEPHYR_SDK_INSTALL_DIR);
  const added: string[] = [];
  if (!userSdkDir) {
    added.push("`ZEPHYR_SDK_INSTALL_DIR`");
    context.environmentVariableCollection.replace("ZEPHYR_SDK_INSTALL_DIR", getToolchainDir(), { applyAtProcessCreation: true, applyAtShellIntegration: true });
  }

  if (setupState.env["VIRTUAL_ENV"]) {
    added.push("`VIRTUAL_ENV`");
    context.environmentVariableCollection.replace("VIRTUAL_ENV", setupState.env["VIRTUAL_ENV"], { applyAtProcessCreation: true, applyAtShellIntegration: true });
  }

  if (setupState.env["PATH"]) {
    added.push("`Python .venv PATH`");
    context.environmentVariableCollection.prepend("PATH", setupState.env["PATH"], { applyAtProcessCreation: true, applyAtShellIntegration: true });
  }

  const zephyrBase = getEffectiveZephyrBase(setupState);
  if (zephyrBase) {
    added.push("`ZEPHYR_BASE`");
    context.environmentVariableCollection.replace("ZEPHYR_BASE", zephyrBase, { applyAtProcessCreation: true, applyAtShellIntegration: true });
  }

  const addedList = added.join(", ");
  context.environmentVariableCollection.description = !userSdkDir
    ? vscode.l10n.t("Zephyr IDE adds {0}", addedList)
    : added.length > 0
      ? vscode.l10n.t("Using user-defined `ZEPHYR_SDK_INSTALL_DIR`; Zephyr IDE adds {0}", addedList)
      : vscode.l10n.t("Using user-defined `ZEPHYR_SDK_INSTALL_DIR`");
}

/**
 * Validates if a string is a valid Git URL
 * Supports HTTP/HTTPS URLs and SSH URLs (both git@host:path and ssh://git@host/path formats)
 */
export function validateGitUrl(value: string): string | undefined {
  if (!value || value.trim() === "") {
    return vscode.l10n.t("Please enter a valid Git URL");
  }

  const trimmedValue = value.trim();

  // Check for HTTP/HTTPS/SSH with protocol (contains ://)
  if (trimmedValue.includes("://")) {
    // Additional validation for protocol-based URLs
    if (trimmedValue.startsWith("http://") ||
      trimmedValue.startsWith("https://") ||
      trimmedValue.startsWith("ssh://") ||
      trimmedValue.startsWith("git://")) {
      return undefined;
    }
    return vscode.l10n.t("Please enter a valid Git URL (supported protocols: http, https, ssh, git)");
  }

  // Check for SSH format: user@host:path (without protocol)
  const sshPattern = /^[a-zA-Z0-9._-]+@[a-zA-Z0-9.-]+:[a-zA-Z0-9._/-]+$/;
  if (sshPattern.test(trimmedValue)) {
    return undefined;
  }

  return vscode.l10n.t("Please enter a valid Git URL (e.g., https://github.com/user/repo.git or git@github.com:user/repo.git)");
}
