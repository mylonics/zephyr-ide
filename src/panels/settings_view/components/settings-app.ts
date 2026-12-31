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

import { panelParts, panelText } from "../../webview_shared/panel-text";
import { html, nothing } from "lit";
import { live } from "lit/directives/live.js";
import { customElement, state } from "lit/decorators.js";
import { ZephyrLitElement } from "../../webview_shared/lit-base";
import { renderBadge, renderIcon, renderLoading, renderPageHeader } from "../../webview_shared/page-elements";

interface SettingState {
  key: string;
  label: string;
  description: string;
  type: "boolean" | "string" | "enum";
  defaultValue: boolean | string | null;
  options: { value: string; label: string }[] | null;
  pathType: "folder" | null;
  currentValue: boolean | string | null;
  scope: "default" | "user" | "workspace";
  userValue: boolean | string | null;
  workspaceValue: boolean | string | null;
  hasUserValue: boolean;
  hasWorkspaceValue: boolean;
}

function formatValue(value: boolean | string | null): string {
  if (value === null || value === undefined) { return panelText("(not set)"); }
  if (typeof value === "boolean") { return value ? "true" : "false"; }
  return `"${value}"`;
}

@customElement("settings-app")
export class SettingsApp extends ZephyrLitElement {
  @state() private _settings: SettingState[] = [];
  /** The Windows environment check only applies when the extension host runs on Windows */
  @state() private _isWindows = false;
  /** The scope that the user has selected, by key. */
  @state() private _targetScopes: Record<string, string> = {};

  connectedCallback() {
    super.connectedCallback();
    window.addEventListener("message", this._onMessage);
    this.vscodeApi.postMessage({ command: "ready" });
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    window.removeEventListener("message", this._onMessage);
  }

  private _onMessage = (event: MessageEvent) => {
    const msg = event.data;
    switch (msg.command) {
      case "updateSettings":
        this._settings = msg.settings;
        this._isWindows = msg.isWindows === true;
        break;
      case "folderSelected":
        this._handleFolderSelected(msg.key, msg.path);
        break;
    }
  };

  private _handleFolderSelected(key: string, folderPath: string) {
    const setting = this._settings.find(s => s.key === key);
    if (setting) { this._update(setting, folderPath); }
  }

  /** The scope that is shown for a setting, and that its changes are saved to. */
  private _targetScope(setting: SettingState): string {
    return this._targetScopes[setting.key] ?? (setting.scope === "default" ? "workspace" : setting.scope);
  }

  private _update(setting: SettingState, value: boolean | string | null) {
    if (typeof value === "string") { value = value.trim() || null; }
    this.vscodeApi.postMessage({ command: "updateSetting", key: setting.key, value, scope: this._targetScope(setting) });
  }

  private _onScopeChanged(setting: SettingState, scope: string) {
    this._targetScopes = { ...this._targetScopes, [setting.key]: scope };
    if (setting.scope !== "default") { this._update(setting, setting.currentValue); }
  }

  render() {
    const header = renderPageHeader({
      title: panelText("Settings"),
      onOverview: () => this.postCommand("openSetupPanel"),
      subtitle: panelText("Configure Zephyr IDE extension settings. Changes are saved automatically. Use the scope selector to choose whether a setting applies to this workspace only or to all workspaces (User)."),
      actions: html`
        ${this._isWindows ? html`
          <vscode-button secondary icon="pulse" @click=${() => this.postCommand("checkWindowsEnvironment")}>${panelText("Check Windows Environment")}</vscode-button>` : nothing}
        <vscode-button secondary icon="gear" @click=${() => this.postCommand("openVsCodeSettings")}>${panelText("Open in VS Code Settings")}</vscode-button>`,
    });
    if (this._settings.length === 0) {
      return html`<div class="container">${header}${renderLoading()}</div>`;
    }

    const sections: { title: string; settings: SettingState[] }[] = [
      {
        title: panelText("Directory Settings"),
        settings: this._settings.filter(s =>
          s.type === "string" && s.key !== "zephyr-ide.scaCustomVariant"),
      },
      {
        title: panelText("General Settings"),
        settings: this._settings.filter(s => [
          "zephyr-ide.activeViewKconfigButton",
          "zephyr-ide.projectViewKconfigButton",
          "zephyr-ide.automaticProjectSelection",
          "zephyr-ide.buildBeforeFlash",
          "zephyr-ide.separateBuildDebugProfile",
        ].includes(s.key)),
      },
      {
        title: panelText("Status Bar"),
        settings: this._settings.filter(s => s.key.startsWith("zephyr-ide.statusBar.")),
      },
      {
        title: panelText("Active Project View"),
        settings: this._settings.filter(s => s.key.startsWith("zephyr-ide.activeProjectPanel.")),
      },
      {
        title: panelText("West Update Settings"),
        settings: this._settings.filter(s => [
          "zephyr-ide.westNarrowUpdate",
          "zephyr-ide.westKeepDescendants",
          "zephyr-ide.westZephyrExport",
          "zephyr-ide.missingModules",
        ].includes(s.key)),
      },
      {
        title: panelText("Workspace & Tooling"),
        settings: this._settings.filter(s => [
          ...(this._isWindows ? ["zephyr-ide.checkEnvironmentOnStartup"] : []),
          "zephyr-ide.suppressWorkspaceWarning",
          "zephyr-ide.disableZephyrBaseInjection",
          "zephyr-ide.useClangd",
          "zephyr-ide.compileCommandsMode",
        ].includes(s.key)),
      },
      {
        title: panelText("Static Code Analysis"),
        settings: this._settings.filter(s => [
          "zephyr-ide.scaVariant",
          "zephyr-ide.scaCustomVariant",
        ].includes(s.key)),
      },
    ].filter(section => section.settings.length > 0);

    return html`
      <div class="container">
        ${header}
        ${sections.map(section => html`
          <section class="section">
            <div class="section-header"><h2>${section.title}</h2></div>
            <div class="card card-flush">${section.settings.map(setting => this._renderSetting(setting))}</div>
          </section>`)}
        <section class="section">
          <div class="section-header">
            <h2>${panelText("Build Output Logging")}</h2>
            <vscode-button secondary icon="project" @click=${() => this.postCommand("openBuildSettings")}>${panelText("Configure Build Logging")}</vscode-button>
          </div>
          <p class="hint">${panelParts(panelText("{0} and {1} are per-build settings in {2}, not User or Workspace extension preferences. Select a build in the Project Details panel and expand Build Output Logging to edit them."),
            html`<code>saveBuildLog</code>`, html`<code>buildLogDir</code>`, html`<code>zephyr-ide.json</code>`)}</p>
        </section>
      </div>
    `;
  }

