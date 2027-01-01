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
import * as fs from "fs-extra";
import * as path from "upath";
import { WorkspaceConfig, GlobalConfig, formatZephyrVersion } from "../setup_utilities/types";
import { compareWorkspacePathsByLocality, canonicalizePath } from "../utilities/utils";
import { SidebarItem, SidebarView } from "./SidebarView";

/** A west workspace; the data is its path. */
export type WestWorkspaceItem = SidebarItem<string>;

/** The west workspaces that Zephyr IDE knows, the one of the open folder first. */
export class WestWorkspaceView extends SidebarView<string> {
  constructor(context: vscode.ExtensionContext, wsConfig: WorkspaceConfig, private readonly globalConfig: GlobalConfig) {
    super("zephyrIdeWestWorkspaces", context, wsConfig);
  }

  protected createItems(): WestWorkspaceItem[] {
    return westWorkspaceItems(this.wsConfig, this.globalConfig);
  }
}

export function westWorkspaceItems(wsConfig: WorkspaceConfig, globalConfig: GlobalConfig): WestWorkspaceItem[] {
  // The same folder can be registered twice, with and without a slash at the end.
  const paths = new Map<string, string>();
  for (const installPath in globalConfig.setupStateDictionary) {
    const canonical = canonicalizePath(installPath);
    if (!paths.has(canonical)) { paths.set(canonical, installPath); }
  }
  const { rootPath } = wsConfig;
  const sorted = [...paths.values()];
  if (rootPath) { sorted.sort((a, b) => compareWorkspacePathsByLocality(rootPath, a, b)); }
  return sorted.map(installPath => workspaceRow(wsConfig, globalConfig, installPath));
}

function workspaceRow(wsConfig: WorkspaceConfig, globalConfig: GlobalConfig, installPath: string): WestWorkspaceItem {
  const activePath = wsConfig.activeSetupState?.setupPath;
  const active = !!activePath && canonicalizePath(activePath) === canonicalizePath(installPath);
  const version = globalConfig.setupStateDictionary?.[installPath].zephyrVersion;
  const row = (icon: string, context: string, description: string) =>
    new SidebarItem(path.basename(installPath), icon, installPath, { id: installPath, tooltip: installPath, active, context, description });

  if (!fs.pathExistsSync(installPath)) {
    return row("error", "westWorkspace.invalid", vscode.l10n.t("Path no longer exists"));
  }
  return row(active ? "folder-opened" : "folder", active ? "westWorkspace.active" : "westWorkspace.inactive",
    version ? `Zephyr ${formatZephyrVersion(version)}` : vscode.l10n.t("West workspace"));
}
