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
import * as fs from "fs-extra";
import * as os from "os";
import * as path from "upath";
import type { Context, ContextListItem, IntegrationSettings } from "devicetree-language-server-types";
import type { IDeviceTreeAPI } from "devicetree-language-server-vscode-types";

import { BuildConfig } from "../project_utilities/build_selector";
import { ProjectConfig } from "../project_utilities/project";
import { WorkspaceConfig } from "../setup_utilities/types";
import {
  buildDefaultDtsSettings,
  checkDtsContext,
  resetDtsIntegrationForTesting,
  syncDtsContext,
} from "../setup_utilities/dts_interface";
import { parseBuildInfo } from "../zephyr_utilities/build";

/**
 * Stands in for dts-lsp's API. It reproduces the server behaviour the
 * integration relies on (checked against dts-lsp's server.ts): a request
 * with an existing name replaces that context, and setActive with a name
 * that matches no context clears the active context.
 */
class FakeDtsApi {
  calls: Array<{ method: string; args: unknown[] }> = [];
  contexts = new Map<string, { id: string; ctx: Context }>();
  active: string | undefined;
  failRequests = 0;
  hang = false;
  private nextId = 1;

  private record(method: string, ...args: unknown[]) {
    this.calls.push({ method, args });
  }

  private maybeHang<T>(value: () => T): Promise<T> {
    return this.hang ? new Promise<T>(() => { /* never answers */ }) : Promise.resolve(value());
  }

  private item(name: string): ContextListItem {
    const entry = this.contexts.get(name)!;
    return {
      ctxNames: [name],
      id: entry.id,
      mainDtsPath: { fsPath: entry.ctx.dtsFile ?? "", includes: [] },
      overlays: (entry.ctx.overlays ?? []).map((fsPath) => ({ fsPath, includes: [] })),
      settings: entry.ctx,
      active: this.active === name,
      type: "3rd Party",
    };
  }

  methodCalls(method: string) {
    return this.calls.filter((c) => c.method === method);
  }

  /** What dts-lsp looks like after its server restarted. */
  simulateRestart() {
    this.contexts.clear();
    this.active = undefined;
  }

  setDefaultSettings(settings: IntegrationSettings) {
    this.record("setDefaultSettings", settings);
    return this.maybeHang(() => undefined);
  }

  requestContext(ctx: Context) {
    this.record("requestContext", ctx);
    if (this.failRequests > 0) {
      this.failRequests--;
      return Promise.reject(new Error("Failed to resolve context"));
    }
    return this.maybeHang(() => {
      const name = String(ctx.ctxName);
      this.contexts.set(name, { id: `id-${this.nextId++}`, ctx });
      return this.item(name);
    });
  }

  removeContext(id: string, name: string) {
    this.record("removeContext", id, name);
    return this.maybeHang(() => {
      if (this.contexts.get(name)?.id === id) {
        this.contexts.delete(name);
        if (this.active === name) {
          this.active = undefined;
        }
      }
    });
  }

  setActiveContextByName(name: string) {
    this.record("setActiveContextByName", name);
    return this.maybeHang(() => {
      const changed = this.active !== (this.contexts.has(name) ? name : undefined);
      this.active = this.contexts.has(name) ? name : undefined;
      return changed;
    });
  }

  getActiveContext() {
    this.record("getActiveContext");
    return this.maybeHang(() => (this.active ? this.item(this.active) : undefined));
  }

