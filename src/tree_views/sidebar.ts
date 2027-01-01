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

import * as vscode from "vscode";
import { DashboardPanel } from "../panels/dashboard_view/DashboardPanel";
import { ProjectBuildPanel } from "../panels/project_build_view/ProjectBuildPanel";
import * as project from "../project_utilities/project";
import { WorkspaceConfig, GlobalConfig } from "../setup_utilities/types";
import { setSetupState } from "../setup_utilities/state-management";
import { removeWorkspaceFromRegistry } from "../setup_utilities/workspace-setup";
import { showQuickPick } from "../utilities/multistepQuickPick";
import { confirmAction, notifyWarning } from "../utilities/output";
import { ActiveProjectItem, ActiveProjectView } from "./ActiveProjectView";
import { BuildFilesView } from "./BuildFilesView";
import { ExtensionSetupView } from "./ExtensionSetupView";
import { ConfigItem, ProjectConfigView } from "./ProjectConfigView";
import { ProjectTreeItem, ProjectTreeView } from "./ProjectTreeView";
import { getSetupStatus, SetupView } from "./SetupView";
import { WestWorkspaceItem, WestWorkspaceView } from "./WestWorkspaceView";

/**
 * Fills the views of the Zephyr IDE sidebar and adds the commands of their rows
 * and buttons. package.json shows some of the views only in one of the layouts
 * of the setting zephyr-ide.sidebarLayout.
 */
