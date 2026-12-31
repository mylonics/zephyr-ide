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
    const { toolsAvailable, sdkInstalled, sdkVersion } = this.globalConfig;
    const row = (label: string, icon: string, command: string, description?: string, context?: string) =>
      new SidebarItem(label, icon, undefined, { command, description, context });

    return [
      row(vscode.l10n.t("Overview"), "home", "zephyr-ide.open-setup-panel"),
      row(vscode.l10n.t("Host Tools"), "tools", "zephyr-ide.open-host-tools-panel",
        toolsAvailable ? vscode.l10n.t("Ready") : vscode.l10n.t("Setup Required")),
      row("Zephyr SDK", "package", "zephyr-ide.open-sdk-panel",
        !sdkInstalled ? vscode.l10n.t("Not Installed") : sdkVersion ? `v${sdkVersion}` : vscode.l10n.t("Installed")),
      row(vscode.l10n.t("Workspace Setup"), "folder-opened", "zephyr-ide.open-workspace-panel",
        isActiveWorkspaceInitialized(this.wsConfig) ? vscode.l10n.t("Initialized") : vscode.l10n.t("Setup Required")),
      row(vscode.l10n.t("West Update"), "sync", "zephyr-ide.west-update",
        this.wsConfig.activeSetupState?.westUpdated ? vscode.l10n.t("Updated") : vscode.l10n.t("Not Updated"), "westUpdate"),
      row(vscode.l10n.t("Runner Profiles"), "chip", "zephyr-ide.open-runner-profile-panel"),
    ];
  }
}
