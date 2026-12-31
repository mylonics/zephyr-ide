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

/*

How workspace file works
Low Level Functions:
Post Workspace setup
 - Create venv if needed.
 - Run west init if west selection is not undefined
 - West update with packages

WorkspaceSetupFromCurrentDirectory
  - loadProjectsFromFile
  - Performs a west discovery for west.yml file or .west folder existing.
  - Ask if the user want to use the results from the west Discovery or use existing zephyr installation if the existingZephyrInstallFlag was set
  - If use Existing Install Do WorkspaceSetupOutOfTree
  - Otherwise do a postWorkspaceSetup from the results of the west discovery or a west selection

WorkspaceSetupFromOutofTree
  - Ask User to pick from list of installations
  - Then either call WorkspaceSetupFromCurrentDirectory (with useExternalFlag Disabled and passing in the installDir) if the installation is not initialized.

WorkspaceSetupStandard
 - select current folder
 - WorkspaceSetupFromCurrentDirectory with useExternalInstallFlag Disabled

WorkspaceSetupFromGit
 - Git clone
 - WorkspaceSetupFromCurrentDirectory

WorkspaceSetupFromWestGit
 - Get git url
 - Post Workspace setup with west selection and git url
 */

import * as vscode from "vscode";
import * as fs from "fs-extra";
import * as path from "upath";
import { isDeepStrictEqual } from "node:util";
import { executeTaskHelper, validateGitUrl, canonicalizePath, compareWorkspacePathsByLocality, isWorkspaceLocal } from "../utilities/utils";
import { confirmDeactivateWorkspace, confirmRemoveFromRegistry, outputInfo, outputError, notifyError, showOutput } from "../utilities/output";
import { MultiStepInput, showInputBox, showQuickPick } from "../utilities/multistepQuickPick";
import { westSelector, WestLocation } from "./west_selector";
import { WorkspaceConfig, GlobalConfig, formatZephyrVersion } from "./types";
import { setSetupState, clearSetupState, loadExternalSetupState, setWorkspaceState, setGlobalState, setExternalSetupState } from "./state-management";
import { findWestTopDir } from "./west-config-parser";
import { detectExistingWorkspace, adoptExistingWorkspace, markDirectoryAsSetup, offerDetectedWorkspace } from "./auto-setup";
import { postWorkspaceSetup, } from "./west-operations";
import { getToolsDir, loadProjectsFromFile } from "./workspace-config";
import { SetupProgressTracker } from "./setup-progress";

interface WestDiscoveryResult {
  hasWestFolder: boolean;
  westYmlFiles: string[];
  selectedWestPath?: string;
}

interface GitCloneWorkspaceInspection {
  removableEntries: string[];
  unexpectedEntries: string[];
}

const EXTENSION_MANAGED_WORKSPACE_SETTINGS_KEYS = new Set([
  "terminal.integrated.defaultProfile.windows",
  "terminal.integrated.defaultProfile.linux",
  "terminal.integrated.defaultProfile.osx",
  "C_Cpp.intelliSenseEngine",
  "C_Cpp.default.compileCommands",
  "clangd.arguments",
  "cmake.configureOnOpen",
  "json.schemas",
]);

const EXTENSION_MANAGED_CLANGD_ARG_KEYS = new Set([
  "--compile-commands-dir=",
  "--background-index",
  "--completion-style=",
  "--header-insertion=",
  "--query-driver=",
]);

const EXTENSION_MANAGED_VSCODE_FILES = new Set([
  "settings.json",
  "extensions.json",
]);

function isExtensionManagedJsonSchemaEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return false;
  }
  const schemaEntry = entry as { fileMatch?: unknown; url?: unknown };
  if (!Array.isArray(schemaEntry.fileMatch) || !schemaEntry.fileMatch.every((f) => typeof f === "string")) {
    return false;
  }
  const fileMatch = new Set(schemaEntry.fileMatch);
  if (fileMatch.size !== 2 || !fileMatch.has("zephyr-ide.json") || !fileMatch.has("**/zephyr-ide.json")) {
    return false;
  }
  return typeof schemaEntry.url === "string"
    && schemaEntry.url.endsWith("/resources/zephyr-ide-schema.json");
}

async function isExtensionManagedGitIgnore(rootPath: string, extensionPath: string): Promise<boolean> {
  const workspaceGitIgnorePath = path.join(rootPath, ".gitignore");
  const extensionTemplatePath = path.join(extensionPath, "resources", "git_ignores", "gitignore_workspace_install");
  if (!await fs.pathExists(workspaceGitIgnorePath)) {
    return false;
  }
  if (!await fs.pathExists(extensionTemplatePath)) {
    throw new Error(`Git clone cleanup template missing: ${extensionTemplatePath}`);
  }
  const workspaceGitIgnore = await fs.readFile(workspaceGitIgnorePath, "utf8");
  const extensionGitIgnore = await fs.readFile(extensionTemplatePath, "utf8");
  return workspaceGitIgnore.replace(/\r\n/g, "\n") === extensionGitIgnore.replace(/\r\n/g, "\n");
}

async function isExtensionManagedSettingsJson(vscodeDirPath: string): Promise<boolean> {
  const settingsPath = path.join(vscodeDirPath, "settings.json");
  if (!await fs.pathExists(settingsPath)) {
    return true;
  }
  try {
    const settings = await fs.readJson(settingsPath);
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
      return false;
    }
    const keys = Object.keys(settings);
    if (keys.length === 0) {
      return true;
    }
    return keys.every((key) => {
      if (!EXTENSION_MANAGED_WORKSPACE_SETTINGS_KEYS.has(key)) {
        return false;
      }
      const value = (settings as Record<string, unknown>)[key];
      if (key === "terminal.integrated.defaultProfile.windows" || key === "terminal.integrated.defaultProfile.linux" || key === "terminal.integrated.defaultProfile.osx") {
        return value === "Zephyr IDE Terminal";
      }
      if (key === "C_Cpp.intelliSenseEngine") {
        return value === "disabled";
      }
      if (key === "C_Cpp.default.compileCommands") {
        return value === "${workspaceFolder}/.vscode/compile_commands.json";
      }
      if (key === "cmake.configureOnOpen") {
        return value === false;
      }
      if (key === "clangd.arguments") {
        if (!Array.isArray(value) || value.some(v => typeof v !== "string")) {
          return false;
        }
        return value.every((arg) => {
          const argKey = arg.includes("=") ? arg.slice(0, arg.indexOf("=") + 1) : arg;
          return EXTENSION_MANAGED_CLANGD_ARG_KEYS.has(argKey);
        });
      }
      if (key === "json.schemas") {
        return Array.isArray(value)
          && value.length === 1
          && isExtensionManagedJsonSchemaEntry(value[0]);
      }
      return false;
    });
  } catch {
    return false;
  }
}

async function isExtensionManagedExtensionsJson(vscodeDirPath: string, extensionPath: string): Promise<boolean> {
  const workspaceExtensionsPath = path.join(vscodeDirPath, "extensions.json");
  if (!await fs.pathExists(workspaceExtensionsPath)) {
    return true;
  }
  const extensionTemplatePath = path.join(extensionPath, "resources", "recommendations", "extensions.json");
  if (!await fs.pathExists(extensionTemplatePath)) {
    throw new Error(`Extensions recommendations template missing: ${extensionTemplatePath}`);
  }
  try {
    const workspaceExtensions = await fs.readJson(workspaceExtensionsPath);
    const extensionRecommendations = await fs.readJson(extensionTemplatePath);
    return isDeepStrictEqual(workspaceExtensions, extensionRecommendations);
  } catch {
    return false;
  }
}

