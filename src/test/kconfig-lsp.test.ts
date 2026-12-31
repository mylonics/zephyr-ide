/*
Copyright 2026 mylonics
Author Rijesh Augustine
SPDX-License-Identifier: Apache-2.0
*/

/**
 * Tests for the Kconfig language server (resources/kconfig_lsp.py) and the
 * build-context helpers in src/kconfig_lsp/kconfig-lsp-context.ts.
 *
 * The context tests always run.  The end-to-end tests speak LSP to the
 * server over stdio and need Python with `kconfiglib` on PATH; without it
 * they are skipped, like the KconfigSession end-to-end suite.
 */

import * as assert from "assert";
import * as vscode from "vscode";
import * as fs from "fs-extra";
import * as os from "os";
import * as path from "path";
import { ChildProcessWithoutNullStreams, spawn, spawnSync } from "child_process";
import { pathToFileURL } from "url";
import {
  boardFileStems,
  contextAllHardware,
  contextForActiveBuild,
  contextFromBuildDir,
  listBuildFragments,
} from "../kconfig_lsp/kconfig-lsp-context";
import { KconfigLanguageService } from "../kconfig_lsp/kconfig-language-client";
import { SharedKconfigSession, SessionTransport } from "../kconfig_lsp/shared-kconfig-session";
import type { SetupState, WorkspaceConfig } from "../setup_utilities/types";

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const SERVER = path.join(REPO_ROOT, "resources", "kconfig_lsp.py");
const PREBUILD = path.join(REPO_ROOT, "resources", "kconfig_prebuild.py");

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

const ROOT_KCONFIG = `mainmenu "Test"

config FOO
\tbool "Enable foo"
\thelp
\t  Foo help text.

config BAR
\tbool "Enable bar"
\tdepends on FOO

config BAZ
\tint "Baz count"
\trange 1 10
\tdefault 5

config NAME
\tstring "Name"
\tdefault "hello"

config HIDDEN
\tbool
\tdefault y if FOO

config SELECTOR
\tbool "Selector"
\tselect HIDDEN

source "sub/Kconfig"
`;

const SUB_KCONFIG = `config SUBSYM
\tbool "Sub symbol"
\tdepends on BAR
`;

interface Fixture {
  dir: string;
  kconfig: string;
  dotConfig: string;
  buildDir: string;
  appDir: string;
  prjConf: string;
}

function writeFixture(): Fixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zephyr-ide-kconfig-lsp-"));
  const kconfig = path.join(dir, "tree", "Kconfig");
  fs.outputFileSync(kconfig, ROOT_KCONFIG);
  fs.outputFileSync(path.join(dir, "tree", "sub", "Kconfig"), SUB_KCONFIG);
  const buildDir = path.join(dir, "build");
  const dotConfig = path.join(buildDir, "zephyr", ".config");
  fs.outputFileSync(dotConfig, [
    "# CONFIG_FOO is not set",
    "CONFIG_BAZ=5",
    'CONFIG_NAME="hello"',
    "# CONFIG_SELECTOR is not set",
    "",
  ].join("\n"));
  const appDir = path.join(dir, "app");
  const prjConf = path.join(appDir, "prj.conf");
  fs.outputFileSync(prjConf, "");
  return { dir, kconfig, dotConfig, buildDir, appDir, prjConf };
}

// ---------------------------------------------------------------------------
// Build context helpers (always run)
// ---------------------------------------------------------------------------

