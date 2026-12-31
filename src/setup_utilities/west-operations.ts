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
import * as os from "os";
import * as fs from "fs-extra";
import * as path from "upath";
import * as yaml from "js-yaml";
import { output, executeTaskHelperInPythonEnv, executeTaskHelper, executeShellCommandInPythonEnv, reloadEnvironmentVariables, getPythonVenvBinaryFolder, getPlatformNameAsync, discoverRunnersAsync } from "../utilities/utils";
import { outputInfo, outputWarning, outputCommandFailure, notifyError, notifyWarningWithActions } from "../utilities/output";
import { listWestProjects, scanAndSetZephyrDirAndVersion, VALID_MODULE_NAME } from "./modules";
import { initializeDtsExt } from "./dts_interface";
import { westSelector, WestLocation } from "./west_selector";
import { WorkspaceConfig, GlobalConfig, SetupState } from "./types";
import { saveSetupState, setSetupState, setWorkspaceState } from "./state-management";
import { getSetupState, getSetupStateOrNotify, getVenvPath } from "./workspace-config";
import { ensureWestConfigManifest, withWestManifest } from "./west-config-parser";
import { pickWestProjects } from "./west-module-picker";
import { SetupProgressTracker } from "./setup-progress";
import { getDefaultPythonExecutable, loadVendorHostToolsManifest, confirmVendorToolsInstall, installPackagesBatch } from "./host_tools";
import { installZephyrIdeRequirements, runZephyrIdeCommandsInteractive } from "./zephyr_ide_install";
import { createVenvWithUv, buildUvVenvArgs, getPythonBackend, PythonBackend } from "./managed_tools";
import { getZephyrIdePipPackages, getZephyrIdePipRequirements, resolveZephyrIdePipRequirementsPath } from "./zephyr_ide_json";

// Test-only override for narrow update
let forceNarrowUpdateForTest = false;

export function setForceNarrowUpdateForTest(value: boolean) {
  forceNarrowUpdateForTest = value;
}

export function isDangerousVenvResetTarget(setupPath: string, venvPath: string): boolean {
  const normalizedSetupPath = path.toUnix(path.resolve(setupPath));
  const normalizedVenvPath = path.toUnix(path.resolve(venvPath));
  const venvPrefix = normalizedVenvPath.endsWith("/") ? normalizedVenvPath : `${normalizedVenvPath}/`;
  const isFilesystemRoot = normalizedVenvPath === path.toUnix(path.parse(normalizedVenvPath).root);
  const isWorkspaceRoot = normalizedSetupPath === normalizedVenvPath;
  const containsWorkspace = normalizedSetupPath.startsWith(venvPrefix);

  return isFilesystemRoot || isWorkspaceRoot || containsWorkspace;
}

// Python command - will be initialized on first use
let python: string | undefined;

/**
 * Reset the cached Python command (for testing purposes)
 * @internal
 */
export function resetPythonCommand(): void {
  python = undefined;
}

/**
 * Compute the Python command to use, given an optional override.
 * Reads VS Code's `python.defaultInterpreterPath` when no override is supplied.
 * Falls back to probing manifest candidates via getDefaultPythonExecutable() so the
 * venv is created with the required version (e.g. python3.12) rather than whatever
 * generic python3/python resolves to on PATH.
 */