async function inspectWorkspaceVscodeOwnership(rootPath: string, extensionPath: string): Promise<boolean> {
  const vscodeDirPath = path.join(rootPath, ".vscode");
  if (!await fs.pathExists(vscodeDirPath)) {
    return true;
  }
  const stat = await fs.stat(vscodeDirPath);
  if (!stat.isDirectory()) {
    return false;
  }
  const vscodeEntries = await fs.readdir(vscodeDirPath);
  if (vscodeEntries.length === 0) {
    return true;
  }
  const unexpectedVscodeEntries = vscodeEntries.filter((entry) => !EXTENSION_MANAGED_VSCODE_FILES.has(entry));
  if (unexpectedVscodeEntries.length > 0) {
    return false;
  }
  const settingsManaged = await isExtensionManagedSettingsJson(vscodeDirPath);
  if (!settingsManaged) {
    return false;
  }
  const extensionsManaged = await isExtensionManagedExtensionsJson(vscodeDirPath, extensionPath);
  if (!extensionsManaged) {
    return false;
  }
  return true;
}

export async function inspectWorkspaceForGitClone(rootPath: string, extensionPath: string): Promise<GitCloneWorkspaceInspection> {
  const entries = await fs.readdir(rootPath);
  const removableEntries: string[] = [];
  const unexpectedEntries: string[] = [];
  for (const entry of entries) {
    if (entry === ".vscode") {
      const isManagedVscodeDir = await inspectWorkspaceVscodeOwnership(rootPath, extensionPath);
      if (isManagedVscodeDir) {
        removableEntries.push(entry);
      } else {
        unexpectedEntries.push(".vscode");
      }
      continue;
    }
    if (entry === ".gitignore") {
      const isManagedGitIgnore = await isExtensionManagedGitIgnore(rootPath, extensionPath);
      if (isManagedGitIgnore) {
        removableEntries.push(entry);
      } else {
        unexpectedEntries.push(".gitignore");
      }
      continue;
    }
    unexpectedEntries.push(entry);
  }
  return { removableEntries, unexpectedEntries };
}

async function discoverWestConfiguration(baseDir: string): Promise<WestDiscoveryResult> {
  // Check if .west folder exists
  const westPath = path.join(baseDir, ".west");
  const hasWestFolder = fs.pathExistsSync(westPath);

  if (hasWestFolder) {
    return { hasWestFolder: true, westYmlFiles: [] };
  }

  // Look for west.yml files in subdirectories
  const westYmlFiles: string[] = [];
  try {
    const searchForWestYml = (dir: string, depth: number = 0): void => {
      if (depth > 1) {
        return;
      } // Limit search depth
      const files = fs.readdirSync(dir);
      for (const file of files) {
        const fullPath = path.join(dir, file);
        let stat;
        try {
          stat = fs.statSync(fullPath);
        } catch {
          // Skip entries that can't be stat'd (e.g. broken symlinks)
          continue;
        }
        if (stat.isDirectory()) {
          searchForWestYml(fullPath, depth + 1);
        } else if (file === "west.yml") {
          westYmlFiles.push(path.dirname(fullPath));
        }
      }
    };
    searchForWestYml(baseDir);
  } catch (error) {
    outputError("West Discovery", `Error searching for west.yml`, { stderr: String(error) });
  }

  return { hasWestFolder: false, westYmlFiles };
}

/**
 * Resolve a caller-supplied west.yml location (the file or the folder holding
 * it, absolute or relative to `baseDir`) to the folder holding west.yml.
 */
function resolveWestYmlFolder(baseDir: string, westYmlPath: string): string | undefined {
  const resolved = path.resolve(baseDir, westYmlPath);
  const folder = path.basename(resolved) === "west.yml" ? path.dirname(resolved) : resolved;
  if (!fs.pathExistsSync(path.join(folder, "west.yml"))) {
    notifyError("West Configuration", vscode.l10n.t("No west.yml found at {0}.", folder));
    return undefined;
  }
  return folder;
}

async function selectWestConfiguration(baseDir: string, westYmlFiles: string[]) {
  // Check if selected directory directly contains west.yml
  const directWestYml = path.join(baseDir, "west.yml");
  if (fs.pathExistsSync(directWestYml)) {
    notifyError("Workspace Setup", vscode.l10n.t("The selected folder contains a west.yml file directly. Please select a parent directory or a different location."));
    return;
  }

  if (westYmlFiles.length === 0) {
    return; // No west.yml files found, caller should handle west selector
  } else if (westYmlFiles.length === 1) {
    return westYmlFiles[0];
  } else {
    // Multiple west.yml files found
    const subdirOptions = westYmlFiles.map((dir) => ({
      label: path.relative(baseDir, dir),
      description: dir,
    }));

    const selectedSubdir = await showQuickPick({
      title: vscode.l10n.t("Select west.yml"),
      placeholder: vscode.l10n.t("Several west.yml files were found. Select the one to use"),
      items: subdirOptions,
    });

    if (!selectedSubdir) {
      return;
    }

    return selectedSubdir.description!;
  }
}

const GIT_URL_EXAMPLE = "https://github.com/user/repo.git";

/**
 * Called at the start of each setup flow to reset readiness flags so a fresh
 * run re-exercises the python-env / west-init / west-update steps. Does NOT
 * touch the workspace `initialized` marker — that remains whatever it was
 * until setup either succeeds (sets it true) or the user invokes an explicit
 * Reset Workspace.
 */
async function clearWorkspaceSetupContextFlags(context: vscode.ExtensionContext, wsConfig: WorkspaceConfig, globalConfig: GlobalConfig) {
  if (wsConfig.activeSetupState) {
    wsConfig.activeSetupState.packagesInstalled = false;
    wsConfig.activeSetupState.pythonEnvironmentSetup = false;
    wsConfig.activeSetupState.westUpdated = false;
    await setExternalSetupState(context, globalConfig, wsConfig.activeSetupState.setupPath, wsConfig.activeSetupState);
  }
  await setWorkspaceState(context, wsConfig);
}

