/*
Copyright 2026 mylonics
Author Rijesh Augustine
SPDX-License-Identifier: Apache-2.0
*/

/**
 * Starts and feeds the Kconfig language server (resources/kconfig_lsp.py).
 *
 * The server runs in the workspace's Zephyr venv (it needs kconfiglib) and
 * is told which build to model: the active project/build when it has been
 * configured, otherwise Zephyr's own Kconfig tree.  The context is refreshed
 * whenever Zephyr IDE's views refresh (active project/build changes, setup
 * changes) and whenever the active build's zephyr/.config is rewritten.
 */

import * as vscode from "vscode";
import * as fs from "fs-extra";
import * as os from "os";
import * as path from "upath";
// Types only: the client library (~20 ms to load) is imported on first start
// so activating Zephyr IDE does not pay for it unless Kconfig files are used.
import type {
  LanguageClient,
  LanguageClientOptions,
  ServerOptions,
} from "vscode-languageclient/node";
import type { SetupState, WorkspaceConfig } from "../setup_utilities/types";
import { getBuildFolder, getProjectFolder, resolveActiveProjectBuild } from "../project_utilities/project";
import { resolveEffectiveBuildDir } from "../zephyr_utilities/runners-yaml";
import { buildPythonSpawnEnv, resolveVenvPython } from "../build_data/kconfig-session";
import { getEffectiveZephyrBase } from "../utilities/utils";
import { outputInfo } from "../utilities/output";
import {
  KconfigLspContext,
  contextAllHardware,
  contextForActiveBuild,
  contextKey,
} from "./kconfig-lsp-context";
import {
  SESSION_REQUEST,
  SessionTransport,
  SharedKconfigSession,
  SharedSessionContext,
} from "./shared-kconfig-session";

const STATUS_NOTIFICATION = "zephyr-ide/kconfig/status";
const SET_CONTEXT_NOTIFICATION = "zephyr-ide/kconfig/setContext";
const RELOAD_NOTIFICATION = "zephyr-ide/kconfig/reload";

export const KCONFIG_LSP_SETTING = "zephyr-ide.kconfig.languageServer";
export const KCONFIG_LSP_RESTART_COMMAND = "zephyr-ide.kconfig-lsp-restart";
export const KCONFIG_LSP_RELOAD_COMMAND = "zephyr-ide.kconfig-lsp-reload";
/** Nordic's Kconfig extension provides the same features; avoid duplicates. */
const NRF_KCONFIG_EXTENSION_ID = "nordic-semiconductor.nrf-kconfig";

/**
 * Documents served by the server.  `.conf` files are matched broadly; the
 * server ignores any that contain no CONFIG_ assignments.
 */
export const KCONFIG_DOCUMENT_SELECTOR = [
  { scheme: "file", language: "kconfig" },
  { scheme: "file", pattern: "**/*.conf" },
  { scheme: "file", pattern: "**/*_defconfig" },
  { scheme: "file", pattern: "**/zephyr/.config" },
];

/**
 * True for documents the server should start for: Kconfig sources, and
 * `.conf`-style files that actually contain CONFIG_ lines (the selector's
 * `**\/*.conf` pattern also matches unrelated formats).
 */
