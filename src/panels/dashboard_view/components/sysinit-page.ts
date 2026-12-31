/*
Copyright 2026 mylonics 
Author Rijesh Augustine
SPDX-License-Identifier: Apache-2.0
*/

import { panelText } from "../../webview_shared/panel-text";
import { html, nothing } from "lit";
import { customElement, property } from "lit/decorators.js";
import { ZephyrLitElement } from "../../webview_shared/lit-base";
import { renderBadge, renderEmptyState, renderNotice, renderPageHeader } from "../../webview_shared/page-elements";
import { baseName } from "./dashboard-elements";
import type { DashboardSysInit } from "../dashboard-data";

/** The init levels of Zephyr, in the order in which they run. */
const LEVELS: [level: string, label: string, description: string][] = [
  ["EARLY", panelText("Early"), panelText("Before kernel services are available. Used for minimal hardware init (e.g. pinmux, clocks).")],
  ["PRE_KERNEL_1", panelText("Pre-Kernel 1"), panelText("Before the kernel scheduler starts. Interrupts are disabled.")],
  ["PRE_KERNEL_2", panelText("Pre-Kernel 2"), panelText("After PRE_KERNEL_1. Interrupts still disabled. Used for drivers that depend on PRE_KERNEL_1 devices.")],
  ["POST_KERNEL", panelText("Post-Kernel"), panelText("After the kernel scheduler starts. Interrupts are enabled. Most drivers initialize here.")],
  ["APPLICATION", panelText("Application"), panelText("After all kernel and driver init. Used by application-level subsystems.")],
  ["SMP", "SMP", panelText("Secondary CPU cores initialization (SMP builds only).")],
];

type SysInitEntry = DashboardSysInit["levels"][string][number];

@customElement("sysinit-page")
export class SysInitPage extends ZephyrLitElement {
  @property({ attribute: false }) data!: DashboardSysInit;

  render() {
    if (!this.data) { return nothing; }
    const { levels = {}, errors } = this.data;
    const unknown = Object.keys(levels).filter(level => !LEVELS.some(([known]) => known === level));
    return html`
      ${renderPageHeader({ title: panelText("System Initialization") })}
      ${errors?.length ? renderNotice("warning", errors.map(error => html`<span>${error}</span>`)) : nothing}
      ${Object.keys(levels).length === 0
        ? renderEmptyState("list-ordered", panelText("No System Initialization Data"), {
          text: panelText("Run a build first to generate ELF and map files."),
        })
        : [...LEVELS, ...unknown.map(level => [level, level, ""])].map(([level, label, description]) => this._renderLevel(label, description, levels[level] ?? []))}
    `;
  }

  private _renderLevel(label: string, description: string, entries: SysInitEntry[]) {
    const sorted = [...entries].sort((a, b) => Number(a.priority ?? 0) - Number(b.priority ?? 0) || Number(a.ordinal ?? 0) - Number(b.ordinal ?? 0));
    return html`
      <section class="section">
        <div class="section-header"><h2>${label}</h2>${entries.length ? renderBadge(entries.length) : nothing}</div>
        ${description ? html`<p class="hint">${description}</p>` : nothing}
        ${sorted.length ? html`
          <table class="data-table">
            <thead>
              <tr>
                <th class="num" title="${panelText("Priority / Ordinal")}">${panelText("Pri / Ord")}</th>
                <th>${panelText("Type")}</th>
                <th>${panelText("Name")}</th>
                <th>${panelText("Source File")}</th>
              </tr>
            </thead>
            <tbody>${sorted.map(entry => this._renderEntry(entry))}</tbody>
          </table>` : html`<p class="empty-hint">${panelText("No init functions at this level.")}</p>`}
      </section>`;
  }

  private _renderEntry({ name, priority, ordinal, path }: SysInitEntry) {
    const isDevice = name.startsWith("__device_dts_ord_");
    return html`
      <tr>
        <td class="num">${priority === null ? nothing : `${priority}${ordinal !== null ? ` / ${ordinal}` : ""}`}</td>
        <td>${isDevice ? renderBadge(panelText("Device")) : renderBadge("SYS_INIT", "info")}</td>
        <td><code>${isDevice ? name.slice("__".length) : name}</code></td>
        <td>${path ? html`<button type="button" class="link-button" title=${path}
          @click=${() => this.dispatchEvent(new CustomEvent("open-symbol", { detail: { path }, bubbles: true, composed: true }))}>${baseName(path)}</button>` : nothing}</td>
      </tr>`;
  }
}
