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

/**
 * "Show Debug Configuration": opens the configuration a Debug action would
 * start for the active build, without starting it.
 */

import * as vscode from "vscode";
import { WorkspaceConfig } from "../setup_utilities/types";
import { ResolvedProjectBuild, resolveActiveProjectBuild } from "../project_utilities/project";
import { DebugMode, EffectiveDebugBind, isSeparateBuildDebugEnabled, resolveEffectiveDebugBind } from "../project_utilities/debug-bind-resolution";
import { formatBindLabel } from "../project_utilities/runner_profiles";
import { getLaunchConfigurationByName } from "../utilities/utils";
import { notifyError } from "../utilities/output";
import { showQuickPick } from "../utilities/multistepQuickPick";
import {
  createDebugConfiguration,
  getDebugWorkspaceFolder,
  ZephyrIdeDebugConfigurationProvider,
  ZEPHYR_IDE_CORTEX_DEBUG_TYPE,
  ZEPHYR_IDE_WEST_DEBUG_TYPE,
} from "./debug-provider";

export const DEBUG_PREVIEW_SCHEME = "zephyr-ide-debug";

/** Providers by the debugger type they handle. */
type Providers = Record<typeof ZEPHYR_IDE_CORTEX_DEBUG_TYPE | typeof ZEPHYR_IDE_WEST_DEBUG_TYPE, ZephyrIdeDebugConfigurationProvider>;

function describeSource(effective: EffectiveDebugBind): string {
  switch (effective.source) {
    case "local": return vscode.l10n.t("Set by: local bind on this build");
    case "profile": return vscode.l10n.t("Set by: runner profile \"{0}\"", effective.profileName ?? "");
    case "default": return vscode.l10n.t("Set by: nothing, so the board's defaults are used");
  }
}

/**
 * Describe what `mode` starts for `resolved`, as JSON with comments. Returns
 * undefined when the provider could not build a configuration; it has then
 * already told the user why.
 */
export async function describeDebugConfiguration(
  wsConfig: WorkspaceConfig,
  resolved: ResolvedProjectBuild,
  mode: DebugMode,
  providers: Providers,
): Promise<string | undefined> {
  const effective = resolveEffectiveDebugBind(wsConfig, resolved, mode);
  const { bind } = effective;
  const comments = [
    vscode.l10n.t("Build: {0}", `${resolved.projectName} / ${resolved.buildName}`),
    vscode.l10n.t("Debugger: {0}", formatBindLabel(bind, effective.override)),
    describeSource(effective),
    "",
  ];

  let config: vscode.DebugConfiguration;
  if (bind.kind === "launch") {
    const entry = await getLaunchConfigurationByName(wsConfig, bind.name);
    if (!entry) {
      notifyError("Debug", vscode.l10n.t("launch.json has no configuration named \"{0}\".", bind.name));
      return undefined;
    }
    const { workspaceFolder: _workspaceFolder, ...launchConfig } = entry;
    config = launchConfig as vscode.DebugConfiguration;
  } else {
    config = createDebugConfiguration(effective, mode);
  }

  const provider = (providers as Partial<Record<string, ZephyrIdeDebugConfigurationProvider>>)[config.type];
  if (!provider) {
    comments.push(vscode.l10n.t("This launch.json configuration is started as it is:"));
  } else {
    const preview = await provider.previewDebugConfiguration(getDebugWorkspaceFolder(wsConfig), config);
    if (!preview) { return undefined; }
    config = preview.config;
    if (preview.serverCommand) {
      comments.push(
        vscode.l10n.t("Zephyr IDE first starts this GDB server and waits for its port:"),
        `  ${preview.serverCommand.join(" ")}`,
        "",
        vscode.l10n.t("Then it starts this debug session:"));
    } else {
      comments.push(vscode.l10n.t("Zephyr IDE starts the debug session below. You can also copy it to launch.json."));
    }
  }
  return [...comments.map(line => `// ${line}`.trimEnd()), JSON.stringify(config, null, 2), ""].join("\n");
}

/** Shows debug configurations as read-only documents. */
export class DebugConfigPreview implements vscode.TextDocumentContentProvider {
  private readonly _contents = new Map<string, string>();
  private readonly _onDidChange = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this._onDidChange.event;

  constructor(
    private readonly getWorkspaceConfig: () => WorkspaceConfig,
    private readonly providers: Providers,
  ) { }

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this._contents.get(uri.toString()) ?? "";
  }

  /** Show what `mode` starts for the active build; asks for the mode when omitted. */
  async show(mode?: DebugMode): Promise<void> {
    const wsConfig = this.getWorkspaceConfig();
    const resolved = resolveActiveProjectBuild(wsConfig, { caller: "Debug" });
    if (!resolved) { return; }
    mode ??= await this.pickMode();
    if (!mode) { return; }

    const content = await describeDebugConfiguration(wsConfig, resolved, mode, this.providers);
    if (content === undefined) { return; }
    const uri = vscode.Uri.from({
      scheme: DEBUG_PREVIEW_SCHEME,
      path: `/${resolved.projectName}/${resolved.buildName} (${mode}).jsonc`,
    });
    this._contents.set(uri.toString(), content);
    this._onDidChange.fire(uri);
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri), { preview: true });
  }

  private async pickMode(): Promise<DebugMode | undefined> {
    const items: (vscode.QuickPickItem & { mode: DebugMode })[] = [
      { label: vscode.l10n.t("Debug"), mode: "debug" },
      { label: vscode.l10n.t("Debug Attach"), mode: "attach" },
    ];
    // Without the separate slot, Build and Debug starts the same as Debug.
    if (isSeparateBuildDebugEnabled()) {
      items.splice(1, 0, { label: vscode.l10n.t("Build and Debug"), mode: "build-debug" });
    }
    const pick = await showQuickPick({
      title: vscode.l10n.t("Show Debug Configuration"), placeholder: vscode.l10n.t("Select the action to show"), items,
    });
    return pick?.mode;
  }
}
