/*
Copyright 2026 mylonics
Author Rijesh Augustine
SPDX-License-Identifier: Apache-2.0
*/

import "@vscode-elements/elements/dist/vscode-tabs/index.js";
import "@vscode-elements/elements/dist/vscode-tab-header/index.js";
import "@vscode-elements/elements/dist/vscode-badge/index.js";
import { html, nothing } from "lit";
import { renderCollapsible } from "../../webview_shared/page-elements";

export interface ViewTab<T extends string> {
  id: T;
  label: string;
  title?: string;
  /** Shown as a counter after the label, unless it is 0. */
  count?: number;
}

/** Switches between the views of a page. `addons` are controls at the end of the bar. */
export function renderViewTabs<T extends string>(tabs: ViewTab<T>[], selected: T, onSelect: (id: T) => void, addons?: unknown) {
  return html`
    <vscode-tabs class="view-tabs" .selectedIndex=${tabs.findIndex(tab => tab.id === selected)}
      @vsc-tabs-select=${(e: CustomEvent<{ selectedIndex: number }>) => onSelect(tabs[e.detail.selectedIndex].id)}>
      ${tabs.map(({ label, title, count }) => html`
        <vscode-tab-header slot="header" title=${title ?? nothing}>${label}${count
          ? html`<vscode-badge slot="content-after" variant="counter">${count}</vscode-badge>` : nothing}</vscode-tab-header>`)}
      ${addons ? html`<div slot="addons" class="button-row">${addons}</div>` : nothing}
    </vscode-tabs>`;
}

/** The last part of a path, for either separator. */
export const baseName = (path: string) => path.split(/[\\/]/).pop() ?? path;

/** A closed list of the files that a page is built from. */
export function renderSourceFiles(title: string, paths: string[] | undefined, expanded: boolean, onToggle: () => void, onOpen: (path: string) => void) {
  // Drop duplicates, but keep the order.
  const files = [...new Map((paths ?? []).map(path => [path.replace(/\\/g, "/").toLowerCase(), path])).values()];
  if (!files.length) { return nothing; }
  return html`
    <div class="card card-flush">
      ${renderCollapsible({
        title, expanded, onToggle,
        detail: files.length,
        body: () => html`
          <ul class="file-list">
            ${files.map(path => html`
              <li><button type="button" class="link-button" title=${path} @click=${() => onOpen(path)}>${path.split(/[\\/]/).slice(-2).join("/")}</button></li>`)}
          </ul>`,
      })}
    </div>`;
}