suite("Kconfig language server - build context", () => {
  let dir: string;

  setup(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "zephyr-ide-kconfig-ctx-"));
  });

  teardown(() => {
    fs.removeSync(dir);
  });

  test("boardFileStems covers qualifiers and revision", () => {
    assert.deepStrictEqual(boardFileStems({}), []);
    assert.deepStrictEqual(boardFileStems({ BOARD: "nrf52840dk" }), ["nrf52840dk"]);
    assert.deepStrictEqual(
      boardFileStems({ BOARD: "nrf5340dk", BOARD_QUALIFIERS: "nrf5340/cpuapp", BOARD_REVISION: "0.9.0" }),
      ["nrf5340dk", "nrf5340dk_nrf5340_cpuapp", "nrf5340dk_0_9_0", "nrf5340dk_nrf5340_cpuapp_0_9_0"],
    );
  });

  test("listBuildFragments resolves cache entries, board fragments and the board defconfig", () => {
    const appDir = path.join(dir, "app");
    const boardDir = path.join(dir, "boards", "acme");
    const files = [
      path.join(appDir, "prj.conf"),
      path.join(appDir, "debug.conf"),
      path.join(appDir, "boards", "acme_soc1.conf"),
      path.join(appDir, "boards", "other_board.conf"),
      path.join(boardDir, "acme_soc1_defconfig"),
    ];
    for (const f of files) { fs.outputFileSync(f, ""); }

    const fragments = listBuildFragments(
      {
        CACHED_CONF_FILE: path.join(appDir, "prj.conf"),
        EXTRA_CONF_FILE: "debug.conf;missing.conf",
        APPLICATION_CONFIG_DIR: appDir,
      },
      { BOARD: "acme", BOARD_QUALIFIERS: "soc1", BOARD_DIR: boardDir },
    ).map((p) => path.normalize(p));

    assert.deepStrictEqual(fragments.sort(), [files[0], files[1], files[2], files[4]].map((p) => path.normalize(p)).sort());
  });

  test("listBuildFragments falls back to prj.conf without CONF_FILE", () => {
    const appDir = path.join(dir, "app");
    fs.outputFileSync(path.join(appDir, "prj.conf"), "");
    const fragments = listBuildFragments({}, { APPLICATION_SOURCE_DIR: appDir });
    assert.deepStrictEqual(fragments.map((p) => path.normalize(p)), [path.normalize(path.join(appDir, "prj.conf"))]);
  });

  test("a shared dashboard session re-opens after a server restart", async () => {
    const sent: Array<Record<string, unknown>> = [];
    let opens = 0;
    let restarted = false;
    const transport: SessionTransport = {
      request: async <T>(params: Record<string, unknown>) => {
        sent.push(params);
        if (params.op === "open") {
          opens += 1;
          return { session: `s${opens}`, symbols: 1, shared_with_editor: true } as T;
        }
        if (params.op === "call" && params.session === "s1" && restarted) {
          throw Object.assign(new Error("unknown Kconfig session"), { code: -32001 });
        }
        return { ok: params.session } as T;
      },
    };
    const ctx = { label: "app/build", kconfigRoot: "/z/Kconfig", env: {}, buildDir: "/b" };
    const session = await SharedKconfigSession.open(async () => transport, ctx, true);
    assert.deepStrictEqual(sent[0], { op: "open", context: ctx, fresh: true });
    assert.deepStrictEqual(await session.diff(), { ok: "s1" });

    restarted = true;  // the server forgot s1
    assert.deepStrictEqual(await session.diff(), { ok: "s2" });
    assert.deepStrictEqual(sent.slice(-2).map((p) => [p.op, p.session ?? null, p.fresh ?? null]),
      [["open", null, false], ["call", "s2", null]]);

    session.dispose();
    session.dispose();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepStrictEqual(sent.filter((p) => p.op === "close"), [{ op: "close", session: "s2" }]);
    await assert.rejects(session.tree(), /disposed/);
  });

  test("contextAllHardware uses the application's Kconfig as root, like a build", () => {
    const zephyr = path.join(dir, "zephyr");
    const app = path.join(dir, "app");
    fs.outputFileSync(path.join(zephyr, "Kconfig"), "");
    const plain = contextAllHardware(zephyr, undefined, path.join(dir, "store"), "pre", app);
    assert.strictEqual(path.normalize(plain!.kconfigRoot), path.normalize(path.join(zephyr, "Kconfig")));

    fs.outputFileSync(path.join(app, "Kconfig"), 'source "Kconfig.zephyr"\n');
    const withApp = contextAllHardware(zephyr, undefined, path.join(dir, "store"), "pre", app);
    assert.strictEqual(path.normalize(withApp!.kconfigRoot), path.normalize(path.join(app, "Kconfig")));
    assert.strictEqual(withApp!.srctree, zephyr);
    assert.strictEqual(withApp!.mode, "allHardware");
    // Generated inputs depend only on the Zephyr tree, so both share one cache.
    assert.strictEqual(withApp!.workDir, plain!.workDir);
  });

  test("contextFromBuildDir requires a configured build", () => {
    const buildDir = path.join(dir, "build");
    assert.strictEqual(contextFromBuildDir(buildDir, "app/build"), undefined);

    const kconfigRoot = path.join(dir, "zephyr", "Kconfig");
    fs.outputFileSync(kconfigRoot, "");
    fs.outputFileSync(path.join(buildDir, "CMakeCache.txt"), [
      `ZEPHYR_BASE:PATH=${path.join(dir, "zephyr")}`,
      `KCONFIG_ROOT:PATH=${kconfigRoot}`,
      `APPLICATION_SOURCE_DIR:PATH=${path.join(dir, "app")}`,
      "BOARD:STRING=acme/soc1",
    ].join("\n"));
    const ctx = contextFromBuildDir(buildDir, "app/build");
    assert.ok(ctx);
    assert.strictEqual(ctx.label, "app/build");
    assert.strictEqual(path.normalize(ctx.kconfigRoot), path.normalize(kconfigRoot));
    assert.strictEqual(ctx.env["BOARD"], "acme");
    assert.ok(ctx.dotConfig?.endsWith("zephyr/.config"), ctx.dotConfig);
  });

  test("contextForActiveBuild keeps the build's context while Build Pristine has removed its cache", () => {
    const buildDir = path.join(dir, "build");
    fs.outputFileSync(path.join(dir, "zephyr", "Kconfig"), "");
    fs.outputFileSync(path.join(buildDir, "CMakeCache.txt"), `ZEPHYR_BASE:PATH=${path.join(dir, "zephyr")}\n`);
    const ctx = contextForActiveBuild(buildDir, "app/build", undefined);
    assert.ok(ctx);

    fs.removeSync(buildDir);
    assert.strictEqual(contextForActiveBuild(buildDir, "app/build", ctx), ctx, "pristine build in progress");
    assert.strictEqual(contextForActiveBuild(buildDir, "app/build", undefined), undefined, "nothing to keep");
    assert.strictEqual(contextForActiveBuild(path.join(dir, "other"), "app/other", ctx), undefined,
      "another build is not configured yet");
  });
});

