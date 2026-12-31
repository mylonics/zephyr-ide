/*
Copyright 2026 mylonics
Author Rijesh Augustine
SPDX-License-Identifier: Apache-2.0
*/

import { panelText, panelParts } from "../../webview_shared/panel-text";
import { html, nothing, TemplateResult } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { live } from "lit/directives/live.js";
import { ZephyrLitElement } from "../../webview_shared/lit-base";
import { renderBadge, renderEmptyState, renderIcon, renderLoading, renderNotice, renderPageHeader } from "../../webview_shared/page-elements";
import { renderSourceFiles, renderViewTabs } from "./dashboard-elements";
import type { DashboardKconfigEntry } from "../dashboard-data";

/**
 * Kconfig dashboard page — kconfiglib-backed two-pane editor.
 *
 * Architecture
 * ------------
 * Driven by the `KconfigSession` JSON-RPC bridge (see
 * `src/build_data/kconfig-session.ts`).  On mount the page asks the extension
 * for the menu tree (`kconfigTree`); the extension lazily spawns a Python
 * helper that wraps kconfiglib and returns a hierarchical node tree.  When
 * the user toggles a symbol the page issues `kconfigSet`; the response lists
 * every cascading change so the visible rows can be patched without a full
 * re-render.  When the user clicks a symbol the page issues `kconfigSymbol`
 * to populate the right-hand detail panel (help, defaults, ranges,
 * dependencies, defining files).
 *
 * Fallback
 * --------
 * If the session fails to start (no kconfiglib in venv, helper missing, or
 * Kconfig parse error) the page degrades to a flat read-only/edit table over
 * the `entries` slice from the dashboard JSON, preserving the Phase 1A
 * "save fragment" workflow.
 *
 * Phase 2 features
 * ----------------
 * - Hidden-symbol toggle (`visible` flag from helper).
 * - Choice groups rendered as a single radio cluster.
 * - Range/assignable validation in the value editor.
 * - "Changes" view with per-row reset.
 * - Direct dependencies clickable to jump within the tree.
 * - Defining-file links open the source in an editor (best-effort).
 */

// ---------------------------------------------------------------------------
// Wire types - mirror the helper response shapes (see kconfig-session.ts).
// ---------------------------------------------------------------------------

interface KconfigNode {
  id: number;
  prompt: string;
  name: string;
  type: string;
  value: string;
  visible: boolean;
  is_menu: boolean;
  is_choice: boolean;
  is_symbol: boolean;
  children?: KconfigNode[];
  direct_dep?: string;
}

interface KconfigSymbolDetail {
  name: string;
  type: string;
  prompt: string;
  help: string;
  value: string;
  user_value: string | number | null;
  visible: boolean;
  assignable_values: number[];
  direct_dependencies: string;
  defaults: { value: string; cond: string }[];
  ranges: { low: string; high: string; cond: string }[];
  defining_files: { filename: string; linenr: number; prompt: string }[];
  is_constant: boolean;
  choice: string | null;
}

interface KconfigChangeRow { name: string; old: string; new: string; }

interface KconfigSearchHit {
  name: string;
  prompt: string;
  type: string;
  value: string;
  visible: boolean;
  matched_help: boolean;
  rank: number;
}

interface KconfigSaveTarget {
  path: string;
  absPath: string;
  scope: "build" | "project";
  exists: boolean;
  /** "extra" = EXTRA_CONF_FILE; "override" = CONF_FILE (e.g. prj.conf);
   * "auto" = detected by west (build_info.yml) but not yet in confFiles. */
  kind: "extra" | "override" | "auto";
  /** True when the file is tracked in the project/build confFiles list. */
  attached: boolean;
}

/** Persisted webview state (vscodeApi.setState).  Restored across reloads of
 * the dashboard panel - per-panel scope, so each (project, build) keeps its
 * own UI state. */
interface PersistedState {
  expanded?: number[];
  selectedName?: string;
  showHidden?: boolean;
  searchHelp?: boolean;
  viewMode?: ViewMode;
  history?: string[];
  historyIndex?: number;
  /** Absolute path of the last save target picked from the in-panel menu,
   * so the next save defaults to the same file. */
  lastSaveTarget?: string;
}

type SaveStatus =
  | { kind: "idle" }
  | { kind: "saving" }
  | { kind: "saved"; path: string; count: number; rebuildRequired: boolean }
  | { kind: "error"; message: string }
  | { kind: "info"; message: string };

type ViewMode = "tree" | "changes";

@customElement("kconfig-page")
export class KconfigPage extends ZephyrLitElement {
  /** Optional fallback entries from the dashboard JSON used only when the
   * Python session is unavailable. */
  @property({ attribute: false }) entries?: DashboardKconfigEntry[];

  /** Absolute paths of every Kconfig conf file that contributed to this
   * build (from build_info.yml).  Displayed as an informational file list
   * at the top of the page so the user knows which files are in effect. */
  @property({ attribute: false }) kconfigSourceFiles?: string[];

  /** Set by the parent when the session was warmed up in the background
   * before the user navigated here.  When true the loading state shows a
   * lightweight inline spinner instead of replacing the whole page so the
   * toolbar and nav remain visible while the tree is being fetched. */
  @property({ type: Boolean }) preloaded = false;

  // --- Session-mode state --------------------------------------------------
  @state() private _treeRoot?: KconfigNode;
  @state() private _treeError?: string;
  @state() private _loading = true;
  @state() private _selectedName?: string;
  @state() private _selectedDetail?: KconfigSymbolDetail;
  @state() private _selectedDetailLoading = false;
  @state() private _selectedChoiceNode?: KconfigNode;
  @state() private _changes: KconfigChangeRow[] = [];
  @state() private _viewMode: ViewMode = "tree";
  @state() private _showHidden = false;
  @state() private _filter = "";
  /** Whether the filter input runs the helper-side `search` (incl. help body)
   * instead of the cheap client-side prompt/name match. */
  @state() private _searchHelp = false;
  /** Pending search results when `_searchHelp` is on (or filter is empty). */
  @state() private _searchHits?: KconfigSearchHit[];
  @state() private _searchTruncated = false;
  private _searchDebounce?: ReturnType<typeof setTimeout>;
  /** Monotonic counter bumped on each _setSymbol so overlapping set+tree
   * round-trips can detect when they have been superseded by a newer edit. */
  private _setGeneration = 0;
  @state() private _saveStatus: SaveStatus = { kind: "idle" };
  /** Set of node ids whose children are visually expanded. */
  @state() private _expanded: Set<number> = new Set();
  /** Symbol selection history for back/forward navigation. */
  @state() private _history: string[] = [];
  @state() private _historyIndex = -1;

  // --- Phase 1 / 2: Save menu + per-row UX --------------------------------
  /** Pre-existing extra Kconfig fragments the user can overwrite from the
   * Save menu.  Lazily fetched on first menu open and refreshed after each
   * successful save. */
  @state() private _saveTargets?: KconfigSaveTarget[];
  @state() private _saveMenuOpen = false;
  @state() private _saveTargetsLoading = false;
  /** Last save target the user picked, persisted across reloads. */
  @state() private _lastSaveTarget?: string;
  /** True while a reload (discard + re-parse) is in progress — disables all
   * interactive controls so the user cannot edit while the tree is stale. */
  @state() private _reloading = false;
  @state() private _sourceFilesOpen = false;
  /** True from when the "Build & Re-parse" button is clicked until the
   * extension posts back `kconfigExternalDone` after the build finishes. */
  @state() private _building = false;
  /** Floating right-click context menu for tree rows. */
  @state() private _contextMenu?: {
    x: number;
    y: number;
    node: KconfigNode;
    modified: boolean;
  };

  // --- Fallback (Phase 1A) state ------------------------------------------
  @state() private _fallbackEdits: Record<string, string> = {};
  @state() private _fallbackShowOnlyModified = false;

  /** Resolves to the fallback flat-table mode when the session fails. */
  @state() private _useFallback = false;

  /** Pending in-flight requestId -> resolver. */
  private _requestSeq = 1;
  private _pending = new Map<number, {
    resolve: (v: unknown) => void;
    reject: (e: Error) => void;
  }>();

  connectedCallback(): void {
    super.connectedCallback();
    window.addEventListener("message", this._onMessage);
    window.addEventListener("keydown", this._onKeydown);
    document.addEventListener("mousedown", this._onDocumentMouseDown, true);
    this._restoreState();
    void this._bootstrap();
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    window.removeEventListener("message", this._onMessage);
    window.removeEventListener("keydown", this._onKeydown);
    document.removeEventListener("mousedown", this._onDocumentMouseDown, true);
    if (this._searchDebounce) { clearTimeout(this._searchDebounce); }
  }

  /** Persist UI-only state via the VS Code webview state API.  Survives
   * panel reloads (retainContextWhenHidden + reload) but not panel close. */
  private _persistState(): void {
    const state: PersistedState = {
      expanded: Array.from(this._expanded),
      selectedName: this._selectedName,
      showHidden: this._showHidden,
      searchHelp: this._searchHelp,
      viewMode: this._viewMode,
      history: this._history,
      historyIndex: this._historyIndex,
      lastSaveTarget: this._lastSaveTarget,
    };
    try { this.vscodeApi.setState(state); } catch { /* best-effort */ }
  }

