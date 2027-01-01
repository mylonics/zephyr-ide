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
import { getEffectiveActiveProfileName, getResolvedTestConfig, ResolvedProjectBuild, resolveActiveProject, resolveActiveProjectBuild } from "../project_utilities/project";
import { DebugMode, resolveEffectiveDebugBind, resolveEffectiveFlashBind } from "../project_utilities/debug-bind-resolution";
import { formatBindLabel } from "../project_utilities/runner_profiles";
import { WorkspaceConfig } from "../setup_utilities/types";
import { SidebarItem, SidebarView } from "./SidebarView";

export type RunnerAction = "flash" | DebugMode;

/** An action on the active project; the data says which runner it uses, if any. */
export type ActiveProjectItem = SidebarItem<RunnerAction | undefined>;

/** The active project and build, to put next to a title. Not in the title: VS Code changes the capitals of titles. */
export function activeProjectName(wsConfig: WorkspaceConfig): string | undefined {
  const build = resolveActiveProjectBuild(wsConfig);
  return build ? `${build.projectName}: ${build.buildName}` : resolveActiveProject(wsConfig)?.projectName;
}

/** The actions to build, flash, debug and test the active project. */
export class ActiveProjectView extends SidebarView<RunnerAction | undefined> {
  constructor(context: vscode.ExtensionContext, wsConfig: WorkspaceConfig) {
    super("zephyrIdeActiveProject", context, wsConfig);
  }

  protected getDescription(): string | undefined {
    return activeProjectName(this.wsConfig);
  }

  protected createItems(): ActiveProjectItem[] {
    const resolvedProject = resolveActiveProject(this.wsConfig);
    if (!resolvedProject) { return []; }
    const build = resolveActiveProjectBuild(this.wsConfig);
    const buildName = build?.buildName ?? vscode.l10n.t("None");
    const settings = vscode.workspace.getConfiguration("zephyr-ide.activeProjectPanel");
    const shows = (name: string) => !!settings.get<boolean>(name);

    // An action without a row of its own gets a button on a related row. The
    // conditions in package.json look for these endings.
    const button = (name: string, context: string) => shows(name) ? "" : context;
    const kconfig = button("showBuildDashboard", ".withKconfig");

    const items: ActiveProjectItem[] = [];
    const add = (label: string, icon: string, command: string, context: string, description: string, action?: RunnerAction) =>
      items.push(new SidebarItem(label, icon, action, { command, context: `activeProject.${context}`, description }));
    const addRunnerAction = (label: string, icon: string, command: string, context: string, action: RunnerAction) =>
      add(label, icon, command, context, this.runnerLabel(build, action), action);

    if (shows("showBuildPristine")) {
      add(vscode.l10n.t("Build Pristine"), "debug-rerun", "zephyr-ide.build-pristine", `buildPristine${kconfig}`, buildName);
    }
    if (shows("showBuild")) {
      add(vscode.l10n.t("Build"), "play", "zephyr-ide.build", `build${button("showBuildPristine", ".withPristine")}${kconfig}`, buildName);
    }
    if (shows("showFlash")) {
      addRunnerAction(vscode.l10n.t("Flash"), "zap", "zephyr-ide.flash", `flash${button("showBuildFlash", ".withBuildFlash")}`, "flash");
    }
    if (shows("showBuildFlash")) {
      addRunnerAction(vscode.l10n.t("Build and Flash"), "cloud-upload", "zephyr-ide.build-flash", "buildFlash", "flash");
    }
    if (shows("showDebug")) {
      addRunnerAction(vscode.l10n.t("Debug"), "debug-alt", "zephyr-ide.debug", `debug${button("showBuildDebug", ".withBuildDebug")}`, "debug");
    }
    if (shows("showBuildDebug")) {
      addRunnerAction(vscode.l10n.t("Build and Debug"), "debug-all", "zephyr-ide.build-debug", "buildDebug", "build-debug");
    }
    if (shows("showAttach")) {
      addRunnerAction(vscode.l10n.t("Attach"), "debug-console", "zephyr-ide.debug-attach", "debugAttach", "attach");
    }
    if (Object.keys(resolvedProject.project.twisterConfigs ?? {}).length > 0) {
      add(vscode.l10n.t("Run Tests"), "beaker", "zephyr-ide.run-test", "twisterRun",
        getResolvedTestConfig(this.wsConfig, resolvedProject)?.name ?? vscode.l10n.t("None"));
    }
    if (shows("showBuildDashboard")) {
      add(vscode.l10n.t("Build Dashboard"), "dashboard", "zephyr-ide.run-dashboard", "buildDashboard", buildName);
    }
    return items;
  }

  /** What the action will run, and whether that is only set on this computer. */
  private runnerLabel(build: ResolvedProjectBuild | undefined, action: RunnerAction): string {
    if (!build) { return vscode.l10n.t("None"); }
    const { bind, override, source } = action === "flash"
      ? resolveEffectiveFlashBind(this.wsConfig, build)
      : resolveEffectiveDebugBind(this.wsConfig, build, action);
    const label = formatBindLabel(bind, override);
    if (source === "local") { return vscode.l10n.t("{0} (local bind)", label); }
    return source === "profile" && getEffectiveActiveProfileName(this.wsConfig, build).scope === "local"
      ? vscode.l10n.t("{0} (local)", label) : label;
  }
}
