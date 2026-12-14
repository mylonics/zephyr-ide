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
 * Detection and adoption of west workspaces that already exist on disk
 * (devcontainers, CI images, workspaces set up outside Zephyr IDE).
 *
 * - `detectExistingWorkspace` inspects the disk and never changes anything.
 * - `adoptExistingWorkspace` / `markDirectoryAsSetup` bind the open folder to a
 *   workspace without any prompts.
 * - `promptToUseDetectedWorkspace` is the interactive offer shown at the start
 *   of a manual setup when a complete workspace is found.
 * - `runAutoSetupOnActivation` implements the `zephyr-ide.autoSetup` setting.
 */

import * as vscode from "vscode";
import * as fs from "fs-extra";
import * as path from "upath";
import { GlobalConfig, WorkspaceConfig, formatZephyrVersion } from "./types";
import { setSetupState, setWorkspaceState, saveSetupState } from "./state-management";
import { configureExistingVenvEnvironment, getVenvPath, loadProjectsFromFile, resolveToolchainDirPath } from "./workspace-config";
import { findWestTopDir, parseWestConfigManifest, parseWestConfigZephyrBase } from "./west-config-parser";
import { getModuleVersion, scanAndSetZephyrDirAndVersion, ZephyrVersionNumber } from "./modules";
import { listAvailableSDKs } from "./west_sdk";
import { initializeDtsExtIfReady } from "./dts_interface";
import { reloadEnvironmentVariables } from "../utilities/utils";
import { outputInfo, outputWarning, showOutput } from "../utilities/output";

export type AutoSetupMode = "off" | "existing" | "mark-as-setup";

export interface DetectedSdk {
  /** Directory scanned for `zephyr-sdk-*` installs. */
  toolchainDir: string;
  /** Where `toolchainDir` came from. */
  source: "setting" | "environment" | "default";
  /** SDK versions that have at least one toolchain installed. */
  installedVersions: string[];
}

export interface DetectedWorkspace {
  /** Directory the search started from (the open folder, or an explicit path). */
  searchedFrom: string;
  /** West topdir (directory holding `.west/config`), if found. */
  topDir?: string;
  /** True when `topDir` is a parent of `searchedFrom`. */
  inParentDirectory: boolean;
  /** Absolute path of the manifest file named in `.west/config`. */
  manifestFile?: string;
  manifestFileExists: boolean;
  /** Absolute Zephyr base (from `[zephyr] base`, else `<topDir>/zephyr`). */
  zephyrBase?: string;
  zephyrVersion?: ZephyrVersionNumber;
  venvPath?: string;
  venvExists: boolean;
  westInVenv: boolean;
  sdk: DetectedSdk;
  /** True when every piece needed to build is present. */
  complete: boolean;
}

function westExecutable(venvPath: string): string {
  return process.platform === "win32"
    ? path.join(venvPath, "Scripts", "west.exe")
    : path.join(venvPath, "bin", "west");
}

function sdkSource(): DetectedSdk["source"] {
  const configured: string | undefined = vscode.workspace.getConfiguration().get("zephyr-ide.toolchainDirectory");
  if (configured && configured.trim()) { return "setting"; }
  if (process.env.ZEPHYR_SDK_INSTALL_DIR && process.env.ZEPHYR_SDK_INSTALL_DIR.trim()) { return "environment"; }
  return "default";
}

/** Zephyr base of a west workspace: `[zephyr] base` in `.west/config`, else `<topDir>/zephyr`. */
function westZephyrBase(topDir: string): string {
  const base = parseWestConfigZephyrBase(topDir);
  return base ? (path.isAbsolute(base) ? base : path.join(topDir, base)) : path.join(topDir, "zephyr");
}

/** Whether `folder` is `tree` or inside it (case-insensitive on Windows). */
function isSameOrInside(folder: string, tree: string): boolean {
  const comparable = (p: string) => {
    const normalized = path.normalize(p).replace(/\/+$/, "");
    return process.platform === "win32" ? normalized.toLowerCase() : normalized;
  };
  const f = comparable(folder);
  const t = comparable(tree);
  return f === t || f.startsWith(t + "/");
}

/**
 * Inspect `startDir` (and its parents, the way `west` itself does) for an
 * existing west workspace. Read-only.
 *
 * @param explicitTopDir use this directory as the workspace instead of searching.
 */