export async function workspaceSetupFromGit(context: vscode.ExtensionContext, wsConfig: WorkspaceConfig, globalConfig: GlobalConfig) {
  const gitUrl = await showInputBox({
    title: vscode.l10n.t("Zephyr IDE Workspace from Git"),
    prompt: vscode.l10n.t("Enter the URL of the Git repository. Options for git clone can go before it."),
    placeholder: GIT_URL_EXAMPLE,
    validate: validateGitUrl,
  });

  if (!gitUrl) {
    return false;
  }

  // Clear all context flags, now that the setup really starts
  await clearWorkspaceSetupContextFlags(context, wsConfig, globalConfig);

  const currentDir = wsConfig.rootPath;
  if (!currentDir) {
    notifyError("Git Clone",
      vscode.l10n.t("No workspace folder open. Please open a folder first.")
    );
    return false;
  }

  showOutput();
  outputInfo("Git Clone", `Cloning Zephyr IDE workspace from: ${gitUrl}`);

  // Start progress tracking for the git clone flow
  const progress = new SetupProgressTracker("Workspace Setup from Git", [
    { id: 'git-clone', label: vscode.l10n.t("Cloning repository") },
    { id: 'python-env', label: vscode.l10n.t("Setting up Python environment") },
    { id: 'west-init', label: vscode.l10n.t("Initializing West workspace") },
    { id: 'west-update', label: vscode.l10n.t("Running West update") },
    { id: 'python-req', label: vscode.l10n.t("Installing Python requirements") },
  ]);

  outputInfo("Git Clone", "Workspace type selected: Zephyr IDE Workspace from Git");

  // git clone requires an empty target directory. The extension may have written
  // workspace-scoped files (e.g. .vscode/settings.json via setDefaultTerminal,
  // .vscode/extensions.json, or .gitignore) during activation before the user
  // started the git clone flow. Clean those up so the clone can proceed.
  // Any other pre-existing files that the extension did not create mean the
  // workspace is genuinely non-empty, which is an error the user needs to resolve.
  try {
    const inspection = await inspectWorkspaceForGitClone(currentDir, context.extensionPath);
    if (inspection.unexpectedEntries.length > 0) {
      notifyError("Git Clone",
        vscode.l10n.t("The workspace directory contains files that were not created by the extension. Please choose an empty folder for a git clone setup. Unexpected files: {0}", inspection.unexpectedEntries.join(', '))
      );
      return false;
    }
    // Only extension-managed entries present — remove them so git clone can proceed.
    for (const entry of inspection.removableEntries) {
      await fs.remove(path.join(currentDir, entry));
      outputInfo("Git Clone", `Removed extension-created ${entry} before git clone.`);
    }
  } catch (err) {
    outputError("Git Clone", `Failed to inspect workspace directory: ${String(err)}`);
    notifyError("Git Clone", vscode.l10n.t("Failed to inspect or clean extension-created files before clone: {0}. Please choose a different empty folder or remove the files manually and try again.", String(err)));
    return false;
  }

  progress.startStep('git-clone', gitUrl);
  const cmd = `git clone ${gitUrl} .`;
  const gitCloneRes = await executeTaskHelper("Zephyr IDE: Git Clone", cmd, currentDir);

  if (!gitCloneRes) {
    progress.failStep('git-clone', 'Git clone failed');
    notifyError("Git Clone", vscode.l10n.t("Git clone failed. Check the Zephyr IDE output for details."), { command: cmd });
    return false;
  }

  progress.completeStep('git-clone');
  outputInfo("Git Clone", `Git clone completed successfully`);

  // After successful clone, run workspaceSetupFromCurrentDirectory
  // Note: progress tracker steps for the remaining operations are passed through
  // to postWorkspaceSetup via workspaceSetupFromCurrentDirectory
  return await workspaceSetupFromCurrentDirectory(context, wsConfig, globalConfig, true, undefined, progress);
}

export async function workspaceSetupFromWestGit(context: vscode.ExtensionContext, wsConfig: WorkspaceConfig, globalConfig: GlobalConfig, installDir?: string) {
  // Two-step wizard: git URL, then additional west args. Using MultiStepInput
  // so the Back button appears on step 2 and the user can correct the URL
  // without re-running the command.
  const title = vscode.l10n.t("West Workspace from Git");
  const state: { gitUrl?: string; additionalArgs?: string; completed?: boolean } = {};

  async function inputGitUrl(input: MultiStepInput) {
    const url = await input.showInputBox({
      title,
      step: 1,
      totalSteps: 2,
      value: state.gitUrl ?? "",
      prompt: vscode.l10n.t("Enter the URL of the west manifest repository"),
      placeholder: GIT_URL_EXAMPLE,
      validate: async (value) => validateGitUrl(value),
    });
    state.gitUrl = url;
    return (input: MultiStepInput) => inputAdditionalArgs(input);
  }

  async function inputAdditionalArgs(input: MultiStepInput) {
    const args = await input.showInputBox({
      title,
      step: 2,
      totalSteps: 2,
      value: state.additionalArgs ?? "",
      prompt: vscode.l10n.t("Enter west init arguments (optional)"),
      placeholder: "--mr main",
    });
    state.additionalArgs = args;
    // Mark the wizard as completed only after the final step has accepted.
    // MultiStepInput.run consumes cancel internally, so this flag is the
    // only reliable way to detect that the user finished the wizard.
    state.completed = true;
  }

  await MultiStepInput.run(input => inputGitUrl(input));

  if (!state.completed || !state.gitUrl) {
    return false;
  }

  // Clear all context flags, now that the setup really starts
  await clearWorkspaceSetupContextFlags(context, wsConfig, globalConfig);

  const gitUrl = state.gitUrl;
  const additionalArgs = state.additionalArgs;

  const currentDir = installDir || wsConfig.rootPath;
  if (!currentDir) {
    notifyError("West Git Setup",
      vscode.l10n.t("No workspace folder open. Please open a folder first.")
    );
    return false;
  }

  showOutput();
  outputInfo("West Git Setup", `Setting up West workspace from: ${gitUrl}`);
  outputInfo("West Git Setup", "Workspace type selected: West Workspace from Git");

  // Set up the workspace using current directory
  await setSetupState(context, wsConfig, globalConfig, currentDir);

  if (!wsConfig.activeSetupState) {
    notifyError("West Git Setup", vscode.l10n.t("Failed to setup workspace state."));
    return false;
  }

  // Initialize west with the provided git URL and additional arguments
  const westSelection: WestLocation = {
    path: undefined,
    failed: false,
    gitRepo: gitUrl,
    additionalArgs: additionalArgs || "",
  };

  // Start progress tracking for the west git flow
  const progress = new SetupProgressTracker("Workspace Setup from West Git", [
    { id: 'python-env', label: vscode.l10n.t("Setting up Python environment") },
    { id: 'west-init', label: vscode.l10n.t("Initializing West workspace") },
    { id: 'west-update', label: vscode.l10n.t("Running West update") },
    { id: 'python-req', label: vscode.l10n.t("Installing Python requirements") },
  ]);

  // Run post-setup process
  return await postWorkspaceSetup(
    context,
    wsConfig,
    globalConfig,
    currentDir,
    westSelection,
    progress
  );
}

export async function workspaceSetupStandard(context: vscode.ExtensionContext, wsConfig: WorkspaceConfig, globalConfig: GlobalConfig, installDir?: string) {
  // Clear all context flags at start
  await clearWorkspaceSetupContextFlags(context, wsConfig, globalConfig);

  const currentDir = installDir || wsConfig.rootPath;
  if (!currentDir) {
    notifyError("Standard Setup",
      vscode.l10n.t("No workspace folder open. Please open a folder first.")
    );
    return false;
  }

  showOutput();
  outputInfo("Standard Setup", `Creating standard workspace in: ${currentDir}`);

  // Set up the workspace using current directory
  await setSetupState(context, wsConfig, globalConfig, currentDir);

  if (!wsConfig.activeSetupState) {
    notifyError("Standard Setup", vscode.l10n.t("Failed to setup workspace state."));
    return false;
  }

  return await workspaceSetupFromCurrentDirectory(context, wsConfig, globalConfig, false, currentDir);
}

/**
 * Handle external installation configuration and setup
 */
async function handleExternalInstallation(
  context: vscode.ExtensionContext,
  wsConfig: WorkspaceConfig,
  globalConfig: GlobalConfig,
  westConfigResult: WestConfigResult
): Promise<boolean> {
  const externalPath = westConfigResult.externalInstallPath!;
  const needsSetup = westConfigResult.externalInstallNeedsSetup;
  outputInfo("External Installation", `Using external installation: ${externalPath} (needsSetup=${needsSetup})`);

  await setSetupState(context, wsConfig, globalConfig, externalPath);


  if (needsSetup) {
    const extWestSelection = await westSelector(context, wsConfig);
    if (!extWestSelection || extWestSelection.userAbandoned) {
      return false;
    }
    if (extWestSelection.failed) {
      notifyError("External Installation", vscode.l10n.t("External installation configuration cancelled or failed."));
      return false;
    }
    return !!(await postWorkspaceSetup(context, wsConfig, globalConfig, externalPath, extWestSelection));
  } else {
    void vscode.window.showInformationMessage(vscode.l10n.t("Workspace linked to external Zephyr installation at: {0}", externalPath));
    void vscode.commands.executeCommand('zephyr-ide.update-web-view');
  }

  return true;
}