export function registerSidebar(context: vscode.ExtensionContext, wsConfig: WorkspaceConfig, globalConfig: GlobalConfig): { refresh(): void } {
  const detailsView = new ProjectConfigView(context, wsConfig);
  const buildFilesView = new BuildFilesView(context, wsConfig);
  const views = [
    new ExtensionSetupView(context, wsConfig, globalConfig),
    new WestWorkspaceView(context, wsConfig, globalConfig),
    new SetupView("ready", context, wsConfig, globalConfig),
    new SetupView("incomplete", context, wsConfig, globalConfig),
    new ProjectTreeView(context, wsConfig),
    detailsView,
    buildFilesView,
    new ActiveProjectView(context, wsConfig),
  ];
  const updateSetupStatus = () =>
    void vscode.commands.executeCommand("setContext", "zephyr-ide.setupStatus", getSetupStatus(wsConfig, globalConfig));
  updateSetupStatus();
  for (const view of views) { view.register(); }
  const refresh = () => {
    updateSetupStatus();
    views.forEach(view => view.refresh());
  };
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(event => {
    if (event.affectsConfiguration("zephyr-ide")) { refresh(); }
  }));

  refreshAfterBuilds(context, buildFilesView);

  const run = (command: string) => vscode.commands.executeCommand(`zephyr-ide.${command}`);
  const setting = (name: string) => vscode.workspace.getConfiguration("zephyr-ide").get<string>(name);
  /** Adds a command. VS Code shows the user what goes wrong in it. */
  const on = <Item>(command: string, action: (item: Item) => unknown) =>
    context.subscriptions.push(vscode.commands.registerCommand(`zephyr-ide.${command}`, action));
  /** Adds a command that can change what the views and panels show. */
  const onChange = <Item>(command: string, action: (item: Item) => Promise<unknown>) =>
    on<Item>(command, async item => {
      await action(item);
      await run("update-web-view");
    });
  const openProjectDetails = (name: string | undefined) =>
    ProjectBuildPanel.createOrShow(context.extensionPath, context, wsConfig, globalConfig, name);

  registerActiveProjectCommands();
  registerWestWorkspaceCommands();
  registerProjectDetailsCommands();
  registerBuildFilesCommands();
  registerProjectCommands();

  return { refresh };

  function registerActiveProjectCommands() {
    on("active-view.kconfig", async () => {
      switch (setting("activeViewKconfigButton")) {
        case "gui-config": return await run("start-gui-config");
        case "menu-config": return await run("start-menu-config");
        case "kconfig-dashboard": return await openKconfigDashboard();
        default: return await run("run-dashboard");
      }
    });
    on("active-view.build-pristine", () => run("build-pristine"));
    on("active-view.build-flash", () => run("build-flash"));
    on("active-view.build-debug", () => run("build-debug"));
    on("active-view.clean-test-dirs", () => run("remove-test-dirs"));
    on("active-view.open-project-details", () => openProjectDetails(wsConfig.activeProject));
    on<ActiveProjectItem>("active-view.set-runner-binding", ({ data: action }) => setRunnerBinding(action === "build-debug" ? "debug" : action));
  }

  function registerWestWorkspaceCommands() {
    onChange<WestWorkspaceItem>("west-workspace.activate", async ({ data: installPath, label }) => {
      if (await confirmAction(vscode.l10n.t("Switch to workspace \"{0}\"?", String(label)), vscode.l10n.t("Switch"))) {
        await setSetupState(context, wsConfig, globalConfig, installPath);
        void vscode.window.showInformationMessage(vscode.l10n.t("Active workspace set to: {0}", String(label)));
      }
    });
    on("west-workspace.deselect", () => run("deactivate-workspace"));
    on<WestWorkspaceItem>("west-workspace.delete", ({ data: installPath }) =>
      removeWorkspaceFromRegistry(context, wsConfig, globalConfig, installPath));
  }

  function registerProjectDetailsCommands() {
    on<ConfigItem>("config-view.open-file", item => detailsView.openFile(item));
    on<ConfigItem>("config-view.open-board-dtc", item => detailsView.openBoardDevicetree(item));
    on<ConfigItem>("config-view.open-board-dir", item => detailsView.openBoardDirectory(item));
    on("config-view.open-project-details", () => openProjectDetails(wsConfig.activeProject));
    onChange<ConfigItem>("config-view.add-file", ({ data }) =>
      project.addConfigFiles(context, wsConfig, data.files === "config", !data.build, data.project, data.build));
    onChange<ConfigItem>("config-view.delete-file", async ({ data }) => {
      if (data.file) {
        await project.removeConfigFile(context, wsConfig, data.files === "config", !data.build, data.project, true, [data.file], data.build);
      }
    });
  }

  /** The rows of this view also use the commands of Project Details. */
  function registerBuildFilesCommands() {
    on("open-build-file", () => buildFilesView.openBuildFile());
    onChange<ConfigItem>("build-files.add-file", async ({ data }) => {
      const isKconfig = data.files === "config";
      const scope = data.build ? await askForScope(isKconfig, data.project, data.build) : "project";
      if (scope) {
        await project.addConfigFiles(context, wsConfig, isKconfig, scope === "project", data.project, data.build);
      }
    });
  }

  function registerProjectCommands() {
    on<ProjectTreeItem>("tree-view.select", ({ data }) => project.setActive(context, wsConfig, data.project, data.build, data.test));
    on<ProjectTreeItem>("tree-view.open-project-details", ({ data }) => openProjectDetails(data.project));
    onChange<ProjectTreeItem>("tree-view.add-build", ({ data }) => project.addBuildToProject(wsConfig, context, data.project));
    onChange<ProjectTreeItem>("tree-view.add-test", ({ data }) => project.addTest(wsConfig, context, data.project));
    onChange<ProjectTreeItem>("tree-view.delete-project", ({ data }) => project.removeProject(context, wsConfig, data.project));
    onChange<ProjectTreeItem>("tree-view.delete-build", ({ data }) => project.removeBuild(context, wsConfig, data.project, data.build));
    onChange<ProjectTreeItem>("tree-view.delete-test", ({ data }) => project.removeTest(context, wsConfig, data.project, data.test));

    on<ProjectTreeItem>("tree-view.build", item => runOnRow(item, "build"));
    on<ProjectTreeItem>("tree-view.build-pristine", item => runOnRow(item, "build-pristine"));
    on<ProjectTreeItem>("tree-view.test", item => runOnRow(item, "run-test"));
    on<ProjectTreeItem>("tree-view.config", item => {
      switch (setting("projectViewKconfigButton")) {
        case "gui-config": return runOnRow(item, "start-gui-config");
        case "menu-config": return runOnRow(item, "start-menu-config");
        default: return runOnRow(item, openKconfigDashboard);
      }
    });

    // A click changes the profile that is shared with the team. A profile for
    // this computer only has its own button, and more buttons once it is set.
    const target = ({ data }: ProjectTreeItem) => ({ projectName: data.project, buildName: data.build });
    on<ProjectTreeItem>("tree-view.set-workspace-build-profile", item => project.setWorkspaceActiveProfile(context, wsConfig, undefined, target(item)));
    on<ProjectTreeItem>("tree-view.set-build-profile", item => project.setActiveProfile(context, wsConfig, undefined, target(item)));
    on<ProjectTreeItem>("tree-view.save-build-profile-to-workspace", item => project.saveActiveProfileToWorkspace(context, wsConfig, target(item)));
    on<ProjectTreeItem>("tree-view.reset-build-profile", item => project.resetActiveProfileToWorkspace(context, wsConfig, target(item)));
  }

  /** Makes the build or test of a row active and runs a command on it, unless one still runs. */
  async function runOnRow({ id, label, data }: ProjectTreeItem, action: string | (() => Promise<unknown>)): Promise<void> {
    const key = id ?? "";
    if (busyRows.has(key)) {
      notifyWarning("Projects", vscode.l10n.t("Wait until the running action of \"{0}\" is done.", String(label)));
      return;
    }
    busyRows.add(key);
    try {
      await project.setActive(context, wsConfig, data.project, data.build, data.test);
      await (typeof action === "string" ? run(action) : action());
    } finally {
      busyRows.delete(key);
      await run("update-web-view");
    }
  }

  async function openKconfigDashboard(): Promise<void> {
    const build = project.resolveActiveProjectBuild(wsConfig, { caller: "Kconfig" });
    if (!build) { return; }
    await run("run-dashboard");
    DashboardPanel.getPanel(build.projectName, build.buildName)?.navigateTo("kconfig");
  }

  async function setRunnerBinding(slot: "flash" | "debug" | "attach" | undefined): Promise<void> {
    const pick = await showQuickPick({
      title: vscode.l10n.t("Set Runner Binding"),
      placeholder: vscode.l10n.t("Select what to set"),
      items: [
        {
          label: vscode.l10n.t("$(target) Set Local Bind…"),
          detail: vscode.l10n.t("Pick a runner for just this action's slot, without switching profiles. Stored per-developer, never committed."),
          run: () => project.setLocalBind(context, wsConfig, slot),
        },
        {
          label: vscode.l10n.t("$(save) Set Runner Profile (Workspace)…"),
          detail: vscode.l10n.t("Pick a Runner Profile (bundles flash, debug, and attach) and commit it into .vscode/zephyr-ide.json — shared with the team."),
          run: () => project.setWorkspaceActiveProfile(context, wsConfig),
        },
        {
          label: vscode.l10n.t("$(edit) Set Runner Profile (Local)…"),
          detail: vscode.l10n.t("Pick a Runner Profile (bundles flash, debug, and attach) as a per-developer override — never written to .vscode/zephyr-ide.json."),
          run: () => project.setActiveProfile(context, wsConfig),
        },
      ],
    });
    await pick?.run();
  }
}