export async function detectExistingWorkspace(startDir: string, explicitTopDir?: string): Promise<DetectedWorkspace> {
  const searchedFrom = path.normalize(explicitTopDir || startDir);
  let topDir: string | undefined;
  if (explicitTopDir) {
    topDir = fs.pathExistsSync(path.join(explicitTopDir, ".west", "config")) ? path.normalize(explicitTopDir) : undefined;
  } else {
    topDir = findWestTopDir(startDir) ?? undefined;
  }

  const sdkList = await listAvailableSDKs();
  const sdk: DetectedSdk = {
    // Detection is read-only: resolve the path without creating the default folder.
    toolchainDir: resolveToolchainDirPath(),
    source: sdkSource(),
    installedVersions: sdkList.success
      ? sdkList.versions.filter(v => v.installedToolchains.length > 0).map(v => v.version)
      : [],
  };

  const result: DetectedWorkspace = {
    searchedFrom,
    topDir,
    inParentDirectory: !!topDir && path.normalize(topDir) !== path.normalize(startDir),
    manifestFileExists: false,
    venvExists: false,
    westInVenv: false,
    sdk,
    complete: false,
  };
  if (!topDir) { return result; }

  const manifest = parseWestConfigManifest(topDir);
  if (manifest?.path) {
    result.manifestFile = path.join(topDir, manifest.path, manifest.file ?? "west.yml");
    result.manifestFileExists = fs.pathExistsSync(result.manifestFile);
  }

  const zephyrBase = westZephyrBase(topDir);
  const zephyrVersion = getModuleVersion(zephyrBase);
  if (zephyrVersion) {
    result.zephyrBase = zephyrBase;
    result.zephyrVersion = zephyrVersion;
  }

  result.venvPath = getVenvPath(topDir);
  result.venvExists = fs.pathExistsSync(result.venvPath);
  result.westInVenv = result.venvExists && fs.pathExistsSync(westExecutable(result.venvPath));

  result.complete = result.manifestFileExists && !!result.zephyrVersion &&
    result.westInVenv && sdk.installedVersions.length > 0;
  return result;
}

/** Everything that is missing from a detected workspace, one entry per item. */
export function describeMissing(info: DetectedWorkspace): string[] {
  const missing: string[] = [];
  if (!info.topDir) {
    missing.push(vscode.l10n.t("West workspace (.west/config)"));
    return missing;
  }
  if (!info.manifestFileExists) { missing.push(vscode.l10n.t("Manifest file")); }
  if (!info.zephyrVersion) { missing.push(vscode.l10n.t("Zephyr source")); }
  if (!info.venvExists) {
    missing.push(vscode.l10n.t("Python virtual environment"));
  } else if (!info.westInVenv) {
    missing.push(vscode.l10n.t("west in the Python virtual environment"));
  }
  if (info.sdk.installedVersions.length === 0) { missing.push(vscode.l10n.t("Zephyr SDK")); }
  return missing;
}

/** Multi-line, human-readable summary of a detected workspace. */
export function formatDetectedWorkspace(info: DetectedWorkspace): string {
  const notFound = vscode.l10n.t("not found");
  const lines: string[] = [];

  lines.push(info.topDir
    ? (info.inParentDirectory
      ? vscode.l10n.t("West workspace: {0} (parent of the open folder)", info.topDir)
      : vscode.l10n.t("West workspace: {0}", info.topDir))
    : vscode.l10n.t("West workspace: {0}", notFound));

  if (info.topDir) {
    lines.push(vscode.l10n.t("Manifest: {0}",
      info.manifestFile ? (info.manifestFileExists ? info.manifestFile : `${info.manifestFile} (${notFound})`) : notFound));
    lines.push(vscode.l10n.t("Zephyr: {0}",
      info.zephyrBase && info.zephyrVersion ? `${info.zephyrBase} (${formatZephyrVersion(info.zephyrVersion)})` : notFound));
    let venvLine = notFound;
    if (info.venvPath && info.venvExists) {
      venvLine = info.westInVenv
        ? vscode.l10n.t("{0} (west installed)", info.venvPath)
        : vscode.l10n.t("{0} (west not installed)", info.venvPath);
    } else if (info.venvPath) {
      venvLine = `${info.venvPath} (${notFound})`;
    }
    lines.push(vscode.l10n.t("Python environment: {0}", venvLine));
  }

  const sourceLabel = info.sdk.source === "setting"
    ? vscode.l10n.t("from the zephyr-ide.toolchainDirectory setting")
    : info.sdk.source === "environment"
      ? vscode.l10n.t("from ZEPHYR_SDK_INSTALL_DIR")
      : vscode.l10n.t("Zephyr IDE default location");
  lines.push(info.sdk.installedVersions.length > 0
    ? vscode.l10n.t("Zephyr SDK: {0} in {1} ({2})", info.sdk.installedVersions.join(", "), info.sdk.toolchainDir, sourceLabel)
    : vscode.l10n.t("Zephyr SDK: {0} in {1} ({2})", notFound, info.sdk.toolchainDir, sourceLabel));

  const missing = describeMissing(info);
  if (missing.length > 0) {
    lines.push("");
    lines.push(vscode.l10n.t("Missing: {0}", missing.join(", ")));
  }
  return lines.join("\n");
}