// ---------------------------------------------------------------------------
// End-to-end over stdio (skipped without kconfiglib)
// ---------------------------------------------------------------------------

interface KconfigPython {
  /** Absolute interpreter path (PATH can change while the extension host runs). */
  executable: string;
  /** Set when the interpreter belongs to a virtual environment. */
  venv?: string;
}

function detectKconfiglibPython(): KconfigPython | undefined {
  const candidates = process.platform === "win32" ? ["python", "python3", "py"] : ["python3", "python"];
  const probe = "import kconfiglib, sys, json; print(json.dumps([sys.executable, sys.prefix, sys.base_prefix]))";
  for (const exe of candidates) {
    try {
      const r = spawnSync(exe, ["-c", probe], { encoding: "utf8" });
      if (r.status === 0) {
        const [executable, prefix, basePrefix] = JSON.parse(r.stdout.trim()) as string[];
        return { executable, venv: prefix !== basePrefix ? prefix : undefined };
      }
    } catch {
      // try next
    }
  }
  return undefined;
}

type Message = { id?: number; method?: string; params?: any; result?: any; error?: any };

/** Minimal LSP client over the server's stdio. */
class StdioClient {
  private readonly proc: ChildProcessWithoutNullStreams;
  private buffer = Buffer.alloc(0);
  private nextId = 1;
  private readonly messages: Message[] = [];
  private waiters: Array<() => void> = [];

  constructor(python: string) {
    this.proc = spawn(python, ["-u", SERVER], { stdio: ["pipe", "pipe", "pipe"] });
    this.proc.stdout.on("data", (chunk: Buffer) => this.onData(chunk));
    this.proc.stderr.on("data", () => { /* kconfiglib warnings; not part of the protocol */ });
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const headerEnd = this.buffer.indexOf("\r\n\r\n");
      if (headerEnd < 0) { return; }
      const header = this.buffer.subarray(0, headerEnd).toString("ascii");
      const match = /Content-Length:\s*(\d+)/i.exec(header);
      if (!match) { throw new Error(`bad header: ${header}`); }
      const length = Number(match[1]);
      if (this.buffer.length < headerEnd + 4 + length) { return; }
      const body = this.buffer.subarray(headerEnd + 4, headerEnd + 4 + length).toString("utf8");
      this.buffer = this.buffer.subarray(headerEnd + 4 + length);
      this.messages.push(JSON.parse(body));
      const waiters = this.waiters;
      this.waiters = [];
      for (const w of waiters) { w(); }
    }
  }

  private write(msg: Message): void {
    const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...msg }), "utf8");
    this.proc.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
    this.proc.stdin.write(body);
  }

  notify(method: string, params: unknown): void {
    this.write({ method, params });
  }

  async request(method: string, params: unknown): Promise<any> {
    const id = this.nextId++;
    this.write({ id, method, params });
    const reply = await this.waitFor((m) => m.id === id && m.method === undefined);
    if (reply.error) { throw new Error(`${method}: ${JSON.stringify(reply.error)}`); }
    return reply.result;
  }

  /** Waits for (and consumes) the first message matching `pred`. */
  async waitFor(pred: (m: Message) => boolean, timeoutMs = 20000): Promise<Message> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const index = this.messages.findIndex(pred);
      if (index >= 0) { return this.messages.splice(index, 1)[0]; }
      const remaining = deadline - Date.now();
      if (remaining <= 0) { throw new Error("timed out waiting for a server message"); }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, remaining);
        this.waiters.push(() => { clearTimeout(timer); resolve(); });
      });
    }
  }

  clear(): void {
    this.messages.length = 0;
  }

  async close(): Promise<number | null> {
    const exited = new Promise<number | null>((resolve) => this.proc.on("exit", (code) => resolve(code)));
    try {
      await this.request("shutdown", null);
      this.notify("exit", null);
    } catch {
      this.proc.kill();
    }
    return exited;
  }
}

const uri = (p: string) => pathToFileURL(p).href;

const py = detectKconfiglibPython();

