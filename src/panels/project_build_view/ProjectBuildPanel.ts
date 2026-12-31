/*
Copyright 2026 mylonics 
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

import { webviewMessages } from "../webview-messages";
import * as vscode from "vscode";
import * as path from "upath";

import { WorkspaceConfig, GlobalConfig } from "../../setup_utilities/types";
import { setWorkspaceState } from "../../setup_utilities/state-management";
import { notifyError, outputError } from "../../utilities/output";

import {
  getProjectInfo,
  getBuildDetails,
  getTestDetails,
  getProjectVariables,
  getBuildVariables,
  mergeVariableDefaults,
  setProjectVariable,
  setBuildVariable,
  removeProjectVariable,
  removeBuildVariable,
  getAvailableVariableCommands,
} from "../../project_utilities/project_info";
import {
  addBuildToProject,
  removeBuild,
  addConfigFiles,
  removeConfigFile,
  modifyBuildArguments,
  addTest,
  removeTest,
  getProjectFolder,
  getBuildFolder,
  setLocalBind,
  setActiveProfile,
  setActive,
} from "../../project_utilities/project";
import { ConfigFiles } from "../../project_utilities/config_selector";
import { generateNonce } from "../webview_shared/nonce";
import { getLaunchConfigurations as _getLaunchConfigurations, RUNNER_TARGET_PREFIX, WEST_FLASH_PREFIX, CORTEX_DEBUG_PREFIX, WEST_DEBUG_PREFIX } from "../../utilities/utils";
import { normalizeBuildArgs } from "../../project_utilities/build_args";
import { getRunnersYamlHint } from "../../zephyr_utilities/runners-yaml";
import {
  formatBindLabel,
} from "../../project_utilities/runner_profiles";
import type { RunnerBind, BindOverride } from "../../project_utilities/runner_profiles";
import { setBindOverride } from "../../project_utilities/project";
// Retained as a future hook for slot-launch UI; not currently used in payload.
void _getLaunchConfigurations;

import type {
  ProjectBuildPanelData,
} from "./project-build-data";

export class ProjectBuildPanel {
  private static readonly PROJECT_VARIABLE_DEFAULTS_CONFIG_KEY = "zephyr-ide.projectVariableDefaults";
  private static readonly BUILD_VARIABLE_DEFAULTS_CONFIG_KEY = "zephyr-ide.buildVariableDefaults";

  /** All open panels, keyed by project name (or "__default__" when no project specified) */
  private static _panels: Map<string, ProjectBuildPanel> = new Map();

  private readonly _panel: vscode.WebviewPanel;
  private readonly _extensionPath: string;
  private readonly _context: vscode.ExtensionContext;
  private _disposables: vscode.Disposable[] = [];

  private _wsConfig: WorkspaceConfig;
  private _globalConfig: GlobalConfig;
  private _selectedProject: string | undefined;
  private _selectedBuildOrTest: string | undefined; // "build:<name>" or "test:<name>"
  private _htmlInitialized = false;

  /** For backward-compat: returns the first open panel, if any */
  public static get currentPanel(): ProjectBuildPanel | undefined {
    if (ProjectBuildPanel._panels.size === 0) { return undefined; }
    return ProjectBuildPanel._panels.values().next().value;
  }

  /** Update all open panels with new workspace config */
  public static updateAllPanels(wsConfig: WorkspaceConfig, globalConfig: GlobalConfig) {
    for (const panel of ProjectBuildPanel._panels.values()) {
      panel.updateContent(wsConfig, globalConfig);
    }
  }

  public static createOrShow(
    extensionPath: string,
    context: vscode.ExtensionContext,
    wsConfig: WorkspaceConfig,
    globalConfig: GlobalConfig,
    projectName?: string,
  ) {
    const key = projectName ?? "__default__";
    const column = vscode.window.activeTextEditor
      ? vscode.window.activeTextEditor.viewColumn
      : undefined;

    const existing = ProjectBuildPanel._panels.get(key);
    if (existing) {
      existing._panel.reveal(column);
      existing.updateContent(wsConfig, globalConfig, projectName);
      return existing;
    }

    const title = projectName
      ? vscode.l10n.t("Project: {0}", projectName)
      : vscode.l10n.t("Zephyr IDE: Project Details");

    const panel = vscode.window.createWebviewPanel(
      "zephyrIDEProjectBuild",
      title,
      column || vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.file(extensionPath)],
      },
    );

    const instance = new ProjectBuildPanel(
      panel,
      extensionPath,
      context,
      wsConfig,
      globalConfig,
      projectName,
    );
    ProjectBuildPanel._panels.set(key, instance);
    return instance;
  }

  private constructor(
    panel: vscode.WebviewPanel,
    extensionPath: string,
    context: vscode.ExtensionContext,
    wsConfig: WorkspaceConfig,
    globalConfig: GlobalConfig,
    projectName?: string,
  ) {
    this._panel = panel;
    this._extensionPath = extensionPath;
    this._context = context;
    this._wsConfig = wsConfig;
    this._globalConfig = globalConfig;
    this._selectedProject = projectName ?? wsConfig.activeProject;

    // Default to the active build config
    this._selectedBuildOrTest = this.getDefaultSelection();

    this.updateHtml();

    this._panel.onDidDispose(() => this.dispose(), null, this._disposables);

    this._panel.webview.onDidReceiveMessage(
      (message) => {
        void this.handleMessage(message);
      },
      null,
      this._disposables,
    );
  }

  private getDefaultSelection(): string | undefined {
    const proj = this._selectedProject;
    if (!proj) { return undefined; }
    const project = this._wsConfig.projects[proj];
    if (!project) { return undefined; }
    const activeBuild = this._wsConfig.projectStates[proj]?.activeBuildConfig;
    if (activeBuild && project.buildConfigs?.[activeBuild]) {
      return `build:${activeBuild}`;
    }
    const firstBuild = Object.keys(project.buildConfigs ?? {})[0];
    if (firstBuild) { return `build:${firstBuild}`; }
    const firstTest = Object.keys(project.twisterConfigs ?? {})[0];
    if (firstTest) { return `test:${firstTest}`; }
    return undefined;
  }

  private updateTitle() {
    this._panel.title = this._selectedProject
      ? vscode.l10n.t("Project: {0}", this._selectedProject)
      : vscode.l10n.t("Zephyr IDE: Project Details");
  }

  /** The selected project, build, or test may be gone, and the first one may be new. */
  private ensureSelection() {
    const { projects, activeProject } = this._wsConfig;
    if (!this._selectedProject || !projects?.[this._selectedProject]) {
      this._selectedProject = activeProject && projects?.[activeProject] ? activeProject : undefined;
      this._selectedBuildOrTest = undefined;
      this.updateTitle();
    }
    const project = this._selectedProject ? projects[this._selectedProject] : undefined;
    const [kind, ...name] = (this._selectedBuildOrTest ?? "").split(":");
    const items = kind === "build" ? project?.buildConfigs : kind === "test" ? project?.twisterConfigs : undefined;
    if (!items || !(name.join(":") in items)) {
      this._selectedBuildOrTest = this.getDefaultSelection();
    }
  }

  public updateContent(wsConfig: WorkspaceConfig, globalConfig: GlobalConfig, projectName?: string) {
    this._wsConfig = wsConfig;
    this._globalConfig = globalConfig;
    if (projectName !== undefined) {
      this._selectedProject = projectName;
      this._selectedBuildOrTest = this.getDefaultSelection();
    }
    this.updateHtml();
  }

  public dispose() {
    // Remove from the panels map
    for (const [key, panel] of ProjectBuildPanel._panels.entries()) {
      if (panel === this) {
        ProjectBuildPanel._panels.delete(key);
        break;
      }
    }
    this._panel.dispose();
    while (this._disposables.length) {
      const x = this._disposables.pop();
      if (x) { x.dispose(); }
    }
  }

  // ---------------------------------------------------------------------------
  // Message handling
  // ---------------------------------------------------------------------------

  private async handleMessage(message: Record<string, any>) {
    const cmd = message.command;
    const ws = this._wsConfig;
    const ctx = this._context;

    try {
      switch (cmd) {
        case "switchProject":
          this._selectedProject = message.project;
          this._selectedBuildOrTest = this.getDefaultSelection();
          this.updateTitle();
          this.updateHtml();
          return;

        case "openSetupPanel":
          await vscode.commands.executeCommand("zephyr-ide.open-setup-panel");
          return;
        case "createProject":
          await vscode.commands.executeCommand("zephyr-ide.create-project");
          return;
        case "addProject":
          await vscode.commands.executeCommand("zephyr-ide.add-project");
          return;

        case "switchBuildOrTest":
          this._selectedBuildOrTest = message.selection || undefined;
          this.updateHtml();
          return;

        case "openFile":
          if (message.file) {
            const resolvedPath = this.resolvePathForOpen(message.file);
            const doc = await vscode.workspace.openTextDocument(resolvedPath);
            await vscode.window.showTextDocument(doc);
          }
          return;

        case "openFolder":
          if (message.file) {
            const uri = vscode.Uri.file(message.file);
            await vscode.commands.executeCommand("revealFileInOS", uri);
          }
          return;

        // Project config files
        case "addProjectConfigFile":
          await addConfigFiles(ctx, ws, true, true, this._selectedProject);
          await this.refreshAfterChange();
          return;
        case "removeProjectConfigFile":
          await this.handleRemoveConfigFile(message, true, true);
          return;
        case "addProjectOverlayFile":
          await addConfigFiles(ctx, ws, false, true, this._selectedProject);
          await this.refreshAfterChange();
          return;
        case "removeProjectOverlayFile":
          await this.handleRemoveConfigFile(message, false, true);
          return;

        // Toggle file between override and extra
        case "toggleFileExtra":
          await this.handleToggleFileExtra(message);
          return;

        // Build config files
        case "addBuildConfigFile":
          await addConfigFiles(ctx, ws, true, false, this._selectedProject, message.build || this.getSelectedBuildName());
          await this.refreshAfterChange();
          return;
        case "removeBuildConfigFile":
          await this.handleRemoveConfigFile(message, true, false);
          return;
        case "addBuildOverlayFile":
          await addConfigFiles(ctx, ws, false, false, this._selectedProject, message.build || this.getSelectedBuildName());
          await this.refreshAfterChange();
          return;
        case "removeBuildOverlayFile":
          await this.handleRemoveConfigFile(message, false, false);
          return;

        // Build management
        case "addBuild": {
          const projectName = message.project;
          const existingBuilds = new Set(Object.keys(ws.projects[projectName]?.buildConfigs ?? {}));
          await addBuildToProject(ws, ctx, projectName);
          const newBuild = Object.keys(ws.projects[projectName]?.buildConfigs ?? {}).find(b => !existingBuilds.has(b));
          if (newBuild) {
            this._selectedBuildOrTest = `build:${newBuild}`;
          }
          await this.refreshAfterChange();
          return;
        }
        case "removeBuild":
          await removeBuild(ctx, ws, message.project, message.build);
          await this.refreshAfterChange();
          return;
        case "modifyBuildArgs":
          await modifyBuildArguments(ctx, ws, message.project, message.build);
          await this.refreshAfterChange();
          return;
        case "upsertBuildArg":
          await this.handleUpsertBuildArg(message);
          return;
        case "removeBuildArg":
          await this.handleRemoveBuildArg(message);
          return;
        case "updateBuildLogSetting":
          await this.handleUpdateBuildLogSetting(message);
          return;

        // Test management
        case "addTest": {
          const projectName = message.project;
          const existingTests = new Set(Object.keys(ws.projects[projectName]?.twisterConfigs ?? {}));
          await addTest(ws, ctx, projectName);
          const newTest = Object.keys(ws.projects[projectName]?.twisterConfigs ?? {}).find(t => !existingTests.has(t));
          if (newTest) {
            this._selectedBuildOrTest = `test:${newTest}`;
          }
          await this.refreshAfterChange();
          return;
        }

        case "removeTest":
          await removeTest(ctx, ws, message.project, message.test);
          await this.refreshAfterChange();
          return;

        // Runner profile actions
        case "selectActiveProfile": {
          const selProject = typeof message.project === "string" ? message.project : undefined;
          const selBuild = typeof message.build === "string" ? message.build : undefined;
          await setActiveProfile(ctx, ws, undefined, { projectName: selProject, buildName: selBuild });
          await this.refreshAfterChange();
          return;
        }

        case "openRunnerProfilePanel":
          await vscode.commands.executeCommand("zephyr-ide.open-runner-profile-panel");
          return;

        case "selectLocalBind": {
          const slot = message.slot as "flash" | "debug" | "attach" | undefined;
          const selProject = typeof message.project === "string" ? message.project : undefined;
          const selBuild = typeof message.build === "string" ? message.build : undefined;
          await setLocalBind(ctx, ws, slot, undefined, { projectName: selProject, buildName: selBuild });
          await this.refreshAfterChange();
          return;
        }

        case "clearLocalBind": {
          const slot = message.slot as "flash" | "debug" | "attach";
          const clrProject = typeof message.project === "string" ? message.project : undefined;
          const clrBuild = typeof message.build === "string" ? message.build : undefined;
          if (slot === "flash" || slot === "debug" || slot === "attach") {
            await setLocalBind(ctx, ws, slot, null, { projectName: clrProject, buildName: clrBuild });
            await this.refreshAfterChange();
          }
          return;
        }

        case "setBindExtraArgs": {
          const slot = message.slot;
          if (slot !== "flash" && slot !== "debug" && slot !== "attach") {
            return;
          }
          // `argsText` is optional: when present, write directly; otherwise prompt via input box.
          const argsText = typeof message.value === "string" ? message.value : undefined;
          const argProject = typeof message.project === "string" ? message.project : undefined;
          const argBuild = typeof message.build === "string" ? message.build : undefined;
          await setBindOverride(ctx, ws, slot, argsText, { projectName: argProject, buildName: argBuild });
          await this.refreshAfterChange();
          return;
        }

        // Legacy runner-card / variant messages — UI is gone but webview may still emit them briefly.
        case "addRunner":
        case "removeRunner":
        case "updateRunner":
        case "addProjectRunner":
        case "removeProjectRunner":
        case "updateProjectRunner":
        case "pickBind":
        case "setBindExtraArgsLegacy":
        case "addVariant":
        case "updateVariant":
        case "removeVariant":
        case "setActiveRunner":
          notifyError("Runner Config", vscode.l10n.t("Runner cards have been replaced by Runner Profiles. Use 'Select Profile…' on the Runner Profile section, or the command palette: 'Zephyr IDE: Set Runner Profile (Local)'."));
          return;

        // Build actions. Target project/build come from the build card that was
        // clicked, which may not be the currently active one — set it active
        // first so the action affects the build the user actually clicked on
        // (mirrors the Projects tree view's set-build-profile behavior).
        case "build":
          await this.runBuildAction("build", "zephyr-ide.build", message);
          return;
        case "buildPristine":
          await this.runBuildAction("buildPristine", "zephyr-ide.build-pristine", message);
          return;
        case "flash":
          await this.runBuildAction("flash", "zephyr-ide.flash", message);
          return;
        case "debug":
          await this.runBuildAction("debug", "zephyr-ide.debug", message);
          return;
        case "buildDebug":
          await this.runBuildAction("buildDebug", "zephyr-ide.build-debug", message);
          return;
        case "runDashboard":
          await this.runBuildAction("runDashboard", "zephyr-ide.run-dashboard", message);
          return;
        case "runTest":
          await this.runBuildAction("runTest", "zephyr-ide.run-test", message);
          return;

        // Variables
        case "upsertVariable":
          await this.handleUpsertVariable(message);
          return;
        case "removeVariable":
          await this.handleRemoveVariable(message);
          return;

        // Refresh calculated
        case "ready":
        case "refreshCalculated":
          this.updateHtml();
          return;
      }
    } catch (error) {
      outputError("Project Build Panel", `Error handling command "${cmd}": ${String(error)}`);
    }
  }

  private async handleRemoveConfigFile(message: Record<string, any>, isKConfig: boolean, isProject: boolean) {
    if (!this._selectedProject || !message.file) {
      return;
    }
    const isPrimary = message.extra !== true && message.extra !== "true";
    await removeConfigFile(
      this._context,
      this._wsConfig,
      isKConfig,
      isProject,
      this._selectedProject,
      isPrimary,
      [message.file],
      isProject ? undefined : (message.build || this.getSelectedBuildName()),
    );
    await this.refreshAfterChange();
  }

  private async handleToggleFileExtra(message: Record<string, any>) {
    if (!this._selectedProject || !message.file) {
      return;
    }
    const file = String(message.file);
    const isKConfig = message.isKConfig === "true";
    const isProject = message.isProject === "true";

    const project = this._wsConfig.projects[this._selectedProject];
    if (!project) { return; }

    let confFiles;
    if (isProject) {
      confFiles = project.confFiles;
    } else {
      const buildName = message.build || this.getSelectedBuildName();
      if (!buildName || !project.buildConfigs[buildName]) { return; }
      confFiles = project.buildConfigs[buildName].confFiles;
    }

    // Toggle the extra flag in-place (preserves list order)
    const key: keyof ConfigFiles = isKConfig ? "config" : "overlay";
    const entry = confFiles[key].find(e => e.path === file);
    if (entry) {
      entry.extra = !entry.extra || undefined;  // flip: true→undefined, undefined/false→true
    }

    await setWorkspaceState(this._context, this._wsConfig);
    this.updateHtml();
  }

  private getSelectedBuildName(): string | undefined {
    const sel = this._selectedBuildOrTest;
    if (sel && sel.startsWith("build:")) {
      return sel.slice(6);
    }
    return undefined;
  }

  private async handleUpsertVariable(message: Record<string, any>) {
    const key = String(message.key ?? "").trim();
    const value = String(message.value ?? "");
    const originalKey = String(message.originalKey ?? "").trim();

    if (!key) {
      notifyError("Project Build Panel", vscode.l10n.t("Please enter a variable name to continue."));
      return;
    }

    if (message.level === "project" && this._selectedProject) {
      if (originalKey && originalKey !== key) {
        await removeProjectVariable(this._context, this._wsConfig, this._selectedProject, originalKey);
      }
      await setProjectVariable(this._context, this._wsConfig, this._selectedProject, key, value);
    } else if (message.level === "build" && this._selectedProject && message.build) {
      if (originalKey && originalKey !== key) {
        await removeBuildVariable(this._context, this._wsConfig, this._selectedProject, message.build, originalKey);
      }
      await setBuildVariable(this._context, this._wsConfig, this._selectedProject, message.build, key, value);
    }
    this.updateHtml();
  }

  private async handleRemoveVariable(message: Record<string, any>) {
    if (message.level === "project" && this._selectedProject) {
      await removeProjectVariable(this._context, this._wsConfig, this._selectedProject, message.key);
    } else if (message.level === "build" && this._selectedProject && message.build) {
      await removeBuildVariable(this._context, this._wsConfig, this._selectedProject, message.build, message.key);
    }
    this.updateHtml();
  }

  private getBuildArgList(message: Record<string, any>): { projectName: string; buildName: string; args: string[] } | undefined {
    const projectName = this._selectedProject;
    const buildName = String(message.build ?? "");
    if (!projectName || !buildName) {
      return undefined;
    }
    const build = this._wsConfig.projects[projectName]?.buildConfigs?.[buildName];
    if (!build) {
      return undefined;
    }
    const args = message.kind === "cmake"
      ? normalizeBuildArgs(build.westBuildCMakeArgs)
      : normalizeBuildArgs(build.westBuildArgs);
    return { projectName, buildName, args };
  }

  private async handleUpdateBuildLogSetting(message: Record<string, any>) {
    if (!this._selectedProject || typeof message.build !== "string") { return; }
    const builds = this._wsConfig.projects[this._selectedProject]?.buildConfigs;
    if (!builds || !Object.prototype.hasOwnProperty.call(builds, message.build)) { return; }
    const build = builds[message.build];
    if (!build) { return; }
    if (message.key === "saveBuildLog" && typeof message.value === "boolean") {
      build.saveBuildLog = message.value;
    } else if (message.key === "buildLogDir" && typeof message.value === "string") {
      const directory = message.value.trim();
      if (directory) {
        build.buildLogDir = directory;
      } else {
        delete build.buildLogDir;
      }
    } else {
      return;
    }
    await setWorkspaceState(this._context, this._wsConfig);
    this.updateHtml();
  }

  private async handleUpsertBuildArg(message: Record<string, any>) {
    const buildArgs = this.getBuildArgList(message);
    if (!buildArgs) {
      return;
    }

    const newArgs = normalizeBuildArgs(String(message.value ?? ""));
    const index = Number.parseInt(String(message.index ?? ""), 10);
    if (Number.isFinite(index) && index >= 0 && index < buildArgs.args.length) {
      buildArgs.args.splice(index, 1, ...newArgs);
    } else {
      buildArgs.args.push(...newArgs);
    }

    const build = this._wsConfig.projects[buildArgs.projectName].buildConfigs[buildArgs.buildName];
    if (message.kind === "cmake") {
      build.westBuildCMakeArgs = buildArgs.args;
    } else {
      build.westBuildArgs = buildArgs.args;
    }

    await setWorkspaceState(this._context, this._wsConfig);
    this.updateHtml();
  }

  private async handleRemoveBuildArg(message: Record<string, any>) {
    const buildArgs = this.getBuildArgList(message);
    if (!buildArgs) {
      return;
    }

    const index = Number.parseInt(String(message.index ?? ""), 10);
    if (!Number.isFinite(index) || index < 0 || index >= buildArgs.args.length) {
      return;
    }

    buildArgs.args.splice(index, 1);
    const build = this._wsConfig.projects[buildArgs.projectName].buildConfigs[buildArgs.buildName];
    if (message.kind === "cmake") {
      build.westBuildCMakeArgs = buildArgs.args;
    } else {
      build.westBuildArgs = buildArgs.args;
    }

    await setWorkspaceState(this._context, this._wsConfig);
    this.updateHtml();
  }


  private async refreshAfterChange() {
    await vscode.commands.executeCommand("zephyr-ide.update-web-view");
  }

  // ---------------------------------------------------------------------------
  // (Structured runner arg build-override handlers removed)
  // ---------------------------------------------------------------------------

  private getDefaultVariableKeys(level: "project" | "build"): string[] {
    const configKey = level === "project"
      ? ProjectBuildPanel.PROJECT_VARIABLE_DEFAULTS_CONFIG_KEY
      : ProjectBuildPanel.BUILD_VARIABLE_DEFAULTS_CONFIG_KEY;
    const defaults = vscode.workspace.getConfiguration().get<string[]>(configKey) ?? [];
    const keys = defaults
      .map((key) => String(key).trim())
      .filter((key) => key.length > 0);
    return Array.from(new Set(keys));
  }

  /**
   * Resolve a file path coming from the webview.
   * Relative paths are resolved against the selected project folder when available,
   * otherwise against the workspace root.
   */
  private resolvePathForOpen(filePath: string): string {
    if (path.isAbsolute(filePath)) {
      return filePath;
    }

    const selectedProject = this._selectedProject
      ? this._wsConfig.projects[this._selectedProject]
      : undefined;

    if (selectedProject) {
      return path.join(getProjectFolder(this._wsConfig, selectedProject), filePath);
    }

    return path.join(this._wsConfig.rootPath, filePath);
  }

  // ---------------------------------------------------------------------------
  // HTML generation
  // ---------------------------------------------------------------------------

  /**
   * Run a build/flash/debug action while telling the webview which action is
   * in flight, so the matching button can show a spinner and the rest can be
   * disabled. The webview is responsible for clearing state on `finished`.
   */
  private async runBuildAction(
    action: string,
    commandId: string,
    message?: Record<string, any>,
  ): Promise<void> {
    const targetProject = typeof message?.project === "string" ? message.project : undefined;
    const targetBuild = typeof message?.build === "string" ? message.build : undefined;
    if (targetProject && targetBuild) {
      const alreadyActive = this._wsConfig.activeProject === targetProject
        && this._wsConfig.projectStates[targetProject]?.activeBuildConfig === targetBuild;
      if (!alreadyActive) {
        await setActive(this._context, this._wsConfig, targetProject, targetBuild);
      }
    } else if (targetProject && typeof message?.test === "string") {
      await setActive(this._context, this._wsConfig, targetProject, undefined, undefined, message.test);
    }
    void this._panel.webview.postMessage({ command: "buildActionStatus", action, state: "started" });
    try {
      await vscode.commands.executeCommand(commandId);
    } finally {
      void this._panel.webview.postMessage({ command: "buildActionStatus", action, state: "finished" });
    }
  }

  private updateHtml() {
    void this._updateHtmlAsync();
  }

  private async _updateHtmlAsync() {
    const data = await this.generatePanelData();
    if (!this._htmlInitialized) {
      this._panel.webview.html = this.getHtmlShell();
      this._htmlInitialized = true;
    }
    // Always send data — on first render the Lit app component will receive
    // it as soon as it connects; on subsequent updates it triggers reactive
    // rendering without any innerHTML replacement.
    void this._panel.webview.postMessage({
      command: "updateContent",
      data,
    });
  }

  /** Generate the full data payload for the webview. */
  private async generatePanelData(): Promise<ProjectBuildPanelData> {
    this.ensureSelection();
    const projectNames = Object.keys(this._wsConfig.projects ?? {});
    const selected = this._selectedProject;

    // Project selector options
    const projectOptions = projectNames.map((name) => ({
      name,
      selected: name === selected,
    }));

    // Build/test selector options
    const buildTestOptions: ProjectBuildPanelData["buildTestOptions"] = [];
    let projectInfo: ProjectBuildPanelData["projectInfo"];
    let projectVars: Record<string, string> = {};
    let buildDetails: ProjectBuildPanelData["buildDetails"];
    let buildVars: Record<string, string> = {};
    let isBuildActive = false;
    let testDetails: ProjectBuildPanelData["testDetails"];

    if (selected && this._wsConfig.projects[selected]) {
      const info = getProjectInfo(this._wsConfig, selected);
      if (info) {
        projectInfo = info;
        projectVars = mergeVariableDefaults(
          getProjectVariables(this._wsConfig, selected),
          this.getDefaultVariableKeys("project"),
        );
      }

      const project = this._wsConfig.projects[selected];
      const buildNames = Object.keys(project.buildConfigs ?? {});
      const testNames = Object.keys(project.twisterConfigs ?? {});
      const currentSelection = this._selectedBuildOrTest ?? "";
      const activeBuild = this._wsConfig.projectStates[selected]?.activeBuildConfig;

      for (const bName of buildNames) {
        const val = `build:${bName}`;
        buildTestOptions.push({
          value: val,
          label: bName === activeBuild ? vscode.l10n.t("Build: {0} (active)", bName) : vscode.l10n.t("Build: {0}", bName),
          selected: val === currentSelection,
        });
      }
      for (const tName of testNames) {
        const val = `test:${tName}`;
        buildTestOptions.push({
          value: val,
          label: vscode.l10n.t("Test: {0}", tName),
          selected: val === currentSelection,
        });
      }

      // Render the selected build or test
      if (currentSelection.startsWith("build:")) {
        const buildName = currentSelection.slice(6);
        const details = getBuildDetails(this._wsConfig, selected, buildName);
        if (details) {
          const profile = details.profile;
          const overrides = details.bindOverrides;
          const buildFolder = getBuildFolder(this._wsConfig,
            this._wsConfig.projects[selected],
            this._wsConfig.projects[selected].buildConfigs[buildName]);
          const sysbuildImage = this._wsConfig.projectStates?.[selected]?.buildStates?.[buildName]?.sysbuildImage;

          const separateBuildDebugProfile = !!vscode.workspace.getConfiguration().get<boolean>("zephyr-ide.separateBuildDebugProfile");

          const localBinds = this._wsConfig.projectStates?.[selected]?.buildStates?.[buildName]?.localBinds ?? {};

          const makeSlot = (
            slot: "flash" | "debug" | "attach" | "buildDebug",
            bind: RunnerBind | undefined,
            override: BindOverride | undefined,
          ): import("./project-build-data").WebviewSlotBind => {
            const localSlot = slot === "buildDebug" ? undefined : (localBinds as Record<string, string | null | undefined>)[slot];
            const kind: "none" | "auto" | "west-flash" | "west-debug" | "cortex-debug" | "launch" = !bind ? "none" : bind.kind;
            const runner = bind && (bind.kind === "west-flash" || bind.kind === "west-debug" || bind.kind === "cortex-debug") ? bind.runner : undefined;
            const profileExtra = bind && (bind.kind === "west-flash" || bind.kind === "west-debug") ? (bind.extraArgs ?? []).join(" ") : "";
            const overrideExtra = (override?.extraArgs ?? []).join(" ");
            const combined = [profileExtra, overrideExtra].filter(s => s.length > 0).join(" ");
            const formatLocalSlotLabel = (rawSlot: string): string => {
              const [runnerPart, queryPart] = rawSlot.split('?');
              const localBindPrefixes = [WEST_FLASH_PREFIX, CORTEX_DEBUG_PREFIX, WEST_DEBUG_PREFIX, RUNNER_TARGET_PREFIX];
              const localBindPrefix = localBindPrefixes.find(p => runnerPart.startsWith(p));
              let name = localBindPrefix ? runnerPart.slice(localBindPrefix.length) : runnerPart;
              if (queryPart) {
                const parts = queryPart.split('&');
                for (const p of parts) {
                  const [k, v] = p.split('=');
                  if (k === "probe") {
                    const probeVal = decodeURIComponent(v);
                    const probeName = probeVal.startsWith("interface/") ? probeVal.slice("interface/".length) : probeVal;
                    name = `${name} (${probeName})`;
                  }
                }
              }
              return name;
            };
            const displayLabel = localSlot !== null && localSlot !== undefined
              ? formatLocalSlotLabel(localSlot)
              : formatBindLabel(bind, override);

            return {
              slot,
              label: displayLabel,
              kind,
              runner,
              extraArgs: combined,
              overrideExtraArgs: overrideExtra,
              hasOverride: overrideExtra.length > 0,
              localOverride: localSlot !== null && localSlot !== undefined ? localSlot : undefined,
            };
          };

          buildDetails = {
            name: details.name,
            board: details.board,
            revision: details.revision,
            boardDisplayName: details.boardDisplayName,
            relBoardDir: details.relBoardDir,
            relBoardSubDir: details.relBoardSubDir,
            resolvedBoardPath: details.resolvedBoardPath,
            compilerOptimization: details.compilerOptimization,
            westBuildArgs: details.westBuildArgs,
            westBuildCMakeArgs: details.westBuildCMakeArgs,
            saveBuildLog: details.saveBuildLog,
            buildLogDir: details.buildLogDir,
            confFiles: details.confFiles,
            activeProfile: details.activeProfile,
            activeProfileScope: details.activeProfileScope,
            slotBinds: {
              flash: makeSlot("flash", profile?.flash, overrides?.flash),
              debug: makeSlot("debug", profile?.debug, overrides?.debug),
              attach: makeSlot("attach", profile?.attach, overrides?.attach),
              // Only show a distinct Build and Debug row when the slot is explicitly
              // set to something other than "auto" — an unset/auto buildDebug slot
              // silently falls back to the Debug slot's bind (see getEffectiveBuildDebugBind).
              ...(separateBuildDebugProfile && profile?.buildDebug && profile.buildDebug.kind !== "auto"
                ? { buildDebug: makeSlot("buildDebug", profile.buildDebug, overrides?.buildDebug) }
                : {}),
            },
            localBinds: {
              flash: localBinds.flash,
              debug: localBinds.debug,
              attach: localBinds.attach,
            },
            runnersYamlHint: details.runnersYamlHint,
          };

          isBuildActive = buildName === activeBuild;

          buildVars = mergeVariableDefaults(
            getBuildVariables(this._wsConfig, selected, buildName),
            this.getDefaultVariableKeys("build"),
          );
        }
      } else if (currentSelection.startsWith("test:")) {
        const testName = currentSelection.slice(5);
        const details = getTestDetails(this._wsConfig, selected, testName);
        if (details) {
          testDetails = details;
        }
      }
    }

    return {
      projectOptions,
      buildTestOptions,
      projectInfo,
      projectVars,
      buildDetails,
      buildVars,
      isBuildActive,
      testDetails,
      variableCommands: getAvailableVariableCommands(),
      selectedProject: selected,
    };
  }

  private getHtmlShell(): string {
    const nonce = generateNonce();

    return `<!DOCTYPE html>
    <html lang="${vscode.env.language}">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${this._panel.webview.cspSource}; font-src ${this._panel.webview.cspSource}; img-src ${this._panel.webview.cspSource} data:; script-src 'nonce-${nonce}';">
      <title>Zephyr IDE: Project Details</title>
      ${this.getStylesheetLinks()}
    </head>
    <body>
      ${webviewMessages(nonce)}
      <project-build-app></project-build-app>
      ${this.getScriptTags(nonce)}
    </body>
    </html>`;
  }

  private getStylesheetLinks(): string {
    const cssUri = this._panel.webview.asWebviewUri(
      vscode.Uri.joinPath(
        vscode.Uri.file(this._extensionPath),
        "src",
        "panels",
        "project_build_view",
        "project-build-panel.css",
      ),
    );
    const codiconUri = this._panel.webview.asWebviewUri(
      vscode.Uri.joinPath(
        vscode.Uri.file(this._extensionPath),
        "node_modules",
        "@vscode",
        "codicons",
        "dist",
        "codicon.css",
      ),
    );
    return `
      <link rel="stylesheet" type="text/css" href="${cssUri}">
      <link rel="stylesheet" type="text/css" href="${codiconUri}" id="vscode-codicon-stylesheet">
    `;
  }

  private getScriptTags(nonce: string): string {
    const jsUri = this._panel.webview.asWebviewUri(
      vscode.Uri.joinPath(
        vscode.Uri.file(this._extensionPath),
        "dist",
        "webview",
        "project_build_view",
        "project-build-panel.js",
      ),
    );
    return `<script nonce="${nonce}" src="${jsUri}"></script>`;
  }
}