/**
 * Arguments accepted by the `zephyr-ide.workspace-setup-from-current-directory`
 * and `zephyr-ide.workspace-setup-from-external-directory` commands, so that
 * scripts, tasks, other extensions and CI can run a setup without prompts:
 *
 *     vscode.commands.executeCommand(
 *       "zephyr-ide.workspace-setup-from-current-directory",
 *       { option: "detect" });
 */
export interface WorkspaceSetupCommandOptions {
  /**
   * The west configuration to use instead of asking:
   * - "detect": use the west workspace found in the directory or a parent
   *   directory as it is; nothing is installed or updated.
   * - "use-west-folder" / "use-parent-west-folder" / "use-west-yml": as in the
   *   quick-pick, followed by the normal environment setup.
   * - "mark-as-setup": register the directory without checking it.
   */
  option?: PreselectableWestConfigOption | "detect";
  /** Workspace directory, absolute or relative to the open folder. */
  path?: string;
  /** With "use-west-yml": the west.yml file, or the folder holding it. */
  westYml?: string;
}

const WORKSPACE_SETUP_COMMAND_OPTIONS = new Set<string>([
  "detect", "use-west-folder", "use-parent-west-folder", "use-west-yml", "mark-as-setup",
]);

/**
 * Validate command arguments. Returns `{}` (no `options`) when the command was
 * run without arguments, `{ options }` when valid, `{ error }` otherwise.
 */
export function parseWorkspaceSetupCommandOptions(raw: unknown):
  { options?: WorkspaceSetupCommandOptions; error?: string } {
  if (raw === undefined || raw === null) { return {}; }
  if (typeof raw !== "object" || Array.isArray(raw) || raw instanceof vscode.Uri) {
    return { error: vscode.l10n.t("Workspace setup command arguments must be an object such as {0}.", '{ "option": "detect" }') };
  }
  const input = raw as Record<string, unknown>;
  const options: WorkspaceSetupCommandOptions = {};
  if (input.option !== undefined) {
    if (typeof input.option !== "string" || !WORKSPACE_SETUP_COMMAND_OPTIONS.has(input.option)) {
      return { error: vscode.l10n.t("Unknown workspace setup option \"{0}\". Use one of: {1}.", String(input.option), [...WORKSPACE_SETUP_COMMAND_OPTIONS].join(", ")) };
    }
    options.option = input.option as WorkspaceSetupCommandOptions["option"];
  }
  for (const key of ["path", "westYml"] as const) {
    if (input[key] !== undefined) {
      if (typeof input[key] !== "string" || !(input[key] as string).trim()) {
        return { error: vscode.l10n.t("Workspace setup argument \"{0}\" must be a non-empty string.", key) };
      }
      options[key] = (input[key] as string).trim();
    }
  }
  return { options };
}

function resolveCommandPath(rootPath: string, target: string): string {
  return path.normalize(path.isAbsolute(target) ? target : path.join(rootPath || process.cwd(), target));
}

export async function workspaceSetupFromCurrentDirectory(context: vscode.ExtensionContext, wsConfig: WorkspaceConfig, globalConfig: GlobalConfig, giveExternalInstallOption: boolean, installDir?: string, progressTracker?: SetupProgressTracker, commandOptions?: WorkspaceSetupCommandOptions) {
  // Clear all context flags at start
  await clearWorkspaceSetupContextFlags(context, wsConfig, globalConfig);

  if (commandOptions?.path) {
    installDir = resolveCommandPath(wsConfig.rootPath, commandOptions.path);
  }
  if (!installDir) {
    // Prefer the currently active workspace path over rootPath so that
    // re-initializing after a reset targets the same workspace directory.
    installDir = wsConfig.activeSetupState?.setupPath || wsConfig.rootPath;
  }
  if (!installDir) {
    notifyError("Directory Setup",
      vscode.l10n.t("No workspace folder open. Please open a folder first.")
    );
    return false;
  }

  showOutput();
  outputInfo("Directory Setup",
    `Setting up current directory as Zephyr IDE workspace: ${installDir}`
  );

  // TODO: Decouple from internal command handler behavior. Called directly
  // instead of via "zephyr-ide.load-projects-from-file" to avoid triggering
  // update-web-view, which would rerender the overview page and wipe out the
  // initializing state.
  await loadProjectsFromFile(wsConfig);

  outputInfo("Directory Setup", "Workspace type selected: Current Directory");

  if (commandOptions?.option === "detect") {
    const info = await detectExistingWorkspace(installDir);
    if (!info.topDir) {
      notifyError("Directory Setup",
        vscode.l10n.t("No west workspace (.west/config) was found in {0} or its parent folders.", installDir)
      );
      return false;
    }
    return await adoptExistingWorkspace(context, wsConfig, globalConfig, info, "Directory Setup");
  }

  // Interactive setup: when a complete workspace already exists here (or in
  // a parent folder), offer to use it as it is before asking anything else.
  if (!commandOptions?.option) {
    const offer = await offerDetectedWorkspace(context, wsConfig, globalConfig, installDir);
    if (offer === "adopted") { return true; }
    if (offer === "cancel") { return false; }
  }

  // Use westConfig to handle configuration selection
  const configOptions: WestConfigOptions = {
    showUseWestFolder: true,
    showUseWestYml: true,
    showCreateNewWestYml: true,
    showUseExternalInstallation: giveExternalInstallOption,
    preselectedOption: commandOptions?.option,
    westYmlPath: commandOptions?.westYml,
  };

  const westConfigResult = await westConfig(context, wsConfig, globalConfig, configOptions, installDir);

  if (westConfigResult.cancelled) {
    return false;
  }

  // The west topdir is a parent of the directory: set up that workspace.
  if (westConfigResult.option === 'use-parent-west-folder' && westConfigResult.parentTopDir) {
    installDir = westConfigResult.parentTopDir;
    outputInfo("Directory Setup", `Using west workspace in parent directory: ${installDir}`);
  }

  // Handle mark-as-setup: create a setup state for the install directory and return
  if (westConfigResult.option === 'mark-as-setup') {
    await setSetupState(context, wsConfig, globalConfig, installDir);
    // User explicitly declared the workspace as already set up — record the
    // initialized marker so future panel opens skip the Initial Setup page.
    if (wsConfig.activeSetupState) {
      wsConfig.activeSetupState.initialized = true;
      await setExternalSetupState(context, globalConfig, wsConfig.activeSetupState.setupPath, wsConfig.activeSetupState);
    }
    return true;
  }

  // Handle external installation case
  if (westConfigResult.useExternalInstallation) {
    return await handleExternalInstallation(context, wsConfig, globalConfig, westConfigResult);
  }

  // Handle local workspace setup
  await setSetupState(context, wsConfig, globalConfig, installDir);

  // If the user adopted an existing `.west/` folder, the workspace is already
  // structurally initialized regardless of whether west-update later succeeds.
  // Mark it now so transient readiness failures (e.g. network issues during
  // `west update`) don't bounce the user back to the Initial Setup page.
  if ((westConfigResult.option === 'use-west-folder' || westConfigResult.option === 'use-parent-west-folder') && wsConfig.activeSetupState) {
    wsConfig.activeSetupState.initialized = true;
    await setExternalSetupState(context, globalConfig, wsConfig.activeSetupState.setupPath, wsConfig.activeSetupState);
  }

  return await postWorkspaceSetup(context, wsConfig, globalConfig, installDir, westConfigResult.westSelection, progressTracker);
}

