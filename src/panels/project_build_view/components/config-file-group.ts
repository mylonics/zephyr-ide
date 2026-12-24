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
import { html, nothing } from "lit";
import { customElement, property } from "lit/decorators.js";
import { ZephyrLitElement } from "../../webview_shared/lit-base";
import type { WebviewConfigFileEntry } from "../project-build-data";

@customElement("config-file-group")
export class ConfigFileGroup extends ZephyrLitElement {
  @property() idPrefix = "";
  @property({ type: Boolean }) isProject = false;
  /** Build these files belong to (unset for project-level files). Sent with
   *  every add/remove/toggle so the host never falls back to the active build. */
  @property() buildName = "";
  @property({ type: Array }) kconfigFiles: WebviewConfigFileEntry[] = [];
  @property() kconfigAddCmd = "";
  @property() kconfigRemoveCmd = "";
  @property({ type: Array }) overlayFiles: WebviewConfigFileEntry[] = [];
  @property() overlayAddCmd = "";
  @property() overlayRemoveCmd = "";

  private _buildTarget(): Record<string, string> {
    return !this.isProject && this.buildName ? { build: this.buildName } : {};
  }

  private _renderFileList(
    files: WebviewConfigFileEntry[],
    groupId: string,
    addCmd: string,
    removeCmd: string,
    isKConfig: boolean,
    addLabel: string,
  ) {
    return html`
      <div class="config-tab-body">
        <div class="config-tab-header-row">
          <span class="config-tab-col-extra">${panelText("Type")}</span>
          <span class="config-tab-col-file">${panelText("File")}</span>
          <vscode-button class="config-tab-add-button" secondary icon="add" title=${addLabel}
            @click=${() => this.postCommand(addCmd, { group: groupId, ...this._buildTarget() })}>
            ${addLabel}
          </vscode-button>
        </div>
        <vscode-scrollable class="config-file-scroll">
          ${files.length === 0
        ? html`<div class="file-list-empty">${panelText("No files configured")}</div>`
        : files.map(
          (entry) => html`
                  <div class="file-list-item">
                    <vscode-button class="file-mode-button" secondary
                      title=${entry.extra ? panelText("Currently used as an extra file. Click to use as an override.") : panelText("Currently used as an override. Click to use as an extra file.")}
                      @click=${() => this.postCommand("toggleFileExtra", {
            file: entry.path,
            group: groupId,
            isKConfig: isKConfig ? "true" : "false",
            isProject: this.isProject ? "true" : "false",
            extra: entry.extra ? "false" : "true",
            ...this._buildTarget(),
          })}>
                      ${entry.extra ? panelText("Extra") : panelText("Override")}
                    </vscode-button>
                    <span class="file-name" title=${entry.path}
                      @click=${() => this.postCommand("openFile", { file: entry.path })}>
                      ${entry.path}
                    </span>
                    <vscode-button class="file-remove-button" appearance="icon" icon-only icon="trash" title="${panelText("Remove")}"
                      @click=${() => this.postCommand(removeCmd, {
            file: entry.path,
            extra: entry.extra ? "true" : "false",
            group: groupId,
            ...this._buildTarget(),
          })}>
                    </vscode-button>
                  </div>
                `,
        )}
        </vscode-scrollable>
      </div>
    `;
  }

  render() {
    const kconfigGroupId = `kconfig-${this.idPrefix}`;
    const overlayGroupId = `overlay-${this.idPrefix}`;

    return html`
      <div class="config-group">
        <vscode-tabs>
          <vscode-tab-header slot="header">${panelText("Kconfig Files")}</vscode-tab-header>
          <vscode-tab-panel>
            ${this._renderFileList(this.kconfigFiles, kconfigGroupId, this.kconfigAddCmd, this.kconfigRemoveCmd, true, panelText("Add Kconfig"))}
          </vscode-tab-panel>
          <vscode-tab-header slot="header">${panelText("Devicetree Overlay Files")}</vscode-tab-header>
          <vscode-tab-panel>
            ${this._renderFileList(this.overlayFiles, overlayGroupId, this.overlayAddCmd, this.overlayRemoveCmd, false, panelText("Add Overlay"))}
          </vscode-tab-panel>
        </vscode-tabs>
      </div>
    `;
  }
}