async function computePythonCommand(configOverride: string | null | undefined): Promise<string> {
  const configuredPython = configOverride !== undefined
    ? configOverride
    : vscode.workspace.getConfiguration().get<string>("python.defaultInterpreterPath");

  if (configuredPython && configuredPython.trim()) {
    // Expand environment variables in the path (e.g., ${env:HOME})
    // Only allow common safe environment variables to prevent potential security issues
    const safeEnvVars = new Set(['HOME', 'USER', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PATH']);
    let expandedPath = configuredPython;
    const envVarRegex = /\$\{env:(\w+)\}/g;
    let hadExpansionError = false;
    expandedPath = expandedPath.replace(envVarRegex, (match: string, varName: string) => {
      const value = process.env[varName];
      if (safeEnvVars.has(varName) && value && value.trim()) {
        return value;
      }
      hadExpansionError = true;
      outputWarning("Python Setup", `Environment variable ${varName} not found or not allowed in Python path`);
      // Preserve the original placeholder to avoid creating malformed paths
      return match;
    });

    // If expansion failed for any variable, skip using the configured path entirely
    if (!hadExpansionError) {
      // Check if the configured Python executable exists
      if (fs.pathExistsSync(expandedPath)) {
        outputInfo("Python Setup", `Using configured Python interpreter: ${expandedPath}`);
        return expandedPath;
      } else {
        outputWarning("Python Setup", `Configured Python interpreter not found: ${expandedPath} (original: ${configuredPython}). Falling back to platform default. Ensure the path exists or update python.defaultInterpreterPath.`);
      }
    } else {
      outputWarning("Python Setup", "Skipping configured Python interpreter due to environment variable expansion errors, falling back to default");
    }
  }

  // Fall back to platform default — probe manifest candidates so the venv
  // is created with the required version (e.g. python3.12) rather than
  // whatever generic python3/python resolves to on PATH.
  const defaultCmd = await getDefaultPythonExecutable();
  outputInfo("Python Setup", `Using platform default Python: ${defaultCmd}`);
  return defaultCmd;
}

/**
 * Get the appropriate Python command for the current platform.
 * Always enforces the minimum required version (3.12+) by probing the
 * platform manifest candidate list via getDefaultPythonExecutable().
 * VS Code's python.defaultInterpreterPath is intentionally ignored on the
 * default/cached path — the user may have configured a project venv that
 * predates 3.12.
 *
 * When called without arguments the result is cached for the lifetime of the
 * extension host so repeated calls are cheap.  When an explicit `configOverride`
 * is supplied the cache is bypassed and a fresh determination is always made —
 * this keeps test helpers predictable regardless of cached state.
 *
 * @param configOverride Optional override for the configured Python path.
 *   Pass `null` to explicitly skip VS Code settings and use the platform default.
 */
export async function getPythonCommand(configOverride?: string | null): Promise<string> {
  // When an explicit override is provided, always compute fresh (no cache).
  // This ensures test helpers always observe the expected result without being
  // affected by cached state set by the extension host or a previous call.
  if (configOverride !== undefined) {
    return computePythonCommand(configOverride);
  }

  if (python === undefined) {
    // Always probe for the minimum required version (3.12+) via
    // getDefaultPythonExecutable() so that whatever python3/python resolves to
    // on PATH doesn't accidentally select an older interpreter.
    // VS Code's python.defaultInterpreterPath is intentionally ignored here —
    // the user may have configured a project-specific venv that predates 3.12.
    python = await getDefaultPythonExecutable();
    outputInfo("Python Setup", `Using platform default Python: ${python}`);
  }
  return python as string;
}

/**
 * Create the workspace venv at `venvPath`.
 *
 * With the default "uv" backend the venv is built on a uv-managed CPython
 * 3.12 (headers and tkinter included), so it works regardless of the
 * system Python. If uv cannot be downloaded or fails, or the backend is set
 * to "system", it falls back to `<system python> -m venv`.
 */
export async function createPythonVenv(venvPath: string, cwd: string): Promise<{ ok: boolean; backend: PythonBackend; command: string }> {
  if (getPythonBackend() === "uv") {
    if (await createVenvWithUv(venvPath, cwd)) {
      return { ok: true, backend: "uv", command: `uv ${buildUvVenvArgs(venvPath).join(" ")}` };
    }
    outputWarning("West Environment", "Could not create the Python environment with uv; falling back to the system Python. Set zephyr-ide.pythonBackend to \"system\" to skip uv.");
  }

  const pythonCmd = await getPythonCommand();
  const cmd = `${pythonCmd} -m venv "${venvPath}"`;
  const ok = await executeTaskHelper("Zephyr IDE West Environment Setup", cmd, cwd);
  return { ok, backend: "system", command: cmd };
}

export function checkWestInit(setupState: SetupState) {
  const westPath = path.join(setupState.setupPath, ".west");
  const res = fs.pathExistsSync(westPath);
  return res;
}

export async function westInit(context: vscode.ExtensionContext, wsConfig: WorkspaceConfig, globalConfig: GlobalConfig, solo = true, westSelection?: WestLocation) {
  const setupState = await getSetupState(context, wsConfig);
  if (!setupState || !setupState.setupPath) {
    return;
  }
  const westInited = await checkWestInit(setupState);

  if (westInited) {
    const selection = await notifyWarningWithActions('West Init', vscode.l10n.t("Zephyr IDE: West already initialized. Call West Update instead. If you reinitialize, the .west folder will be deleted."), ['Reinitialize', 'Cancel']);
    if (selection !== 'Reinitialize') {
      return true;
    }
  }

  if (westSelection === undefined) {
    westSelection = await westSelector(context, wsConfig);
    if (westSelection === undefined || westSelection.userAbandoned || westSelection.failed) {
      return false;
    }
  }

  const westPath = path.join(setupState.setupPath, ".west");

  setupState.westUpdated = false;
  await saveSetupState(context, wsConfig, globalConfig);

  // Delete .west if it already exists 
  if ((await fs.pathExists(westPath))) {
    fs.rmSync(westPath, { recursive: true, force: true });
  }

  const configuration = vscode.workspace.getConfiguration();
  const target = vscode.ConfigurationTarget.Workspace;

  await configuration.update('git.enabled', false, target, false);
  await configuration.update('git.autofetch', false, target, false);
  await configuration.update('git.autorefresh', false, target, false);

  let westInitRes: boolean | undefined;
  try {
    let cmd;
    if (westSelection.gitRepo) {
      cmd = `west init -m ${westSelection.gitRepo} ${westSelection.additionalArgs}`;
    } else if (westSelection.path === undefined) {
      cmd = `west init ${westSelection.additionalArgs}`;
    } else {
      cmd = `west init -l "${westSelection.path}" ${westSelection.additionalArgs}`;
    }

    setupState.zephyrDir = "";
    westInitRes = await executeTaskHelperInPythonEnv(setupState, "Zephyr IDE: West Init", cmd, setupState.setupPath);

    if (!westInitRes) {
      notifyError("West Init", vscode.l10n.t("West Init Failed. Check the Zephyr IDE output for details."), { command: cmd });
    } else {
      // Validate .west/config manifest section after init to prevent
      // "manifest file not found: None" errors during subsequent west commands.
      // west init -l can sometimes leave manifest.file or manifest.path empty/None.
      const manifestPath = westSelection.path ? path.basename(westSelection.path) : undefined;
      if (ensureWestConfigManifest(setupState.setupPath, { manifestPath })) {
        outputInfo("West Init", `Repaired .west/config manifest section (setupPath: ${setupState.setupPath})`);
      }
      if (solo) {
        void vscode.window.showInformationMessage(vscode.l10n.t("West workspace initialized"));
      }
      await saveSetupState(context, wsConfig, globalConfig);
    }
  } finally {
    await configuration.update('git.enabled', undefined, target, false);
    await configuration.update('git.autofetch', undefined, target, false);
    await configuration.update('git.autorefresh', undefined, target, false);
  }
  return westInitRes;
}

const _onDidUpdateModules = new vscode.EventEmitter<void>();
/** Fires when a west update has ended, whether or not it succeeded. */
export const onDidUpdateModules = _onDidUpdateModules.event;

/** The `west update` command with the options from the user's settings. */
function westUpdateCommand(): string {
  const configuration = vscode.workspace.getConfiguration('zephyr-ide');
  let cmd = 'west update';
  if (forceNarrowUpdateForTest || configuration.get<boolean>('westNarrowUpdate', false)) {
    cmd += ' --narrow';
  }
  if (configuration.get<boolean>('westKeepDescendants', false)) {
    cmd += ' --keep-descendants';
  }
  return cmd;
}

/** West workspaces that are being updated. Updates at the same time fail, because they write to the same repositories. */
const updating = new Set<string>();

/** Returns a function to call when the update has ended. If another one is still running, tells the user and returns undefined. */
export function startWestUpdate(setupPath: string): (() => void) | undefined {
  const workspace = path.resolve(setupPath);
  if (updating.has(workspace)) {
    void vscode.window.showWarningMessage(vscode.l10n.t("A west update is already running in this workspace."));
    return undefined;
  }
  updating.add(workspace);
  let running = true;
  return () => {
    // The caller may call this twice, and another update may have started since.
    if (running) { updating.delete(workspace); }
    running = false;
  };
}

export async function westUpdate(context: vscode.ExtensionContext, wsConfig: WorkspaceConfig, globalConfig: GlobalConfig, solo = true) {
  const setupState = await getSetupStateOrNotify(context, wsConfig, "West Update");
  if (!setupState) {
    return;
  }

  // Safety check: ensure .west/config has valid manifest entries before running west update.
  // This prevents "manifest file not found: None" errors if the config was corrupted.
  if (ensureWestConfigManifest(setupState.setupPath)) {
    outputInfo("West Update", `Repaired .west/config manifest section before update (setupPath: ${setupState.setupPath})`);
  }

  setupState.westUpdated = false;
  setupState.zephyrDir = "";
  setupState.zephyrVersion = undefined;
  await saveSetupState(context, wsConfig, globalConfig);

  const cmd = westUpdateCommand();
  const westUpdateRes = await executeTaskHelperInPythonEnv(setupState, "Zephyr IDE: West Update", cmd, setupState.setupPath, true);
  _onDidUpdateModules.fire();

  if (!westUpdateRes) {
    notifyError("West Update", vscode.l10n.t("West Update Failed. Check the Zephyr IDE output for details."), { command: cmd });
  } else {
    setupState.westUpdated = true;
    const zephyrScanResult = await scanAndSetZephyrDirAndVersion(setupState, "West Update");
    if (zephyrScanResult === "unparseable") {
      notifyError("West Update", vscode.l10n.t("West Update succeeded, but Zephyr VERSION file could not be parsed."));
    } else if (zephyrScanResult === "missing") {
      notifyError("West Update", vscode.l10n.t("West Update succeeded, but Zephyr module information could not be found."));
    }

    await refreshAfterWestUpdate(context, wsConfig, globalConfig, setupState);

    const useZephyrExport = vscode.workspace.getConfiguration('zephyr-ide').get<boolean>('westZephyrExport', false);
    if (useZephyrExport) {
      outputInfo("West Update", "Running 'west zephyr-export'...");
      const exportRes = await executeTaskHelperInPythonEnv(setupState, "Zephyr IDE: West Zephyr Export", "west zephyr-export", setupState.setupPath, true);
      if (!exportRes) {
        notifyError("West Update", vscode.l10n.t("west zephyr-export failed. Ensure Zephyr is installed and CMake can locate it. Check the Zephyr IDE output for details."));
      }
    }

    if (solo) {
      void vscode.window.showInformationMessage(vscode.l10n.t("West update complete"));
    }
  }
  return westUpdateRes;
}

/** Bring everything that depends on the downloaded modules up to date. */
async function refreshAfterWestUpdate(context: vscode.ExtensionContext, wsConfig: WorkspaceConfig, globalConfig: GlobalConfig, setupState: SetupState) {
  reloadEnvironmentVariables(context, setupState);
  await saveSetupState(context, wsConfig, globalConfig);

  // Best-effort, non-blocking rescan for custom/out-of-tree runners now
  // that ZEPHYR_BASE/venv are (re)established (issue #631, Option B).
  void discoverRunnersAsync(setupState);

  // Connect dts-lsp now that west and the modules are in place. During
  // first-time setup this is the first point where that works (setSetupState
  // skipped it), and it also lets dts-lsp be picked up if it is installed
  // later. After later updates it refreshes the module paths.
  void initializeDtsExt(setupState, wsConfig);
}

/**
 * Run `west update` for some projects of the manifest only.
 *
 * West refuses to update a project by name when an import provides it, as is the
 * case for every module of Zephyr. It does accept those names from a manifest that
 * lists them directly. So west gets a resolved copy of the manifest here, and a
 * copy of the workspace's west config that points to it.
 */
async function updateWestProjects(setupState: SetupState, names: string[]): Promise<boolean> {
  const westDir = path.join(setupState.setupPath, ".west");
  const copyDir = await fs.mkdtemp(path.join(westDir, "update-"));
  try {
    const manifestCopy = path.join(copyDir, "west.yml");
    const configCopy = path.join(copyDir, "config");
    const config = await fs.readFile(path.join(westDir, "config"), "utf8");
    await fs.writeFile(configCopy, withWestManifest(config, `.west/${path.basename(copyDir)}`, "west.yml"));

    const updated = new Map<string, string>();
    for (;;) {
      const resolved = await executeShellCommandInPythonEnv(`west manifest --resolve -o "${manifestCopy}"`, setupState.setupPath, setupState, false);
      if (resolved.stdout === undefined) {
        outputCommandFailure("West Update", resolved);
        return false;
      }
      const projects = (yaml.load(await fs.readFile(manifestCopy, "utf8")) as any).manifest.projects as { name: string; revision: unknown }[];
      const revisions = new Map(projects.map(project => [String(project.name), String(project.revision)]));
      // Updating Zephyr can change the revisions it asks for, so look again until nothing is left.
      const pending = names.filter(name => revisions.has(name) && revisions.get(name) !== updated.get(name));
      if (!pending.length) { return true; }
      const cmd = `${westUpdateCommand()} ${pending.join(" ")}`;
      if (!await executeTaskHelperInPythonEnv(setupState, "Zephyr IDE: West Update", cmd, setupState.setupPath, true, undefined, { WEST_CONFIG_LOCAL: configCopy })) {
        return false;
      }
      pending.forEach(name => updated.set(name, revisions.get(name)!));
    }
  } finally {
    await fs.remove(copyDir);
    _onDidUpdateModules.fire();
  }
}

/**
 * Update some projects of the west manifest.
 * @param names The projects. The user picks them when this is left out.
 */
export async function westUpdateSelected(context: vscode.ExtensionContext, wsConfig: WorkspaceConfig, globalConfig: GlobalConfig, names?: string[]) {
  const setupState = await getSetupStateOrNotify(context, wsConfig, "West Update");
  if (!setupState) { return; }
  if (!names) {
    const projects = await listWestProjects(setupState);
    names = projects && await pickWestProjects(projects);
  }
  if (!names?.length || !names.every(name => VALID_MODULE_NAME.test(name))) { return; }

  const updateEnded = startWestUpdate(setupState.setupPath);
  if (!updateEnded) { return; }
  try {
    await updateSelected(context, wsConfig, globalConfig, setupState, names);
  } finally {
    updateEnded();
  }
}

async function updateSelected(context: vscode.ExtensionContext, wsConfig: WorkspaceConfig, globalConfig: GlobalConfig, setupState: SetupState, names: string[]) {
  try {
    if (!await updateWestProjects(setupState, names)) {
      notifyError("West Update", vscode.l10n.t("Could not update {0}. Check the Zephyr IDE output for details.", names.join(", ")));
      return;
    }
  } catch (error) {
    notifyError("West Update", vscode.l10n.t("{0} failed unexpectedly: {1}", "West update", String(error)));
    return;
  }
  // This also completes a workspace whose full update stopped at one of these modules.
  if (await scanAndSetZephyrDirAndVersion(setupState, "West Update") === "found") {
    setupState.westUpdated = true;
  }
  await refreshAfterWestUpdate(context, wsConfig, globalConfig, setupState);
  // Modules can bring their own Python requirements. This reports its own errors.
  if (setupState.westUpdated && !await installPythonRequirements(context, wsConfig, globalConfig, false)) { return; }
  void vscode.window.showInformationMessage(vscode.l10n.t("Updated {0}", names.join(", ")));
}

export async function installPythonRequirements(context: vscode.ExtensionContext, wsConfig: WorkspaceConfig, globalConfig: GlobalConfig, solo = true) {
  const setupState = await getSetupState(context, wsConfig);
  if (!setupState || !setupState.setupPath) {
    return;
  }

  const westInited = await checkWestInit(setupState);

  if (!westInited) {
    notifyError('Python Requirements', vscode.l10n.t("Zephyr IDE: West is not initialized. Call West Init First"));
    return false;
  }

  if (!setupState.westUpdated) {
    notifyError('Python Requirements', vscode.l10n.t("Zephyr IDE: Please call West Update First"));
    return false;
  }

  if (!setupState.zephyrDir) {
    notifyError('Python Requirements', vscode.l10n.t("Zephyr directory not found (setupPath: {0}). Please run West Update again.", setupState.setupPath));
    return false;
  }

  setupState.packagesInstalled = false;
  await saveSetupState(context, wsConfig, globalConfig);

  // Install requirements using west packages pip install integration (preferred), falling back
  // to direct pip install of Zephyr's requirements.txt plus additional packages.
  // dtsh and pyocd are Zephyr IDE-specific tools always installed. Additional pip
  // packages can be declared in zephyr-ide.json under "pipPackages". Requirements files
  // can be declared under "pipRequirements".
  const additionalPackages = "dtsh pyocd";
  const extraPackages = getZephyrIdePipPackages(wsConfig);
  const allPackages = extraPackages.length > 0
    ? `${additionalPackages} ${extraPackages.join(" ")}`
    : additionalPackages;
  const pipRequirements = getZephyrIdePipRequirements(wsConfig);
  const reqFlags = pipRequirements.length > 0
    ? " " + pipRequirements.map(r => `-r "${resolveZephyrIdePipRequirementsPath(wsConfig, r)}"`).join(" ")
    : "";
  const requirementsTxt = path.join(setupState.zephyrDir, "scripts", "requirements.txt");

  // Try west packages pip installation first. On Windows, avoid
  // `west packages pip --install` because west can update packages currently in
  // use by the running process, causing permission conflicts.
  const preferredWestPackagesCmd = os.platform() === "win32"
    ? "python -m pip install @((west packages pip) -split ' ')"
    : "west packages pip --install";
  let reqRes = await executeTaskHelperInPythonEnv(setupState, "Zephyr IDE: Install Python Requirements", preferredWestPackagesCmd, setupState.setupPath, true);

  // Fall back to direct pip install if the preferred west packages install path fails
  if (!reqRes) {
    outputInfo("Python Requirements", `${preferredWestPackagesCmd} failed, falling back to pip install -r requirements.txt`);
    reqRes = await executeTaskHelperInPythonEnv(setupState, "Zephyr IDE: Install Python Requirements", `pip install -r "${requirementsTxt}" -U ${allPackages}${reqFlags}`, setupState.setupPath, true);
  } else {
    // west packages pip install succeeded, but additional packages and requirements files
    // are not covered by it, so install them separately
    const additionalRes = await executeTaskHelperInPythonEnv(setupState, "Zephyr IDE: Install pip packages", `pip install ${allPackages}${reqFlags}`, setupState.setupPath, true);
    if (!additionalRes) {
      notifyError("Python Requirements", vscode.l10n.t("Failed to install pip packages: {0}. Check the Zephyr IDE output for details.", allPackages));
    }
  }

  if (!reqRes) {
    notifyError("Python Requirements", vscode.l10n.t("Python Requirement Installation Failed. Check the Zephyr IDE output for details."), { command: `${preferredWestPackagesCmd} || pip install -r "${requirementsTxt}" -U ${allPackages}${reqFlags}` });
  } else {
    setupState.packagesInstalled = true;
    await saveSetupState(context, wsConfig, globalConfig);
    if (solo) {
      void vscode.window.showInformationMessage(vscode.l10n.t("Python requirements installed"));
    }
  }
  return reqRes;
}

export async function setupWestEnvironment(context: vscode.ExtensionContext, wsConfig: WorkspaceConfig, globalConfig: GlobalConfig, useExisting = false) {
  const setupState = await getSetupState(context, wsConfig);
  if (!setupState) {
    return;
  }
  let pythonenv = getVenvPath(setupState.setupPath);
  const env_exists = await fs.pathExists(pythonenv);

  let westEnvironmentSetup: string | undefined = useExisting ? 'Use Existing' : 'Reinitialize';
  if ((setupState.pythonEnvironmentSetup || env_exists) && !useExisting) {
    if (env_exists) {
      westEnvironmentSetup = await notifyWarningWithActions('West Environment', vscode.l10n.t("Zephyr IDE: Python Env already exists"), ['Use Existing', 'Reinitialize', 'Cancel']);
    } else {
      westEnvironmentSetup = await notifyWarningWithActions('West Environment', vscode.l10n.t("Zephyr IDE: Python Env already setup"), ['Reinitialize', 'Cancel']);
    }

    if (westEnvironmentSetup !== 'Reinitialize' && westEnvironmentSetup !== 'Use Existing') {
      return;
    }
  }

  // Show setup progress..
  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: vscode.l10n.t("Setting up West Python Environment"),
      cancellable: false,
    },
    async (progress, token) => {
      const currentSetupState = await getSetupState(context, wsConfig);
      if (!currentSetupState) {
        return;
      }
      currentSetupState.pythonEnvironmentSetup = false;
      currentSetupState.env = {};
      await saveSetupState(context, wsConfig, globalConfig);

      if (westEnvironmentSetup === "Reinitialize") {
        // Recompute pythonenv from currentSetupState to avoid stale path
        pythonenv = getVenvPath(currentSetupState.setupPath);

        // Delete python env if it already exists 
        if ((await fs.pathExists(pythonenv))) {
          if (isDangerousVenvResetTarget(currentSetupState.setupPath, pythonenv)) {
            notifyError("West Environment", vscode.l10n.t("Refusing to delete configured Python environment \"{0}\" because it is the workspace setup path or one of its parents.", pythonenv));
            return;
          }
          fs.rmSync(pythonenv, { recursive: true, force: true });
        }

        // Then create the virtualenv
        const created = await createPythonVenv(pythonenv, currentSetupState.setupPath);
        if (!created.ok) {
          notifyError("West Environment", vscode.l10n.t("Unable to create Python Virtual Environment. Check the Zephyr IDE output for details."), { command: created.command });
          return;
        } else {
          outputInfo("West Environment", `Python Virtual Environment created (${created.backend})`);
        }
      }

      // Report progress
      progress.report({ increment: 5 });

      currentSetupState.env["VIRTUAL_ENV"] = pythonenv;

      // Add venv binary folder to PATH
      const venvBin = await getPythonVenvBinaryFolder(currentSetupState);
      if (venvBin) {
        const platformName = await getPlatformNameAsync();
        const separator = platformName === "windows" ? ';' : ':';
        currentSetupState.env["PATH"] = venvBin + separator;
      }

      reloadEnvironmentVariables(context, currentSetupState);

      // Install `west`
      const res = await executeTaskHelperInPythonEnv(currentSetupState, "Zephyr IDE West Environment Setup", `pip install west`, currentSetupState.setupPath);
      if (res) {
        outputInfo("West Environment", "west installed");
      } else {
        notifyError("West Environment", vscode.l10n.t("Unable to install west. Check the Zephyr IDE output for details."));
        return;
      }

      outputInfo("West Environment", "West Python Environment Setup complete!");

      // Setup flag complete
      currentSetupState.pythonEnvironmentSetup = true;
      await saveSetupState(context, wsConfig, globalConfig);

      progress.report({ increment: 100 });
      void vscode.window.showInformationMessage(vscode.l10n.t("Python environment configured"));
    }
  );
}