  private _restoreState(): void {
    let s: PersistedState | undefined;
    try { s = this.vscodeApi.getState() as PersistedState | undefined; } catch { /* ignore */ }
    if (!s) { return; }
    if (Array.isArray(s.expanded)) { this._expanded = new Set(s.expanded); }
    if (typeof s.showHidden === "boolean") { this._showHidden = s.showHidden; }
    if (typeof s.searchHelp === "boolean") { this._searchHelp = s.searchHelp; }
    if (s.viewMode === "tree" || s.viewMode === "changes") { this._viewMode = s.viewMode; }
    if (Array.isArray(s.history)) { this._history = s.history; }
    if (typeof s.historyIndex === "number") { this._historyIndex = s.historyIndex; }
    if (typeof s.selectedName === "string") { this._selectedName = s.selectedName; }
    if (typeof s.lastSaveTarget === "string") { this._lastSaveTarget = s.lastSaveTarget; }
  }

  /** Updates whose property change should write through to webview state. */
  protected updated(changed: Map<string, unknown>): void {
    super.updated?.(changed);
    const persistKeys = [
      "_expanded", "_selectedName", "_showHidden", "_searchHelp",
      "_viewMode", "_history", "_historyIndex", "_lastSaveTarget",
    ];
    if (persistKeys.some((k) => changed.has(k))) { this._persistState(); }

    if ((changed.has("_saveMenuOpen") && this._saveMenuOpen) || (changed.has("_contextMenu") && this._contextMenu)) {
      this.querySelector<HTMLElement>(".menu .menu-item")?.focus();
    }
    this._keepContextMenuInside();
    this._keepTreeTabStop();
  }

