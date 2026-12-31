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
import { renderIcon } from "../../webview_shared/page-elements";
import type { WebviewTestDetails } from "../project-build-data";

@customElement("test-section")
export class TestSection extends ZephyrLitElement {
  @property({ type: Object }) testDetails!: WebviewTestDetails;
  @property() projectName = "";
  /** The action that runs now, if any. */
  @property() activeAction: string | null = null;

  render() {
    const t = this.testDetails;
    if (!t) { return nothing; }

    const target = { project: this.projectName, test: t.name };
    const running = this.activeAction === "runTest";
    const row = (label: string, value: unknown) => value ? html`<dt>${label}</dt><dd>${value}</dd>` : nothing;
    return html`
      <section class="card card-flush">
        <div class="card-header">
          <h2 class="card-title">${renderIcon("beaker")}${t.name}</h2>
          <div class="button-row">
            <vscode-button icon=${running ? "loading" : "play"} ?icon-spin=${running} ?disabled=${this.activeAction !== null}
              @click=${() => this.postCommand("runTest", target)}>${panelText("Run Tests")}</vscode-button>
            <vscode-button icon-only icon="trash" title="${panelText("Remove Test")}" ?disabled=${this.activeAction !== null}
              @click=${() => this.postCommand("removeTest", target)}></vscode-button>
          </div>
        </div>
        <dl class="detail-list">
          ${row(panelText("Platform"), t.platform)}
          ${row(panelText("Board"), t.board)}
          ${row(panelText("Tests"), t.tests.length ? t.tests.join(", ") : panelText("none"))}
          ${row(panelText("Arguments"), t.args && html`<code>${t.args}</code>`)}
          ${row(panelText("Serial Port"), t.serialPort)}
          ${row(panelText("Serial Baud"), t.serialBaud)}
        </dl>
      </section>
    `;
  }
}
