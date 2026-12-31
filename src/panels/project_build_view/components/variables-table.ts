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
import { live } from "lit/directives/live.js";
import { customElement, property, state } from "lit/decorators.js";
import { ZephyrLitElement } from "../../webview_shared/lit-base";
import type { WebviewVariableCommandInfo } from "../project-build-data";

import "./variables-help";

/** The variables of a project, or of a build when `buildName` is set. */
@customElement("variables-table")
export class VariablesTable extends ZephyrLitElement {
  @property() projectName = "";
  @property() buildName = "";
  @property({ type: Object }) vars: Record<string, string> = {};
  @property({ type: Array }) commands: WebviewVariableCommandInfo[] = [];

  @state() private _addKey = "";
  @state() private _addValue = "";
  @state() private _helpVisible = false;

  private _post(command: "upsertVariable" | "removeVariable", data: Record<string, string>) {
    this.postCommand(command, {
      level: this.buildName ? "build" : "project",
      project: this.projectName,
      ...(this.buildName ? { build: this.buildName } : {}),
      ...data,
    });
  }

  private _change(originalKey: string, key: string, value: string) {
    if (key.trim()) { this._post("upsertVariable", { key, value, originalKey }); }
    this.requestUpdate(); // Shows the old name again if it was cleared.
  }

  private _add() {
    if (!this._addKey.trim()) { return; }
    this._post("upsertVariable", { key: this._addKey, value: this._addValue, originalKey: "" });
    this._addKey = "";
    this._addValue = "";
  }

  private _onAddKeydown = (e: KeyboardEvent) => {
    if (e.key === "Enter") { this._add(); }
  };

  render() {
    const value = (e: Event) => (e.target as HTMLInputElement).value;
    return html`
      <div class="input-rows">
        ${Object.entries(this.vars).map(([k, v]) => html`
          <div class="input-row">
            <vscode-textfield class="variable-name" label=${panelText("Variable")} .value=${live(k)} @change=${(e: Event) => this._change(k, value(e), v)}></vscode-textfield>
            <vscode-textfield label=${panelText("Value")} .value=${live(v)} @change=${(e: Event) => this._change(k, k, value(e))}></vscode-textfield>
            <vscode-button icon-only icon="trash" title="${panelText("Remove")}" @click=${() => this._post("removeVariable", { key: k })}></vscode-button>
          </div>`)}
        <div class="input-row" @keydown=${this._onAddKeydown}>
          <vscode-textfield class="variable-name" label=${panelText("New variable name")} placeholder="${panelText("New variable name")}"
            .value=${live(this._addKey)} @input=${(e: Event) => { this._addKey = value(e); }}></vscode-textfield>
          <vscode-textfield label=${panelText("Value")} placeholder="${panelText("Value")}"
            .value=${live(this._addValue)} @input=${(e: Event) => { this._addValue = value(e); }}></vscode-textfield>
          <vscode-button icon-only icon="add" title="${panelText("Add variable")}" @click=${() => this._add()}></vscode-button>
        </div>
      </div>
      <button type="button" class="link-button hint" aria-expanded=${this._helpVisible ? "true" : "false"}
        @click=${() => { this._helpVisible = !this._helpVisible; }}>${panelText("Variable help")}</button>
      ${this._helpVisible ? html`<variables-help .commands=${this.commands}></variables-help>` : nothing}
    `;
  }
}
