/*
Copyright 2026 mylonics 
Author Rijesh Augustine
SPDX-License-Identifier: Apache-2.0
*/

import { panelText, panelParts } from "../../webview_shared/panel-text";
import { html, nothing } from "lit";
import { customElement, property } from "lit/decorators.js";
import { ZephyrLitElement } from "../../webview_shared/lit-base";
import { renderEmptyState, renderPageHeader } from "../../webview_shared/page-elements";
import type { DashboardElfStats } from "../dashboard-data";

@customElement("elfstats-page")
export class ElfStatsPage extends ZephyrLitElement {
  @property({ attribute: false }) data!: DashboardElfStats;

  render() {
    if (!this.data) { return nothing; }
    const { path, contents } = this.data;
    return html`
      ${renderPageHeader({
        title: panelText("ELF Stats"),
        subtitle: html`<button type="button" class="link-button" @click=${() => this.postCommand("openMemorySymbol", { path })}>${path}</button>`,
      })}
      ${contents ? html`<pre class="text-viewer">${contents}</pre>` : renderEmptyState("file-binary", panelText("No ELF Stats"), {
        text: panelParts(panelText("The {0} file is generated during a normal build."), html`<code>zephyr.stat</code>`),
      })}
    `;
  }
}
