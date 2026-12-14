/*
Copyright 2026 mylonics
Author Rijesh Augustine

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
*/

import * as assert from "assert";
import { createHash } from "crypto";
import * as fs from "fs-extra";
import * as os from "os";
import * as path from "upath";
import type { Context, ContextListItem, IntegrationSettings } from "devicetree-language-server-types";
import type { IDeviceTreeAPI } from "devicetree-language-server-vscode-types";

import { BuildConfig } from "../project_utilities/build_selector";
import { ProjectConfig } from "../project_utilities/project";
import { SetupState, WorkspaceConfig } from "../setup_utilities/types";
import {
  buildDefaultDtsSettings,
  checkDtsContext,
  forgetDtsContext,
  initializeDtsExtIfReady,
  isWorkspaceReadyForDts,
  resetDtsIntegrationForTesting,
  syncDtsContext,
} from "../setup_utilities/dts_interface";
import { parseBuildInfo } from "../zephyr_utilities/build";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const ctxName = (build: string) => `Zephyr IDE: app/${build}`;

/**
 * Stands in for dts-lsp's API, modelled on its server.ts:
 *  - a context's id is a hash of its inputs, so builds with identical
 *    inputs share one context under several names;
 *  - a request with an existing name moves that name to the new context;
 *  - removeContext(id, name) drops the name, and the context once unnamed;
 *    when the active context goes, another one becomes active;
 *  - setActive with a name no context has clears the active context;
 *  - a request keeps running, and takes effect, after the client gave up.
 */
class FakeDtsServer {
  calls: Array<{ method: string; args: unknown[] }> = [];
  /** Integration requests by name: what dts-lsp keeps in integrationContext. */
  requests = new Map<string, { id: string; ctx: Context }>();
  /** Contexts in creation order. */
  contexts = new Map<string, { names: string[]; ctx: Context }>();
  activeId: string | undefined;
  failRequests = 0;
  /** Calls never answer. */
  hang = false;
  /** requestContext answers, and takes effect, only after this long. */
  requestDelayMs = 0;

  private record(method: string, ...args: unknown[]) {
    this.calls.push({ method, args });
  }

  private answer<T>(value: () => T): Promise<T> {
    return this.hang ? new Promise<T>(() => { /* never answers */ }) : Promise.resolve(value());
  }

  private idFor(ctx: Context) {
    return "id-" + createHash("sha256").update(JSON.stringify({ ...ctx, ctxName: undefined })).digest("hex").slice(0, 8);
  }

  private item(id: string): ContextListItem {
    const entry = this.contexts.get(id)!;
    return {
      ctxNames: [...entry.names],
      id,
      mainDtsPath: { fsPath: entry.ctx.dtsFile ?? "", includes: [] },
      overlays: (entry.ctx.overlays ?? []).map((fsPath) => ({ fsPath, includes: [] })),
      settings: entry.ctx,
      active: this.activeId === id,
      type: "3rd Party",
    };
  }

  private dropName(id: string, name: string) {
    const entry = this.contexts.get(id);
    if (!entry) {
      return;
    }
    entry.names = entry.names.filter((n) => n !== name);
    if (entry.names.length === 0) {
      this.contexts.delete(id);
      if (this.activeId === id) {
        this.activeId = this.contexts.keys().next().value;
      }
    }
  }

  methodCalls(method: string) {
    return this.calls.filter((c) => c.method === method);
  }

  names(): string[] {
    return [...this.contexts.values()].flatMap((c) => c.names).sort();
  }

  activeNames(): string[] {
    return this.activeId ? [...this.contexts.get(this.activeId)!.names] : [];
  }

  /** What dts-lsp looks like after its server restarted. */
  simulateRestart() {
    this.requests.clear();
    this.contexts.clear();
    this.activeId = undefined;
  }

  setDefaultSettings(settings: IntegrationSettings) {
    this.record("setDefaultSettings", settings);
    return this.answer(() => undefined);
  }

