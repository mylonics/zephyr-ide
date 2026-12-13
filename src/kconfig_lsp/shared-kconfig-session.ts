/*
Copyright 2026 mylonics
Author Rijesh Augustine
SPDX-License-Identifier: Apache-2.0
*/

/**
 * A Build Dashboard Kconfig session hosted by the Kconfig language server.
 *
 * The server keeps one parsed tree per build directory and shares it between
 * the editor and that build's dashboard, so opening the dashboard's Kconfig
 * page no longer starts a second Python process with its own copy of the
 * tree (~120 MiB for a full Zephyr tree).  The methods mirror KconfigSession
 * (kconfig_helper.py) because the server runs the same helper code.
 */

import type {
  KconfigChange,
  KconfigNode,
  KconfigSearchResult,
  KconfigSessionApi,
  KconfigSymbolDetail,
} from "../build_data/kconfig-session";

export const SESSION_REQUEST = "zephyr-ide/kconfig/session";
/** Server error code for a session id it does not know (e.g. after a restart). */
const UNKNOWN_SESSION = -32001;

/** Sends `zephyr-ide/kconfig/session` requests to a running server. */
export interface SessionTransport {
  request<T>(params: Record<string, unknown>): Promise<T>;
}

/** The build a dashboard session is for (same shape the editor uses). */
export interface SharedSessionContext {
  label: string;
  kconfigRoot: string;
  srctree?: string;
  env: Record<string, string>;
  dotConfig?: string;
  buildDir?: string;
}

interface OpenResult {
  session: string;
  symbols: number;
  shared_with_editor: boolean;
}

export class SharedKconfigSession implements KconfigSessionApi {
  private disposed = false;

  private constructor(
    private readonly transport: () => Promise<SessionTransport | undefined>,
    private readonly context: SharedSessionContext,
    private id: string,
    /** True when the editor was already using the same tree. */
    public readonly sharedWithEditor: boolean,
  ) {}

  /**
   * Opens a session.  `fresh` re-parses the tree from disk (the dashboard's
   * Reload), discarding unsaved dashboard edits; otherwise an already loaded
   * tree for the same build is reused as is.
   */
  static async open(
    transport: () => Promise<SessionTransport | undefined>,
    context: SharedSessionContext,
    fresh: boolean,
  ): Promise<SharedKconfigSession> {
    const result = await SharedKconfigSession.openRaw(transport, context, fresh);
    return new SharedKconfigSession(transport, context, result.session, result.shared_with_editor);
  }

  private static async openRaw(
    transport: () => Promise<SessionTransport | undefined>,
    context: SharedSessionContext,
    fresh: boolean,
  ): Promise<OpenResult> {
    const t = await transport();
    if (!t) { throw new Error("The Kconfig language server is not running."); }
    return t.request<OpenResult>({ op: "open", context, fresh });
  }

  tree(): Promise<{ top_menu: KconfigNode }> {
    return this.call("tree", {});
  }

  symbol(name: string): Promise<KconfigSymbolDetail> {
    return this.call("symbol", { name });
  }

  set(name: string, value: string): Promise<{ changed: KconfigChange[] }> {
    return this.call("set", { name, value });
  }

  diff(): Promise<{ changes: KconfigChange[] }> {
    return this.call("diff", {});
  }

  save(filePath: string, minimal = true): Promise<{ path: string }> {
    return this.call("save", { path: filePath, minimal });
  }

  search(
    query: string,
    opts: { include_help?: boolean; include_hidden?: boolean; limit?: number } = {},
  ): Promise<KconfigSearchResult> {
    return this.call("search", {
      query,
      include_help: opts.include_help ?? true,
      include_hidden: opts.include_hidden ?? false,
      limit: opts.limit ?? 200,
    });
  }

  dispose(): void {
    if (this.disposed) { return; }
    this.disposed = true;
    const id = this.id;
    void this.transport()
      .then((t) => t?.request({ op: "close", session: id }))
      .catch(() => { /* the server may already be gone */ });
  }

  private async call<T>(method: string, params: Record<string, unknown>): Promise<T> {
    if (this.disposed) { throw new Error("Kconfig session is disposed"); }
    try {
      return await this.send<T>(method, params);
    } catch (err) {
      if ((err as { code?: number })?.code !== UNKNOWN_SESSION) { throw err; }
      // The server restarted (or was replaced): open the same build again.
      // Unsaved dashboard edits from before the restart are lost.
      const reopened = await SharedKconfigSession.openRaw(this.transport, this.context, false);
      this.id = reopened.session;
      return this.send<T>(method, params);
    }
  }

  private async send<T>(method: string, params: Record<string, unknown>): Promise<T> {
    const t = await this.transport();
    if (!t) { throw new Error("The Kconfig language server is not running."); }
    return t.request<T>({ op: "call", session: this.id, method, params });
  }
}