  /** The context menu opens at the pointer, which can be close to the edge of the window. */
  private _keepContextMenuInside(): void {
    const menu = this._contextMenu && this.querySelector<HTMLElement>(".context-menu");
    if (!menu || !this._contextMenu) { return; }
    const { width, height } = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(0, Math.min(this._contextMenu.x, window.innerWidth - width - 4))}px`;
    menu.style.top = `${Math.max(0, Math.min(this._contextMenu.y, window.innerHeight - height - 4))}px`;
  }

  // ------------------------------------------------------------------
  // Keyboard access to the tree and the menus
  // ------------------------------------------------------------------

  private get _treeRows(): HTMLElement[] {
    return [...this.querySelectorAll<HTMLElement>(".kconfig-tree-row")];
  }

  /** Tab goes to one row of the tree; the arrow keys go to the others. */
  private _keepTreeTabStop(target?: HTMLElement): void {
    const rows = this._treeRows;
    const current = target ?? rows.find(row => row.tabIndex === 0) ?? rows.find(row => row.closest(".is-selected")) ?? rows[0];
    for (const row of rows) { row.tabIndex = row === current ? 0 : -1; }
  }

  private _onTreeFocus = (e: FocusEvent) => {
    const row = e.target as HTMLElement;
    if (row.matches(".kconfig-tree-row")) { this._keepTreeTabStop(row); }
  };

  private _onTreeKeydown = (e: KeyboardEvent) => {
    const row = e.target as HTMLElement;
    // An editor in the row handles its own keys.
    if (e.altKey || !row.matches(".kconfig-tree-row")) { return; }
    const rows = this._treeRows;
    const index = rows.indexOf(row);
    const item = row.parentElement!;
    const expanded = item.getAttribute("aria-expanded");
    const id = Number(item.dataset.nodeId);
    switch (e.key) {
      case "ArrowDown": rows[index + 1]?.focus(); break;
      case "ArrowUp": rows[index - 1]?.focus(); break;
      case "ArrowRight":
        if (expanded === "false") { this._toggleExpand(id); } else if (expanded === "true") { rows[index + 1]?.focus(); }
        break;
      case "ArrowLeft":
        if (expanded === "true") { this._toggleExpand(id); } else { item.parentElement?.closest("li")?.querySelector<HTMLElement>(".kconfig-tree-row")?.focus(); }
        break;
      case "Enter":
      case " ": row.click(); break;
      default: return;
    }
    e.preventDefault();
  };

  private _onMenuKeydown = (e: KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") { return; }
    e.preventDefault();
    const items = [...(e.currentTarget as HTMLElement).querySelectorAll<HTMLElement>(".menu-item")];
    const next = items.indexOf(document.activeElement as HTMLElement) + (e.key === "ArrowDown" ? 1 : -1);
    items[(next + items.length) % items.length]?.focus();
  };

  /** Alt+Left/Right navigate history; Esc closes the menu, or clears the filter. */
  private _onKeydown = (e: KeyboardEvent) => {
    if (e.altKey && e.key === "ArrowLeft") {
      e.preventDefault();
      void this._historyBack();
    } else if (e.altKey && e.key === "ArrowRight") {
      e.preventDefault();
      void this._historyForward();
    } else if (e.key === "Escape" && (this._saveMenuOpen || this._contextMenu)) {
      this._saveMenuOpen = false;
      this._contextMenu = undefined;
    } else if (e.key === "Escape" && this._filter) {
      this._filter = "";
      this._searchHits = undefined;
    }
  };

  // ------------------------------------------------------------------
  // Message protocol (request/response over postMessage with requestId)
  // ------------------------------------------------------------------

  private _onMessage = (event: MessageEvent) => {
    const msg = event.data;
    if (!msg || typeof msg.command !== "string") { return; }

    // Phase 1A fallback save reply.
    if (msg.command === "kconfigSaveResult") {
      this._handleFallbackSaveReply(msg);
      return;
    }

    // Phase 3: external menuconfig/guiconfig finished — reload the tree and
    // .config so the dashboard matches what the user just edited.
    if (msg.command === "kconfigExternalDone") {
      const tool = typeof msg.tool === "string" ? msg.tool : "menuconfig";
      void this._reloadAfterExternal(tool);
      return;
    }

    // Generic kconfig*Result responses keyed by requestId.
    if (msg.command.endsWith("Result") && typeof msg.requestId === "number") {
      const pending = this._pending.get(msg.requestId);
      if (!pending) { return; }
      this._pending.delete(msg.requestId);
      if (msg.ok) {
        pending.resolve(msg.result);
      } else {
        pending.reject(new Error(typeof msg.error === "string" ? msg.error : panelText("Unknown error")));
      }
    }
  };

  private _request<T>(command: string, payload: Record<string, unknown> = {}): Promise<T> {
    const requestId = this._requestSeq++;
    return new Promise<T>((resolve, reject) => {
      this._pending.set(requestId, {
        resolve: resolve as (v: unknown) => void,
        reject,
      });
      this.vscodeApi.postMessage({ command, requestId, ...payload });
    });
  }

  // ------------------------------------------------------------------
  // Bootstrap
  // ------------------------------------------------------------------

  private async _bootstrap(): Promise<void> {
    this._loading = true;
    try {
      const result = await this._request<{ top_menu: KconfigNode }>("kconfigTree");
      this._treeRoot = result.top_menu;
      this._treeError = undefined;
      this._useFallback = false;
      // Start fully collapsed (persisted expansion restored by _restoreState
      // above).  Only seed the set so subsequent toggles work; the virtual
      // General group and real menus are all collapsed by default.
      // (Nothing to do — _expanded starts empty.)

      // Restore selection detail if a symbol was persisted from a previous session.
      if (this._selectedName) {
        void this._loadDetail(this._selectedName);
      }
      void this._refreshChanges();
    } catch (e) {
      this._treeError = e instanceof Error ? e.message : String(e);
      this._useFallback = !!this.entries;
    } finally {
      this._loading = false;
    }
  }

  private async _refreshChanges(): Promise<void> {
    try {
      const result = await this._request<{ changes: KconfigChangeRow[] }>("kconfigDiff");
      this._changes = result.changes ?? [];
    } catch {
      // best-effort
    }
  }

  /** Debounce-schedule a helper-side search.  Only fires when `_searchHelp`
   * is on; otherwise the cheap client-side prompt/name match is used. */
  private _scheduleSearch(): void {
    if (this._searchDebounce) { clearTimeout(this._searchDebounce); }
    if (!this._searchHelp || !this._filter) {
      this._searchHits = undefined;
      this._searchTruncated = false;
      return;
    }
    const query = this._filter;
    this._searchDebounce = setTimeout(() => { void this._runSearch(query); }, 200);
  }

  private async _runSearch(query: string): Promise<void> {
    try {
      const r = await this._request<{ hits: KconfigSearchHit[]; truncated?: boolean }>(
        "kconfigSearch",
        { query, includeHelp: true, includeHidden: this._showHidden, limit: 200 },
      );
      // Race guard: ignore stale results if the user kept typing.
      if (this._filter !== query) { return; }
      this._searchHits = r.hits;
      this._searchTruncated = !!r.truncated;
    } catch {
      // best-effort - leave _searchHits untouched
    }
  }

  // ------------------------------------------------------------------
  // Tree mutation helpers
  // ------------------------------------------------------------------

  private _isMenuLike(n: KconfigNode): boolean {
    return n.is_menu || n.is_choice || !!(n.children && n.children.length);
  }

  /** Find a symbol node by name (DFS).  Used for clickable dep links. */
  private _findNodeByName(name: string): KconfigNode | undefined {
    if (!this._treeRoot) { return undefined; }
    const stack: KconfigNode[] = [this._treeRoot];
    while (stack.length) {
      const n = stack.pop()!;
      if (n.name === name) { return n; }
      if (n.children) { for (const c of n.children) { stack.push(c); } }
    }
    return undefined;
  }

  /** Find any node by its stable Python id (DFS). */
  private _findNodeById(id: number): KconfigNode | undefined {
    if (!this._treeRoot) { return undefined; }
    const stack: KconfigNode[] = [this._treeRoot];
    while (stack.length) {
      const n = stack.pop()!;
      if (n.id === id) { return n; }
      if (n.children) { for (const c of n.children) { stack.push(c); } }
    }
    return undefined;
  }

  /** Expand all ancestors of a node so it becomes visible. */
  private _revealNode(target: KconfigNode): void {
    if (!this._treeRoot) { return; }
    const next = new Set(this._expanded);
    const path: KconfigNode[] = [];
    const walk = (n: KconfigNode): boolean => {
      if (n.id === target.id) { return true; }
      if (n.children) {
        for (const c of n.children) {
          path.push(n);
          if (walk(c)) { return true; }
          path.pop();
        }
      }
      return false;
    };
    walk(this._treeRoot);
    for (const a of path) { next.add(a.id); }
    this._expanded = next;
  }

  // ------------------------------------------------------------------
  // Symbol set / select
  // ------------------------------------------------------------------

  private async _setSymbol(name: string, value: string): Promise<void> {
    // Generation guard: rapid toggles issue overlapping set+tree round-trips.
    // Only the most recent one may write _treeRoot / detail state, otherwise a
    // slower earlier response could clobber newer values with stale data.
    const generation = ++this._setGeneration;
    try {
      const result = await this._request<{ changed: KconfigChangeRow[] }>("kconfigSet", {
        name,
        value,
      });
      const byName = new Map<string, string>();
      for (const c of result.changed) { byName.set(c.name, c.new); }
      // Re-fetch the full tree so visibility changes (symbols becoming
      // visible/hidden due to dependency changes) are reflected immediately,
      // without requiring a full reload.  Node IDs are stable within a
      // Python session so the _expanded set remains valid.
      const freshTree = await this._request<{ top_menu: KconfigNode }>("kconfigTree");
      if (generation !== this._setGeneration) { return; } // superseded
      this._treeRoot = freshTree.top_menu;
      // Refresh selected-choice node reference to point into the new tree.
      if (this._selectedChoiceNode) {
        this._selectedChoiceNode = this._findNodeById(this._selectedChoiceNode.id) ?? this._selectedChoiceNode;
      }
      // If the changed symbol is selected, refresh its detail.
      if (this._selectedName && byName.has(this._selectedName)) {
        void this._loadDetail(this._selectedName, /*silent*/ true);
      }
      void this._refreshChanges();
      if (this._saveStatus.kind === "saved" || this._saveStatus.kind === "error") {
        this._saveStatus = { kind: "idle" };
      }
    } catch (e) {
      if (generation !== this._setGeneration) { return; } // superseded
      this._saveStatus = {
        kind: "error",
        message: e instanceof Error ? e.message : String(e),
      };
    }
  }

  private async _selectSymbol(name: string, opts: { skipHistory?: boolean } = {}): Promise<void> {
    if (!name) { return; }
    if (this._selectedName !== name && !opts.skipHistory) {
      // Truncate forward history when navigating from the middle of the stack.
      const trimmed = this._history.slice(0, this._historyIndex + 1);
      trimmed.push(name);
      // Cap history length to avoid unbounded growth.
      const MAX = 50;
      this._history = trimmed.length > MAX ? trimmed.slice(trimmed.length - MAX) : trimmed;
      this._historyIndex = this._history.length - 1;
    }
    this._selectedName = name;
    this._selectedChoiceNode = undefined;
    await this._loadDetail(name);
  }

  private async _historyBack(): Promise<void> {
    if (this._historyIndex <= 0) { return; }
    this._historyIndex -= 1;
    const name = this._history[this._historyIndex];
    if (name) { await this._selectSymbol(name, { skipHistory: true }); }
  }

  private async _historyForward(): Promise<void> {
    if (this._historyIndex >= this._history.length - 1) { return; }
    this._historyIndex += 1;
    const name = this._history[this._historyIndex];
    if (name) { await this._selectSymbol(name, { skipHistory: true }); }
  }

  private async _loadDetail(name: string, silent = false): Promise<void> {
    if (!silent) { this._selectedDetailLoading = true; }
    try {
      const detail = await this._request<KconfigSymbolDetail>("kconfigSymbol", { name });
      this._selectedDetail = detail;
    } catch (e) {
      this._selectedDetail = {
        name,
        type: "",
        prompt: "",
        help: e instanceof Error ? e.message : String(e),
        value: "",
        user_value: null,
        visible: false,
        assignable_values: [],
        direct_dependencies: "",
        defaults: [],
        ranges: [],
        defining_files: [],
        is_constant: false,
        choice: null,
      };
    } finally {
      this._selectedDetailLoading = false;
    }
  }

  // ------------------------------------------------------------------
  // Toolbar actions
  // ------------------------------------------------------------------

  /** Open the save-as dialog for a NEW fragment, attaching to the given scope. */
  private async _onSaveAsNew(scope: "build" | "project" = "build"): Promise<void> {
    this._saveMenuOpen = false;
    await this._performSave("", { scope });
  }

  /** Save to an existing target — updates symbols in-place, appends new ones. */
  private async _onSaveToTarget(target: KconfigSaveTarget): Promise<void> {
    this._saveMenuOpen = false;
    this._lastSaveTarget = target.absPath;
    await this._performSave(target.absPath);
  }

  /** Per-row "Save just this symbol to <target>". */
  private async _onSaveSymbolToTarget(symbolName: string, target: KconfigSaveTarget): Promise<void> {
    this._saveMenuOpen = false;
    this._contextMenu = undefined;
    if (!symbolName) { return; }
    this._lastSaveTarget = target.absPath;
    await this._performSave(target.absPath, { symbols: [symbolName] });
  }

  /** Per-row "Save just this symbol to a new fragment". */
  private async _onSaveSymbolAsNew(symbolName: string, scope: "build" | "project"): Promise<void> {
    this._contextMenu = undefined;
    if (!symbolName) { return; }
    await this._performSave("", { scope, symbols: [symbolName] });
  }

  private async _performSave(
    target: string,
    opts: { scope?: "build" | "project"; symbols?: string[] } = {},
  ): Promise<void> {
    const dirty = opts.symbols ? opts.symbols.length : this._changes.length;
    this._saveStatus = { kind: "saving" };
    try {
      const r = await this._request<{ savedPath: string | null }>(
        "kconfigSaveAs",
        {
          minimal: true,
          target,
          scope: opts.scope ?? "build",
          symbols: opts.symbols ?? [],
        },
      );
      if (r.savedPath) {
        this._saveStatus = { kind: "saved", path: r.savedPath, count: dirty, rebuildRequired: true };
        // Save targets list may have changed (file existence flipped) — drop
        // the cache so the menu is repopulated on next open.
        this._saveTargets = undefined;
        // Clear the pending-changes list.  For a full save every change was
        // written; for a per-symbol save only those symbols were written —
        // remove just them from the list.
        if (!opts.symbols || opts.symbols.length === 0) {
          this._changes = [];
        } else {
          const saved = new Set(opts.symbols);
          this._changes = this._changes.filter((c) => !saved.has(c.name));
        }
      } else {
        // User cancelled the save dialog.
        this._saveStatus = { kind: "idle" };
      }
    } catch (e) {
      this._saveStatus = {
        kind: "error",
        message: e instanceof Error ? e.message : String(e),
      };
    }
  }

  /** Trigger a project build (pristine=true for build-pristine). */
  private _onBuild(pristine: boolean): void {
    this.vscodeApi.postMessage({ command: "build", pristine });
  }

  /** Open the saved file in the editor. */
  private _onOpenSavedFile(absPath: string): void {
    this.vscodeApi.postMessage({
      command: "openMemorySymbol",   // reuse existing extension file-open handler
      path: absPath,
    });
  }

  private async _ensureSaveTargets(): Promise<void> {
    if (this._saveTargets !== undefined || this._saveTargetsLoading) { return; }
    this._saveTargetsLoading = true;
    try {
      const r = await this._request<{ targets: KconfigSaveTarget[] }>("kconfigListSaveTargets");
      this._saveTargets = r.targets ?? [];
    } catch {
      this._saveTargets = [];
    } finally {
      this._saveTargetsLoading = false;
    }
  }

  private async _toggleSaveMenu(): Promise<void> {
    if (this._saveMenuOpen) {
      this._saveMenuOpen = false;
      return;
    }
    await this._ensureSaveTargets();
    this._saveMenuOpen = true;
  }

  /** Clicked outside the save menu / context menu: dismiss them.  Wired up
   * via `connectedCallback`. */
  private _onDocumentMouseDown = (e: MouseEvent) => {
    const target = e.target as Element;
    if (this._saveMenuOpen && !target.closest(".save-control")) { this._saveMenuOpen = false; }
    if (this._contextMenu && !target.closest(".context-menu")) { this._contextMenu = undefined; }
  };

  private async _onReload(): Promise<void> {
    this._loading = true;
    this._reloading = true;
    this._saveStatus = { kind: "idle" };
    try {
      await this._request("kconfigReload");
      const tree = await this._request<{ top_menu: KconfigNode }>("kconfigTree");
      this._treeRoot = tree.top_menu;
      this._treeError = undefined;
      this._changes = [];
      // Node ids are regenerated by the fresh Kconfig parse, so any retained
      // choice-node reference now dangles — re-resolve named choices against
      // the new tree and clear anonymous/removed ones (cannot be matched).
      if (this._selectedChoiceNode) {
        this._selectedChoiceNode = this._selectedChoiceNode.name
          ? this._findNodeByName(this._selectedChoiceNode.name)
          : undefined;
      }
      if (this._selectedName) { void this._loadDetail(this._selectedName); }
    } catch (e) {
      this._treeError = e instanceof Error ? e.message : String(e);
    } finally {
      this._loading = false;
      this._reloading = false;
    }
  }

  private _onOpenExternal(tool: "menuconfig" | "guiconfig"): void {
    this.postCommand("kconfigOpenExternal", { tool });
  }

  /** Build the project then re-parse Kconfig so DT_HAS_* and other
   * build-derived symbols reflect the new build output. */
  private _onBuildAndReparse(): void {
    this._building = true;
    this._onBuild(false);
    // _building is cleared in _reloadAfterExternal when kconfigExternalDone arrives.
  }

  /** Phase 3: re-run `kconfigReload` after the user exits an external
   * menuconfig/guiconfig session and surface a transient banner so they
   * know the dashboard has caught up. */
  private async _reloadAfterExternal(tool: string): Promise<void> {
    this._building = false;
    await this._onReload();
    this._saveStatus = {
      kind: "info",
      message: tool === "build"
        ? panelText("Kconfig reloaded after build.")
        : panelText("Reloaded after external {0}.", tool),
    };
  }

  private _onJumpToSymbol = (name: string) => {
    const node = this._findNodeByName(name);
    if (node) { this._revealNode(node); }
    void this._selectSymbol(name);
    if (this._viewMode !== "tree") { this._viewMode = "tree"; }
  };

  private _onOpenDefiningFile(filename: string, linenr: number): void {
    this.vscodeApi.postMessage({
      command: "openMemorySymbol",   // reuse existing extension handler
      path: filename,
      line: linenr,
    });
  }

  // ------------------------------------------------------------------
  // Phase 2: per-row helpers (modified marker, reset, jump-to-def, context)
  // ------------------------------------------------------------------

  /** True if this symbol differs from the on-disk .config that was loaded
   * when the dashboard opened (drives the modified ● and reset button). */
  private _isModified(name: string): boolean {
    if (!name) { return false; }
    return this._changes.some((c) => c.name === name);
  }

  /** Restore a symbol to the value it had at load time (or last reload). */
  private async _resetSymbol(name: string): Promise<void> {
    const change = this._changes.find((c) => c.name === name);
    if (!change) { return; }
    await this._setSymbol(name, change.old);
  }

  /** Open the Kconfig file that defines this symbol.  Uses the cached detail
   * if it matches; otherwise asks the helper. */
  private async _jumpToDefinition(name: string): Promise<void> {
    let detail = this._selectedDetail;
    if (!detail || detail.name !== name) {
      try {
        detail = await this._request<KconfigSymbolDetail>("kconfigSymbol", { name });
      } catch {
        return;
      }
    }
    const def = detail.defining_files?.[0];
    if (def) { this._onOpenDefiningFile(def.filename, def.linenr); }
  }

  private _openContextMenu(e: MouseEvent, node: KconfigNode): void {
    e.preventDefault();
    e.stopPropagation();
    const modified = this._isModified(node.name);
    this._contextMenu = {
      x: e.clientX,
      y: e.clientY,
      node,
      modified,
    };
    // Eagerly load save targets when we open a context menu on a modified
    // symbol so the sub-list is ready by the time the user hovers it.
    if (modified && node.is_symbol && !this._isMenuLike(node)) {
      void this._ensureSaveTargets();
    }
  }

  /** Recursively collect all menu/choice node ids in a subtree (for the
   * Expand/Collapse-subtree context-menu actions). */
  private _collectMenuIds(node: KconfigNode, into: Set<number>): void {
    if (this._isMenuLike(node)) { into.add(node.id); }
    if (node.children) {
      for (const c of node.children) { this._collectMenuIds(c, into); }
    }
  }

  private _expandSubtree(node: KconfigNode): void {
    const ids = new Set<number>(this._expanded);
    this._collectMenuIds(node, ids);
    this._expanded = ids;
    this._contextMenu = undefined;
  }

  private _collapseSubtree(node: KconfigNode): void {
    const collect = new Set<number>();
    this._collectMenuIds(node, collect);
    const next = new Set<number>();
    for (const id of this._expanded) { if (!collect.has(id)) { next.add(id); } }
    this._expanded = next;
    this._contextMenu = undefined;
  }

  private async _copyConfigName(name: string): Promise<void> {
    this._contextMenu = undefined;
    if (!name) { return; }
    try {
      await navigator.clipboard.writeText(`CONFIG_${name}`);
    } catch { /* clipboard may be blocked */ }
  }

  private _renderMenuItem(icon: string, label: unknown, onClick: () => void, { title, after }: { title?: string; after?: unknown } = {}) {
    return html`
      <button type="button" class="menu-item" role="menuitem" title=${title ?? nothing} @click=${onClick}>
        ${renderIcon(icon)}<span class="menu-item-label">${label}</span>${after ?? nothing}
      </button>`;
  }

  private _renderSaveTarget(target: KconfigSaveTarget, onClick: () => void) {
    const isOverride = target.kind === "override";
    const kinds = { override: panelText("Override"), auto: panelText("Auto"), extra: panelText("Extra") };
    const note = isOverride ? panelText("Override file (CONF_FILE). Changes will be merged in-place.")
      : !target.exists ? panelText("File does not exist yet — will be created")
        : target.kind === "auto" ? panelText("Auto-detected by west (not yet attached to build/project)") : undefined;
    return this._renderMenuItem(target.absPath === this._lastSaveTarget ? "check" : "file", target.path, onClick, {
      title: note ? `${target.absPath}\n${note}` : target.absPath,
      after: html`
        ${renderBadge(kinds[target.kind], isOverride ? "warning" : "neutral")}
        ${renderBadge(target.scope === "build" ? panelText("This Build") : panelText("Project"))}
        ${!target.exists && !isOverride ? renderBadge(panelText("New"), "info") : nothing}`,
    });
  }

  private _renderContextMenu(): TemplateResult | typeof nothing {
    const ctx = this._contextMenu;
    if (!ctx) { return nothing; }
    const { node, modified } = ctx;
    const isMenu = this._isMenuLike(node);
    const separator = html`<hr>`;
    const run = (action: () => void) => () => { this._contextMenu = undefined; action(); };
    return html`
      <div class="menu context-menu" role="menu" @keydown=${this._onMenuKeydown}>
        ${isMenu ? html`
          ${this._renderMenuItem("expand-all", panelText("Expand subtree"), () => this._expandSubtree(node))}
          ${this._renderMenuItem("collapse-all", panelText("Collapse subtree"), () => this._collapseSubtree(node))}` : nothing}
        ${node.is_symbol && node.name ? html`
          ${isMenu ? separator : nothing}
          ${this._renderMenuItem("go-to-file", panelText("Go to definition"), run(() => void this._jumpToDefinition(node.name)))}
          ${this._renderMenuItem("copy", html`${panelText("Copy")} <code>CONFIG_${node.name}</code>`, () => void this._copyConfigName(node.name))}` : nothing}
        ${modified ? html`
          ${separator}
          ${this._renderMenuItem("discard", panelText("Reset to original"), run(() => void this._resetSymbol(node.name)))}
          ${node.is_symbol && !isMenu ? html`
            ${separator}
            <p class="hint">${panelText("Save this symbol to…")}</p>
            ${this._saveTargetsLoading ? renderLoading()
              : (this._saveTargets ?? []).map(target => this._renderSaveTarget(target, () => void this._onSaveSymbolToTarget(node.name, target)))}
            ${this._renderMenuItem("new-file", panelText("New fragment (build)…"), () => void this._onSaveSymbolAsNew(node.name, "build"))}
            ${this._renderMenuItem("new-file", panelText("New fragment (project)…"), () => void this._onSaveSymbolAsNew(node.name, "project"))}` : nothing}` : nothing}
      </div>
    `;
  }

  // ------------------------------------------------------------------
  // Render: top-level
  // ------------------------------------------------------------------

  render() {
    if (this._useFallback) { return this._renderFallback(); }
    // If the session was preloaded we keep the shell (toolbar etc.) visible
    // with an inline spinner so the UI feels faster.
    if (this._loading && !this._treeRoot && !this.preloaded) {
      return html`${renderPageHeader({ title: "Kconfig" })}${renderLoading(panelText("Loading Kconfig tree…"))}`;
    }
    if (this._treeError && !this._treeRoot) {
      return html`${renderPageHeader({ title: "Kconfig" })}${renderNotice("error", this._treeError)}`;
    }

    const changes = this._changes.length;
    return html`
      ${renderPageHeader({
        title: "Kconfig",
        status: changes ? renderBadge(changes === 1 ? panelText("1 change") : panelText("{0} changes", changes), "warning") : undefined,
        actions: this._renderActions(),
      })}
      ${this._renderStatus()}
      ${this._renderSourceFiles()}
      ${this._renderToolbar()}

