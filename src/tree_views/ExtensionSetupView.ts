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
import { WorkspaceConfig, GlobalConfig, isActiveWorkspaceInitialized } from "../setup_utilities/types";
import { SidebarItem, SidebarView } from "./SidebarView";

/** The setup pages, each with its state. */
export class ExtensionSetupView extends SidebarView {
  constructor(context: vscode.ExtensionContext, wsConfig: WorkspaceConfig, private readonly globalConfig: GlobalConfig) {
    super("zephyrIdeExtensionSetup", context, wsConfig);
  }

  protected createItems(): SidebarItem[] {
    return setupPages(this.wsConfig, this.globalConfig).map(page => page.item);
  }
}

/** The setup pages, and whether something still has to be done in them before a project can be built. */
export function setupPages(wsConfig: WorkspaceConfig, globalConfig: GlobalConfig): { item: SidebarItem; incomplete: boolean }[] {
  const { toolsAvailable, sdkInstalled, sdkVersion } = globalConfig;
  const initialized = isActiveWorkspaceInitialized(wsConfig);
  const westUpdated = wsConfig.activeSetupState?.westUpdated;
  const page = (label: string, icon: string, command: string, complete = true, description?: string, context?: string) =>
    ({ item: new SidebarItem(label, icon, undefined, { command, description, context }), incomplete: !complete });

  return [
    page(vscode.l10n.t("Overview"), "home", "zephyr-ide.open-setup-panel"),
    page(vscode.l10n.t("Host Tools"), "tools", "zephyr-ide.open-host-tools-panel", !!toolsAvailable,
      toolsAvailable ? vscode.l10n.t("Ready") : vscode.l10n.t("Setup Required")),
    page("Zephyr SDK", "package", "zephyr-ide.open-sdk-panel", !!sdkInstalled,
      !sdkInstalled ? vscode.l10n.t("Not Installed") : sdkVersion ? `v${sdkVersion}` : vscode.l10n.t("Installed")),
    page(vscode.l10n.t("Workspace Setup"), "folder-opened", "zephyr-ide.open-workspace-panel", initialized,
      initialized ? vscode.l10n.t("Initialized") : vscode.l10n.t("Setup Required")),
    page(vscode.l10n.t("West Update"), "sync", "zephyr-ide.west-update", !!westUpdated,
      westUpdated ? vscode.l10n.t("Updated") : vscode.l10n.t("Not Updated"), "westUpdate"),
    page(vscode.l10n.t("Runner Profiles"), "chip", "zephyr-ide.open-runner-profile-panel"),
  ];
}
