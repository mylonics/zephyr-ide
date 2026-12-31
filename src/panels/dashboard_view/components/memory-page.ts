/*
Copyright 2026 mylonics
Author Rijesh Augustine
SPDX-License-Identifier: Apache-2.0
*/

import { panelText } from "../../webview_shared/panel-text";
import { html, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { live } from "lit/directives/live.js";
import { ZephyrLitElement } from "../../webview_shared/lit-base";
import { renderEmptyState, renderLoading, renderPageHeader } from "../../webview_shared/page-elements";
import { renderViewTabs, type ViewTab } from "./dashboard-elements";
import type { DashboardMemory, DashboardMemoryReport, DashboardMemoryNode } from "../dashboard-data";

import "./memory/sunburst-chart";
import "./memory/memory-tree-table";
import { filterKeys } from "./memory/memory-utils";

type Tab = "all" | "ram" | "rom";

const TABS: (ViewTab<Tab> & { description: string })[] = [
  { id: "all", label: panelText("Total"), description: panelText("All memory regions combined") },
  { id: "ram", label: "RAM", description: panelText("SRAM — BSS (zero-init globals), data (initialized globals), and stack/heap") },
  { id: "rom", label: "ROM", description: panelText("Flash — text (code), rodata (const data), and other non-volatile sections") },
];

@customElement("memory-page")
export class MemoryPage extends ZephyrLitElement {
  @property({ attribute: false }) data: DashboardMemory | undefined;
  @property({ type: Boolean }) refreshing = false;
  @property({ type: String }) errorMessage: string | undefined;

  @state() private _tab: Tab = "ram";
  @state() private _query = "";
  @state() private _selectedKey = "";
  @state() private _hideSunburst = false;

  // Cache the synthetic root per report reference.  When the same report
  // object is rendered again (e.g. refreshing spinner clears but data didn't
  // change) the sunburst receives the same root reference, so Lit's dirty
  // check skips the update and _focusKey / tree expansion are preserved.
  private _rootCache = new WeakMap<DashboardMemoryReport, DashboardMemoryNode>();

  private _getRoot(report: DashboardMemoryReport): DashboardMemoryNode {
    if (this._rootCache.has(report)) { return this._rootCache.get(report)!; }
    const root: DashboardMemoryNode = report.tree.length === 1
      ? report.tree[0]
      : {
        expanded: true,
        data: { name: "All", size: report.size, displaySize: `${report.size} B` },
        children: report.tree,
      };
    this._rootCache.set(report, root);
    return root;
  }

  private _selectTab(tab: Tab) {
    if (this._tab === tab) { return; }
    this._tab = tab;
    this._selectedKey = "";
    this._query = "";
  }

  private _onSearchInput(e: Event) {
    const t = e.target as HTMLInputElement | { value?: string };
    this._query = (t.value ?? "").trim();
  }

  private _onRefreshClick() {
    this.dispatchEvent(new CustomEvent("refresh-memory", { bubbles: true, composed: true }));
  }

  private _onTreeSelect = (e: Event) => {
    const ev = e as CustomEvent<{ key: string }>;
    this._selectedKey = ev.detail.key;
  };

  private _onArcSelect = (e: Event) => {
    const ev = e as CustomEvent<{ key: string }>;
    this._selectedKey = ev.detail.key;
  };

  private _onRowDrill = (e: Event) => {
    const ev = e as CustomEvent<{ key: string }>;
    const key = ev.detail?.key;
    if (!key) { return; }
    this._selectedKey = key;
    const sunburst = this.querySelector("memory-sunburst") as (HTMLElement & { focusKey(k: string): void }) | null;
    sunburst?.focusKey(key);
  };

  private _onOpenSymbol = (e: Event) => {
    const ev = e as CustomEvent<{ identifier: string }>;
    if (ev.detail?.identifier) {
      this.dispatchEvent(new CustomEvent("open-symbol", {
        detail: { path: ev.detail.identifier },
        bubbles: true,
        composed: true,
      }));
    }
  };

  private _renderTabs() {
    const diagram = this._hideSunburst ? panelText("Show sunburst diagram") : panelText("Hide sunburst diagram");
    return html`
      ${renderViewTabs(TABS, this._tab, tab => this._selectTab(tab), html`
        <vscode-textfield label="${panelText("Search symbols…")}" placeholder="${panelText("Search symbols…")}" .value=${live(this._query)} @input=${this._onSearchInput}>
          <vscode-icon slot="content-before" name="search"></vscode-icon>
        </vscode-textfield>
        <vscode-button icon-only icon=${this._hideSunburst ? "pie-chart" : "layout-sidebar-left-off"} title=${diagram}
          @click=${() => { this._hideSunburst = !this._hideSunburst; }}></vscode-button>`)}
      <p class="hint">${TABS.find(tab => tab.id === this._tab)!.description}</p>`;
  }

  private _renderEmpty() {
    if (this.refreshing) { return renderLoading(panelText("Generating memory report…")); }
    return this.errorMessage
      ? renderEmptyState("warning", this.errorMessage, {
        actions: html`<vscode-button icon="refresh" @click=${this._onRefreshClick}>${panelText("Retry")}</vscode-button>`,
      })
      : renderEmptyState("graph", panelText("No Memory Report"), {
        actions: html`<vscode-button icon="refresh" @click=${this._onRefreshClick}>${panelText("Generate Report")}</vscode-button>`,
      });
  }

  private _renderReport(report: DashboardMemoryReport) {
    const root = this._getRoot(report);
    const tree = report.tree;
    const visible = this._query ? filterKeys(tree, this._query) : undefined;

    return html`
      <div class="memory-layout ${this._hideSunburst ? "no-sunburst" : ""}">
        ${this._hideSunburst
        ? nothing
        : html`
              <div class="card">
                <memory-sunburst
                  .root=${root}
                  .selectedKey=${this._selectedKey}
                  .visibleKeys=${visible}
                  regionLabel=${this._tab === "ram" ? "RAM" : this._tab === "rom" ? "ROM" : panelText("All")}
                  @arc-select=${this._onArcSelect}
                  @arc-open=${this._onOpenSymbol}
                ></memory-sunburst>
              </div>
            `}
        <div class="card card-flush memory-tree-card">
          <memory-tree-table
            .tree=${tree}
            .total=${report.size}
            .selectedKey=${this._selectedKey}
            .query=${this._query}
            @row-select=${this._onTreeSelect}
            @row-drill=${this._onRowDrill}
            @row-open=${this._onOpenSymbol}
          ></memory-tree-table>
        </div>
      </div>
    `;
  }

  render() {
    const report = this.data ? this.data[this._tab] : null;
    return html`
      ${renderPageHeader({
        title: panelText("Memory Report"),
        actions: html`
          <vscode-button secondary icon=${this.refreshing ? "loading" : "refresh"} ?icon-spin=${this.refreshing} ?disabled=${this.refreshing}
            title="${panelText("Re-run RAM/ROM report")}" @click=${this._onRefreshClick}>${panelText("Refresh")}</vscode-button>`,
      })}
      ${report ? html`${this._renderTabs()}${this._renderReport(report)}` : this._renderEmpty()}
    `;
  }
}