export async function westUpdateWithRequirements(context: vscode.ExtensionContext, wsConfig: WorkspaceConfig, globalConfig: GlobalConfig, options: {
  solo?: boolean;
  isWorkspaceSetup?: boolean;
  setupPath?: string;
} = {}, progressTracker?: SetupProgressTracker) {
  const { solo = true, isWorkspaceSetup = false, setupPath } = options;
  const operationTitle = isWorkspaceSetup ? "Workspace Setup" : "West Update";
  const operationName = isWorkspaceSetup ? "Workspace setup" : "West update";
  const updateEnded = startWestUpdate(wsConfig.activeSetupState?.setupPath ?? "");
  if (!updateEnded) {
    progressTracker?.failStep('west-update', 'Another west update is running');
    return false;
  }
  try {
    // Add setup-specific output messages
    if (isWorkspaceSetup) {
      outputInfo("Workspace Setup", "Running west update...");
    }

    // Run west update first
    progressTracker?.startStep('west-update');
    const westUpdateResult = await westUpdate(context, wsConfig, globalConfig, false);
    if (!westUpdateResult) {
      progressTracker?.failStep('west-update', 'West update failed');
      notifyError(operationTitle, vscode.l10n.t("West update failed. Check the Zephyr IDE output for details."));
      return false;
    }
    progressTracker?.completeStep('west-update');

    // Set context flag for west update completion (during workspace setup)
    if (isWorkspaceSetup) {
      await vscode.commands.executeCommand("setContext", "zephyr-ide.westUpdateComplete", true);
      outputInfo("Workspace Setup", "West update completed");
    }

    // Add setup-specific output messages
    if (isWorkspaceSetup) {
      outputInfo("Workspace Setup", "Installing Python requirements...");
    }

    // Then install Python requirements
    progressTracker?.startStep('python-req');
    const pythonReqResult = await installPythonRequirements(context, wsConfig, globalConfig, false);
    if (!pythonReqResult) {
      progressTracker?.failStep('python-req', 'Installation failed');
      notifyError(operationTitle, vscode.l10n.t("Python requirements installation failed. Check the Zephyr IDE output for details."));
      return false;
    }
    progressTracker?.completeStep('python-req');
    // What follows doesn't touch the modules, and may wait for the user.
    updateEnded();

    // Set context flag for python requirements installation completion (during workspace setup)
    if (isWorkspaceSetup) {
      await vscode.commands.executeCommand("setContext", "zephyr-ide.pythonRequirementsComplete", true);
      outputInfo("Workspace Setup", "Python requirements installation completed");
    }

    if (solo) {
      if (isWorkspaceSetup && setupPath) {
        // Set context flag for complete workspace setup
        await vscode.commands.executeCommand("setContext", "zephyr-ide.workspaceSetupComplete", true);
        outputInfo("Workspace Setup", "Workspace setup completed successfully");
        void vscode.window.showInformationMessage(vscode.l10n.t("Workspace setup completed successfully at: {0}", setupPath));
        // Refresh the west workspace panel to show the new workspace
        void vscode.commands.executeCommand('zephyr-ide.update-web-view');
      } else {
        void vscode.window.showInformationMessage(vscode.l10n.t("West update and Python requirements installed"));
      }
    }
    await saveSetupState(context, wsConfig, globalConfig);

    progressTracker?.complete('Workspace setup completed successfully!');

    // Install any toolchains/blobs declared in zephyr-ide.json. When
    // toolchains are declared but no SDK is installed yet,
    // installZephyrIdeRequirements bootstraps an SDK install internally.
    try {
      await installZephyrIdeRequirements(wsConfig, globalConfig, context);
    } catch (error) {
      outputWarning("Workspace Setup", `Failed to install zephyr-ide.json requirements: ${error}`);
    }

    // SDK installation is handled inside installZephyrIdeRequirements. Treat
    // missing SDK state here as a setup failure instead of falling back to the
    // interactive install command, so workspace setup remains deterministic.
    if (!globalConfig.sdkInstalled) {
      notifyError(operationTitle, vscode.l10n.t("SDK installation did not complete during workspace setup. Check the Zephyr IDE output for details."));
      return false;
    }

    // Run user-approved zephyr-ide.json terminal commands at the very end of
    // workspace setup.
    try {
      await runZephyrIdeCommandsInteractive(wsConfig, context);
    } catch (error) {
      outputWarning("Workspace Setup", `Failed to run zephyr-ide.json commands: ${error}`);
    }
    return true;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (!progressTracker?.failInProgressSteps(detail)) {
      progressTracker?.fail(`${operationName} failed: ${detail}`);
    }
    notifyError(operationTitle, vscode.l10n.t("{0} failed unexpectedly: {1}", operationName, detail));
    return false;
  } finally {
    updateEnded();
  }
}

