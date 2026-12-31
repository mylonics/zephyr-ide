/*
Copyright 2026 mylonics 
Author Rijesh Augustine
SPDX-License-Identifier: Apache-2.0
*/

import { panelText } from "../../webview_shared/panel-text";
import { html, nothing, type TemplateResult } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { ZephyrLitElement } from "../../webview_shared/lit-base";
import { renderBadge, renderEmptyState, renderIcon, renderPageHeader } from "../../webview_shared/page-elements";
import { baseName, renderSourceFiles, renderViewTabs } from "./dashboard-elements";
import type { DashboardDts } from "../dashboard-data";

// ── Types ──────────────────────────────────────────────────────────────────

interface DtsNodeInfo {
  name: string;
  path: string;
  labels: string[];
  filename: string | null;
  lineno: number | null;
  compatible: string | null;
  status: string | null;
  children: DtsNodeInfo[];
}

// ── Parser ─────────────────────────────────────────────────────────────────

function parseDtsSource(source: string): DtsNodeInfo | null {
  // Match: /* node 'PATH' defined in FILE:LINENO */
  const re = /\/\* node '([^']+)' defined in ([^*:]+):(\d+) \*\//g;

  interface Meta {
    path: string;
    filename: string;
    lineno: number;
    commentIdx: number;
    commentEndIdx: number;
  }

  const metas: Meta[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) {
    metas.push({
      path: m[1],
      filename: m[2].trim(),
      lineno: parseInt(m[3], 10),
      commentIdx: m.index,
      commentEndIdx: m.index + m[0].length,
    });
  }
  if (metas.length === 0) { return null; }

  // Build node objects
  const nodeMap = new Map<string, DtsNodeInfo>();
  for (const meta of metas) {
    const parts = meta.path === '/' ? [] : meta.path.split('/').filter(Boolean);
    const name = parts.length > 0 ? parts[parts.length - 1] : '/';
    nodeMap.set(meta.path, {
      name,
      path: meta.path,
      labels: [],
      filename: meta.filename,
      lineno: meta.lineno,
      compatible: null,
      status: null,
      children: [],
    });
  }

  // Connect parent → child
  for (const meta of metas) {
    if (meta.path === '/') { continue; }
    const lastSlash = meta.path.lastIndexOf('/');
    const parentPath = lastSlash <= 0 ? '/' : meta.path.substring(0, lastSlash);
    const parent = nodeMap.get(parentPath);
    const child = nodeMap.get(meta.path);
    if (parent && child) { parent.children.push(child); }
  }

  // Extract labels and key properties for each node
  for (const meta of metas) {
    const node = nodeMap.get(meta.path)!;

    // The declaration sits between the comment end and the opening brace
    const braceIdx = source.indexOf('{', meta.commentEndIdx);
    if (braceIdx < 0) { continue; }

    const decl = source.substring(meta.commentEndIdx, braceIdx);
    // Labels look like "label:" identifiers before the node name
    const labelRe = /\b([a-zA-Z_][a-zA-Z0-9_]*)\s*:/g;
    let lm: RegExpExecArray | null;
    while ((lm = labelRe.exec(decl)) !== null) { node.labels.push(lm[1]); }

    // Property section ends where the first direct child comment starts
    const childMetas = metas.filter(cm => {
      if (cm.path === meta.path) { return false; }
      const cmLastSlash = cm.path.lastIndexOf('/');
      const cmParent = cmLastSlash <= 0 ? '/' : cm.path.substring(0, cmLastSlash);
      return cmParent === meta.path && cm.commentIdx > braceIdx;
    });

    let propEnd: number;
    if (childMetas.length > 0) {
      propEnd = Math.min(...childMetas.map(cm => cm.commentIdx));
    } else {
      // Leaf node — find matching closing brace
      propEnd = source.length;
      let depth = 0;
      for (let i = braceIdx; i < source.length; i++) {
        const ch = source[i];
        if (ch === '"') {
          i++;
          while (i < source.length && source[i] !== '"') {
            if (source[i] === '\\') { i++; }
            i++;
          }
        } else if (ch === '{') {
          depth++;
        } else if (ch === '}') {
          if (--depth === 0) { propEnd = i; break; }
        }
      }
    }

    const props = source.substring(braceIdx + 1, propEnd);
    const compatM = props.match(/\bcompatible\s*=\s*"([^"]+)"/);
    if (compatM) { node.compatible = compatM[1]; }
    const statusM = props.match(/\bstatus\s*=\s*"([^"]+)"/);
    if (statusM) { node.status = statusM[1]; }
  }

  return nodeMap.get('/') ?? null;
}

