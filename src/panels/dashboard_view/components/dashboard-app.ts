/*
Copyright 2026 mylonics 
Author Rijesh Augustine
SPDX-License-Identifier: Apache-2.0
*/

import { panelText } from "../../webview_shared/panel-text";
import { html, nothing } from "lit";
import { customElement, state } from "lit/decorators.js";
import { ZephyrLitElement } from "../../webview_shared/lit-base";
import { renderIcon, renderLoading, renderNotice } from "../../webview_shared/page-elements";
import type {
  DashboardData,
  DashboardDts,
  DashboardElfStats,
  DashboardKconfigEntry,
  DashboardMemory,
  DashboardSummary,
  DashboardSysInit,
} from "../dashboard-data";

import "./summary-page";
import "./memory-page";
import "./kconfig-page";
import "./sysinit-page";
import "./dts-page";
import "./elfstats-page";

type PageId = "summary" | "memory" | "kconfig" | "sysinit" | "dts" | "elfstats";

const PAGES: { id: PageId; label: string; icon: string }[] = [
  { id: "summary", label: panelText("Build Summary"), icon: "info" },
  { id: "memory", label: panelText("Memory Report"), icon: "graph" },
  { id: "kconfig", label: "Kconfig", icon: "settings" },
  { id: "sysinit", label: panelText("System Initialization"), icon: "list-ordered" },
  { id: "dts", label: panelText("Devicetree"), icon: "circuit-board" },
  { id: "elfstats", label: panelText("ELF Stats"), icon: "symbol-file" },
];

@customElement("dashboard-app")
export class DashboardApp extends ZephyrLitElement {
  // ---------------------------------------------------------------------------
  // Granular reactive state — Lit only re-renders the components bound to the
  // slice that changed.  A memory refresh touches _memory and _summary only.
  // ---------------------------------------------------------------------------
  @state() private _meta: DashboardData["meta"] | undefined;
  @state() private _summary: DashboardSummary | undefined;
  @state() private _memory: DashboardMemory | undefined;
  @state() private _kconfig: DashboardKconfigEntry[] | undefined;
  @state() private _kconfigSourceFiles: string[] = [];
  @state() private _sysInit: DashboardSysInit | undefined;
  @state() private _dts: DashboardDts | undefined;
  @state() private _elfStats: DashboardElfStats | undefined;

  @state() private _error: string | undefined;
  @state() private _activePage: PageId = "summary";
  // Start true so the Memory page shows a spinner immediately, before the
  // first memoryRefreshing message arrives from the extension host.
  @state() private _memoryRefreshing = true;
  @state() private _memoryError: string | undefined;
  private _memoryRefreshTimeout: ReturnType<typeof setTimeout> | undefined;

  // Start true so the Kconfig nav item shows a spinner immediately; cleared
  // when the extension signals the session is ready (or failed to start).
  @state() private _kconfigLoading = true;

  connectedCallback() {
    super.connectedCallback();
    window.addEventListener("message", this._onMessage);
    this.vscodeApi.postMessage({ command: "ready" });
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    window.removeEventListener("message", this._onMessage);
  }

  // ---------------------------------------------------------------------------
  // Message handler — assigns only the slices that changed so Lit's dirty
  // checking skips unchanged components.
  // ---------------------------------------------------------------------------
  private _onMessage = (event: MessageEvent) => {
    const msg = event.data;
    if (msg?.command === "updateContent" && msg.data) {
      const d = msg.data as DashboardData;
      this._meta = d.meta;
      this._summary = d.summary;
      this._memory = d.memory;
      this._kconfig = d.kconfig;
      this._kconfigSourceFiles = d.kconfigSourceFiles ?? [];
      this._sysInit = d.sysInit;
      this._dts = d.dts;
      this._elfStats = d.elfStats;
      this._error = undefined;
      // Do NOT clear _memoryRefreshing — a background refresh starts right
      // after updateContent; keep spinner visible until updateMemory arrives.
    } else if (msg?.command === "memoryRefreshing") {
      // Extension host has started a memory refresh — show spinner and arm
      // a safety-net timer so the UI never stays stuck if the response is lost.
      this._memoryError = undefined;
      this._memoryRefreshing = true;
      clearTimeout(this._memoryRefreshTimeout);
      this._memoryRefreshTimeout = window.setTimeout(() => {
        if (this._memoryRefreshing) {
          this._memoryRefreshing = false;
          this._memoryError = panelText("Memory refresh timed out.");
        }
      }, 5 * 60 * 1000) as unknown as ReturnType<typeof setTimeout>;
    } else if (msg?.command === "updateMemory") {
      // Only the memory slice and the summary bar update — all other pages
      // are unaffected by this state change.
      const newMemory = msg.memory as DashboardMemory;
      // Skip re-render if the data is structurally identical — avoids resetting
      // the user's sunburst focus and tree expansion while they are interacting.
      if (JSON.stringify(newMemory) !== JSON.stringify(this._memory)) {
        this._memory = newMemory;
      }
      if (msg.memorySummary && this._summary) {
        this._summary = {
          ...this._summary,
          memorySummary: msg.memorySummary as DashboardSummary["memorySummary"],
        };
      }
      // Preserve the error from the message, if any; clear the safety-net timer.
      this._memoryError = typeof msg.error === "string" ? msg.error : undefined;
      this._memoryRefreshing = false;
      clearTimeout(this._memoryRefreshTimeout);
    } else if (msg?.command === "memoryRefreshFailed") {
      this._memoryError = typeof msg.error === "string" ? msg.error : panelText("Memory refresh failed.");
      this._memoryRefreshing = false;
      clearTimeout(this._memoryRefreshTimeout);
    } else if (msg?.command === "kconfigPreloading") {
      this._kconfigLoading = true;
    } else if (msg?.command === "kconfigReady" || msg?.command === "kconfigPreloadFailed") {
      this._kconfigLoading = false;
    } else if (msg?.command === "navigateTo" && typeof msg.page === "string") {
      const pages = PAGES.map(p => p.id as string);
      if (pages.includes(msg.page)) {
        this._selectPage(msg.page as PageId);
      }
    } else if (msg?.command === "error" && typeof msg.message === "string") {
      this._error = msg.message;
    }
  };