  requestContext(ctx: Context) {
    this.record("requestContext", ctx);
    if (this.failRequests > 0) {
      this.failRequests--;
      return Promise.reject(new Error("Failed to resolve context"));
    }
    const apply = () => {
      const name = String(ctx.ctxName);
      const previous = this.requests.get(name);
      if (previous) {
        this.dropName(previous.id, name);
      }
      const id = this.idFor(ctx);
      this.requests.set(name, { id, ctx });
      const entry = this.contexts.get(id) ?? { names: [], ctx };
      entry.names.push(name);
      this.contexts.set(id, entry);
      return this.item(id);
    };
    if (this.requestDelayMs > 0) {
      const delay = this.requestDelayMs;
      return new Promise<ContextListItem>((resolve) => setTimeout(() => resolve(apply()), delay));
    }
    return this.answer(apply);
  }

  removeContext(id: string, name: string) {
    this.record("removeContext", id, name);
    return this.answer(() => {
      if (this.requests.get(name)?.id === id) {
        this.requests.delete(name);
      }
      this.dropName(id, name);
    });
  }

  setActiveContextByName(name: string) {
    this.record("setActiveContextByName", name);
    return this.answer(() => {
      const id = [...this.contexts.entries()].find(([, c]) => c.names.includes(name))?.[0];
      const changed = this.activeId !== id;
      this.activeId = id;
      return changed;
    });
  }

  getActiveContext() {
    this.record("getActiveContext");
    return this.answer(() => (this.activeId ? this.item(this.activeId) : undefined));
  }

  getContexts() {
    this.record("getContexts");
    return this.answer(() => [...this.contexts.keys()].map((id) => this.item(id)));
  }

  asApi(): IDeviceTreeAPI {
    return this as unknown as IDeviceTreeAPI;
  }
}

function makeBuild(name: string): BuildConfig {
  return {
    name,
    board: "nrf52840dk/nrf52840",
    westBuildArgs: [],
    westBuildCMakeArgs: [],
    confFiles: { config: [], overlay: [] },
  };
}

interface Fixture {
  rootPath: string;
  wsConfig: WorkspaceConfig;
  project: ProjectConfig;
  buildDir(build: string): string;
  file(relPath: string): string;
  setActive(build: string): void;
}

const BUILD_NAMES = ["b1", "b2", "b3", "b4"];

async function makeFixture(): Promise<Fixture> {
  const rootPath = path.toUnix(await fs.mkdtemp(path.join(os.tmpdir(), "zephyr-ide-dts-")));
  const project: ProjectConfig = {
    name: "app",
    relPath: "app",
    buildConfigs: Object.fromEntries(BUILD_NAMES.map((name) => [name, makeBuild(name)])),
    confFiles: { config: [], overlay: [] },
    twisterConfigs: {},
  };
  const wsConfig: WorkspaceConfig = {
    rootPath,
    projects: { app: project },
    activeProject: "app",
    projectStates: { app: { activeBuildConfig: "b1", buildStates: {}, twisterStates: {} } },
  };
  return {
    rootPath,
    wsConfig,
    project,
    buildDir: (build) => path.join(rootPath, "app", build),
    file: (relPath) => path.join(rootPath, relPath),
    setActive: (build) => { wsConfig.projectStates.app.activeBuildConfig = build; },
  };
}

/** Writes the files and a build_info.yml shaped like the one Zephyr's dts.cmake produces. */
async function writeBuild(fixture: Fixture, build: string, devicetree: { files: string[]; userFiles?: string[]; extraUserFiles?: string[] }) {
  for (const file of devicetree.files) {
    await fs.outputFile(fixture.file(file), "/dts-v1/;\n");
  }
  const list = (files: string[]) => files.map((f) => `      - ${fixture.file(f)}`).join("\n");
  const lines = [
    "cmake:",
    "  devicetree:",
    "    files:",
    list(devicetree.files),
  ];
  if (devicetree.userFiles) {
    lines.push("    user-files:", list(devicetree.userFiles));
  }
  if (devicetree.extraUserFiles) {
    lines.push("    extra-user-files:", list(devicetree.extraUserFiles));
  }
  lines.push(
    "    include-dirs:",
    `      - ${fixture.file("zephyr/include")}`,
    "    bindings-dirs:",
    `      - ${fixture.file("zephyr/dts/bindings")}`,
  );
  await fs.outputFile(path.join(fixture.buildDir(build), "build_info.yml"), lines.join("\n") + "\n");
}

