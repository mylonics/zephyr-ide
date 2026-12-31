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
import { getEffectiveActiveProfileName, ProjectConfig } from "../project_utilities/project";
import { BuildConfig, formatBoard } from "../project_utilities/build_selector";
import { WorkspaceConfig } from "../setup_utilities/types";
import { SidebarItem, SidebarView } from "./SidebarView";

/** The project, build or test that a row stands for. */
export interface ProjectRow {
  project: string;
  build?: string;
  test?: string;
}

export type ProjectTreeItem = SidebarItem<ProjectRow>;

/** All projects with their builds and tests. */
export class ProjectTreeView extends SidebarView<ProjectRow> {
  constructor(context: vscode.ExtensionContext, wsConfig: WorkspaceConfig) {
    super("zephyrIdeProjects", context, wsConfig);
  }

  protected createItems(): ProjectTreeItem[] {
    return Object.entries(this.wsConfig.projects).map(([name, project]) => this.projectItem(name, project));
  }

  private projectItem(project: string, { buildConfigs = {}, twisterConfigs = {} }: ProjectConfig): ProjectTreeItem {
    const active = project === this.wsConfig.activeProject;
    const state = this.wsConfig.projectStates[project];
    const children = [
      ...Object.entries(buildConfigs).map(([name, build]) =>
        this.buildItem(project, name, build, active && state?.activeBuildConfig === name)),
      ...Object.entries(twisterConfigs).map(([test, { platform }]) =>
        this.selectableItem(test, "beaker", { project, test }, "testItem", active && state?.activeTwisterConfig === test, { description: platform })),
    ];
    if (children.length === 0) {
      children.push(new SidebarItem(vscode.l10n.t("Add Build"), "add", { project }, { rowCommand: "zephyr-ide.tree-view.add-build" }));
    }
    return this.selectableItem(project, active ? "folder-opened" : "folder", { project }, "projectItem", active, { children });
  }

  private buildItem(project: string, name: string, build: BuildConfig, active: boolean): ProjectTreeItem {
    return this.selectableItem(name, "project", { project, build: name }, "buildItem", active,
      { description: formatBoard(build), children: [this.profileItem(project, name, build)] });
  }

  /** A row that becomes the active project, build or test when it is clicked. */
  private selectableItem(label: string, icon: string, row: ProjectRow, context: string, active: boolean,
    options: { description?: string; children?: ProjectTreeItem[] }): ProjectTreeItem {
    return new SidebarItem(label, icon, row, {
      ...options, context, active,
      id: JSON.stringify(row),
      rowCommand: active ? undefined : "zephyr-ide.tree-view.select",
    });
  }

  private profileItem(project: string, buildName: string, build: BuildConfig): ProjectTreeItem {
    const { name, scope } = getEffectiveActiveProfileName(this.wsConfig,
      { projectName: project, project: this.wsConfig.projects[project], buildName, build });
    const local = scope === "local";
    const label = name ?? vscode.l10n.t("None");
    const tooltip = [
      vscode.l10n.t("Click to set the runner profile for everyone who uses this workspace."),
      vscode.l10n.t("$(edit) sets it for you only."),
    ];
    if (local) {
      tooltip.push(vscode.l10n.t("This profile is set for you only. $(save) saves it to the workspace, $(discard) returns to the workspace profile."));
    }
    return new SidebarItem(local ? vscode.l10n.t("{0} (local)", label) : label, "chip", { project, build: buildName }, {
      // The buttons to save or discard only make sense for a local profile.
      context: local ? "buildProfileItem.local" : "buildProfileItem",
      tooltip: new vscode.MarkdownString(tooltip.join("\n\n"), true),
      rowCommand: "zephyr-ide.tree-view.set-workspace-build-profile",
    });
  }
}