async function getExistingInstallationPicks(wsConfig: WorkspaceConfig, globalConfig: GlobalConfig) {
  if (!globalConfig.setupStateDictionary) {
    return;
  }

  // Create list of existing installations
  const installOptions: vscode.QuickPickItem[] = [];

  for (const installPath in globalConfig.setupStateDictionary) {
    if (fs.pathExistsSync(installPath)) {
      const setupState = globalConfig.setupStateDictionary[installPath];
      let description = "";

      // Add helpful descriptions
      const versionStr = setupState.zephyrVersion
        ? formatZephyrVersion(setupState.zephyrVersion)
        : "installation";
      if (wsConfig.rootPath && isWorkspaceLocal(wsConfig.rootPath, installPath)) {
        description = `Current Zephyr ${versionStr}`;
      } else if (setupState.zephyrVersion) {
        description = `Zephyr ` + versionStr;
      } else {
        description = "West installation";
      }

      installOptions.push({
        label: path.basename(installPath),
        description: description,
        detail: installPath,
      });
    }
  }

  if (installOptions.length === 0) {
    return;
  }

  // Sort so the workspace matching the currently open folder appears first
  const rootPath = wsConfig.rootPath;
  if (rootPath) {
    installOptions.sort((a, b) =>
      compareWorkspacePathsByLocality(rootPath, a.detail as string, b.detail as string)
    );
  }

  return installOptions;
}


export async function manageWorkspaces(context: vscode.ExtensionContext, wsConfig: WorkspaceConfig, globalConfig: GlobalConfig) {
  // Use existing function to get installation options
  const installOptions = await getExistingInstallationPicks(wsConfig, globalConfig);

  if (!installOptions || installOptions.length === 0) {
    void vscode.window.showInformationMessage(vscode.l10n.t("No existing Zephyr installations found."));
    return;
  }

  // Also add invalid/missing installations for cleanup
  const invalidInstallations: vscode.QuickPickItem[] = [];
  if (globalConfig.setupStateDictionary) {
    for (const installPath in globalConfig.setupStateDictionary) {
      if (!fs.pathExistsSync(installPath)) {
        invalidInstallations.push({
          label: `$(error) ${path.basename(installPath)}`,
          description: vscode.l10n.t("Installation path no longer exists"),
          detail: installPath,
        });
      }
    }
  }

  const allOptions = [...installOptions, ...invalidInstallations];

  // Two-step wizard: pick installation, then action. Using MultiStepInput so
  // that Back on the action step returns to installation selection.
  const title = vscode.l10n.t("Manage Workspace Installations");
  type Action = "reconfigure" | "west-update" | "remove";
  const wizardState: { installPath?: string; installName?: string; action?: Action } = {};

  async function pickInstallation(input: MultiStepInput) {
    const selected = await input.showQuickPick({
      title,
      step: 1,
      totalSteps: 2,
      placeholder: vscode.l10n.t("Select an installation"),
      items: allOptions,
    });
    wizardState.installPath = selected.detail;
    wizardState.installName = path.basename(selected.detail ?? "");
    return (input: MultiStepInput) => pickAction(input);
  }

  async function pickAction(input: MultiStepInput) {
    if (!wizardState.installPath) {
      return;
    }
    const isValidPath = fs.pathExistsSync(wizardState.installPath);
    const actionOptions: (vscode.QuickPickItem & { action: Action })[] = [];
    if (isValidPath) {
      actionOptions.push({
        label: vscode.l10n.t("$(gear) Reconfigure"),
        description: vscode.l10n.t("Reconfigure this installation"),
        action: "reconfigure",
      }, {
        label: vscode.l10n.t("$(sync) West Update"),
        description: vscode.l10n.t("Run west update and reinstall requirements"),
        action: "west-update",
      });
    }
    actionOptions.push({
      label: vscode.l10n.t("$(trash) Remove from Registry"),
      description: vscode.l10n.t("Files on disk are not deleted"),
      action: "remove",
    });

    const selected = await input.showQuickPick({
      title,
      step: 2,
      totalSteps: 2,
      placeholder: vscode.l10n.t("Select an action for \"{0}\"", String(wizardState.installName)),
      items: actionOptions,
    });
    wizardState.action = selected.action;
  }

  // MultiStepInput.run consumes cancel internally; we rely on wizardState
  // being populated by a successful final-step accept.
  await MultiStepInput.run(input => pickInstallation(input));

  if (!wizardState.installPath || !wizardState.action) {
    return;
  }

  const installPath = wizardState.installPath;

  if (wizardState.action === "reconfigure") {
    await handleReconfigureInstallation(context, wsConfig, globalConfig, installPath);
  } else if (wizardState.action === "west-update") {
    await postWorkspaceSetup(context, wsConfig, globalConfig, installPath, undefined);
  } else if (wizardState.action === "remove") {
    await removeWorkspaceFromRegistry(context, wsConfig, globalConfig, installPath);
  }
}

export async function handleReconfigureInstallation(context: vscode.ExtensionContext, wsConfig: WorkspaceConfig, globalConfig: GlobalConfig, installPath: string) {
  // Set the setup state to the selected installation
  await setSetupState(context, wsConfig, globalConfig, installPath);

  if (!wsConfig.activeSetupState) {
    notifyError("Manage Installations", vscode.l10n.t("Failed to load installation state for reconfiguration."));
    return;
  }

  // Run west selector to reconfigure
  showOutput();
  outputInfo("Manage Installations", `Reconfiguring installation: ${installPath}`);

  const westSelection = await westSelector(context, wsConfig);

  if (!westSelection || westSelection.userAbandoned) {
    return;
  }
  if (westSelection.failed) {
    notifyError("Manage Installations", vscode.l10n.t("Reconfiguration cancelled or failed."));
    return;
  }

  // Run post-setup process to apply the reconfiguration
  const result = await postWorkspaceSetup(context, wsConfig, globalConfig, installPath, westSelection);
  if (result) {
    void vscode.window.showInformationMessage(vscode.l10n.t("Installation \"{0}\" has been reconfigured successfully.", path.basename(installPath)));
  } else {
    notifyError("Manage Installations", vscode.l10n.t("Failed to reconfigure installation \"{0}\".", path.basename(installPath)));
  }
}

/**
 * Asks, then takes a workspace out of the registry. Its files stay on disk.
 * The open folder also leaves the workspace when it is the active one.
 */
export async function removeWorkspaceFromRegistry(context: vscode.ExtensionContext, wsConfig: WorkspaceConfig, globalConfig: GlobalConfig, installPath: string): Promise<void> {
  if (!await confirmRemoveFromRegistry(installPath)) { return; }

  const canonicalPath = canonicalizePath(installPath);
  for (const registeredPath in globalConfig.setupStateDictionary) {
    if (canonicalizePath(registeredPath) === canonicalPath) { delete globalConfig.setupStateDictionary[registeredPath]; }
  }
  await setGlobalState(context, globalConfig);

  const activePath = wsConfig.activeSetupState?.setupPath;
  if (activePath && canonicalizePath(activePath) === canonicalPath) {
    await clearSetupState(context, wsConfig);
  }

  outputInfo("Manage Installations", `Removed installation from registry: ${installPath}`);
  void vscode.window.showInformationMessage(vscode.l10n.t("Installation \"{0}\" has been removed from the registry.", path.basename(installPath)));
  void vscode.commands.executeCommand("zephyr-ide.update-web-view");
}

/** Asks, then unbinds the open folder from its workspace. The workspace itself is kept. */
export async function deactivateWorkspace(context: vscode.ExtensionContext, wsConfig: WorkspaceConfig): Promise<void> {
  if (!await confirmDeactivateWorkspace()) { return; }
  await clearSetupState(context, wsConfig);
  void vscode.window.showInformationMessage(vscode.l10n.t("Active workspace deactivated"));
  void vscode.commands.executeCommand("zephyr-ide.update-web-view");
}