/** Makes build_info.yml look rewritten by a newer build. */
async function touchBuildInfo(fixture: Fixture, build: string, secondsAhead: number) {
  const file = path.join(fixture.buildDir(build), "build_info.yml");
  const time = new Date(Date.now() + secondsAhead * 1000);
  await fs.utimes(file, time, time);
}

const TEST_DEFAULTS: IntegrationSettings = { defaultBindingType: "Zephyr", autoChangeContext: false };

suite("dts-lsp integration Test Suite", () => {
  let fixture: Fixture;
  let fake: FakeDtsServer;

  setup(async () => {
    fixture = await makeFixture();
    fake = new FakeDtsServer();
    await resetDtsIntegrationForTesting(fake.asApi(), { activateMs: 100, requestContextMs: 100, callMs: 100 }, TEST_DEFAULTS);
    await writeBuild(fixture, "b1", {
      files: ["boards/board.dts", "shields/shield.overlay", "app/app.overlay", "app/extra.overlay"],
      userFiles: ["app/app.overlay"],
      extraUserFiles: ["app/extra.overlay"],
    });
    // Every other build gets its own board, so each has its own context.
    for (const build of BUILD_NAMES.slice(1)) {
      await writeBuild(fixture, build, { files: [`boards/${build}.dts`] });
    }
  });

  teardown(async () => {
    await resetDtsIntegrationForTesting(undefined);
    await fs.remove(fixture.rootPath);
  });

  test("registers the active build, with every overlay in Zephyr's order, and makes it active", async () => {
    await syncDtsContext(fixture.wsConfig);

    const requests = fake.methodCalls("requestContext");
    assert.strictEqual(requests.length, 1, "only the active build should be registered");
    const ctx = requests[0].args[0] as Context;
    assert.strictEqual(ctx.ctxName, ctxName("b1"));
    assert.strictEqual(ctx.dtsFile, fixture.file("boards/board.dts"));
    assert.deepStrictEqual(ctx.overlays, [
      fixture.file("shields/shield.overlay"),
      fixture.file("app/app.overlay"),
      fixture.file("app/extra.overlay"),
    ]);
    assert.strictEqual(ctx.bindingType, "Zephyr");
    assert.deepStrictEqual(ctx.includePaths, [fixture.file("zephyr/include")]);
    assert.deepStrictEqual(ctx.zephyrBindings, [fixture.file("zephyr/dts/bindings")]);
    assert.deepStrictEqual(fake.activeNames(), [ctxName("b1")]);
  });

  test("does not contact dts-lsp again when nothing changed", async () => {
    await syncDtsContext(fixture.wsConfig);
    const callsAfterFirstSync = fake.calls.length;

    await syncDtsContext(fixture.wsConfig);
    await syncDtsContext(fixture.wsConfig);

    assert.strictEqual(fake.calls.length, callsAfterFirstSync);
  });

  test("a forced sync with unchanged inputs only confirms the active context", async () => {
    await syncDtsContext(fixture.wsConfig);
    fake.calls = [];

    await syncDtsContext(fixture.wsConfig, { force: true });

    assert.deepStrictEqual(fake.calls.map((c) => c.method), ["getActiveContext"]);
  });

  test("switching back to a recent build is a setActive, not a new parse", async () => {
    await syncDtsContext(fixture.wsConfig);
    fixture.setActive("b2");
    await syncDtsContext(fixture.wsConfig);
    fake.calls = [];

    fixture.setActive("b1");
    await syncDtsContext(fixture.wsConfig);

    assert.strictEqual(fake.methodCalls("requestContext").length, 0);
    assert.strictEqual(fake.methodCalls("removeContext").length, 0);
    assert.deepStrictEqual(fake.activeNames(), [ctxName("b1")]);
    assert.deepStrictEqual(fake.names(), [ctxName("b1"), ctxName("b2")]);
  });

  test("keeps at most three contexts, dropping the least recently used", async () => {
    for (const build of BUILD_NAMES) {
      fixture.setActive(build);
      await syncDtsContext(fixture.wsConfig);
    }

    assert.deepStrictEqual(fake.methodCalls("removeContext").map((c) => c.args[1]), [ctxName("b1")]);
    assert.deepStrictEqual(fake.names(), [ctxName("b2"), ctxName("b3"), ctxName("b4")]);
    assert.deepStrictEqual(fake.activeNames(), [ctxName("b4")]);
  });

  test("keeps the context while a pristine build has removed build_info.yml", async () => {
    await syncDtsContext(fixture.wsConfig);
    fake.calls = [];

    await fs.remove(path.join(fixture.buildDir("b1"), "build_info.yml"));
    await syncDtsContext(fixture.wsConfig);

    assert.strictEqual(fake.methodCalls("removeContext").length, 0);
    assert.deepStrictEqual(fake.activeNames(), [ctxName("b1")]);
  });

  test("Clean removes the build's context", async () => {
    await syncDtsContext(fixture.wsConfig);

    await forgetDtsContext(fixture.project, fixture.project.buildConfigs.b1);

    assert.strictEqual(fake.methodCalls("removeContext").length, 1);
    assert.deepStrictEqual(fake.names(), []);
  });

  test("removes the context of a build that was removed from the project", async () => {
    await syncDtsContext(fixture.wsConfig);
    fixture.setActive("b2");
    await syncDtsContext(fixture.wsConfig);

    delete fixture.project.buildConfigs.b1;
    await syncDtsContext(fixture.wsConfig, { force: true });

    assert.deepStrictEqual(fake.names(), [ctxName("b2")]);
  });

  test("an active build that was never built leaves dts-lsp alone", async () => {
    await fs.remove(fixture.buildDir("b2"));
    fixture.setActive("b2");

    await syncDtsContext(fixture.wsConfig);

    assert.strictEqual(fake.methodCalls("setActiveContextByName").length, 0);
    assert.strictEqual(fake.methodCalls("requestContext").length, 0);
  });

  test("building a build that is not active registers it without switching to it", async () => {
    await syncDtsContext(fixture.wsConfig);

    await syncDtsContext(fixture.wsConfig, { force: true, built: { project: fixture.project, build: fixture.project.buildConfigs.b2 } });

    assert.deepStrictEqual(fake.names(), [ctxName("b1"), ctxName("b2")]);
    assert.deepStrictEqual(fake.activeNames(), [ctxName("b1")]);
  });

  test("a rebuild with different overlays re-requests the context under the same name", async () => {
    await syncDtsContext(fixture.wsConfig);

    await writeBuild(fixture, "b1", { files: ["boards/board.dts", "app/app.overlay"], userFiles: ["app/app.overlay"] });
    await touchBuildInfo(fixture, "b1", 10);
    await syncDtsContext(fixture.wsConfig, { force: true });

    const requests = fake.methodCalls("requestContext");
    assert.strictEqual(requests.length, 2);
    assert.deepStrictEqual((requests[1].args[0] as Context).overlays, [fixture.file("app/app.overlay")]);
    assert.strictEqual(fake.methodCalls("removeContext").length, 0, "same name: dts-lsp replaces it itself");
    assert.deepStrictEqual(fake.names(), [ctxName("b1")]);
    assert.deepStrictEqual(fake.activeNames(), [ctxName("b1")]);
  });

  test("picks up a build made outside Zephyr IDE on the next sync", async () => {
    await syncDtsContext(fixture.wsConfig);

    await writeBuild(fixture, "b1", { files: ["boards/board.dts"] });
    await touchBuildInfo(fixture, "b1", 10);
    await syncDtsContext(fixture.wsConfig);

    assert.strictEqual(fake.methodCalls("requestContext").length, 2);
  });

  test("leaves out overlays deleted since the last build", async () => {
    await fs.remove(fixture.file("app/app.overlay"));

    await syncDtsContext(fixture.wsConfig);

    const ctx = fake.methodCalls("requestContext")[0].args[0] as Context;
    assert.deepStrictEqual(ctx.overlays, [fixture.file("shields/shield.overlay"), fixture.file("app/extra.overlay")]);
  });

  test("a failed sync is not retried on every refresh, only when forced or the inputs change", async () => {
    fake.failRequests = 1;
    await syncDtsContext(fixture.wsConfig);
    await syncDtsContext(fixture.wsConfig);
    await syncDtsContext(fixture.wsConfig);
    assert.strictEqual(fake.methodCalls("requestContext").length, 1);

    await syncDtsContext(fixture.wsConfig, { force: true });

    assert.strictEqual(fake.methodCalls("requestContext").length, 2);
    assert.deepStrictEqual(fake.activeNames(), [ctxName("b1")]);
  });

  test("a call that never answers times out instead of blocking later syncs", async () => {
    fake.hang = true;
    await syncDtsContext(fixture.wsConfig);

    fake.hang = false;
    await syncDtsContext(fixture.wsConfig, { force: true });

    assert.deepStrictEqual(fake.activeNames(), [ctxName("b1")]);
  });

  test("a request that timed out but completed later is reused when its inputs still match", async () => {
    fake.requestDelayMs = 250;
    await syncDtsContext(fixture.wsConfig);
    await sleep(300);
    fake.requestDelayMs = 0;

    await syncDtsContext(fixture.wsConfig, { force: true });

    assert.strictEqual(fake.methodCalls("requestContext").length, 1, "no second parse");
    assert.strictEqual(fake.methodCalls("removeContext").length, 0);
    assert.deepStrictEqual(fake.activeNames(), [ctxName("b1")]);
  });

  test("a request that completed after timing out is removed when the build changed since", async () => {
    fake.requestDelayMs = 250;
    await syncDtsContext(fixture.wsConfig);
    await sleep(300);
    fake.requestDelayMs = 0;
    await writeBuild(fixture, "b1", { files: ["boards/board.dts"] });
    await touchBuildInfo(fixture, "b1", 10);

    await syncDtsContext(fixture.wsConfig, { force: true });

    assert.strictEqual(fake.methodCalls("removeContext").length, 1, "the stale late context is removed");
    assert.strictEqual(fake.methodCalls("requestContext").length, 2);
    assert.deepStrictEqual(fake.names(), [ctxName("b1")]);
    assert.deepStrictEqual(((fake.methodCalls("requestContext")[1].args[0]) as Context).overlays, []);
    assert.deepStrictEqual(fake.activeNames(), [ctxName("b1")]);
  });

  test("a forced sync after dts-lsp restarted sends the settings and the context again", async () => {
    await syncDtsContext(fixture.wsConfig);
    fake.simulateRestart();

    await syncDtsContext(fixture.wsConfig, { force: true });

    assert.strictEqual(fake.methodCalls("setDefaultSettings").length, 1);
    assert.strictEqual(fake.methodCalls("requestContext").length, 2);
    assert.deepStrictEqual(fake.activeNames(), [ctxName("b1")]);
  });

  test("the focus check sends the settings and contexts again after dts-lsp restarted", async () => {
    await syncDtsContext(fixture.wsConfig);
    fake.simulateRestart();

    await checkDtsContext(fixture.wsConfig);

    assert.strictEqual(fake.methodCalls("setDefaultSettings").length, 1);
    assert.strictEqual(fake.methodCalls("requestContext").length, 2);
    assert.deepStrictEqual(fake.activeNames(), [ctxName("b1")]);
  });

  test("checking intact contexts changes nothing", async () => {
    await syncDtsContext(fixture.wsConfig);
    fake.calls = [];

    await checkDtsContext(fixture.wsConfig);

    assert.deepStrictEqual(fake.calls.map((c) => c.method), ["getContexts"]);
  });

  test("checks requested while one is waiting are combined", async () => {
    await syncDtsContext(fixture.wsConfig);
    fake.calls = [];

    await Promise.all([1, 2, 3, 4, 5].map(() => checkDtsContext(fixture.wsConfig)));

    assert.strictEqual(fake.methodCalls("getContexts").length, 1);
  });

  test("syncs requested while one is waiting are combined, including force", async () => {
    await syncDtsContext(fixture.wsConfig);
    fake.calls = [];

    await Promise.all([
      syncDtsContext(fixture.wsConfig),
      syncDtsContext(fixture.wsConfig, { force: true }),
      syncDtsContext(fixture.wsConfig),
    ]);

    assert.deepStrictEqual(fake.calls.map((c) => c.method), ["getActiveContext"]);
  });

  test("without dts-lsp installed every call is a no-op", async () => {
    await resetDtsIntegrationForTesting(undefined);

    await syncDtsContext(fixture.wsConfig, { force: true });
    await checkDtsContext(fixture.wsConfig);
    await forgetDtsContext(fixture.project, fixture.project.buildConfigs.b1);

    assert.strictEqual(fake.calls.length, 0);
  });

  test("a workspace that is not ready yet does not contact dts-lsp", async () => {
    const state = { setupPath: fixture.rootPath, pythonEnvironmentSetup: false } as unknown as SetupState;
    await initializeDtsExtIfReady(state, fixture.wsConfig);
    assert.strictEqual(fake.calls.length, 0);
  });
});