/** Lets the user choose whether files are for one build or for the whole project. */
async function askForScope(isKconfig: boolean, projectName: string, buildName: string): Promise<"build" | "project" | undefined> {
  const pick = await showQuickPick({
    title: vscode.l10n.t("Add {0} Files", isKconfig ? "Kconfig" : vscode.l10n.t("Devicetree Overlay")),
    placeholder: vscode.l10n.t("Select which builds use the files"),
    items: [
      { label: vscode.l10n.t("This Build"), description: `${projectName}: ${buildName}`, scope: "build" as const },
      { label: vscode.l10n.t("Whole Project"), description: vscode.l10n.t("All builds of {0}", projectName), scope: "project" as const },
    ],
  });
  return pick?.scope;
}

/** Also follows builds in a terminal. Every build of Zephyr IDE updates .vscode/compile_commands.json. */
function refreshAfterBuilds(context: vscode.ExtensionContext, view: BuildFilesView): void {
  const watcher = vscode.workspace.createFileSystemWatcher("**/{compile_commands.json,*.elf,*.hex,*.bin}");
  let timer: ReturnType<typeof setTimeout> | undefined;
  // A build writes several of these files in a row.
  const refresh = () => {
    clearTimeout(timer);
    timer = setTimeout(() => view.refresh(), 500);
  };
  context.subscriptions.push(watcher, watcher.onDidCreate(refresh), watcher.onDidChange(refresh), watcher.onDidDelete(refresh),
    { dispose: () => clearTimeout(timer) });
}

/** Rows of the Projects view with an action that still runs. */
const busyRows = new Set<string>();