      <div class="kconfig-split">
        <div class="card kconfig-tree-pane">
          ${renderViewTabs([
            { id: "tree", label: panelText("Tree"), title: panelText("Show Kconfig tree") },
            { id: "changes", label: panelText("Changes"), title: panelText("Show pending changes"), count: changes },
          ], this._viewMode, mode => {
            this._viewMode = mode;
            if (mode === "changes") { void this._refreshChanges(); }
          })}
          <div class="kconfig-scroll">
            ${this._reloading ? renderLoading(panelText("Reloading Kconfig tree…"))
              : this._loading && !this._treeRoot ? renderLoading(panelText("Loading Kconfig tree…"))
                : this._viewMode === "tree" ? this._renderTree() : this._renderChanges()}
          </div>
        </div>
        <div class="card kconfig-detail">${this._renderDetail()}</div>
      </div>
      ${this._renderContextMenu()}
    `;
  }

  /** The .conf files that contributed to this build (from build_info.yml). */
  private _renderSourceFiles() {
    return renderSourceFiles(panelText("Configuration Sources"), this.kconfigSourceFiles, this._sourceFilesOpen,
      () => { this._sourceFilesOpen = !this._sourceFilesOpen; }, path => this._onOpenSavedFile(path));
  }

  // ------------------------------------------------------------------
  // Render: toolbar
  // ------------------------------------------------------------------

  /** What applies to the whole configuration. */
  private _renderActions() {
    const dirty = this._changes.length;
    const reloading = this._reloading;
    const saving = this._saveStatus.kind === "saving" || reloading;
    const running = reloading || this._building;
    return html`
      <vscode-button icon-only icon=${this._building ? "loading" : "play"} ?icon-spin=${this._building} ?disabled=${running || dirty > 0}
        title=${dirty > 0 ? panelText("Save changes before building") : panelText("Build project and re-parse Kconfig")}
        @click=${this._onBuildAndReparse}></vscode-button>
      <vscode-button icon-only icon=${reloading ? "loading" : "refresh"} ?icon-spin=${reloading} ?disabled=${running}
        title="${panelText("Discard in-memory edits and re-parse the build's .config")}" @click=${this._onReload}></vscode-button>
      <vscode-button icon-only icon="terminal" ?disabled=${saving}
        title="${panelText("Run 'west build -t menuconfig' in a terminal")}" @click=${() => this._onOpenExternal("menuconfig")}></vscode-button>
      <vscode-button icon-only icon="window" ?disabled=${saving}
        title="${panelText("Run 'west build -t guiconfig' in a terminal")}" @click=${() => this._onOpenExternal("guiconfig")}></vscode-button>
      ${this._renderSaveButton(saving, dirty)}
    `;
  }

  private _renderToolbar() {
    const checked = (e: Event) => (e.currentTarget as HTMLInputElement).checked;
    const placeholder = this._searchHelp ? panelText("Search name, prompt, and help text…") : panelText("Filter symbols by name or prompt…");
    return html`
      <div class="toolbar" ?inert=${this._reloading}>
        <vscode-button icon-only icon="arrow-left" ?disabled=${this._historyIndex <= 0}
          title="${panelText("Back (Alt+Left)")}" @click=${() => void this._historyBack()}></vscode-button>
        <vscode-button icon-only icon="arrow-right" ?disabled=${this._historyIndex >= this._history.length - 1}
          title="${panelText("Forward (Alt+Right)")}" @click=${() => void this._historyForward()}></vscode-button>
        <vscode-textfield label=${placeholder} placeholder=${placeholder} .value=${live(this._filter)} @input=${this._onFilterInput}>
          <vscode-icon slot="content-before" name="search"></vscode-icon>
        </vscode-textfield>
        <vscode-checkbox title="${panelText("Include help text body in filter (uses kconfiglib)")}" .checked=${this._searchHelp}
          @change=${(e: Event) => { this._searchHelp = checked(e); this._scheduleSearch(); }}>${panelText("Search help")}</vscode-checkbox>
        <vscode-checkbox .checked=${this._showHidden}
          @change=${(e: Event) => { this._showHidden = checked(e); this._scheduleSearch(); }}>${panelText("Show hidden symbols")}</vscode-checkbox>
      </div>
    `;
  }

  private _onFilterInput = (e: Event) => {
    this._filter = (e.currentTarget as HTMLInputElement).value.trim().toLowerCase();
    this._scheduleSearch();
  };

  private _renderStatus() {
    const s = this._saveStatus;
    switch (s.kind) {
      case "saved": {
        const message = s.count === 1 ? panelText("Saved one symbol to {0}") : panelText("Saved {1} symbols to {0}");
        return renderNotice("success", html`<span>
          ${panelParts(message, html`<code>${this._relPath(s.path)}</code>`, s.count)}
          ${s.rebuildRequired ? panelText("Rebuild required to apply changes.") : nothing}</span>`, {
          actions: html`
            <vscode-button secondary icon="go-to-file" @click=${() => this._onOpenSavedFile(s.path)}>${panelText("Open File")}</vscode-button>
            ${s.rebuildRequired ? html`
              <vscode-button icon="play" title="${panelText("Run west build")}" @click=${() => this._onBuild(false)}>${panelText("Build")}</vscode-button>` : nothing}`,
        });
      }
      case "error": return renderNotice("error", s.message);
      case "info": return renderNotice("info", s.message);
      default: return nothing;
    }
  }

  /** Best-effort: trim a workspace-rootless path off an absolute one for
   * display.  We don't know the workspace root in the webview, so we just
   * shorten the leading segments to avoid huge absolute paths. */
  private _relPath(absPath: string): string {
    const norm = absPath.replace(/\\/g, "/");
    const parts = norm.split("/");
    if (parts.length <= 4) { return norm; }
    return ".../" + parts.slice(-3).join("/");
  }

  /** Save split-button: primary action saves to the last-used target (or
   * opens the menu when there is no last target so scope is always chosen);
   * the chevron always opens the popover listing all conf files +
   * "Save as new fragment attached to build/project…". */
  private _renderSaveButton(saving: boolean, dirty: number): TemplateResult {
    const disabled = saving || dirty === 0;
    const last = this._lastSaveTarget
      ? this._saveTargets?.find((t) => t.absPath === this._lastSaveTarget)
      : undefined;
    const destination = last ? panelText("Save to {0}", this._relPath(last.absPath)) : panelText("Save Fragment…");
    const primaryLabel = saving ? panelText("Saving…") : dirty ? panelText("{0} ({1})", destination, dirty) : destination;
    const primaryTitle = last
      ? dirty === 1 ? panelText("Save 1 change to {0}", last.path) : panelText("Save {0} changes to {1}", dirty, last.path)
      : panelText("Choose where to save your Kconfig changes");
    // Without a target the menu opens, so the user picks the scope first.
    const save = () => void (last ? this._onSaveToTarget(last) : this._toggleSaveMenu());
    return html`
      <div class="save-control">
        <vscode-button-group>
          <vscode-button icon=${saving ? "loading" : "save"} ?icon-spin=${saving} ?disabled=${disabled} title=${primaryTitle} @click=${save}>${primaryLabel}</vscode-button>
          <vscode-button icon="chevron-down" ?disabled=${disabled} title="${panelText("Choose save target…")}"
            aria-haspopup="menu" aria-expanded=${this._saveMenuOpen ? "true" : "false"} @click=${() => void this._toggleSaveMenu()}></vscode-button>
        </vscode-button-group>
        ${this._saveMenuOpen ? this._renderSaveMenu() : nothing}
      </div>
    `;
  }

  private _renderSaveMenu(): TemplateResult {
    const targets = this._saveTargets ?? [];
    return html`
      <div class="menu save-menu" role="menu" @keydown=${this._onMenuKeydown}>
        ${this._saveTargetsLoading ? renderLoading(panelText("Loading targets…"))
          : targets.length ? targets.map(target => this._renderSaveTarget(target, () => void this._onSaveToTarget(target)))
            : html`<p class="hint">${panelText("No conf files found for this build.")}</p>`}
        <hr>
        ${this._renderMenuItem("new-file", panelText("Save as new fragment (attach to build)…"), () => void this._onSaveAsNew("build"))}
        ${this._renderMenuItem("new-file", panelText("Save as new fragment (attach to project)…"), () => void this._onSaveAsNew("project"))}
      </div>
    `;
  }

  // ------------------------------------------------------------------
  // Render: tree pane
  // ------------------------------------------------------------------

  private _renderTree() {
    if (!this._treeRoot) { return nothing; }
    const filter = this._filter;

    // Helper-side search (includes help text body) - render the server hit
    // list directly.  Each hit shows name + prompt and a "matched help" badge.
    if (filter && this._searchHelp) {
      const hits = this._searchHits;
      if (hits === undefined) { return renderLoading(panelText("Searching…")); }
      if (hits.length === 0) {
        return html`<p class="empty-hint">${panelText("No symbols match “{0}”.", filter)}</p>`;
      }
      return html`
        ${this._renderTreeList(hits.map((h) => this._renderSearchHit(h)))}
        ${this._searchTruncated
          ? html`<p class="empty-hint">${panelText("Showing first {0} matches — refine your query for more.", hits.length)}</p>`
          : nothing}
      `;
    }

    // Cheap client-side substring match on name/prompt only.
    if (filter) {
      const hits: KconfigNode[] = [];
      const walk = (n: KconfigNode) => {
        if (n.is_symbol && n.name) {
          if (!this._showHidden && !n.visible) { /* skip */ }
          else if (
            n.name.toLowerCase().includes(filter)
            || n.prompt.toLowerCase().includes(filter)
          ) {
            hits.push(n);
          }
        }
        if (n.children) { for (const c of n.children) { walk(c); } }
      };
      walk(this._treeRoot);
      if (hits.length === 0) {
        return html`<p class="empty-hint">${panelText("No symbols match “{0}”.", filter)}</p>`;
      }
      return this._renderTreeList(hits.map((n) => this._renderLeafRow(n)));
    }

    return this._renderTreeList(this._renderTopLevel());
  }

  private _renderTreeList(items: unknown) {
    return html`<ul class="kconfig-tree" role="tree" @keydown=${this._onTreeKeydown} @focusin=${this._onTreeFocus}>${items}</ul>`;
  }

  /** One item of the tree. `children` is set for a menu that is open. */
  private _renderTreeItem(depth: number, { id, icon, classes = "", expanded, selected = false, onClick, onContextMenu, row, children }: {
    id?: number; icon?: string; classes?: string; expanded?: boolean; selected?: boolean;
    onClick: () => void; onContextMenu?: (e: MouseEvent) => void; row: unknown; children?: unknown;
  }): TemplateResult {
    return html`
      <li class="${classes} ${selected ? "is-selected" : ""}" role="treeitem" data-node-id=${id ?? nothing}
        aria-expanded=${expanded === undefined ? nothing : expanded ? "true" : "false"} aria-selected=${selected ? "true" : "false"}>
        <div class="kconfig-tree-row" tabindex="-1" style="padding-inline-start:${8 + depth * 14}px" @click=${onClick} @contextmenu=${onContextMenu ?? nothing}>
          <span class="kconfig-tree-chevron">${icon ? renderIcon(icon) : nothing}</span>
          ${row}
        </div>
        ${children ? html`<ul role="group">${children}</ul>` : nothing}
      </li>
    `;
  }

  private _renderMenuNode(id: number, label: string, depth: number, children: () => unknown, onContextMenu: (e: MouseEvent) => void) {
    const expanded = this._expanded.has(id);
    return this._renderTreeItem(depth, {
      id, expanded, onContextMenu,
      classes: "kconfig-tree-menu",
      icon: expanded ? "chevron-down" : "chevron-right",
      onClick: () => this._toggleExpand(id),
      row: html`<span class="kconfig-tree-label" title=${label}>${label}</span>`,
      children: expanded ? children() : undefined,
    });
  }

  /** Render the top-level children of the tree root.
   *
   * Zephyr's root Kconfig defines a number of symbols (BOARD, ARCH, SOC, …)
   * directly under `top_node` before any `menu` block.  Rendering them
   * inline as a flat list mixes them visually with the menu headers.  We
   * collect these "orphaned" top-level symbols and choices into a virtual
   * "General" collapsible section so the view is uniform.
   */
  private _renderTopLevel(): TemplateResult | typeof nothing {
    const children = this._treeRoot?.children ?? [];
    // Partition into orphaned symbols/choices vs. real menu nodes.
    const orphans: KconfigNode[] = [];
    const menus: KconfigNode[] = [];
    for (const c of children) {
      if (c.is_menu || (!c.is_symbol && !c.is_choice && (c.children?.length ?? 0) > 0)) {
        menus.push(c);
      } else {
        orphans.push(c);
      }
    }

    // Filter invisible orphans now (menus are handled in _renderTreeNode).
    const visibleOrphans = this._showHidden
      ? orphans
      : orphans.filter((n) => n.visible);

    const GENERAL_ID = -1; // virtual node id, never conflicts with real py id()
    const general: KconfigNode = {
      id: GENERAL_ID, prompt: panelText("General"), name: "", type: "", value: "", visible: true,
      is_menu: true, is_choice: false, is_symbol: false, children: visibleOrphans,
    };

    return html`
      ${visibleOrphans.length > 0 ? this._renderMenuNode(GENERAL_ID, general.prompt, 0,
        () => visibleOrphans.map((c) => this._renderTreeNode(c, 1)), e => this._openContextMenu(e, general)) : nothing}
      ${menus.map((c) => this._renderTreeNode(c, 0))}
    `;
  }

  private _renderSearchHit(h: KconfigSearchHit): TemplateResult {
    return this._renderTreeItem(0, {
      classes: h.visible ? "kconfig-tree-leaf" : "kconfig-tree-leaf is-hidden",
      selected: this._selectedName === h.name,
      onClick: () => void this._selectSymbol(h.name),
      row: html`
        <span class="kconfig-tree-label" title=${h.prompt || h.name}>${h.prompt || html`<code>${h.name}</code>`}</span>
        ${h.matched_help ? renderBadge(panelText("Help"), "neutral", { title: panelText("Matched help text") }) : nothing}
        <code>${h.value || '""'}</code>`,
    });
  }

  /**
   * Mirrors guiconfig's `_visible(node)`: a menu is shown based on its OWN
   * prompt/dependency condition (the `visible` flag the helper computes as
   * `expr_value(node.dep) > 0`), NOT on whether any descendant happens to be
   * visible.
   *
   * Child-based visibility is wrong for arch menus: a single Symbol can belong
   * to several MenuNodes (e.g. one under "RISCV Options" and one under a
   * generic menu), and `Symbol.visibility` is the MAX across all of them.  So
   * an irrelevant arch menu (RISCV/ARC/x86 on an ARM build) would still report
   * "has visible content" and be shown.  Using the menu's own flag matches
   * guiconfig/menuconfig, which hide the entire menu when its `depends on`
   * evaluates false.
   */
  private _renderTreeNode(node: KconfigNode, depth: number): TemplateResult | typeof nothing {
    if (!this._showHidden) {
      // Hide invisible leaf symbols.
      if (!node.visible && !node.is_menu && !node.is_choice) { return nothing; }
      // Hide menus whose own `depends on` condition is false (matches
      // guiconfig).  Because a hidden parent menu `return nothing`s before
      // recursing, its descendants are never rendered either.  Choices are
      // always shown even when invisible so the user can select an option and
      // have the guarding dependency auto-enabled.
      if (node.is_menu && !node.visible) { return nothing; }
    }
    const hasChildren = !!(node.children && node.children.length);
    const expanded = this._expanded.has(node.id);

    if (node.is_choice) {
      return this._renderChoiceNode(node, depth);
    }
    if (node.is_menu || (hasChildren && !node.is_symbol)) {
      return this._renderMenuNode(node.id, node.prompt || node.name || panelText("(menu)"), depth,
        () => node.children?.map((c) => this._renderTreeNode(c, depth + 1)), e => this._openContextMenu(e, node));
    }
    if (!node.is_symbol) { return nothing; }
    if (!hasChildren) { return this._renderLeafRow(node, depth); }

    // Symbol with children (rare — implies a menuconfig-style sub-menu). The chevron opens it.
    return this._renderLeafRow(node, depth, {
      expanded,
      children: expanded ? node.children!.map((c) => this._renderTreeNode(c, depth + 1)) : undefined,
    });
  }

  private _renderLeafRow(node: KconfigNode, depth = 0, submenu?: { expanded: boolean; children?: unknown }): TemplateResult {
    const modified = this._isModified(node.name);
    return this._renderTreeItem(depth, {
      id: node.id,
      classes: node.visible ? "kconfig-tree-leaf" : "kconfig-tree-leaf is-hidden",
      selected: this._selectedName === node.name,
      expanded: submenu?.expanded,
      children: submenu?.children,
      onClick: () => void this._selectSymbol(node.name),
      onContextMenu: e => this._openContextMenu(e, node),
      row: html`
        ${submenu ? html`
          <vscode-button icon-only tabindex="-1" icon=${submenu.expanded ? "chevron-down" : "chevron-right"} title=${submenu.expanded ? panelText("Collapse") : panelText("Expand")}
            @click=${(e: Event) => { e.stopPropagation(); this._toggleExpand(node.id); }}></vscode-button>` : nothing}
        ${modified ? this._renderModifiedDot() : nothing}
        <span class="kconfig-tree-label" title=${node.prompt || node.name}>${node.prompt || html`<code>${node.name}</code>`}</span>
        <span class="kconfig-tree-value" title=${node.value} @click=${(e: Event) => e.stopPropagation()}>${this._renderInlineEditor(node)}</span>
        ${this._renderRowActions(modified ? node.name : undefined, node.name)}`,
    });
  }

  private _renderModifiedDot() {
    return html`<span class="codicon codicon-circle-filled kconfig-modified-dot" role="img" title="${panelText("Modified from on-disk .config")}"></span>`;
  }

  /** The buttons at the end of a row. They show for the row under the pointer, the selected row, and changed rows. */
  private _renderRowActions(resetName: string | undefined, definitionName: string | undefined) {
    return html`
      <span class="kconfig-row-actions ${resetName ? "is-modified" : ""}" @click=${(e: Event) => e.stopPropagation()}>
        ${resetName ? html`
          <vscode-button icon-only icon="discard" title="${panelText("Reset to original")}" @click=${() => void this._resetSymbol(resetName)}></vscode-button>` : nothing}
        ${definitionName ? html`
          <vscode-button icon-only icon="go-to-file" title="${panelText("Go to definition")}" @click=${() => void this._jumpToDefinition(definitionName)}></vscode-button>` : nothing}
      </span>`;
  }

  private _renderInlineEditor(node: KconfigNode): TemplateResult {
    if (!node.visible) { return html`<code>${node.value}</code>`; }
    const label = node.prompt || node.name;
    const set = (e: Event) => void this._setSymbol(node.name, (e.currentTarget as HTMLInputElement).value);
    if (node.type === "bool") {
      return html`
        <vscode-checkbox aria-label=${label} .checked=${live(node.value === "y")}
          @change=${(e: Event) => void this._setSymbol(node.name, (e.currentTarget as HTMLInputElement).checked ? "y" : "n")}></vscode-checkbox>`;
    }
    if (node.type === "tristate") {
      return html`
        <vscode-single-select label=${label} .value=${live(node.value)} @change=${set}>
          ${["y", "m", "n"].map(value => html`<vscode-option value=${value}>${value}</vscode-option>`)}
        </vscode-single-select>`;
    }
    // int / hex / string
    return html`<vscode-textfield label=${label} .value=${live(node.value)} spellcheck="false" @change=${set}></vscode-textfield>`;
  }

  /** Extract Kconfig symbol names from a dependency expression string.
   * Heuristic: uppercase identifiers — covers "A", "A && B", "(A || B) && C".
   */
  private _extractDepSymbols(expr: string): string[] {
    if (!expr || expr === "y") { return []; }
    const symbolPattern = /\b([A-Z_][A-Z0-9_]*)\b/g;
    const comparisonPattern = /(?:==|!=|<=|>=|=|<|>)/;
    const prevOperatorPattern = /(?:==|!=|<=|>=|=|<|>|!)$/;
    const nextOperatorPattern = /^(?:==|!=|<=|>=|=|<|>|!)/;
    const matches = expr.matchAll(symbolPattern);
    const deps = new Set<string>();
    const isComparisonToken = (token?: string): boolean => token !== undefined && comparisonPattern.test(token);
    for (const m of matches) {
      const symbol = m[1];
      const idx = m.index ?? -1;
      if (idx < 0) { continue; }
      const before = expr.slice(0, idx).trimEnd();
      const after = expr.slice(idx + symbol.length).trimStart();
      const prevToken = before.match(prevOperatorPattern)?.[0];
      const nextToken = after.match(nextOperatorPattern)?.[0];
      if (prevToken === "!" || isComparisonToken(prevToken) || isComparisonToken(nextToken)) { continue; }
      deps.add(symbol);
    }
    return [...deps];
  }

  /** Enable all symbols found in directDep (if assignable), then set the
   * target symbol.  Used when the user picks a choice option whose parent
   * choice has an unmet `depends on`. */
  private async _enableDepsAndSet(directDep: string | undefined, name: string, value: string): Promise<void> {
    if (directDep) {
      for (const dep of this._extractDepSymbols(directDep)) {
        const depNode = this._findNodeByName(dep);
        if (depNode?.is_symbol
          && (depNode.type === "bool" || depNode.type === "tristate")
          && depNode.value !== "y") {
          try { await this._setSymbol(dep, "y"); } catch { /* non-assignable — skip */ }
        }
      }
    }
    await this._setSymbol(name, value);
  }

  private _renderChoiceNode(node: KconfigNode, depth: number): TemplateResult {
    const options = (node.children ?? []).filter((c) => c.is_symbol);
    const selected = options.find((o) => o.value === "y");
    const choiceLabel = node.prompt || node.name || panelText("(choice)");
    const locked = !node.visible;
    const modified = options.some((o) => this._isModified(o.name));

    return this._renderTreeItem(depth, {
      id: node.id,
      classes: locked ? "kconfig-tree-leaf is-hidden" : "kconfig-tree-leaf",
      selected: this._selectedChoiceNode?.id === node.id,
      onClick: () => this._selectChoice(node),
      onContextMenu: e => this._openContextMenu(e, node),
      row: html`
        ${modified ? this._renderModifiedDot() : nothing}
        <span class="kconfig-tree-label" title=${choiceLabel}>${choiceLabel}</span>
        ${locked && node.direct_dep ? renderBadge(html`${panelText("requires:")} ${node.direct_dep}`, "neutral", {
          title: panelText("Requires: {0}. Selecting an option will enable it.", node.direct_dep),
        }) : nothing}
        <code>${selected ? (selected.prompt || selected.name) : "—"}</code>
        ${this._renderRowActions(undefined, selected?.name)}`,
    });
  }

  private _toggleExpand(id: number): void {
    const next = new Set(this._expanded);
    if (next.has(id)) { next.delete(id); } else { next.add(id); }
    this._expanded = next;
  }

  // ------------------------------------------------------------------
  // Render: changes pane
  // ------------------------------------------------------------------

  private _renderChanges() {
    if (this._changes.length === 0) {
      return html`<p class="empty-hint">${panelText("No changes vs. on-disk .config.")}</p>`;
    }
    return html`
      <table class="data-table">
        <thead>
          <tr>
            <th>${panelText("Symbol")}</th>
            <th>${panelText("Original")}</th>
            <th>${panelText("Current")}</th>
            <th aria-label="${panelText("Actions")}"></th>
          </tr>
        </thead>
        <tbody>
          ${this._changes.map((c) => html`
            <tr>
              <td>${this._renderCodeLink(c.name, () => void this._selectSymbol(c.name))}</td>
              <td><code>${c.old || '""'}</code></td>
              <td><code>${c.new || '""'}</code></td>
              <td><vscode-button icon-only icon="discard" title="${panelText("Reset to original")}" @click=${() => void this._setSymbol(c.name, c.old)}></vscode-button></td>
            </tr>`)}
        </tbody>
      </table>
    `;
  }

  private _renderCodeLink(text: string, onClick: () => void) {
    return html`<button type="button" class="link-button" @click=${onClick}><code>${text}</code></button>`;
  }

  // ------------------------------------------------------------------
  // Render: detail pane
  // ------------------------------------------------------------------

  private _selectChoice(node: KconfigNode): void {
    this._selectedChoiceNode = node;
    this._selectedName = undefined;
    this._selectedDetail = undefined;
  }

  private _renderDetailHeader(name: string, prompt: string) {
    return html`
      <div>
        <h2 class="card-title"><code>${name}</code></h2>
        ${prompt ? html`<p class="hint">${prompt}</p>` : nothing}
      </div>`;
  }

  private _renderChoiceDetail(node: KconfigNode): TemplateResult {
    const options = (node.children ?? []).filter((c) => c.is_symbol);
    const selected = options.find((o) => o.value === "y");
    const locked = !node.visible;
    const choiceName = node.name.trim();
    return html`
      ${this._renderDetailHeader(choiceName ? `CONFIG_${choiceName}` : (node.prompt || panelText("(choice)")), node.prompt)}
      <dl class="detail-list">
        <dt>${panelText("Type")}</dt><dd>${panelText("choice")}</dd>
        ${selected ? html`<dt>${panelText("Selected")}</dt><dd><code>${selected.prompt || selected.name}</code></dd>` : nothing}
        ${locked && node.direct_dep ? html`<dt>${panelText("Depends on")}</dt><dd>${this._renderExpr(node.direct_dep)}</dd>` : nothing}
      </dl>
      ${this._renderChoiceDetailEditor(node)}
    `;
  }

  private _renderDetail() {
    if (this._selectedChoiceNode) {
      return this._renderChoiceDetail(this._selectedChoiceNode);
    }
    if (!this._selectedName) {
      return html`<p class="empty-hint">${panelText("Select a symbol to see its details.")}</p>`;
    }
    const d = this._selectedDetail;
    if (!d) { return this._selectedDetailLoading ? renderLoading() : nothing; }

    const condition = (expr: string) => expr !== "y" ? html` ${panelText("if")} ${this._renderExpr(expr)}` : nothing;
    return html`
      ${this._renderDetailHeader(`CONFIG_${d.name}`, d.prompt)}
      <dl class="detail-list">
        <dt>${panelText("Type")}</dt><dd>${d.type}</dd>
        <dt>${panelText("Value")}</dt>
        <dd><code>${d.value || '""'}</code>
          ${!d.visible ? renderBadge(panelText("Hidden"), "neutral", { title: panelText("Not currently visible/enabled by its dependencies") }) : nothing}</dd>
        ${d.choice ? html`<dt>${panelText("Choice group")}</dt><dd><code>${d.choice}</code></dd>` : nothing}
        ${d.direct_dependencies && d.direct_dependencies !== "y"
          ? html`<dt>${panelText("Depends on")}</dt><dd>${this._renderExpr(d.direct_dependencies)}</dd>` : nothing}
        ${d.ranges.length ? html`
          <dt>${panelText("Ranges")}</dt>
          <dd>${d.ranges.map((r) => html`<div><code>${r.low} … ${r.high}</code>${condition(r.cond)}</div>`)}</dd>` : nothing}
        ${d.defaults.length ? html`
          <dt>${panelText("Defaults")}</dt>
          <dd>${d.defaults.map((df) => html`<div><code>${df.value}</code>${condition(df.cond)}</div>`)}</dd>` : nothing}
      </dl>
      ${this._renderDetailEditor(d)}
      ${d.help ? html`<section><h3>${panelText("Help")}</h3><pre>${d.help}</pre></section>` : nothing}
      ${d.defining_files.length ? html`
        <section>
          <h3>${panelText("Defined in")}</h3>
          <ul class="file-list">
            ${d.defining_files.map((f) => html`
              <li>${this._renderCodeLink(`${f.filename}:${f.linenr}`, () => this._onOpenDefiningFile(f.filename, f.linenr))}${f.prompt ? html` — ${f.prompt}` : nothing}</li>`)}
          </ul>
        </section>` : nothing}
    `;
  }

  private _renderDetailEditor(d: KconfigSymbolDetail): TemplateResult | typeof nothing {
    if (d.is_constant) { return nothing; }

    // Choice members: show a dropdown for the whole choice group rather than
    // a single-symbol bool editor.  Works even when the choice is locked
    // (depends on not met) so the user can pick an option and auto-enable
    // the guarding dependency.
    if (d.choice !== null) {
      const choiceNode = this._findChoiceForSymbol(d.name);
      if (choiceNode) { return this._renderChoiceDetailEditor(choiceNode); }
    }

    if (!d.visible) {
      // For bool/tristate symbols hidden due to an unmet dependency, offer a
      // one-click "enable with dependencies" action rather than a dead end.
      if ((d.type === "bool" || d.type === "tristate") && d.direct_dependencies && d.direct_dependencies !== "y") {
        return html`
          <section>
            <h3>${panelText("Set Value")}</h3>
            <p class="hint">${renderIcon("lock")} ${panelText("Hidden — dependency not met:")} ${this._renderExpr(d.direct_dependencies)}</p>
            <vscode-button @click=${() => void this._enableDepsAndSet(d.direct_dependencies, d.name, "y")}>${panelText("Enable with Dependencies")}</vscode-button>
          </section>
        `;
      }
      return nothing;
    }
    const node: KconfigNode = {
      id: -1,
      prompt: d.prompt,
      name: d.name,
      type: d.type,
      value: d.value,
      visible: d.visible,
      is_menu: false,
      is_choice: false,
      is_symbol: true,
    };
    const range = d.type === "int" || d.type === "hex" ? d.ranges[0] : undefined;
    return html`
      <section>
        <h3>${panelText("Set Value")}</h3>
        ${this._renderInlineEditor(node)}
        ${range ? html`<p class="hint">${panelText("Allowed range:")} <code>${range.low}</code> … <code>${range.high}</code></p>` : nothing}
      </section>
    `;
  }

  /** Find the choice node in the tree that owns the given symbol as a child. */
  private _findChoiceForSymbol(name: string): KconfigNode | undefined {
    const search = (node: KconfigNode): KconfigNode | undefined => {
      if (node.is_choice && node.children?.some((c) => c.name === name)) {
        return node;
      }
      for (const child of node.children ?? []) {
        const found = search(child);
        if (found) { return found; }
      }
      return undefined;
    };
    return this._treeRoot ? search(this._treeRoot) : undefined;
  }

  /** Detail-pane editor for a choice: a single `<vscode-single-select>` that
   * replaces the per-option bool toggles with one compact dropdown. */
  private _renderChoiceDetailEditor(choiceNode: KconfigNode): TemplateResult {
    const options = (choiceNode.children ?? []).filter((c) => c.is_symbol);
    const selected = options.find((o) => o.value === "y");
    const locked = !choiceNode.visible;
    const select = (e: Event) => {
      const name = (e.currentTarget as HTMLSelectElement).value;
      if (!name) { return; }
      void (locked ? this._enableDepsAndSet(choiceNode.direct_dep, name, "y") : this._setSymbol(name, "y"));
    };
    return html`
      <section>
        <h3>${panelText("Select")}</h3>
        ${locked && choiceNode.direct_dep ? html`
          <p class="hint">${renderIcon("lock")} ${panelParts(panelText("Requires {0} — selecting an option will enable it."), html`<strong>${choiceNode.direct_dep}</strong>`)}</p>` : nothing}
        <vscode-single-select label=${choiceNode.prompt || panelText("choice")} .value=${selected?.name ?? ""} @change=${select}>
          ${!selected ? html`<vscode-option value="">—</vscode-option>` : nothing}
          ${options.map((opt) => html`<vscode-option value=${opt.name}>${opt.prompt || opt.name}</vscode-option>`)}
        </vscode-single-select>
      </section>
    `;
  }

  /**
   * Convert a kconfiglib expression string into clickable spans for symbol
   * names embedded in the expression.  Heuristic: any uppercase identifier
   * that resolves to a symbol in the current tree is linkified.
   */
  private _renderExpr(expr: string): TemplateResult {
    const parts: (TemplateResult | string)[] = [];
    const re = /[A-Z][A-Z0-9_]+/g;
    let lastIdx = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(expr)) !== null) {
      if (m.index > lastIdx) { parts.push(expr.slice(lastIdx, m.index)); }
      const name = m[0];
      const node = this._findNodeByName(name);
      if (node) {
        parts.push(this._renderCodeLink(name, () => this._onJumpToSymbol(name)));
      } else {
        parts.push(html`<code>${name}</code>`);
      }
      lastIdx = m.index + name.length;
    }
    if (lastIdx < expr.length) { parts.push(expr.slice(lastIdx)); }
    return html`<span>${parts}</span>`;
  }

  // ------------------------------------------------------------------
  // Fallback (Phase 1A) flat-table mode
  // ------------------------------------------------------------------

  private _handleFallbackSaveReply(msg: Record<string, unknown>): void {
    if (msg.ok && typeof msg.savedPath === "string") {
      const count = Object.keys(this._fallbackEdits).length;
      this._saveStatus = { kind: "saved", path: msg.savedPath, count, rebuildRequired: true };
      this._fallbackEdits = {};
    } else if (msg.ok && !msg.savedPath) {
      this._saveStatus = { kind: "idle" };
    } else {
      this._saveStatus = {
        kind: "error",
        message: typeof msg.error === "string" ? msg.error : panelText("Save failed."),
      };
    }
  }

  private _fallbackCurrent(entry: DashboardKconfigEntry): string {
    return Object.prototype.hasOwnProperty.call(this._fallbackEdits, entry.name)
      ? this._fallbackEdits[entry.name]
      : entry.value;
  }

  private _fallbackIsModified(entry: DashboardKconfigEntry): boolean {
    if (!Object.prototype.hasOwnProperty.call(this._fallbackEdits, entry.name)) { return false; }
    return this._fallbackEdits[entry.name] !== entry.value;
  }

  private _fallbackSetEdit(entry: DashboardKconfigEntry, raw: string): void {
    if (raw === entry.value) {
      const next = { ...this._fallbackEdits };
      delete next[entry.name];
      this._fallbackEdits = next;
    } else {
      this._fallbackEdits = { ...this._fallbackEdits, [entry.name]: raw };
    }
  }

  private _fallbackOnSave(): void {
    const modified = (this.entries ?? []).filter((e) => this._fallbackIsModified(e));
    if (modified.length === 0) { return; }
    this._saveStatus = { kind: "saving" };
    this.vscodeApi.postMessage({
      command: "kconfigSaveFragment",
      changes: modified.map((e) => ({
        name: e.name,
        value: this._fallbackCurrent(e),
        type: e.type,
      })),
    });
  }

  private _renderFallback() {
    const entries = this.entries ?? [];
    let list = entries;
    if (this._fallbackShowOnlyModified) {
      list = list.filter((e) => this._fallbackIsModified(e));
    }
    if (this._filter) {
      list = list.filter((e) =>
        e.name.toLowerCase().includes(this._filter)
        || this._fallbackCurrent(e).toLowerCase().includes(this._filter),
      );
    }
    const dirtyCount = entries.filter((e) => this._fallbackIsModified(e)).length;
    const saving = this._saveStatus.kind === "saving";
    const placeholder = panelText("Filter by name or value…");
    return html`
      ${renderPageHeader({
        title: "Kconfig",
        status: renderBadge(dirtyCount > 0 ? panelText("{0} symbols, {1} edited", entries.length, dirtyCount) : panelText("{0} symbols", entries.length),
          dirtyCount > 0 ? "warning" : "neutral"),
        actions: html`
          <vscode-button secondary icon="terminal" @click=${() => this._onOpenExternal("menuconfig")}>menuconfig</vscode-button>
          <vscode-button icon=${saving ? "loading" : "save"} ?icon-spin=${saving} ?disabled=${dirtyCount === 0 || saving}
            @click=${this._fallbackOnSave}>${panelText("{0} ({1})", panelText("Save Fragment…"), dirtyCount)}</vscode-button>`,
      })}
      ${this._treeError ? renderNotice("warning", panelText("Live editor unavailable: {0}. Showing fallback table view.", this._treeError)) : nothing}
      ${this._renderStatus()}
      ${this._renderSourceFiles()}
      <div class="toolbar">
        <vscode-textfield label=${placeholder} placeholder=${placeholder} .value=${live(this._filter)}
          @input=${(e: Event) => { this._filter = (e.currentTarget as HTMLInputElement).value.trim().toLowerCase(); }}>
          <vscode-icon slot="content-before" name="search"></vscode-icon>
        </vscode-textfield>
        <vscode-checkbox .checked=${this._fallbackShowOnlyModified}
          @change=${(e: Event) => { this._fallbackShowOnlyModified = (e.currentTarget as HTMLInputElement).checked; }}>${panelText("Show only edited")}</vscode-checkbox>
      </div>
      ${list.length === 0 ? renderEmptyState("search", panelText("No Matching Symbols")) : html`
        <div class="table-scroll">
          <table class="data-table kconfig-table">
            <thead>
              <tr>
                <th>${panelText("Symbol")}</th>
                <th>${panelText("Type")}</th>
                <th>${panelText("Value")}</th>
              </tr>
            </thead>
            <tbody>${list.map((e) => this._renderFallbackRow(e))}</tbody>
          </table>
        </div>`}
    `;
  }

  private _renderFallbackRow(entry: DashboardKconfigEntry) {
    const value = this._fallbackCurrent(entry);
    return html`
      <tr>
        <td>${this._fallbackIsModified(entry) ? this._renderModifiedDot() : nothing} <code>${entry.name}</code></td>
        <td>${entry.type ? renderBadge(entry.type) : nothing}</td>
        <td>
          ${entry.type === "bool" || entry.type === "tristate" ? html`
            <vscode-checkbox .checked=${live(value === "y" || value === "m")}
              @change=${(e: Event) => this._fallbackSetEdit(entry, (e.currentTarget as HTMLInputElement).checked ? "y" : "n")}><code>${value}</code></vscode-checkbox>`
            : html`
            <vscode-textfield label=${entry.name} .value=${live(value)} spellcheck="false"
              @input=${(e: Event) => this._fallbackSetEdit(entry, (e.currentTarget as HTMLInputElement).value)}></vscode-textfield>`}
        </td>
      </tr>`;
  }
}