suite("isWorkspaceReadyForDts Test Suite", () => {
  let dir: string;
  const state = (pythonEnvironmentSetup: boolean) =>
    ({ setupPath: dir, pythonEnvironmentSetup } as unknown as SetupState);

  setup(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "zide-dts-ready-")); });
  teardown(() => { fs.removeSync(dir); });

  test("needs the Python environment and an initialized west workspace", () => {
    assert.strictEqual(isWorkspaceReadyForDts(state(true)), false, "no .west/config yet");
    fs.outputFileSync(path.join(dir, ".west", "config"), "[manifest]\npath = app\nfile = west.yml\n");
    assert.strictEqual(isWorkspaceReadyForDts(state(false)), false, "no Python environment yet");
    assert.strictEqual(isWorkspaceReadyForDts(state(true)), true);
  });
});

suite("parseBuildInfo Test Suite", () => {
  test("uses the first .dts as the board file and every other devicetree file as an ordered overlay", () => {
    const info = parseBuildInfo({
      cmake: {
        devicetree: {
          files: ["/b/board.dts", "/s/shield.overlay", "/a/app.overlay", "/a/extra.overlay"],
          "user-files": ["/a/app.overlay"],
          "extra-user-files": ["/a/extra.overlay"],
          "include-dirs": ["/z/include"],
          "bindings-dirs": ["/z/dts/bindings"],
        },
        kconfig: { files: ["/a/prj.conf"], "user-files": ["/a/prj.conf"] },
      },
    });

    assert.deepStrictEqual(info, {
      bindingsDirs: ["/z/dts/bindings"],
      dtsFile: "/b/board.dts",
      otherDtsFiles: ["/s/shield.overlay", "/a/app.overlay", "/a/extra.overlay"],
      includeDirs: ["/z/include"],
      kconfigFiles: ["/a/prj.conf"],
      otherKconfigFiles: ["/a/prj.conf"],
    });
  });

  test("keeps user and extra overlays that are missing from files", () => {
    const info = parseBuildInfo({
      cmake: {
        devicetree: {
          files: ["/b/board.dts"],
          "user-files": ["/a/app.overlay"],
          "extra-user-files": ["/a/extra.overlay"],
        },
      },
    });

    assert.deepStrictEqual(info?.otherDtsFiles, ["/a/app.overlay", "/a/extra.overlay"]);
  });

  test("does not need a kconfig section", () => {
    const info = parseBuildInfo({ cmake: { devicetree: { files: ["/b/board.dts"] } } });

    assert.strictEqual(info?.dtsFile, "/b/board.dts");
    assert.deepStrictEqual(info?.kconfigFiles, []);
  });

  test("returns an empty dtsFile when no .dts is listed, and undefined without a devicetree section", () => {
    assert.strictEqual(parseBuildInfo({ cmake: { devicetree: { files: ["/a/app.overlay"] } } })?.dtsFile, "");
    assert.strictEqual(parseBuildInfo({ cmake: { kconfig: { files: [] } } }), undefined);
    assert.strictEqual(parseBuildInfo(undefined), undefined);
  });

  test("ignores malformed lists", () => {
    const info = parseBuildInfo({ cmake: { devicetree: { files: { unexpected: "value" }, "include-dirs": "/z/include" } } });

    assert.deepStrictEqual(info?.otherDtsFiles, []);
    assert.deepStrictEqual(info?.includeDirs, []);
  });
});