export async function showWorkspaceSetupPicker(context: vscode.ExtensionContext, wsConfig: WorkspaceConfig, globalConfig: GlobalConfig) {
  const setupOptions = [
    {
      label: vscode.l10n.t("$(repo-clone) Zephyr IDE Workspace from Git"),
      description:
        vscode.l10n.t("Clone and import a Zephyr IDE workspace from a Git repository"),
      id: "zephyr-ide-git",
    },
    {
      label: vscode.l10n.t("$(git-branch) West Workspace from Git"),
      description: vscode.l10n.t("Clone a standard west manifest workspace from Git"),
      id: "west-git",
    },
    {
      label: vscode.l10n.t("$(folder-opened) Open Current Directory"),
      description: vscode.l10n.t("Initialize current directory as Zephyr IDE workspace"),
      id: "current-directory",
    },
    {
      label: vscode.l10n.t("$(package) Standard Workspace"),
      description: vscode.l10n.t("Create workspace with local Zephyr installation"),
      id: "standard",
    },
  ];

  const selectedOption = await showQuickPick({
    title: vscode.l10n.t("Set Up Workspace"),
    placeholder: vscode.l10n.t("Select how to set up the workspace"),
    items: setupOptions,
  });

  if (!selectedOption) {
    return;
  }

  try {
    switch (selectedOption.id) {
      case "zephyr-ide-git":
        await workspaceSetupFromGit(context, wsConfig, globalConfig);
        break;
      case "west-git":
        await workspaceSetupFromWestGit(context, wsConfig, globalConfig);
        break;
      case "current-directory":
        await workspaceSetupFromCurrentDirectory(
          context,
          wsConfig,
          globalConfig, true
        );
        break;
      case "standard":
        await workspaceSetupStandard(context, wsConfig, globalConfig);
        break;
      default:
        notifyError("Workspace Setup",
          vscode.l10n.t("Unknown workspace setup option selected")
        );
    }
  } catch (error) {
    notifyError("Workspace Setup", vscode.l10n.t("Workspace setup failed: {0}", String(error)));
  }
}

/**
 * Set up a Zephyr workspace in a user-selected external directory.
 * Opens a folder picker, then runs westConfig() on the selected directory
 * (showing .west, west.yml, create new west.yml, and mark-as-setup options).
 */
export async function workspaceSetupFromExternalDirectory(context: vscode.ExtensionContext, wsConfig: WorkspaceConfig, globalConfig: GlobalConfig, commandOptions?: WorkspaceSetupCommandOptions) {
  showOutput();

  let chosenPath: string;
  if (commandOptions?.path) {
    chosenPath = resolveCommandPath(wsConfig.rootPath, commandOptions.path);
    if (!fs.pathExistsSync(chosenPath)) {
      notifyError("External Directory Setup", vscode.l10n.t("Directory does not exist: {0}", chosenPath));
      return false;
    }
  } else {
    const folderUris = await vscode.window.showOpenDialog({
      title: vscode.l10n.t("Select Folder for Zephyr Installation"),
      openLabel: vscode.l10n.t("Select Folder"),
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
      defaultUri: vscode.Uri.file(getToolsDir()),
    });
    if (!folderUris || folderUris.length === 0) {
      return false;
    }
    chosenPath = folderUris[0].fsPath;
  }
  outputInfo("External Directory Setup", `Selected directory: ${chosenPath}`);

  if (commandOptions?.option === "detect") {
    const info = await detectExistingWorkspace(chosenPath, chosenPath);
    if (!info.topDir) {
      notifyError("External Directory Setup",
        vscode.l10n.t("No west workspace (.west/config) was found in {0}.", chosenPath)
      );
      return false;
    }
    return await adoptExistingWorkspace(context, wsConfig, globalConfig, info, "External Directory Setup");
  }
  if (commandOptions?.option === "mark-as-setup") {
    return await markDirectoryAsSetup(context, wsConfig, globalConfig, chosenPath, "External Directory Setup");
  }
  if (!commandOptions?.option) {
    const offer = await offerDetectedWorkspace(context, wsConfig, globalConfig, chosenPath);
    if (offer === "adopted") { return true; }
    if (offer === "cancel") { return false; }
  }

  // Register and activate the chosen path
  await setSetupState(context, wsConfig, globalConfig, chosenPath);

  // Run westConfig on the selected directory (no external installation sub-option)
  const configOptions: WestConfigOptions = {
    showUseWestFolder: true,
    showUseWestYml: true,
    showCreateNewWestYml: true,
    showUseExternalInstallation: false,
    preselectedOption: commandOptions?.option,
    westYmlPath: commandOptions?.westYml,
  };

  const westConfigResult = await westConfig(context, wsConfig, globalConfig, configOptions, chosenPath);

  if (westConfigResult.cancelled) {
    return false;
  }

  if (westConfigResult.option === 'mark-as-setup') {
    return true;
  }

  if (westConfigResult.option === 'use-parent-west-folder' && westConfigResult.parentTopDir) {
    chosenPath = westConfigResult.parentTopDir;
    outputInfo("External Directory Setup", `Using west workspace in parent directory: ${chosenPath}`);
    await setSetupState(context, wsConfig, globalConfig, chosenPath);
  }

  return await postWorkspaceSetup(context, wsConfig, globalConfig, chosenPath, westConfigResult.westSelection);
}

/**
 * Show a simplified workspace creation menu for adding/selecting external workspaces.
 * Behavior:
 * - If current workspace is already registered: immediately open folder selector
 * - If current workspace is not registered: ask to use current folder or select other folder
 */
export async function showCreateWorkspaceMenu(context: vscode.ExtensionContext, wsConfig: WorkspaceConfig, globalConfig: GlobalConfig) {
  const currentFolder = wsConfig.rootPath;
  const isCurrentFolderRegistered = currentFolder &&
    globalConfig.setupStateDictionary &&
    globalConfig.setupStateDictionary[currentFolder];

  showOutput();
  let chosenPath: string;
  let needsSetup = false;

  try {
    // Case 1: Current workspace is already registered - directly open folder selector
    if (isCurrentFolderRegistered) {
      const folderUris = await vscode.window.showOpenDialog({
        title: vscode.l10n.t("Select Folder for New Zephyr Installation"),
        openLabel: vscode.l10n.t("Select Folder"),
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: false
      });
      if (!folderUris || folderUris.length === 0) {
        return;
      }
      chosenPath = folderUris[0].fsPath;
      needsSetup = true;
    }
    // Case 2: Current workspace is not registered - ask user
    else if (currentFolder) {
      const useCurrent: vscode.QuickPickItem = {
        label: vscode.l10n.t("$(folder) Use Current Folder"),
        description: vscode.l10n.t("Use the current workspace folder as a Zephyr installation"),
      };
      const useOther: vscode.QuickPickItem = {
        label: vscode.l10n.t("$(folder-opened) Select Other Folder…"),
        description: vscode.l10n.t("Choose a different folder for Zephyr installation"),
      };

      const selected = await showQuickPick({
        title: vscode.l10n.t("New Workspace"),
        placeholder: vscode.l10n.t("Select the folder for the workspace"),
        items: [useCurrent, useOther],
      });

      if (!selected) {
        return;
      }

      if (selected === useCurrent) {
        chosenPath = currentFolder;
        needsSetup = true;
      } else {
        // Select other folder
        const folderUris = await vscode.window.showOpenDialog({
          title: vscode.l10n.t("Select Folder for New Zephyr Installation"),
          openLabel: vscode.l10n.t("Select Folder"),
          canSelectFiles: false,
          canSelectFolders: true,
          canSelectMany: false
        });
        if (!folderUris || folderUris.length === 0) {
          return;
        }
        chosenPath = folderUris[0].fsPath;
        needsSetup = true;
      }
    }
    // Case 3: No workspace folder open - just open folder selector
    else {
      const folderUris = await vscode.window.showOpenDialog({
        title: vscode.l10n.t("Select Folder for New Zephyr Installation"),
        openLabel: vscode.l10n.t("Select Folder"),
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: false
      });
      if (!folderUris || folderUris.length === 0) {
        return;
      }
      chosenPath = folderUris[0].fsPath;
      needsSetup = true;
    }

    outputInfo("Create Workspace", `Selected: ${chosenPath} (needsSetup=${needsSetup})`);

    // Set this as the active workspace
    await setSetupState(context, wsConfig, globalConfig, chosenPath);

    if (needsSetup) {
      // Need to configure this installation
      outputInfo("Create Workspace", `Configuring new installation...`);
      const westSelection = await westSelector(context, wsConfig);
      if (!westSelection || westSelection.userAbandoned) {
        return;
      }
      if (westSelection.failed) {
        notifyError("Create Workspace", vscode.l10n.t("Workspace configuration cancelled or failed."));
        return;
      }
      await postWorkspaceSetup(context, wsConfig, globalConfig, chosenPath, westSelection);
    } else {
      // Installation already configured, just activate it
      void vscode.window.showInformationMessage(vscode.l10n.t("Workspace activated: {0}", path.basename(chosenPath)));
      void vscode.commands.executeCommand('zephyr-ide.update-web-view');
    }
  } catch (error) {
    notifyError("Create Workspace", vscode.l10n.t("Failed to create/select workspace: {0}", String(error)));
  }
}