suite("Kconfig language server - end-to-end over stdio", function () {
  this.timeout(60000);
  if (!py) {
    test("(skipped: no python with kconfiglib on PATH)", function () {
      this.skip();
    });
    return;
  }

  let fixture: Fixture;
  let client: StdioClient;

  const diagnosticsFor = async (file: string) =>
    (await client.waitFor((m) => m.method === "textDocument/publishDiagnostics" && m.params.uri === uri(file)))
      .params.diagnostics as Array<{ code: string; severity: number; message: string; range: any }>;

  const open = (file: string, text: string, languageId = "properties") =>
    client.notify("textDocument/didOpen", { textDocument: { uri: uri(file), languageId, version: 1, text } });

  suiteSetup(async () => {
    fixture = writeFixture();
    client = new StdioClient(py!.executable);
    const init = await client.request("initialize", {
      processId: null,
      rootUri: null,
      capabilities: {},
      initializationOptions: {
        context: {
          label: "app/build",
          kconfigRoot: fixture.kconfig,
          env: {},
          dotConfig: fixture.dotConfig,
          buildDir: fixture.buildDir,
          appDir: fixture.appDir,
          confFiles: [fixture.prjConf],
        },
      },
    });
    assert.ok(init.capabilities.hoverProvider);
    client.notify("initialized", {});
    const status = await client.waitFor((m) =>
      m.method === "zephyr-ide/kconfig/status" && ["ready", "error"].includes(m.params.state));
    assert.strictEqual(status.params.state, "ready", status.params.message);
  });

  suiteTeardown(async () => {
    if (client) {
      assert.strictEqual(await client.close(), 0);
    }
    fs.removeSync(fixture.dir);
  });

  test("diagnoses a build fragment against the active build", async () => {
    client.clear();
    open(fixture.prjConf, [
      "CONFIG_FOO=y",        // 0: fine
      "CONFIG_SUBSYM=y",     // 1: BAR is not enabled
      "CONFIG_BAZ=20",       // 2: outside range 1..10
      "CONFIG_NAME=hello",   // 3: string without quotes
      "CONFIG_UNKNOWN=y",    // 4: undefined
      "CONFIG_HIDDEN=n",     // 5: promptless
      "not a fragment line", // 6: malformed
      "CONFIG_BAR=maybe",    // 7: not a bool value
      "CONFIG_FOO=y",        // 8: duplicate
      "",
    ].join("\n"));
    const byLine = new Map<number, string[]>();
    const diags = await diagnosticsFor(fixture.prjConf);
    for (const d of diags) {
      const line = d.range.start.line;
      byLine.set(line, [...(byLine.get(line) ?? []), d.code]);
    }
    assert.match(diags.find((d) => d.range.start.line === 2)!.message, /Allowed range: \[1, 10\]/);
    assert.deepStrictEqual(Object.fromEntries([...byLine.entries()].sort((a, b) => a[0] - b[0])), {
      1: ["not-applied"],
      2: ["not-applied"],
      3: ["invalid-value"],
      4: ["undefined"],
      5: ["not-applied"],
      6: ["malformed"],
      7: ["invalid-value"],
      8: ["duplicate"],
    });
  });

  test("simulating a fragment leaves the build's values untouched", async () => {
    const hover = await client.request("textDocument/hover", {
      textDocument: { uri: uri(fixture.prjConf) },
      position: { line: 0, character: 9 },
    });
    assert.match(hover.contents.value, /CONFIG\\_FOO/);
    assert.match(hover.contents.value, /Foo help text/);
    assert.match(hover.contents.value, /Value \(app\/build\): `n`/);
  });

  test("hovers a symbol with a range", async () => {
    // Zephyr's kconfiglib stores ranges as (low, high, cond, loc), upstream's
    // as (low, high, cond); the server must handle both.
    const hover = await client.request("textDocument/hover", {
      textDocument: { uri: uri(fixture.prjConf) },
      position: { line: 2, character: 9 },
    });
    assert.match(hover.contents.value, /CONFIG\\_BAZ/);
    assert.match(hover.contents.value, /Range: `\[1, 10\]`/);
  });

  test("checks other fragments for syntax only", async () => {
    const other = path.join(fixture.appDir, "boards", "other_board.conf");
    fs.outputFileSync(other, "");
    open(other, "CONFIG_SUBSYM=y\nCONFIG_NOT_HERE=y\n");
    const diags = await diagnosticsFor(other);
    assert.deepStrictEqual(diags.map((d) => [d.code, d.severity]), [["undefined", 2]]);
  });

  test("ignores .conf files that are not Kconfig fragments", async () => {
    const nginx = path.join(fixture.dir, "nginx.conf");
    open(nginx, "server {\n  listen 80;\n}\n");
    assert.deepStrictEqual(await diagnosticsFor(nginx), []);
  });

  test("completes symbol names and values", async () => {
    const names = await client.request("textDocument/completion", {
      textDocument: { uri: uri(fixture.prjConf) },
      position: { line: 9, character: 0 },
    });
    const labels = names.items.map((i: { label: string }) => i.label);
    assert.ok(labels.includes("CONFIG_BAZ"));
    assert.ok(!labels.includes("CONFIG_HIDDEN"), "promptless symbols are not offered");
    const resolved = await client.request("completionItem/resolve",
      names.items.find((i: { label: string }) => i.label === "CONFIG_FOO"));
    assert.match(resolved.documentation.value, /Foo help text/);
    const resolvedRange = await client.request("completionItem/resolve",
      names.items.find((i: { label: string }) => i.label === "CONFIG_BAZ"));
    assert.match(resolvedRange.documentation.value, /Range: `\[1, 10\]`/);

    client.notify("textDocument/didChange", {
      textDocument: { uri: uri(fixture.prjConf), version: 2 },
      contentChanges: [{ text: "CONFIG_FOO=" }],
    });
    const values = await client.request("textDocument/completion", {
      textDocument: { uri: uri(fixture.prjConf) },
      position: { line: 0, character: 11 },
    });
    assert.deepStrictEqual(values.items.map((i: { label: string }) => i.label), ["y", "n"]);
  });

  test("filters completions on the server, prefix matches first", async () => {
    client.notify("textDocument/didChange", {
      textDocument: { uri: uri(fixture.prjConf), version: 3 },
      contentChanges: [{ text: "CONFIG_BA" }],
    });
    const result = await client.request("textDocument/completion", {
      textDocument: { uri: uri(fixture.prjConf) },
      position: { line: 0, character: 9 },
    });
    const labels = result.items.map((i: { label: string }) => i.label);
    assert.deepStrictEqual(labels.slice(0, 2), ["CONFIG_BAR", "CONFIG_BAZ"]);
    assert.ok(!labels.includes("CONFIG_FOO"), labels.join(","));
    assert.strictEqual(result.isIncomplete, false);
    assert.deepStrictEqual(result.items[0].textEdit.range, {
      start: { line: 0, character: 0 }, end: { line: 0, character: 9 },
    });
  });

  test("goes to definitions, sources and references in Kconfig files", async () => {
    const text = fs.readFileSync(fixture.kconfig, "utf8");
    open(fixture.kconfig, text, "kconfig");
    const lines = text.split("\n");
    const dependsLine = lines.findIndex((l) => l.includes("depends on FOO"));

    const defs = await client.request("textDocument/definition", {
      textDocument: { uri: uri(fixture.kconfig) },
      position: { line: dependsLine, character: lines[dependsLine].indexOf("FOO") + 1 },
    });
    assert.strictEqual(defs[0].range.start.line, lines.indexOf("config FOO"));

    const sourceLine = lines.findIndex((l) => l.startsWith("source"));
    const sourceDef = await client.request("textDocument/definition", {
      textDocument: { uri: uri(fixture.kconfig) },
      position: { line: sourceLine, character: 9 },
    });
    assert.strictEqual(sourceDef.uri, uri(path.join(fixture.dir, "tree", "sub", "Kconfig")));

    const refs = await client.request("textDocument/references", {
      textDocument: { uri: uri(fixture.kconfig) },
      position: { line: dependsLine, character: lines[dependsLine].indexOf("FOO") + 1 },
      context: { includeDeclaration: true },
    });
    const kconfigRefs = refs
      .filter((r: { uri: string }) => r.uri === uri(fixture.kconfig))
      .map((r: { range: { start: { line: number } } }) => r.range.start.line)
      .sort((a: number, b: number) => a - b);
    assert.deepStrictEqual(kconfigRefs, [
      lines.indexOf("config FOO"),
      dependsLine,
      lines.findIndex((l) => l.includes("default y if FOO")),
    ]);
  });

  test("finds workspace symbols", async () => {
    const symbols = await client.request("workspace/symbol", { query: "ba" });
    assert.deepStrictEqual(symbols.map((s: { name: string }) => s.name), ["CONFIG_BAR", "CONFIG_BAZ"]);
  });
});