  private _renderSetting(setting: SettingState) {
    const scopes = {
      default: renderBadge(panelText("Default")),
      user: renderBadge(panelText("User"), "info"),
      workspace: renderBadge(panelText("Workspace"), "info"),
    };
    return html`
      <div class="setting-row" data-key=${setting.key}>
        <div class="setting-info">
          <h3 class="card-title">${setting.label} ${scopes[setting.scope]}</h3>
          <p class="hint">${setting.description}</p>
          ${this._renderOverride(setting)}
        </div>
        <div class="button-row ${setting.type === "string" ? "is-wide" : ""}">
          ${this._renderControl(setting)}
          <vscode-single-select class="setting-scope" label=${panelText("Scope")} .value=${live(this._targetScope(setting))}
            @change=${(e: Event) => this._onScopeChanged(setting, (e.target as HTMLSelectElement).value)}>
            <vscode-option value="workspace">${panelText("Workspace")}</vscode-option>
            <vscode-option value="user">${panelText("User")}</vscode-option>
          </vscode-single-select>
          <vscode-button icon-only icon="discard" title="${panelText("Reset to default")}" ?disabled=${setting.scope === "default"}
            @click=${() => this.postCommand("resetSetting", { key: setting.key })}></vscode-button>
        </div>
      </div>`;
  }

  private _renderControl(setting: SettingState) {
    const { type, label, currentValue, defaultValue, options, pathType, key } = setting;
    if (type === "boolean") {
      return html`
        <vscode-checkbox label=${panelText("Enabled")} aria-label=${label} .checked=${live(!!currentValue)}
          @change=${(e: Event) => this._update(setting, (e.target as HTMLInputElement).checked)}></vscode-checkbox>`;
    }
    if (type === "enum") {
      return html`
        <vscode-single-select label=${label} .value=${live(String(currentValue ?? defaultValue ?? ""))}
          @change=${(e: Event) => this._update(setting, (e.target as HTMLSelectElement).value)}>
          ${options?.map(option => html`<vscode-option value=${option.value}>${option.label}</vscode-option>`)}
        </vscode-single-select>`;
    }
    return html`
      <vscode-textfield label=${label} .value=${live(String(currentValue ?? ""))}
        placeholder=${pathType ? panelText("Not set (using default)") : panelText("Not set")}
        @change=${(e: Event) => this._update(setting, (e.target as HTMLInputElement).value)}></vscode-textfield>
      ${pathType ? html`
        <vscode-button secondary icon="folder-opened" title="${panelText("Browse for folder")}"
          @click=${() => this.postCommand("browseFolder", { key })}>${panelText("Browse…")}</vscode-button>` : nothing}`;
  }

  /** Says which value wins when both scopes have one. */
  private _renderOverride(setting: SettingState) {
    if (!setting.hasWorkspaceValue) { return nothing; }
    if (this._targetScope(setting) === "user") {
      return html`
        <p class="hint-warning">${renderIcon("warning")}
          ${panelText("A workspace setting ({0}) overrides this user value. Changes to the user setting will not take effect in this workspace.", formatValue(setting.workspaceValue))}</p>`;
    }
    return setting.hasUserValue ? html`
      <p class="hint">${panelText("User: {0} | Workspace: {1} (workspace wins)", formatValue(setting.userValue), formatValue(setting.workspaceValue))}</p>` : nothing;
  }
}