function isKconfigDocument(doc: vscode.TextDocument): boolean {
  if (vscode.languages.match(KCONFIG_DOCUMENT_SELECTOR, doc) <= 0) { return false; }
  if (doc.languageId === "kconfig") { return true; }
  return /^\s*(#\s*)?CONFIG_[A-Za-z0-9_]+/m.test(doc.getText());
}

interface ServerStatus {
  state: "loading" | "ready" | "error" | "idle";
  message: string;
  label: string;
  symbols: number;
}

export interface KconfigWorkspaceState {
  wsConfig: WorkspaceConfig;
  setupState: SetupState | undefined;
}

/** Returns the language server mode after applying the `auto` rule. */
export function isKconfigLanguageServerEnabled(): boolean {
  const mode = vscode.workspace.getConfiguration().get<string>(KCONFIG_LSP_SETTING, "auto");
  if (mode === "disabled") { return false; }
  if (mode === "enabled") { return true; }
  return vscode.extensions.getExtension(NRF_KCONFIG_EXTENSION_ID) === undefined;
}

export class KconfigLanguageService implements vscode.Disposable {
  private client: LanguageClient | undefined;
  private clientPython = "";
  private currentKey = "";
  private currentContext: KconfigLspContext | undefined;
  private queue: Promise<void> = Promise.resolve();
  private refreshTimer: NodeJS.Timeout | undefined;
  private reloadTimer: NodeJS.Timeout | undefined;
  private disposed = false;
  private readonly status: vscode.LanguageStatusItem;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly extensionPath: string,
    private readonly getState: () => KconfigWorkspaceState,
    /** Language status item ids must be unique per extension host. */
    statusItemId = "zephyr-ide.kconfig",
    /** Where generated Kconfig inputs are cached (extension global storage). */
    private readonly storageDir: string = path.join(os.tmpdir(), "zephyr-ide"),
  ) {
    this.status = vscode.languages.createLanguageStatusItem(
      statusItemId, KCONFIG_DOCUMENT_SELECTOR);
    this.status.name = "Zephyr Kconfig";
    this.status.text = "Kconfig";
    this.status.command = {
      command: KCONFIG_LSP_RESTART_COMMAND,
      title: vscode.l10n.t("Restart"),
    };

    const watcher = vscode.workspace.createFileSystemWatcher("**/zephyr/.config");
    this.disposables.push(
      watcher,
      watcher.onDidChange((uri) => this.onDotConfigChanged(uri)),
      watcher.onDidCreate((uri) => this.onDotConfigChanged(uri)),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration(KCONFIG_LSP_SETTING)) { this.refresh(); }
      }),
      vscode.extensions.onDidChange(() => this.refresh()),
      // The server starts lazily: only once a Kconfig file or fragment is open.
      vscode.workspace.onDidOpenTextDocument((doc) => {
        if (!this.client && isKconfigDocument(doc)) { this.refresh(true); }
      }),
    );
  }

  /**
   * Re-evaluates whether the server should run and which build it models.
   * Calls are debounced and serialized; safe to call often.
   */
  refresh(force = false): void {
    if (this.disposed) { return; }
    if (this.refreshTimer) { clearTimeout(this.refreshTimer); }
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      this.enqueue(() => this.doRefresh(force));
    }, force ? 0 : 300);
  }

  /** Stops the server and starts it again with a freshly computed context. */
  restart(): Promise<void> {
    return this.enqueue(async () => {
      await this.stopClient();
      await this.doRefresh(true);
    });
  }

  /** Asks the server to re-parse the Kconfig tree of the current context. */
  reload(): Promise<void> {
    return this.enqueue(async () => {
      if (this.client) {
        await this.client.sendNotification(RELOAD_NOTIFICATION, {});
      } else {
        await this.doRefresh(true);
      }
    });
  }

  /**
   * Opens a Build Dashboard session on the server's tree for `context`,
   * sharing it with the editor when both use the same build.  Starts the
   * server if needed.  Returns undefined when the language server is
   * disabled or cannot start; the caller then uses a dedicated
   * kconfig_helper.py process instead.
   */
  async openDashboardSession(
    context: SharedSessionContext,
    fresh: boolean,
  ): Promise<SharedKconfigSession | undefined> {
    if (!(await this.sessionTransport())) { return undefined; }
    return SharedKconfigSession.open(() => this.sessionTransport(), context, fresh);
  }

  /** Stops the server.  Used on extension deactivation. */
  stop(): Promise<void> {
    return this.enqueue(() => this.stopClient());
  }

  dispose(): void {
    this.disposed = true;
    if (this.refreshTimer) { clearTimeout(this.refreshTimer); }
    if (this.reloadTimer) { clearTimeout(this.reloadTimer); }
    for (const d of this.disposables) { d.dispose(); }
    this.status.dispose();
    void this.stopClient();
  }

  // -- internals ----------------------------------------------------------

  private enqueue(task: () => Promise<void>): Promise<void> {
    this.queue = this.queue.then(task).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      outputInfo("Kconfig", `Kconfig language server: ${message}`);
    });
    return this.queue;
  }

  private computeContext(): KconfigLspContext | undefined {
    const { wsConfig, setupState } = this.getState();
    const resolved = resolveActiveProjectBuild(wsConfig);
    if (resolved) {
      const buildDir = resolveEffectiveBuildDir(
        getBuildFolder(wsConfig, resolved.project, resolved.build));
      const ctx = contextForActiveBuild(buildDir, `${resolved.project.name}/${resolved.build.name}`,
        this.currentContext);
      if (ctx) { return ctx; }
    }
    const zephyrBase = setupState
      ? getEffectiveZephyrBase(setupState) ?? setupState.zephyrDir
      : undefined;
    return zephyrBase
      ? contextAllHardware(zephyrBase, setupState?.setupPath, this.storageDir,
        vscode.l10n.t("all boards (not built yet)"),
        resolved ? getProjectFolder(wsConfig, resolved.project) : undefined)
      : undefined;
  }

  /** A transport to the running server, starting it on demand. */
  private async sessionTransport(): Promise<SessionTransport | undefined> {
    if (this.disposed || !isKconfigLanguageServerEnabled()) { return undefined; }
    if (!this.client) {
      await this.enqueue(async () => {
        if (!this.client) { await this.doRefresh(false, true); }
      });
    }
    const client = this.client;
    if (!client) { return undefined; }
    return { request: <T>(params: Record<string, unknown>) => client.sendRequest<T>(SESSION_REQUEST, params) };
  }

  private async doRefresh(force: boolean, startWithoutDocument = false): Promise<void> {
    if (this.disposed) { return; }
    if (!isKconfigLanguageServerEnabled()) {
      await this.stopClient();
      this.setStatus("Kconfig", vscode.l10n.t("Kconfig language server disabled"),
        vscode.LanguageStatusSeverity.Information);
      return;
    }

    const { setupState } = this.getState();
    if (!setupState) {
      await this.stopClient();
      this.setStatus("Kconfig", vscode.l10n.t("Set up a Zephyr workspace to enable Kconfig language support"),
        vscode.LanguageStatusSeverity.Information);
      return;
    }

    if (!this.client && !startWithoutDocument && !vscode.workspace.textDocuments.some(isKconfigDocument)) {
      // Nothing to serve yet: don't spend a Python process (~120 MiB for a
      // full Zephyr tree) until the user opens a Kconfig file or fragment.
      this.setStatus("Kconfig", vscode.l10n.t("Starts when a Kconfig file or configuration fragment is opened"),
        vscode.LanguageStatusSeverity.Information);
      return;
    }

    const ctx = this.computeContext();
    const python = resolveVenvPython(setupState);
    if (this.client && python !== this.clientPython) {
      await this.stopClient();
    }
    if (!this.client) {
      await this.startClient(ctx, setupState, python);
      return;
    }

    const key = contextKey(ctx);
    if (force || key !== this.currentKey) {
      this.currentKey = key;
      this.currentContext = ctx;
      // force: the build's .config changed (or the user asked), so the
      // server re-parses even when the build itself is unchanged.
      await this.client.sendNotification(SET_CONTEXT_NOTIFICATION, { context: ctx ?? null, reload: force });
    }
  }

  private async startClient(
    ctx: KconfigLspContext | undefined,
    setupState: SetupState,
    python: string,
  ): Promise<void> {
    const serverScript = path.join(this.extensionPath, "resources", "kconfig_lsp.py");
    if (path.isAbsolute(python) && !fs.existsSync(python)) {
      this.setStatus("Kconfig", vscode.l10n.t("Python interpreter not found: {0}", python),
        vscode.LanguageStatusSeverity.Error);
      return;
    }

    const serverOptions: ServerOptions = {
      command: python,
      args: ["-u", serverScript],
      options: {
        env: buildPythonSpawnEnv(setupState),
        cwd: setupState.setupPath && fs.existsSync(setupState.setupPath)
          ? setupState.setupPath
          : undefined,
      },
    };
    const clientOptions: LanguageClientOptions = {
      documentSelector: KCONFIG_DOCUMENT_SELECTOR,
      initializationOptions: { context: ctx ?? null },
      diagnosticCollectionName: "kconfig",
      outputChannelName: "Zephyr IDE Kconfig",
    };

    const { LanguageClient } = require("vscode-languageclient/node") as
      typeof import("vscode-languageclient/node");
    const client = new LanguageClient(
      "zephyr-ide-kconfig", "Zephyr IDE Kconfig", serverOptions, clientOptions);
    client.onNotification(STATUS_NOTIFICATION, (status: ServerStatus) => this.onStatus(status));

    this.setStatus("Kconfig", vscode.l10n.t("Starting Kconfig language server…"),
      vscode.LanguageStatusSeverity.Information, true);
    try {
      await client.start();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.setStatus("Kconfig", vscode.l10n.t("Kconfig language server could not start: {0}", message),
        vscode.LanguageStatusSeverity.Error);
      try { await client.dispose(); } catch { /* already stopped */ }
      return;
    }
    this.client = client;
    this.clientPython = python;
    this.currentKey = contextKey(ctx);
    this.currentContext = ctx;
  }

  private async stopClient(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    this.currentKey = "";
    this.currentContext = undefined;
    if (client) {
      try {
        await client.stop(2000);
      } catch {
        // The server may already be gone; nothing else to clean up.
      }
    }
  }

  private onStatus(status: ServerStatus): void {
    const label = status.label ? `Kconfig: ${status.label}` : "Kconfig";
    switch (status.state) {
      case "loading":
        this.setStatus(label, status.message, vscode.LanguageStatusSeverity.Information, true);
        break;
      case "ready":
        this.setStatus(label, status.message, vscode.LanguageStatusSeverity.Information);
        break;
      case "error":
        this.setStatus(label, status.message, vscode.LanguageStatusSeverity.Error);
        break;
      default:
        this.setStatus(label, status.message, vscode.LanguageStatusSeverity.Warning);
    }
  }

  private setStatus(
    text: string,
    detail: string,
    severity: vscode.LanguageStatusSeverity,
    busy = false,
  ): void {
    this.status.text = text;
    this.status.detail = detail;
    this.status.severity = severity;
    this.status.busy = busy;
  }

  private onDotConfigChanged(uri: vscode.Uri): void {
    const ctx = this.currentContext;
    const changed = path.normalize(uri.fsPath);
    // The active build's .config was rewritten: re-parse with the new values.
    // Without a build context, a new .config may mean the active build has
    // just been configured: re-evaluate the context (no forced re-parse).
    const isActive = ctx?.dotConfig !== undefined && path.normalize(ctx.dotConfig) === changed;
    if (!isActive && ctx?.buildDir) { return; }
    // A build rewrites .config once per Kconfig run; wait for it to settle.
    if (this.reloadTimer) { clearTimeout(this.reloadTimer); }
    this.reloadTimer = setTimeout(() => {
      this.reloadTimer = undefined;
      this.refresh(isActive);
    }, 1500);
  }
}