export async function postWorkspaceSetup(context: vscode.ExtensionContext, wsConfig: WorkspaceConfig, globalConfig: GlobalConfig, setupPath: string, westSelection: WestLocation | undefined, progressTracker?: SetupProgressTracker) {
  // Create progress tracker if not provided
  const progress = progressTracker || new SetupProgressTracker("Workspace Setup", [
    { id: 'python-env', label: vscode.l10n.t("Setting up Python environment") },
    { id: 'west-init', label: vscode.l10n.t("Initializing West workspace") },
    { id: 'west-update', label: vscode.l10n.t("Running West update") },
    { id: 'python-req', label: vscode.l10n.t("Installing Python requirements") },
  ]);

  // Setup west environment before initialization
  progress.startStep('python-env');
  const venvPath = getVenvPath(setupPath);
  await setupWestEnvironment(context, wsConfig, globalConfig, fs.pathExistsSync(venvPath));
  progress.completeStep('python-env');

  // Vendor host-tools consent & install — runs after the Python environment is
  // ready (so the platform can be detected) but before west init so any
  // required build tools are present when west first runs.
  if (westSelection && !westSelection.failed && westSelection.vendorHostToolsPath) {
    const vendorPackages = await loadVendorHostToolsManifest(westSelection.vendorHostToolsPath);
    if (vendorPackages.length > 0) {
      const confirmed = await confirmVendorToolsInstall(vendorPackages);
      if (confirmed) {
        outputInfo("Workspace Setup", `Installing ${vendorPackages.length} vendor tool(s)...`);
        await installPackagesBatch(vendorPackages);
      }
    }
  }

  if (westSelection && !westSelection.failed) {
    progress.startStep('west-init');
    const westInitResult = await westInit(context, wsConfig, globalConfig, false, westSelection);
    if (!westInitResult) {
      progress.failStep('west-init', 'West init failed');
      notifyError("Workspace Setup", vscode.l10n.t("Failed to initialize west with git repository."));
      return false;
    }
    progress.completeStep('west-init');

    // `west init` succeeded \u2014 a `.west/` directory now exists at the setup path.
    // Mark the workspace as structurally initialized so subsequent readiness
    // failures (e.g. a flaky `west update`) don't return the user to the
    // Initial Setup page. Readiness is tracked separately via westUpdated.
    if (wsConfig.activeSetupState) {
      wsConfig.activeSetupState.initialized = true;
    }
  } else {
    progress.skipStep('west-init');
  }

  await saveSetupState(context, wsConfig, globalConfig);

  return westUpdateWithRequirements(context, wsConfig, globalConfig, {
    solo: true,
    isWorkspaceSetup: true,
    setupPath: setupPath
  }, progress);
}