function logDetectedWorkspace(label: string, info: DetectedWorkspace) {
  for (const line of formatDetectedWorkspace(info).split("\n")) {
    if (line) { outputInfo(label, line); }
  }
}

/**
 * Bind the open folder to the existing west workspace described by `info` and
 * configure it from what is on disk: the Python environment, the Zephyr
 * directory and version, and the readiness flags. Runs no west or pip
 * commands that change the workspace and asks nothing.
 *
 * @param options.applyWorkspaceFiles see `setSetupState` (default true).
 * @returns false when `info` has no west workspace to adopt.
 */
export async function adoptExistingWorkspace(
  context: vscode.ExtensionContext,
  wsConfig: WorkspaceConfig,
  globalConfig: GlobalConfig,
  info: DetectedWorkspace,
  label = "Workspace Detection",
  options: { applyWorkspaceFiles?: boolean } = {},
): Promise<boolean> {
  if (!info.topDir) { return false; }
  outputInfo(label, `Using existing west workspace at ${info.topDir}`);
  logDetectedWorkspace(label, info);

  await setSetupState(context, wsConfig, globalConfig, info.topDir, options);
  const setupState = wsConfig.activeSetupState;
  if (!setupState) { return false; }

  const venvConfigured = await configureExistingVenvEnvironment(setupState);
  setupState.pythonEnvironmentSetup = venvConfigured;

  let zephyrFound = false;
  if (venvConfigured) {
    zephyrFound = (await scanAndSetZephyrDirAndVersion(setupState, label)) === "found";
  }
  if (!zephyrFound && info.zephyrBase && info.zephyrVersion) {
    setupState.zephyrDir = info.zephyrBase;
    setupState.zephyrVersion = info.zephyrVersion;
    zephyrFound = true;
  }
  setupState.westUpdated = zephyrFound;
  setupState.initialized = true;

  reloadEnvironmentVariables(context, setupState);
  await saveSetupState(context, wsConfig, globalConfig);
  await setWorkspaceState(context, wsConfig);
  await loadProjectsFromFile(wsConfig);
  void initializeDtsExtIfReady(setupState, wsConfig);
  void vscode.commands.executeCommand("zephyr-ide.update-web-view");
  return true;
}

/**
 * Register `dir` as an already set-up workspace without checking it — the
 * caller asserts that it is ready. The Python environment and Zephyr
 * directory are still picked up when they are where Zephyr IDE expects them.
 */
export async function markDirectoryAsSetup(
  context: vscode.ExtensionContext,
  wsConfig: WorkspaceConfig,
  globalConfig: GlobalConfig,
  dir: string,
  label = "Workspace Setup",
  options: { applyWorkspaceFiles?: boolean } = {},
): Promise<boolean> {
  if (!fs.pathExistsSync(dir)) {
    outputWarning(label, `Cannot mark workspace as set up: ${dir} does not exist.`);
    return false;
  }
  await setSetupState(context, wsConfig, globalConfig, dir, options);
  const setupState = wsConfig.activeSetupState;
  if (!setupState) { return false; }

  await configureExistingVenvEnvironment(setupState);
  const info = await detectExistingWorkspace(dir, dir);
  if (info.zephyrBase && info.zephyrVersion) {
    setupState.zephyrDir = info.zephyrBase;
    setupState.zephyrVersion = info.zephyrVersion;
  }
  setupState.initialized = true;
  setupState.pythonEnvironmentSetup = true;
  setupState.westUpdated = true;
  outputInfo(label, `Marked ${dir} as an already set up workspace.`);

  reloadEnvironmentVariables(context, setupState);
  await saveSetupState(context, wsConfig, globalConfig);
  await setWorkspaceState(context, wsConfig);
  await loadProjectsFromFile(wsConfig);
  void initializeDtsExtIfReady(setupState, wsConfig);
  void vscode.commands.executeCommand("zephyr-ide.update-web-view");
  return true;
}

export type DetectedWorkspaceChoice = "use" | "manual" | "cancel";

/**
 * Offer to use a complete workspace found on disk, showing everything that was
 * detected so the user can judge it. Shown only when `info.complete` is true.
 */
export async function promptToUseDetectedWorkspace(info: DetectedWorkspace): Promise<DetectedWorkspaceChoice> {
  const useIt = vscode.l10n.t("Use Detected Workspace");
  const manual = vscode.l10n.t("Set Up Manually");
  const choice = await vscode.window.showInformationMessage(
    vscode.l10n.t("Zephyr IDE found an existing Zephyr workspace with west, Zephyr, a Python environment and the Zephyr SDK. Use it as it is?"),
    {
      modal: true,
      detail: formatDetectedWorkspace(info) + "\n\n" +
        vscode.l10n.t("Using it registers the workspace and configures Zephyr IDE from these paths. Nothing is downloaded or installed."),
    },
    useIt,
    manual,
  );
  if (choice === useIt) { return "use"; }
  if (choice === manual) { return "manual"; }
  return "cancel";
}