  // ---------------------------------------------------------------------------
  // Navigation helpers
  // ---------------------------------------------------------------------------
  private _selectPage(id: PageId) {
    this._activePage = id;
  }

  private _onNavKeydown(e: KeyboardEvent, id: PageId) {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      this._selectPage(id);
    } else if (/^Arrow(?:Down|Up|Left|Right)$/.test(e.key)) {
      // The sidebar is a row in a narrow window.
      e.preventDefault();
      const idx = PAGES.findIndex((p) => p.id === id);
      const next = e.key === "ArrowDown" || e.key === "ArrowRight"
        ? PAGES[(idx + 1) % PAGES.length]
        : PAGES[(idx - 1 + PAGES.length) % PAGES.length];
      this._selectPage(next.id);
      const el = this.querySelector<HTMLElement>(`[data-page-id="${next.id}"]`);
      el?.focus();
    }
  }

  private _onRefreshMemory() {
    this.postCommand("refreshMemory");
  }

  private _onOpenSymbol = (e: Event) => {
    const ev = e as CustomEvent<{ path?: string; line?: number }>;
    if (!ev.detail?.path) { return; }
    this.vscodeApi.postMessage({
      command: "openMemorySymbol",
      path: ev.detail.path,
      ...(typeof ev.detail.line === "number" ? { line: ev.detail.line } : {}),
    });
  };

  // ---------------------------------------------------------------------------
  // Page content — each child receives only its own data slice.
  // ---------------------------------------------------------------------------
  private _renderPage() {
    switch (this._activePage) {
      case "summary":
        return this._summary
          ? html`<summary-page
              .data=${this._summary}
              .refreshing=${this._memoryRefreshing}
            ></summary-page>`
          : nothing;

      case "memory":
        return html`<memory-page
          .data=${this._memory}
          .refreshing=${this._memoryRefreshing}
          .errorMessage=${this._memoryError}
          @refresh-memory=${this._onRefreshMemory}
          @open-symbol=${this._onOpenSymbol}
        ></memory-page>`;

      case "kconfig":
        // Always render kconfig-page: it boots its own kconfiglib session and
        // falls back to the static `entries` table only if the helper fails.
        // Pass .preloaded so the page can skip the loading-screen flicker when
        // the session was warmed up in the background before the user arrived.
        return html`<kconfig-page .entries=${this._kconfig} .kconfigSourceFiles=${this._kconfigSourceFiles} .preloaded=${!this._kconfigLoading}></kconfig-page>`;

      case "sysinit":
        return this._sysInit
          ? html`<sysinit-page
              .data=${this._sysInit}
              @open-symbol=${this._onOpenSymbol}
            ></sysinit-page>`
          : nothing;

      case "dts":
        return this._dts
          ? html`<dts-page .data=${this._dts} @open-symbol=${this._onOpenSymbol}></dts-page>`
          : nothing;

      case "elfstats":
        return this._elfStats
          ? html`<elfstats-page .data=${this._elfStats}></elfstats-page>`
          : nothing;

      default:
        return nothing;
    }
  }

  // ---------------------------------------------------------------------------
  // Root render
  // ---------------------------------------------------------------------------
  render() {
    if (this._error) {
      return html`<div class="container">${renderNotice("error", this._error)}</div>`;
    }
    if (!this._meta) {
      return html`<div class="container">${renderLoading(panelText("Loading dashboard data…"))}</div>`;
    }

    const loading: Partial<Record<PageId, string>> = {
      ...(this._memoryRefreshing ? { memory: panelText("Refreshing…") } : {}),
      ...(this._kconfigLoading ? { kconfig: panelText("Loading…") } : {}),
    };
    return html`
      <div class="dashboard-layout">
        <aside class="dashboard-sidebar">
          <nav class="breadcrumb">
            <button type="button" class="link-button" @click=${() => this.postCommand("openSetupPanel")}>${panelText("Overview")}</button>
            ${renderIcon("chevron-right")}
            <span>${this._meta.projectName} / ${this._meta.buildName}</span>
          </nav>
          <ul class="dashboard-nav" role="tablist" aria-orientation="vertical" aria-label="${panelText("Dashboard sections")}">
            ${PAGES.map(({ id, label, icon }) => html`
              <li class="dashboard-nav-item" role="tab" data-page-id=${id}
                tabindex=${this._activePage === id ? "0" : "-1"}
                aria-selected=${this._activePage === id ? "true" : "false"}
                @click=${() => this._selectPage(id)}
                @keydown=${(e: KeyboardEvent) => this._onNavKeydown(e, id)}>
                ${renderIcon(icon)}
                <span class="dashboard-nav-label">${label}</span>
                ${loading[id] ? html`<span role="img" title=${loading[id]} aria-label=${loading[id]}>${renderIcon("loading", true)}</span>` : nothing}
              </li>`)}
          </ul>
        </aside>
        <main class="dashboard-content" role="tabpanel">${this._renderPage()}</main>
      </div>
    `;
  }
}