/** Starts a server, initializes it with `context` and waits for its first status. */
async function startServer(context: Record<string, unknown>): Promise<{ client: StdioClient; status: Message }> {
  const client = new StdioClient(py!.executable);
  await client.request("initialize", {
    processId: null, rootUri: null, capabilities: {}, initializationOptions: { context },
  });
  client.notify("initialized", {});
  const status = await client.waitFor((m) =>
    m.method === "zephyr-ide/kconfig/status" && ["ready", "error", "idle"].includes(m.params.state));
  return { client, status };
}

suite("Kconfig language server - shared dashboard sessions", function () {
  this.timeout(60000);
  if (!py) {
    test("(skipped: no python with kconfiglib on PATH)", function () {
      this.skip();
    });
    return;
  }

  let fixture: Fixture;
  let client: StdioClient;
  let editorContext: Record<string, unknown>;

  const session = (params: Record<string, unknown>) => client.request("zephyr-ide/kconfig/session", params);
  const call = (id: string, method: string, params: Record<string, unknown> = {}) =>
    session({ op: "call", session: id, method, params });
  const hoverFoo = async () => {
    const hover = await client.request("textDocument/hover", {
      textDocument: { uri: uri(fixture.prjConf) }, position: { line: 0, character: 9 },
    });
    return hover.contents.value as string;
  };
  const dashboardContext = (buildDir: string) => ({
    label: "app/build", kconfigRoot: fixture.kconfig, env: {},
    dotConfig: path.join(buildDir, "zephyr", ".config"), buildDir,
  });

  suiteSetup(async () => {
    fixture = writeFixture();
    editorContext = {
      label: "app/build", kconfigRoot: fixture.kconfig, env: {}, dotConfig: fixture.dotConfig,
      buildDir: fixture.buildDir, appDir: fixture.appDir, confFiles: [fixture.prjConf],
    };
    ({ client } = await startServer(editorContext));
    client.notify("textDocument/didOpen", {
      textDocument: { uri: uri(fixture.prjConf), languageId: "properties", version: 1, text: "CONFIG_FOO=y\n" },
    });
  });

  suiteTeardown(async () => {
    if (client) { assert.strictEqual(await client.close(), 0); }
    fs.removeSync(fixture.dir);
  });

  test("a dashboard on the editor's build shares its tree", async () => {
    const opened = await session({ op: "open", context: dashboardContext(fixture.buildDir), fresh: false });
    assert.strictEqual(opened.shared_with_editor, true);
    assert.match(await hoverFoo(), /Value \(app\/build\): `n`/);

    await call(opened.session, "set", { name: "FOO", value: "y" });
    // The editor sees the dashboard's unsaved edit on the shared tree.
    assert.match(await hoverFoo(), /Value \(app\/build\): `y`/);
    const diff = await call(opened.session, "diff");
    assert.deepStrictEqual(diff.changes.map((c: { name: string }) => c.name), ["FOO"]);

    // An editor-triggered reload (the build's .config changed) keeps them.
    client.clear();
    client.notify("zephyr-ide/kconfig/setContext", { context: editorContext, reload: true });
    await client.waitFor((m) => m.method === "zephyr-ide/kconfig/status" && m.params.state === "ready");
    assert.deepStrictEqual((await call(opened.session, "diff")).changes.map((c: { name: string }) => c.name), ["FOO"]);

    // The dashboard's own Reload re-opens fresh and discards them.
    await session({ op: "close", session: opened.session });
    const fresh = await session({ op: "open", context: dashboardContext(fixture.buildDir), fresh: true });
    assert.deepStrictEqual((await call(fresh.session, "diff")).changes, []);
    assert.match(await hoverFoo(), /Value \(app\/build\): `n`/);

    const out = path.join(fixture.dir, "dashboard.conf");
    await call(fresh.session, "set", { name: "BAZ", value: "7" });
    await call(fresh.session, "save", { path: out, minimal: true });
    assert.ok(fs.readFileSync(out, "utf8").split("\n").includes("CONFIG_BAZ=7"));
    await session({ op: "close", session: fresh.session });
  });

  test("a dashboard on another build gets its own tree", async () => {
    const otherBuild = path.join(fixture.dir, "build-other");
    fs.copySync(fixture.buildDir, otherBuild);
    const opened = await session({ op: "open", context: dashboardContext(otherBuild), fresh: false });
    assert.strictEqual(opened.shared_with_editor, false);
    await call(opened.session, "set", { name: "FOO", value: "y" });
    assert.match(await hoverFoo(), /Value \(app\/build\): `n`/, "the editor's tree is untouched");
    await session({ op: "close", session: opened.session });
  });

  test("calls on an unknown session fail with a distinct code", async () => {
    await assert.rejects(call("dashboard-404", "tree"), /-32001/);
  });
});

