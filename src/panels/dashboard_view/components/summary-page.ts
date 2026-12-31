/*
Copyright 2026 mylonics 
Author Rijesh Augustine
SPDX-License-Identifier: Apache-2.0
*/

import { panelText } from "../../webview_shared/panel-text";
import { html, nothing } from "lit";
import { customElement, property } from "lit/decorators.js";
import { ZephyrLitElement } from "../../webview_shared/lit-base";
import { renderLoading, renderPageHeader } from "../../webview_shared/page-elements";
import type { DashboardSummary } from "../dashboard-data";

type Region = keyof DashboardSummary["memorySummary"];

const REGIONS: [region: Region, label: string, color: string][] = [
  ["text", panelText("Text (Code)"), "var(--vscode-charts-blue)"],
  ["rodata", panelText("Read-Only Data"), "var(--vscode-charts-purple)"],
  ["rwdata", panelText("Read/Write Data"), "var(--vscode-charts-orange)"],
  ["bss", panelText("BSS (Zero Init)"), "var(--vscode-charts-green)"],
  ["other", panelText("Other"), "var(--vscode-descriptionForeground)"],
];

@customElement("summary-page")
export class SummaryPage extends ZephyrLitElement {
  @property({ attribute: false }) data!: DashboardSummary;
  /** True while a background memory refresh is in progress. */
  @property({ type: Boolean }) refreshing = false;

  private _formatBytes(bytes: number): string {
    if (bytes < 1024) { return `${bytes} B`; }
    if (bytes < 1024 * 1024) { return `${(bytes / 1024).toFixed(1)} KB`; }
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  private _renderSection(title: string, rows: [label: string, value: string | undefined | null][], before: unknown = nothing) {
    return html`
      <section class="section">
        <div class="section-header"><h2>${title}</h2></div>
        <div class="card">
          ${before}
          <dl class="detail-list">
            ${rows.map(([label, value]) => value ? html`<dt>${label}</dt><dd>${value}</dd>` : nothing)}
          </dl>
        </div>
      </section>`;
  }

  /** The sizes of the ELF sections. */
  private _renderMemory() {
    const { memorySummary: sizes, binSize, romTotal } = this.data;
    const total = REGIONS.reduce((sum, [region]) => sum + sizes[region], 0);
    if (total === 0) {
      return this._renderSection(panelText("Memory Summary"), [[panelText("Bin Size"), binSize]], this.refreshing
        ? renderLoading(panelText("Generating symbol table…"))
        : html`<p class="empty-hint">${panelText("No symbol size data available. Click Refresh on the Memory page to generate it.")}</p>`);
    }
    const percent = (size: number, of: number) => ((size * 100) / of).toFixed(1);
    const romUsed = sizes.text + sizes.rodata;
    return html`
      <section class="section">
        <div class="section-header"><h2>${panelText("Memory Summary")}</h2></div>
        <div class="card">
          <div class="memory-bar" role="img" aria-label="${panelText("Memory breakdown")}">
            ${REGIONS.filter(([region]) => sizes[region] > 0).map(([region, label, color]) => html`
              <span style="width:${(sizes[region] * 100) / total}%;background-color:${color}"
                title="${panelText("{0}: {1} bytes ({2}%)", label, sizes[region].toLocaleString(), percent(sizes[region], total))}"></span>`)}
          </div>
          <dl class="detail-list">
            ${REGIONS.map(([region, label, color]) => html`
              <dt><span class="swatch" style="background-color:${color}"></span>${label}</dt>
              <dd title="${sizes[region].toLocaleString()} B">${this._formatBytes(sizes[region])} <span class="hint">${percent(sizes[region], total)}%</span></dd>`)}
            ${binSize ? html`<dt>${panelText("Bin Size")}</dt><dd>${binSize}</dd>` : nothing}
            ${romTotal > 0 ? html`
              <dt>${panelText("ROM Used")}</dt>
              <dd>${panelText("{0}% of {1}", percent(romUsed, romTotal), this._formatBytes(romTotal))}</dd>` : nothing}
          </dl>
        </div>
      </section>`;
  }

  render() {
    if (!this.data) { return nothing; }
    const { zephyrVersion, board, application, elfDate, toolchain, outputDir, command } = this.data;
    return html`
      ${renderPageHeader({ title: panelText("Build Summary") })}
      ${this._renderSection(panelText("Build Attributes"), [
        [panelText("Zephyr Version"), zephyrVersion],
        [panelText("Board"), board],
        [panelText("Application"), application],
        [panelText("Date"), elfDate],
        [panelText("Toolchain"), toolchain],
      ])}
      ${this._renderSection(panelText("Build Command"), [
        [panelText("Output Directory"), outputDir],
        [panelText("Command"), command],
      ])}
      ${this._renderMemory()}
    `;
  }
}