suite("buildDefaultDtsSettings Test Suite", () => {
  let root: string;

  setup(async () => {
    root = path.toUnix(await fs.mkdtemp(path.join(os.tmpdir(), "zephyr-ide-dts-defaults-")));
    for (const dir of [
      "zephyr/include/zephyr",
      "zephyr/dts/common",
      "zephyr/dts/arm",
      "zephyr/dts/riscv",
      "zephyr/dts/bindings",
      "modules/hal/vendor/dts/arm",
      "modules/hal/vendor/dts/bindings",
      "modules/lib/nodts",
      "app",
    ]) {
      await fs.ensureDir(path.join(root, dir));
    }
    // A module using the .yaml spelling, which Zephyr also accepts.
    await fs.outputFile(path.join(root, "modules/hal/vendor/zephyr/module.yaml"), "build:\n  settings:\n    dts_root: .\n");
    await fs.outputFile(path.join(root, "modules/lib/nodts/zephyr/module.yml"), "name: nodts\n");
  });

  teardown(async () => {
    await fs.remove(root);
  });

  function settingsFor(projectFolders: string[]) {
    return buildDefaultDtsSettings({
      setupPath: root,
      zephyrDir: path.join(root, "zephyr"),
      modulePaths: [path.join(root, "modules/hal/vendor"), path.join(root, "modules/lib/nodts")],
      projectFolders,
    });
  }

  test("lists include paths per dts root in Zephyr's order and every existing bindings dir", () => {
    const settings = settingsFor([path.join(root, "app")]);
    const p = (rel: string) => path.join(root, rel);

    assert.deepStrictEqual(settings.defaultIncludePaths, [
      p("zephyr/include"),
      p("zephyr/include/zephyr"),
      p("zephyr/dts/common"),
      p("zephyr/dts/arm"),
      p("zephyr/dts/riscv"),
      p("zephyr/dts"),
      p("modules/hal/vendor/dts/arm"),
      p("modules/hal/vendor/dts"),
    ]);
    assert.deepStrictEqual(settings.defaultZephyrBindings, [
      p("zephyr/dts/bindings"),
      p("modules/hal/vendor/dts/bindings"),
    ]);
  });

  test("lets Zephyr IDE own the active context", () => {
    const settings = settingsFor([]);

    assert.strictEqual(settings.autoChangeContext, false);
    assert.strictEqual(settings.allowAdhocContexts, true);
    assert.strictEqual(settings.defaultBindingType, "Zephyr");
  });

  test("locks renames in the Zephyr tree only, and not when a project lives inside it", () => {
    assert.deepStrictEqual(settingsFor([path.join(root, "app")]).defaultLockRenameEdits, [path.join(root, "zephyr")]);
    assert.deepStrictEqual(settingsFor([path.join(root, "zephyr/samples/hello")]).defaultLockRenameEdits, []);
    assert.deepStrictEqual(settingsFor([path.join(root, "zephyr-app")]).defaultLockRenameEdits, [],
      "dts-lsp matches by prefix, so a sibling folder would be locked too");
  });
});
