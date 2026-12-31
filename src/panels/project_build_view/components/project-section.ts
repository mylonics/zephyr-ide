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
import { renderIcon } from "../../webview_shared/page-elements";
import type { WebviewProjectInfo, WebviewVariableCommandInfo } from "../project-build-data";
import { CollapsibleSectionsElement } from "./collapsible-sections";

import "./config-file-group";
import "./variables-table";

@customElement("project-section")
export class ProjectSection extends CollapsibleSectionsElement {
  @property({ type: Object }) projectInfo!: WebviewProjectInfo;
  @property({ type: Object }) projectVars: Record<string, string> = {};
  @property({ type: Array }) variableCommands: WebviewVariableCommandInfo[] = [];

  render() {
    const info = this.projectInfo;
    if (!info) { return nothing; }

    const openFile = (file: string) => html`<button type="button" class="link-button" @click=${() => this.postCommand("openFile", { file })}>${file}</button>`;
    const names = (list: string[]) => list.length ? list.join(", ") : panelText("none");
    return html`
      <section class="card card-flush">
        <div class="card-header">
          <h2 class="card-title">${renderIcon("project")}${info.name}</h2>
          <div class="button-row">
            <vscode-button secondary icon="add" @click=${() => this.postCommand("addBuild", { project: info.name })}>${panelText("Add Build")}</vscode-button>
            <vscode-button secondary icon="beaker" @click=${() => this.postCommand("addTest", { project: info.name })}>${panelText("Add Test")}</vscode-button>
          </div>
        </div>
        <dl class="detail-list">
          <dt>${panelText("Path")}</dt>
          <dd><button type="button" class="link-button" title=${info.absPath} @click=${() => this.postCommand("openFolder", { file: info.absPath })}>${info.relPath}</button></dd>
          <dt>${panelText("Main Source")}</dt>
          <dd>${info.mainSourceFile ? openFile(info.mainSourceFile) : panelText("not found")}</dd>
          ${info.cmakeFile ? html`<dt>${panelText("CMakeLists.txt")}</dt><dd>${openFile(info.cmakeFile)}</dd>` : nothing}
          <dt>${panelText("Builds")}</dt><dd>${names(info.buildNames)}</dd>
          <dt>${panelText("Tests")}</dt><dd>${names(info.testNames)}</dd>
        </dl>
        ${this.renderSection("project-config", panelText("Configuration Files"),
          panelText("{0} Kconfig, {1} overlay", info.confFiles.config.length, info.confFiles.overlay.length),
          () => html`<config-file-group .files=${info.confFiles}></config-file-group>`)}
        ${this.renderSection("project-variables", panelText("Variables"),
          panelText("{0} set", Object.keys(this.projectVars).length),
          () => html`<variables-table .projectName=${info.name} .vars=${this.projectVars} .commands=${this.variableCommands}></variables-table>`)}
      </section>
    `;
  }
}