  getContexts() {
    this.record("getContexts");
    return this.maybeHang(() => [...this.contexts.keys()].map((name) => this.item(name)));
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
  buildDir(build: string): string;
  file(relPath: string): string;
}

async function makeFixture(): Promise<Fixture> {
  const rootPath = path.toUnix(await fs.mkdtemp(path.join(os.tmpdir(), "zephyr-ide-dts-")));
  const project: ProjectConfig = {
    name: "app",
    relPath: "app",
    buildConfigs: { b1: makeBuild("b1"), b2: makeBuild("b2") },
    confFiles: { config: [], overlay: [] },
    twisterConfigs: {},
  };
  return {
    rootPath,
    wsConfig: {
      rootPath,
      projects: { app: project },
      activeProject: "app",
      projectStates: { app: { activeBuildConfig: "b1", buildStates: {}, twisterStates: {} } },
    },
    buildDir: (build) => path.join(rootPath, "app", build),
    file: (relPath) => path.join(rootPath, relPath),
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

suite("dts-lsp integration Test Suite", () => {
  let fixture: Fixture;
  let fake: FakeDtsApi;

  setup(async () => {
    fixture = await makeFixture();
    fake = new FakeDtsApi();
    await resetDtsIntegrationForTesting(fake.asApi(), { activateMs: 200, requestContextMs: 200, callMs: 200 });
    await writeBuild(fixture, "b1", {
      files: ["boards/board.dts", "shields/shield.overlay", "app/app.overlay", "app/extra.overlay"],
      userFiles: ["app/app.overlay"],
      extraUserFiles: ["app/extra.overlay"],
    });
  });

  teardown(async () => {
    await resetDtsIntegrationForTesting(undefined);
    await fs.remove(fixture.rootPath);
  });

  test("registers only the active build, with every overlay in Zephyr's order, and makes it active", async () => {
    await writeBuild(fixture, "b2", { files: ["boards/other.dts"] });

    await syncDtsContext(fixture.wsConfig);

    const requests = fake.methodCalls("requestContext");
    assert.strictEqual(requests.length, 1, "only the active build should be registered");
    const ctx = requests[0].args[0] as Context;
    assert.strictEqual(ctx.ctxName, "app-b1");
    assert.strictEqual(ctx.dtsFile, fixture.file("boards/board.dts"));
    assert.deepStrictEqual(ctx.overlays, [
      fixture.file("shields/shield.overlay"),
      fixture.file("app/app.overlay"),
      fixture.file("app/extra.overlay"),
    ]);
    assert.strictEqual(ctx.bindingType, "Zephyr");
    assert.deepStrictEqual(ctx.includePaths, [fixture.file("zephyr/include")]);
    assert.deepStrictEqual(ctx.zephyrBindings, [fixture.file("zephyr/dts/bindings")]);
    assert.strictEqual(fake.active, "app-b1");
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

  test("switching the active build replaces the context", async () => {
    await writeBuild(fixture, "b2", { files: ["boards/other.dts"] });
    await syncDtsContext(fixture.wsConfig);
    const firstId = fake.contexts.get("app-b1")!.id;

    fixture.wsConfig.projectStates.app.activeBuildConfig = "b2";
    await syncDtsContext(fixture.wsConfig);

    assert.deepStrictEqual(fake.methodCalls("removeContext").map((c) => c.args), [[firstId, "app-b1"]]);
    assert.deepStrictEqual([...fake.contexts.keys()], ["app-b2"]);
    assert.strictEqual(fake.active, "app-b2");
  });

  test("removes the context when the active build's output is gone, without a setActive call", async () => {
    await syncDtsContext(fixture.wsConfig);
    fake.calls = [];

    await fs.remove(fixture.buildDir("b1"));
    await syncDtsContext(fixture.wsConfig);

    assert.deepStrictEqual(fake.calls.map((c) => c.method), ["removeContext"]);
    assert.strictEqual(fake.contexts.size, 0);
  });

  test("an active build that was never built does not clear dts-lsp's active context", async () => {
    fixture.wsConfig.projectStates.app.activeBuildConfig = "b2";

    await syncDtsContext(fixture.wsConfig);

    assert.strictEqual(fake.methodCalls("setActiveContextByName").length, 0);
    assert.strictEqual(fake.methodCalls("requestContext").length, 0);
  });

  test("removes the context when the active project is removed", async () => {
    await syncDtsContext(fixture.wsConfig);

    fixture.wsConfig.activeProject = undefined;
    await syncDtsContext(fixture.wsConfig);

    assert.strictEqual(fake.methodCalls("removeContext").length, 1);
    assert.strictEqual(fake.contexts.size, 0);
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
    assert.strictEqual(fake.active, "app-b1");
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

  test("a failing requestContext never rejects and is retried on the next sync", async () => {
    fake.failRequests = 1;

    await syncDtsContext(fixture.wsConfig);
    assert.strictEqual(fake.contexts.size, 0);

    await syncDtsContext(fixture.wsConfig);
    assert.strictEqual(fake.methodCalls("requestContext").length, 2);
    assert.strictEqual(fake.active, "app-b1");
  });

  test("a dts-lsp call that never answers times out instead of blocking later syncs", async () => {
    fake.hang = true;
    await syncDtsContext(fixture.wsConfig);

    fake.hang = false;
    await syncDtsContext(fixture.wsConfig);

    assert.strictEqual(fake.active, "app-b1");
  });

  test("sends the context again after dts-lsp lost it", async () => {
    await syncDtsContext(fixture.wsConfig);
    fake.simulateRestart();

    await checkDtsContext(fixture.wsConfig);

    assert.strictEqual(fake.methodCalls("requestContext").length, 2);
    assert.strictEqual(fake.active, "app-b1");
  });

  test("checking an intact context changes nothing", async () => {
    await syncDtsContext(fixture.wsConfig);
    fake.calls = [];

    await checkDtsContext(fixture.wsConfig);

    assert.deepStrictEqual(fake.calls.map((c) => c.method), ["getContexts"]);
  });

  test("without dts-lsp installed every call is a no-op", async () => {
    await resetDtsIntegrationForTesting(undefined);

    await syncDtsContext(fixture.wsConfig, { force: true });
    await checkDtsContext(fixture.wsConfig);

    assert.strictEqual(fake.calls.length, 0);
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

  test("locks renames in Zephyr and modules, except roots that hold a project", () => {
    assert.deepStrictEqual(settingsFor([path.join(root, "app")]).defaultLockRenameEdits, [
      path.join(root, "zephyr"),
      path.join(root, "modules/hal/vendor"),
      path.join(root, "modules/lib/nodts"),
    ]);
    assert.deepStrictEqual(settingsFor([path.join(root, "zephyr/samples/hello")]).defaultLockRenameEdits, [
      path.join(root, "modules/hal/vendor"),
      path.join(root, "modules/lib/nodts"),
    ]);
  });
});