/** A QuickPickItem extended with an `id` field for internal option tracking. */
interface SetupOptionItem extends vscode.QuickPickItem {
  id: NonNullable<WestConfigResult['option']>;
}

export interface WestConfigOptions {
  showUseWestFolder: boolean;
  showUseWestYml: boolean;
  showCreateNewWestYml: boolean;
  showUseExternalInstallation: boolean;
  /**
   * Skip the quick-pick and apply this choice directly (non-interactive use).
   * The choice must be available for the directory, otherwise westConfig
   * reports an error and cancels.
   */
  preselectedOption?: PreselectableWestConfigOption;
  /** With `preselectedOption: 'use-west-yml'`: the folder holding the west.yml to use. */
  westYmlPath?: string;
}

/** West configuration choices that can be made without a prompt. */
export type PreselectableWestConfigOption = 'use-west-folder' | 'use-parent-west-folder' | 'use-west-yml' | 'mark-as-setup';

export interface WestConfigResult {
  cancelled: boolean;
  option: 'use-west-folder' | 'use-parent-west-folder' | 'use-west-yml' | 'create-new-west-yml' | 'use-external-installation' | 'mark-as-setup' | null;
  /** With 'use-parent-west-folder': the west topdir found above the analysed directory. */
  parentTopDir?: string;
  selectedWestPath?: string;
  westSelection?: WestLocation;
  externalInstallPath?: string;
  useExternalInstallation?: boolean;
  externalInstallNeedsSetup?: boolean;
}

/**
 * West Configuration selector that analyzes the current directory for .west folder and west.yml files,
 * then prompts the user with configurable options.
 * 
 * @param context VS Code extension context
 * @param wsConfig Current workspace configuration
 * @param globalConfig Global configuration
 * @param options Configuration options to control which choices are presented to the user
 * @returns Promise resolving to WestConfigResult with user's selection
 */