suite("Kconfig language server - before the first build", function () {
  this.timeout(60000);
  if (!py) {
    test("(skipped: no python with kconfiglib on PATH)", function () {
      this.skip();
    });
    return;
  }

  let dir: string;
  let zephyr: string;
  let client: StdioClient;
  let context: Record<string, unknown>;
  const runs = () => Number(fs.readFileSync(path.join(dir, "module-runs"), "utf8").trim() || "0");

  suiteSetup(async () => {
    // A stub Zephyr tree: just enough of scripts/ for kconfig_prebuild.py.
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "zephyr-ide-kconfig-prebuild-"));
    zephyr = path.join(dir, "zephyr");
    const w = (rel: string, text: string) => fs.outputFileSync(path.join(zephyr, rel), text);
    w("Kconfig", [
      'mainmenu "Stub"',
      'source "$(KCONFIG_BINARY_DIR)/soc/Kconfig.defconfig"',
      'source "$(KCONFIG_BINARY_DIR)/boards/Kconfig.boards"',
      'source "$(KCONFIG_BINARY_DIR)/Kconfig.modules"',
      'source "$(KCONFIG_BINARY_DIR)/Kconfig.dts"',
      "config CORE_OPTION", '\tbool "Core option"', "",
    ].join("\n"));
    w("boards/acme/Kconfig.acme", 'config ACME_BOARD_OPTION\n\tbool "Acme option"\n');
    // The generator and its scripts read stdin to EOF: a process that
    // inherited the server's LSP pipe would block (on Windows even Python
    // startup does). list_boards runs inside the generator's own process.
    w("scripts/list_boards.py", [
      "import os, sys",
      "if not os.environ.get('ZIDE_TEST_STDIN_OPEN'): sys.stdin.read()",
      "from pathlib import Path",
      "class B:",
      "    def __init__(self, name, d): self.name = name; self.directories = [d]",
      "def find_v2_boards(args):",
      "    return {'acme': B('acme', Path(args.board_roots[0]) / 'boards' / 'acme')}",
      "def board_v2_qualifiers(board): return ['soc1']", "",
    ].join("\n"));
    w("scripts/list_hardware.py", [
      "class S:",
      "    def get_socs(self): return []",
      "def find_v2_systems(args): return S()",
      "def find_v2_archs(args): return {'archs': []}", "",
    ].join("\n"));
    const counter = JSON.stringify(path.join(dir, "module-runs"));
    // While this file exists the generator blocks, like a slow first run.
    const hold = JSON.stringify(path.join(dir, "hold-generator"));
    const moduleKconfig = JSON.stringify(path.join(dir, "fakemod", "Kconfig").replace(/\\/g, "/"));
    fs.outputFileSync(path.join(dir, "fakemod", "Kconfig"), 'config FAKEMOD_FEATURE\n\tbool "Fake module feature"\n');
    w("scripts/zephyr_module.py", [
      "import argparse, os, sys, time",
      "sys.stdin.read()",
      `t = time.time()`,
      `while os.path.exists(${hold}) and time.time() - t < 30: time.sleep(0.05)`,
      "p = argparse.ArgumentParser()",
      "for a in ('--zephyr-base', '--kconfig-out', '--sysbuild-kconfig-out', '--settings-out'): p.add_argument(a)",
      "a = p.parse_args()",
      `c = ${counter}`,
      "n = int(open(c).read() or 0) if os.path.exists(c) else 0",
      "open(c, 'w').write(str(n + 1))",
      `open(a.kconfig_out, 'w').write('menu "fakemod"\\nosource "' + ${moduleKconfig} + '"\\nendmenu\\n')`,
      "open(a.sysbuild_kconfig_out, 'w').write('')",
      "open(a.settings_out, 'w').write('')",
      "open(os.path.join(os.path.dirname(a.kconfig_out), 'kconfig_module_dirs.env'), 'w').write('ZEPHYR_FAKEMOD_MODULE_DIR=/x\\n')",
      "",
    ].join("\n"));
    w("scripts/dts/gen_driver_kconfig_dts.py", [
      "import sys",
      "sys.stdin.read()",
      "out = sys.argv[sys.argv.index('--kconfig-out') + 1]",
      "open(out, 'w').write('config DT_HAS_FAKE_ENABLED\\n\\tdef_bool y\\n')", "",
    ].join("\n"));

    context = {
      label: "all boards (not built yet)", mode: "allHardware",
      kconfigRoot: path.join(zephyr, "Kconfig"), env: { ZEPHYR_BASE: zephyr },
      workDir: path.join(dir, "work"), confFiles: [],
    };
    const started = await startServer(context);
    client = started.client;
    assert.strictEqual(started.status.params.state, "ready", started.status.params.message);
    assert.match(started.status.params.message, /all boards/);
  });

  suiteTeardown(async () => {
    if (client) { assert.strictEqual(await client.close(), 0); }
    fs.removeSync(dir);
  });

  test("loads board, module and devicetree symbols without a build", async () => {
    const prj = path.join(dir, "app", "prj.conf");
    fs.outputFileSync(prj, "");
    client.notify("textDocument/didOpen", { textDocument: {
      uri: uri(prj), languageId: "properties", version: 1,
      text: "CONFIG_ACME_BOARD_OPTION=y\nCONFIG_FAKEMOD_FEATURE=y\nCONFIG_DT_HAS_FAKE_ENABLED=n\nCONFIG_NOPE=y\n",
    } });
    const diags = (await client.waitFor((m) =>
      m.method === "textDocument/publishDiagnostics" && m.params.uri === uri(prj))).params.diagnostics;
    // Only the unknown symbol is reported, as a warning; value checks are off.
    assert.deepStrictEqual(diags.map((d: { range: { start: { line: number } }; code: string; severity: number }) =>
      [d.range.start.line, d.code, d.severity]), [[3, "undefined", 2]]);

    const hover = await client.request("textDocument/hover", {
      textDocument: { uri: uri(prj) }, position: { line: 1, character: 9 },
    });
    assert.match(hover.contents.value, /Fake module feature/);
    assert.doesNotMatch(hover.contents.value, /Value/, "values are not meaningful before a build");
  });

  test("reuses generated inputs until an explicit reload", async () => {
    assert.strictEqual(runs(), 1);
    client.clear();
    client.notify("zephyr-ide/kconfig/setContext", { context, reload: true });
    await client.waitFor((m) => m.method === "zephyr-ide/kconfig/status" && m.params.state === "ready");
    assert.strictEqual(runs(), 1, "cached");
    client.notify("zephyr-ide/kconfig/reload", {});
    await client.waitFor((m) => m.method === "zephyr-ide/kconfig/status" && m.params.state === "ready");
    assert.strictEqual(runs(), 2, "regenerated");
  });

  test("a build's tree does not wait for the all-boards generator", async () => {
    const hold = path.join(dir, "hold-generator");
    const build = writeFixture();
    const before = runs();
    fs.outputFileSync(hold, "");
    try {
      client.clear();
      client.notify("zephyr-ide/kconfig/reload", {});
      await client.waitFor((m) => m.method === "zephyr-ide/kconfig/status" && m.params.state === "loading");
      // A dashboard on a configured build opens while the generator is blocked.
      const opened = await client.request("zephyr-ide/kconfig/session", {
        op: "open", fresh: false,
        context: { label: "app/build", kconfigRoot: build.kconfig, env: {}, dotConfig: build.dotConfig, buildDir: build.buildDir },
      });
      assert.ok(opened.session);
      assert.strictEqual(runs(), before, "the generator is still running");
      await client.request("zephyr-ide/kconfig/session", { op: "close", session: opened.session });
    } finally {
      fs.removeSync(hold);
      fs.removeSync(build.dir);
    }
    await client.waitFor((m) => m.method === "zephyr-ide/kconfig/status" && m.params.state === "ready");
    assert.strictEqual(runs(), before + 1);
  });

  test("an all-boards load the editor no longer needs is skipped and redone on return", async () => {
    const hold = path.join(dir, "hold-generator");
    const build = writeFixture();
    const before = runs();
    const ready = (m: Message) => m.method === "zephyr-ide/kconfig/status" && m.params.state === "ready";
    fs.outputFileSync(hold, "");
    try {
      client.clear();
      client.notify("zephyr-ide/kconfig/reload", {});
      await client.waitFor((m) => m.method === "zephyr-ide/kconfig/status" && m.params.state === "loading");
      // The first build finished: the editor moves to it while the generator is blocked.
      client.notify("zephyr-ide/kconfig/setContext", { context: {
        label: "app/build", kconfigRoot: build.kconfig, env: {}, dotConfig: build.dotConfig,
        buildDir: build.buildDir, appDir: build.appDir, confFiles: [build.prjConf],
      } });
      assert.doesNotMatch((await client.waitFor(ready)).params.message, /all boards/);

      fs.removeSync(hold);
      for (const deadline = Date.now() + 20000; runs() === before && Date.now() < deadline;) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.strictEqual(runs(), before + 1, "the generator finished");
      // Back on all boards: loaded again, from the generator's cache.
      client.clear();
      client.notify("zephyr-ide/kconfig/setContext", { context });
      assert.match((await client.waitFor(ready)).params.message, /all boards/);
      assert.strictEqual(runs(), before + 1, "cached");
    } finally {
      fs.removeSync(hold);
      fs.removeSync(build.dir);
    }
  });

  test("the generator's own steps do not inherit its stdin", async () => {
    // Started with a stdin pipe that stays open, like the server's.
    const child = spawn(py!.executable, [PREBUILD, zephyr, path.join(dir, "direct"), "--force"],
      { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ZIDE_TEST_STDIN_OPEN: "1" } });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    const code = await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => { child.kill(); resolve(null); }, 20000);
      child.on("exit", (exitCode) => { clearTimeout(timer); resolve(exitCode); });
    });
    child.stdin.end();
    assert.strictEqual(code, 0, "the generator finished");
    const result = JSON.parse(stdout);
    assert.deepStrictEqual(result.warnings, []);
    assert.deepStrictEqual(Object.keys(result.timings), ["modules", "boards", "devicetree"]);
  });
});

