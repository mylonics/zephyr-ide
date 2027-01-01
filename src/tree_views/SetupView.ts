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
import { WorkspaceConfig, GlobalConfig, formatZephyrVersion } from "../setup_utilities/types";
import { setupPages } from "./ExtensionSetupView";
import { SidebarItem, SidebarView } from "./SidebarView";
import { westWorkspaceItems } from "./WestWorkspaceView";

/** A setup page, or a west workspace with its path as data. */
export type SetupItem = SidebarItem<string | undefined>;

export type SetupStatus = "ready" | "incomplete";

/** Whether anything is left to set up. package.json shows the view for the one or the other. */
export function getSetupStatus(wsConfig: WorkspaceConfig, globalConfig: GlobalConfig): SetupStatus {
  return setupPages(wsConfig, globalConfig).some(page => page.incomplete) ? "incomplete" : "ready";
}

/**
 * The setup pages and west workspaces in one view, for the "build-files" layout.
 *
 * An extension can't open or close its views. So there are two of them, and one
 * is shown at a time: the one for "ready" starts closed, the other one open. VS
 * Code remembers for each whether the user opened or closed it.
 */
export class SetupView extends SidebarView<string | undefined> {
  constructor(private readonly status: SetupStatus, context: vscode.ExtensionContext, wsConfig: WorkspaceConfig, private readonly globalConfig: GlobalConfig) {
    super(status === "ready" ? "zephyrIdeSetupReady" : "zephyrIdeSetupIncomplete", context, wsConfig);
  }

  /** The version is in the title because a closed view has no description. */
  protected getTitle(): string | undefined {
    const version = this.wsConfig.activeSetupState?.zephyrVersion;
    return this.status === "ready" && version ? vscode.l10n.t("Setup: Zephyr {0}", formatZephyrVersion(version)) : undefined;
  }

  protected createItems(): SetupItem[] {
    const pages = setupPages(this.wsConfig, this.globalConfig);
    const incomplete = pages.filter(page => page.incomplete).map(page => page.item);
    for (const item of incomplete) {
      item.iconPath = new vscode.ThemeIcon("warning", new vscode.ThemeColor("list.warningForeground"));
    }
    const complete = pages.filter(page => !page.incomplete).map(page => page.item);
    return [
      ...this.workspacesItem(),
      ...incomplete,
      new SidebarItem(vscode.l10n.t("Tools and Setup"), "tools", undefined, {
        id: "pages",
        description: incomplete.length === 0 ? vscode.l10n.t("Ready") : undefined,
        // What is left to do is above this row.
        startsClosed: incomplete.length > 0,
        children: complete,
      }),
    ];
  }

  /** The active workspace, with all workspaces below it to switch to another one. */
  private workspacesItem(): SetupItem[] {
    const workspaces = westWorkspaceItems(this.wsConfig, this.globalConfig);
    if (workspaces.length === 0) { return []; }
    const active = workspaces.find(workspace => workspace.contextValue === "westWorkspace.active");
    return [new SidebarItem(active ? String(active.label) : vscode.l10n.t("West Workspaces"), active ? "folder-opened" : "folder", undefined, {
      id: "workspaces",
      description: active ? String(active.description) : undefined,
      tooltip: active?.data,
      startsClosed: !!active,
      children: workspaces,
    })];
  }
}