export async function westConfig(
  context: vscode.ExtensionContext,
  wsConfig: WorkspaceConfig,
  globalConfig: GlobalConfig,
  options?: WestConfigOptions,
  baseDirOverride?: string
): Promise<WestConfigResult> {
  // Default options if not provided
  const configOptions: WestConfigOptions = options || {
    showUseWestFolder: true,
    showUseWestYml: true,
    showCreateNewWestYml: true,
    showUseExternalInstallation: true
  };

  // Prefer explicit override → active workspace dir → open VS Code folder.
  const baseDir = baseDirOverride || wsConfig.activeSetupState?.setupPath || wsConfig.rootPath;
  if (!baseDir) {
    notifyError("West Configuration",
      vscode.l10n.t("No workspace folder open. Please open a folder first.")
    );
    return { cancelled: true, option: null };
  }

  showOutput();
  outputInfo("West Configuration", `Analyzing directory: ${baseDir}`);

  // Discover west configuration in the current directory
  const westDiscovery = await discoverWestConfiguration(baseDir);

  // Build list of available options based on discovery and configuration
  const setupOptions: SetupOptionItem[] = [];

  // Option 1: Use .west folder (if it exists and option is enabled)
  if (westDiscovery.hasWestFolder && configOptions.showUseWestFolder) {
    setupOptions.push({
      label: vscode.l10n.t("$(folder) Use .west folder (Recommended)"),
      description: vscode.l10n.t("Found existing .west folder in current directory"),
      id: "use-west-folder",
    });
  }

  // Option 1b: the directory sits inside a west workspace whose .west folder
  // is in a parent directory (e.g. a devcontainer that opens the manifest
  // repo, with the west topdir one level up).
  const parentTopDir = westDiscovery.hasWestFolder ? undefined : (findWestTopDir(baseDir) ?? undefined);
  if (parentTopDir && configOptions.showUseWestFolder) {
    setupOptions.push({
      label: vscode.l10n.t("$(folder) Use west workspace in parent folder (Recommended)"),
      description: vscode.l10n.t("Found .west folder in {0}", parentTopDir),
      id: "use-parent-west-folder",
    });
  }

  // Option 2: Use west.yml file (if files found and option is enabled)
  if (westDiscovery.westYmlFiles.length > 0 && configOptions.showUseWestYml) {
    const fileCount = westDiscovery.westYmlFiles.length;
    const subDirStr = fileCount === 1
      ? path.relative(baseDir, westDiscovery.westYmlFiles[0])
      : "subdirectories";

    setupOptions.push({
      label: vscode.l10n.t("$(file-code) Use west.yml file"),
      description: vscode.l10n.t("Found {0} west.yml file(s) in {1}", fileCount, subDirStr),
      id: "use-west-yml",
    });
  }

  // Option 3: Create new west.yml from template (if option is enabled)
  if (configOptions.showCreateNewWestYml) {
    setupOptions.push({
      label: vscode.l10n.t("$(new-file) Create new west.yml…"),
      description: vscode.l10n.t("Create west.yml from template using west selector"),
      id: "create-new-west-yml",
    });
  }

  // Option 4: Use external Zephyr installation (if available and option is enabled)
  if (configOptions.showUseExternalInstallation) { // always allow; submenu will handle availability
    setupOptions.push({
      label: vscode.l10n.t("$(link) Use external Zephyr installation…"),
      description: vscode.l10n.t("Use an existing Zephyr installation from another workspace"),
      id: "use-external-installation",
    });
  }

  // Option 5: Mark workspace as already set up
  setupOptions.push({
    label: vscode.l10n.t("$(check) Mark workspace as already set up"),
    description: vscode.l10n.t("Skip setup steps and mark the workspace as initialized"),
    id: "mark-as-setup",
  });

  // If no options are available, show error
  if (setupOptions.length === 0) {
    notifyError("West Configuration",
      vscode.l10n.t("No west configuration options available. Consider creating a new west.yml file or opening a different directory.")
    );
    return { cancelled: true, option: null };
  }

  let optionId: SetupOptionItem['id'];
  if (configOptions.preselectedOption) {
    optionId = configOptions.preselectedOption;
    const explicitWestYml = optionId === 'use-west-yml' && !!configOptions.westYmlPath;
    if (!explicitWestYml && !setupOptions.some(o => o.id === optionId)) {
      notifyError("West Configuration",
        vscode.l10n.t("The west configuration option \"{0}\" is not available for {1}.", optionId, baseDir)
      );
      return { cancelled: true, option: null };
    }
    outputInfo("West Configuration", `Preselected option: ${optionId}`);
  } else {
    // Show options to user
    const selectedOption = await showQuickPick({
      title: vscode.l10n.t("West Config"),
      placeholder: vscode.l10n.t("Select how to configure west for this workspace"),
      items: setupOptions,
    });

    if (!selectedOption) {
      return { cancelled: true, option: null };
    }

    optionId = selectedOption.id;
    outputInfo("West Configuration", `User selected: ${optionId}`);
  }

  // Handle the selected option
  const result: WestConfigResult = { cancelled: false, option: optionId };

  switch (optionId) {
    case 'use-west-folder':
      // .west folder already exists, nothing more to do
      result.option = 'use-west-folder';
      result.westSelection = undefined; // No west selection needed for existing .west folder
      outputInfo("West Configuration", `Using existing .west folder`);
      break;

    case 'use-parent-west-folder':
      result.option = 'use-parent-west-folder';
      result.parentTopDir = parentTopDir;
      result.westSelection = undefined;
      outputInfo("West Configuration", `Using existing .west folder in parent directory: ${parentTopDir}`);
      break;

    case 'use-west-yml':
      // Select from available west.yml files
      const selectedWestPath = configOptions.westYmlPath
        ? resolveWestYmlFolder(baseDir, configOptions.westYmlPath)
        : await selectWestConfiguration(baseDir, westDiscovery.westYmlFiles);
      if (!selectedWestPath) {
        return { cancelled: true, option: null };
      }
      result.selectedWestPath = selectedWestPath;
      result.option = 'use-west-yml';
      result.westSelection = {
        path: selectedWestPath,
        failed: false,
        gitRepo: "",
        additionalArgs: "",
      };
      outputInfo("West Configuration", `Selected west.yml from: ${selectedWestPath}`);
      break;

    case 'create-new-west-yml':
      // Run west selector to create new west.yml
      outputInfo("West Configuration", `Running west selector to create new west.yml...`);
      // Ensure setup state is initialized so westSelector has a valid destination path
      if (!wsConfig.activeSetupState || !wsConfig.activeSetupState.setupPath) {
        await setSetupState(context, wsConfig, globalConfig, baseDir);
      }
      const westSelection = await westSelector(context, wsConfig);
      if (!westSelection || westSelection.userAbandoned || westSelection.failed) {
        return { cancelled: true, option: null };
      }
      result.westSelection = westSelection;
      result.option = 'create-new-west-yml';
      outputInfo("West Configuration", `West selector completed successfully`);
      break;

    case 'use-external-installation':
      // Build external installation submenu: New, Existing
      const newInstall: vscode.QuickPickItem = {
        label: vscode.l10n.t("$(folder-opened) New Installation…"),
        description: vscode.l10n.t("Create a new Zephyr installation in a chosen folder"),
      };
      const externalOptions: vscode.QuickPickItem[] = [newInstall];

      const existingInstalls = await getExistingInstallationPicks(wsConfig, globalConfig);
      if (existingInstalls && existingInstalls.length > 0) {
        externalOptions.push(
          { label: vscode.l10n.t("Existing Installations"), kind: vscode.QuickPickItemKind.Separator },
          ...existingInstalls,
        );
      }

      const pickedExternal = await showQuickPick({
        title: vscode.l10n.t("Use External Zephyr Installation"),
        placeholder: vscode.l10n.t("Select or create an external Zephyr installation"),
        items: externalOptions,
      });

      if (!pickedExternal) {
        return { cancelled: true, option: null };
      }

      let chosenPath: string;
      let needsSetup = false;
      if (pickedExternal === newInstall) {
        const folderUris = await vscode.window.showOpenDialog({
          title: vscode.l10n.t("Select Folder for New Zephyr Installation"),
          openLabel: vscode.l10n.t("Select Folder"),
          canSelectFiles: false,
          canSelectFolders: true,
          canSelectMany: false,
          defaultUri: vscode.Uri.file(getToolsDir()),
        });
        if (!folderUris || folderUris.length === 0) {
          return { cancelled: true, option: null };
        }
        chosenPath = folderUris[0].fsPath;
        needsSetup = true;
      } else {
        chosenPath = pickedExternal.detail!;
        needsSetup = !(globalConfig.setupStateDictionary && globalConfig.setupStateDictionary[chosenPath]);
      }

      result.externalInstallPath = chosenPath;
      result.option = 'use-external-installation';
      result.useExternalInstallation = true;
      result.externalInstallNeedsSetup = needsSetup;
      outputInfo("West Configuration", `Selected external installation: ${chosenPath} (needsSetup=${needsSetup})`);
      break;

    case 'mark-as-setup':
      result.option = 'mark-as-setup';
      outputInfo("West Configuration", "Marking workspace as already set up");
      break;

    default:
      notifyError("West Configuration", vscode.l10n.t("Unknown west configuration option selected"));
      return { cancelled: true, option: null };
  }

  outputInfo("West Configuration", `Configuration completed successfully`);
  return result;
}

/**
 * Select an existing west workspace installation and link it to the current workspace
 */
export async function selectExistingWestWorkspace(
  context: vscode.ExtensionContext,
  wsConfig: WorkspaceConfig,
  globalConfig: GlobalConfig
): Promise<boolean> {
  // Get existing installations
  const installOptions = await getExistingInstallationPicks(wsConfig, globalConfig);

  if (!installOptions || installOptions.length === 0) {
    void vscode.window.showInformationMessage(vscode.l10n.t("No existing Zephyr installations found."));
    return false;
  }

  // Show quickpick to user
  const selectedInstall = await showQuickPick({
    title: vscode.l10n.t("Select Existing West Workspace"),
    placeholder: vscode.l10n.t("Select an existing Zephyr installation to use for this workspace"),
    items: installOptions,
  });

  if (!selectedInstall || !selectedInstall.detail) {
    return false; // User cancelled
  }

  const installPath = selectedInstall.detail;

  // Load the setup state from the selected installation
  const setupState = await loadExternalSetupState(context, globalConfig, installPath);
  if (!setupState) {
    notifyError("Workspace Link", vscode.l10n.t("Failed to load setup state from: {0}", installPath));
    return false;
  }

  // Use setSetupState to properly initialize environment variables, DTS, gitignore, etc.
  await setSetupState(context, wsConfig, globalConfig, installPath);

  if (!wsConfig.activeSetupState) {
    notifyError("Workspace Link", vscode.l10n.t("Failed to initialize workspace from: {0}", installPath));
    return false;
  }

  // The linked workspace was previously set up (it exists in the registry and
  // on disk) — ensure the `initialized` marker is set on its SetupState.
  if (wsConfig.activeSetupState && !wsConfig.activeSetupState.initialized) {
    wsConfig.activeSetupState.initialized = true;
    await setExternalSetupState(context, globalConfig, wsConfig.activeSetupState.setupPath, wsConfig.activeSetupState);
  }
  await setWorkspaceState(context, wsConfig);

  void vscode.window.showInformationMessage(
    vscode.l10n.t("Workspace linked to existing Zephyr installation at: {0}", installPath)
  );

  outputInfo("Workspace Link", `Linked to existing installation: ${installPath}`);
  return true;
}
