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

import { panelText } from "../../webview_shared/panel-text";
import { html } from "lit";
import { live } from "lit/directives/live.js";
import { customElement, property } from "lit/decorators.js";
import { ZephyrLitElement } from "../../webview_shared/lit-base";
import type { WebviewConfigFileEntry, WebviewConfigFiles } from "../project-build-data";

/** The Kconfig and devicetree overlay files of a project, or of a build when `buildName` is set. */
@customElement("config-file-group")
export class ConfigFileGroup extends ZephyrLitElement {
  @property() buildName = "";
  @property({ type: Object }) files: WebviewConfigFiles = { config: [], overlay: [] };

  private _renderFiles(files: WebviewConfigFileEntry[], isKConfig: boolean, addLabel: string) {
    const build = this.buildName;
    const suffix = `${build ? "Build" : "Project"}${isKConfig ? "Config" : "Overlay"}File`;
    return html`
      ${files.length === 0 ? html`<p class="empty-hint">${panelText("No files configured")}</p>` : html`
        <table class="data-table">
          <thead><tr><th>${panelText("File")}</th><th>${panelText("Type")}</th><th></th></tr></thead>
          <tbody>
            ${files.map(({ path, extra }) => html`
              <tr>
                <td class="is-main"><button type="button" class="link-button" title=${path} @click=${() => this.postCommand("openFile", { file: path })}>${path}</button></td>
                <td>
                  <vscode-single-select label=${panelText("Type")} title=${panelText("Override files replace the default files. Extra files are added to them.")}
                    .value=${live(extra ? "extra" : "override")}
                    @change=${(e: Event) => this.postCommand("toggleFileExtra", {
                      file: path, build,
                      isKConfig: String(isKConfig),
                      isProject: String(!build),
                      extra: String((e.target as HTMLSelectElement).value === "extra"),
                    })}>
                    <vscode-option value="override">${panelText("Override")}</vscode-option>
                    <vscode-option value="extra">${panelText("Extra")}</vscode-option>
                  </vscode-single-select>
                </td>
                <td>
                  <vscode-button icon-only icon="trash" title="${panelText("Remove")}"
                    @click=${() => this.postCommand(`remove${suffix}`, { file: path, build, extra: String(!!extra) })}></vscode-button>
                </td>
              </tr>`)}
          </tbody>
        </table>`}
      <vscode-button class="add-button" secondary icon="add" @click=${() => this.postCommand(`add${suffix}`, { build })}>${addLabel}</vscode-button>
    `;
  }

  render() {
    return html`
      <vscode-tabs>
        <vscode-tab-header slot="header">${panelText("Kconfig Files")}</vscode-tab-header>
        <vscode-tab-panel>${this._renderFiles(this.files.config, true, panelText("Add Kconfig"))}</vscode-tab-panel>
        <vscode-tab-header slot="header">${panelText("Devicetree Overlay Files")}</vscode-tab-header>
        <vscode-tab-panel>${this._renderFiles(this.files.overlay, false, panelText("Add Overlay"))}</vscode-tab-panel>
      </vscode-tabs>
    `;
  }
}