suite("Kconfig language server - VS Code client", function () {
  this.timeout(60000);
  if (!py) {
    test("(skipped: no python with kconfiglib on PATH)", function () {
      this.skip();
    });
    return;
  }

  let fixture: Fixture;
  let service: KconfigLanguageService;

  suiteSetup(() => {
    fixture = writeFixture();
    // A set-up workspace without any project: the client falls back to the
    // Kconfig tree at ZEPHYR_BASE (the fixture tree) with default values.
    // Like a real workspace, point the client at the venv interpreter; a
    // non-venv interpreter is found through the venv-style PATH prefix.
    const env: Record<string, string> = py!.venv
      ? { VIRTUAL_ENV: py!.venv }
      : { PATH: path.dirname(py!.executable) + path.delimiter };
    const setupState = {
      pythonEnvironmentSetup: true,
      westUpdated: true,
      zephyrDir: path.dirname(fixture.kconfig),
      setupPath: fixture.dir,
      env,
    } as unknown as SetupState;
    const wsConfig = { rootPath: fixture.dir, projects: {}, projectStates: {} } as unknown as WorkspaceConfig;
    service = new KconfigLanguageService(REPO_ROOT, () => ({ wsConfig, setupState }), "zephyr-ide.kconfig.test");
  });

  suiteTeardown(async () => {
    await service?.stop();
    service?.dispose();
    fs.removeSync(fixture.dir);
  });

  test("serves diagnostics and hovers for an open fragment", async () => {
    fs.writeFileSync(fixture.prjConf, "CONFIG_FOO=y\nCONFIG_NOPE=y\n");
    const doc = await vscode.workspace.openTextDocument(fixture.prjConf);
    await vscode.window.showTextDocument(doc);
    await service.restart();

    const deadline = Date.now() + 30000;
    let diagnostics = vscode.languages.getDiagnostics(doc.uri).filter((d) => d.source === "kconfig");
    while (diagnostics.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      diagnostics = vscode.languages.getDiagnostics(doc.uri).filter((d) => d.source === "kconfig");
    }
    assert.deepStrictEqual(
      diagnostics.map((d) => [d.range.start.line, d.severity, d.code]),
      [[1, vscode.DiagnosticSeverity.Warning, "undefined"]],
    );

    const hovers = await vscode.commands.executeCommand<vscode.Hover[]>(
      "vscode.executeHoverProvider", doc.uri, new vscode.Position(0, 9));
    const text = hovers
      .flatMap((h) => h.contents)
      .map((c) => (typeof c === "string" ? c : c.value))
      .join("\n");
    assert.match(text, /Foo help text/);
    // No build yet: the all-hardware tree has no meaningful values.
    assert.doesNotMatch(text, /Value/);

    await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
  });
});

if (!py) {
  console.warn(
    "[kconfig-lsp.test] Skipping end-to-end suite: no python with kconfiglib " +
    "found on PATH. Activate a Zephyr venv (or `pip install kconfiglib`) to run them.",
  );
}