// ── Component ──────────────────────────────────────────────────────────────

@customElement("dts-page")
export class DtsPage extends ZephyrLitElement {
  @property({ attribute: false }) data!: DashboardDts;

  @state() private _activeTab: 'browser' | 'source' = 'browser';
  @state() private _expanded = new Set<string>(['/']);
  @state() private _tree: DtsNodeInfo | null = null;
  @state() private _sourceFilesOpen = false;

  override updated(changed: Map<PropertyKey, unknown>) {
    super.updated(changed);
    if (changed.has('data')) {
      this._tree = this.data?.source ? parseDtsSource(this.data.source) : null;
      this._expanded = new Set(['/']);
    }
  }

  private _toggle(path: string) {
    const next = new Set(this._expanded);
    if (next.has(path)) { next.delete(path); } else { next.add(path); }
    this._expanded = next;
  }

  private _openSource(filename: string | null, lineno: number | null) {
    if (!filename) { return; }
    this.dispatchEvent(new CustomEvent('open-symbol', {
      detail: { path: filename, line: lineno ?? undefined },
      bubbles: true,
      composed: true,
    }));
  }

  /** Recursively build a flat array of <tr> TemplateResults for the tbody. */
  private _rows(node: DtsNodeInfo, depth: number): TemplateResult[] {
    const { path, filename, lineno, compatible, status } = node;
    const expanded = this._expanded.has(path);
    const hasKids = node.children.length > 0;
    const name = html`<code>${node.name}</code>${node.labels.map(label => renderBadge(label))}`;

    const row = html`
      <tr class=${status === "disabled" ? "is-disabled" : ""}>
        <td style="padding-inline-start:${10 + depth * 16}px">
          ${hasKids ? html`
            <button type="button" class="tree-toggle" aria-expanded=${expanded ? "true" : "false"} @click=${() => this._toggle(path)}>
              ${renderIcon(expanded ? "chevron-down" : "chevron-right")}${name}
            </button>` : html`<span class="tree-toggle is-leaf">${name}</span>`}
        </td>
        <td>${compatible ? html`<code>${compatible}</code>` : nothing}</td>
        <td>${status ? renderBadge(status, status === "okay" ? "success" : "neutral") : nothing}</td>
        <td>${filename ? html`<button type="button" class="link-button" title="${filename}:${lineno ?? ""}"
          @click=${() => this._openSource(filename, lineno)}>${baseName(filename)}:${lineno}</button>` : nothing}</td>
      </tr>`;
    return [row, ...(expanded ? node.children.flatMap(child => this._rows(child, depth + 1)) : [])];
  }

  render() {
    if (!this.data) { return nothing; }
    const { sourcePath, sourceFiles } = this.data;
    return html`
      ${renderPageHeader({
        title: panelText("Devicetree"),
        subtitle: sourcePath ? html`<button type="button" class="link-button" @click=${() => this._openSource(sourcePath, null)}>${sourcePath}</button>` : undefined,
      })}
      ${renderSourceFiles(panelText("Devicetree Sources"), sourceFiles, this._sourceFilesOpen,
        () => { this._sourceFilesOpen = !this._sourceFilesOpen; }, path => this._openSource(path, null))}
      ${renderViewTabs([
        { id: "browser", label: panelText("Browser") },
        { id: "source", label: panelText("Source") },
      ], this._activeTab, tab => { this._activeTab = tab; })}
      ${this._activeTab === "browser" ? this._renderBrowser() : this._renderSource()}
    `;
  }

  private _renderBrowser() {
    if (!this._tree) { return renderEmptyState("circuit-board", panelText("No Devicetree Data")); }
    return html`
      <div class="table-scroll">
        <table class="data-table dts-tree">
          <thead>
            <tr>
              <th>${panelText("Node")}</th>
              <th>${panelText("Compatible")}</th>
              <th>${panelText("Status")}</th>
              <th>${panelText("Source")}</th>
            </tr>
          </thead>
          <tbody>${this._rows(this._tree, 0)}</tbody>
        </table>
      </div>`;
  }

  private _renderSource() {
    return this.data.source ? html`<pre class="text-viewer">${this.data.source}</pre>`
      : renderEmptyState("circuit-board", panelText("No Devicetree Source"));
  }
}