/**
 * Run detection before a manual setup and, when a complete workspace exists,
 * offer to use it.
 *
 * @returns "adopted" when the detected workspace was used, "cancel" when the
 *   user dismissed the offer, "continue" to carry on with the manual setup.
 */
export async function offerDetectedWorkspace(
  context: vscode.ExtensionContext,
  wsConfig: WorkspaceConfig,
  globalConfig: GlobalConfig,
  startDir: string,
): Promise<"adopted" | "cancel" | "continue"> {
  const info = await detectExistingWorkspace(startDir);
  if (!info.complete) { return "continue"; }
  const choice = await promptToUseDetectedWorkspace(info);
  if (choice === "cancel") { return "cancel"; }
  if (choice === "manual") { return "continue"; }
  return await adoptExistingWorkspace(context, wsConfig, globalConfig, info) ? "adopted" : "continue";
}

/**
 * Resolve the `zephyr-ide.autoSetupPath` setting. Supports `${workspaceFolder}`
 * and paths relative to the open folder.
 */
export function resolveAutoSetupPath(rawPath: string | undefined | null, rootPath: string): string | undefined {
  if (!rawPath || !rawPath.trim()) { return undefined; }
  const expanded = rawPath.trim().replace(/\$\{workspaceFolder\}/g, rootPath);
  return path.normalize(path.isAbsolute(expanded) ? expanded : path.join(rootPath, expanded));
}

export function getAutoSetupMode(): AutoSetupMode {
  const value = vscode.workspace.getConfiguration().get<string>("zephyr-ide.autoSetup", "off");
  return value === "existing" || value === "mark-as-setup" ? value : "off";
}

/**
 * Implements `zephyr-ide.autoSetup`. Runs once on activation, only when the
 * open folder is not yet bound to a workspace, and never prompts — problems
 * are reported in the output channel and one notification.
 */
export async function runAutoSetupOnActivation(
  context: vscode.ExtensionContext,
  wsConfig: WorkspaceConfig,
  globalConfig: GlobalConfig,
): Promise<boolean> {
  const mode = getAutoSetupMode();
  if (mode === "off" || wsConfig.activeSetupState || !wsConfig.rootPath) {
    return false;
  }
  const label = "Auto Setup";
  const configuredPath = resolveAutoSetupPath(
    vscode.workspace.getConfiguration().get<string | null>("zephyr-ide.autoSetupPath"),
    wsConfig.rootPath,
  );
  outputInfo(label, `zephyr-ide.autoSetup is "${mode}"; setting up ${configuredPath ?? wsConfig.rootPath}`);

  // Opening Zephyr's own repository (e.g. the zephyr folder of the west
  // workspace) binds it like any other folder, but it is not an application
  // folder: write no settings, .gitignore or extensions.json into it.
  const zephyrTreeOptions = (topDir: string) => {
    const zephyrBase = westZephyrBase(topDir);
    if (!isSameOrInside(wsConfig.rootPath, zephyrBase)) { return {}; }
    outputInfo(label, `The open folder is part of the Zephyr tree (${zephyrBase}); not writing workspace files into it.`);
    return { applyWorkspaceFiles: false };
  };

  if (mode === "mark-as-setup") {
    const dir = configuredPath ?? findWestTopDir(wsConfig.rootPath) ?? wsConfig.rootPath;
    return await markDirectoryAsSetup(context, wsConfig, globalConfig, dir, label, zephyrTreeOptions(dir));
  }

  const info = await detectExistingWorkspace(wsConfig.rootPath, configuredPath);
  if (!info.topDir) {
    logDetectedWorkspace(label, info);
    void showAutoSetupWarning(vscode.l10n.t(
      "Zephyr IDE automatic setup: no west workspace (.west/config) was found in {0} or its parent folders.",
      configuredPath ?? wsConfig.rootPath));
    return false;
  }

  const adopted = await adoptExistingWorkspace(context, wsConfig, globalConfig, info, label, zephyrTreeOptions(info.topDir));
  const missing = describeMissing(info);
  if (adopted && missing.length > 0) {
    void showAutoSetupWarning(vscode.l10n.t(
      "Zephyr IDE automatic setup registered {0}, but some parts were not found: {1}.",
      info.topDir, missing.join(", ")));
  } else if (adopted) {
    outputInfo(label, `Workspace ready: ${info.topDir}`);
  }
  return adopted;
}

async function showAutoSetupWarning(message: string) {
  outputWarning("Auto Setup", message);
  const showDetails = vscode.l10n.t("Show Details");
  const choice = await vscode.window.showWarningMessage(message, showDetails);
  if (choice === showDetails) { showOutput(); }
}
