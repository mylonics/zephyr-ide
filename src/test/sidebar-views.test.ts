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
import * as fs from "fs";
import * as os from "os";
import * as path from "upath";
import * as vscode from "vscode";
import { parseLocalFlashBind, resolveEffectiveFlashBind } from "../project_utilities/debug-bind-resolution";
import { ensureActiveProject, findProjectOfFile, resolveActiveProjectBuild } from "../project_utilities/project";
import { GlobalConfig, WorkspaceConfig } from "../setup_utilities/types";
import { deactivateWorkspace, removeWorkspaceFromRegistry } from "../setup_utilities/workspace-setup";
import { ActiveProjectView } from "../tree_views/ActiveProjectView";
import { BuildFilesView } from "../tree_views/BuildFilesView";
import { ExtensionSetupView } from "../tree_views/ExtensionSetupView";
import { ProjectConfigView } from "../tree_views/ProjectConfigView";
import { ProjectTreeView } from "../tree_views/ProjectTreeView";
import { getSetupStatus, SetupView } from "../tree_views/SetupView";
import { SidebarItem, SidebarView } from "../tree_views/SidebarView";
import { WestWorkspaceView } from "../tree_views/WestWorkspaceView";

suite("Sidebar views", () => {
  const extensionRoot = path.resolve(__dirname, "../..");
  const { contributes } = JSON.parse(fs.readFileSync(path.join(extensionRoot, "package.json"), "utf8"));
  const settings = () => vscode.workspace.getConfiguration("zephyr-ide.activeProjectPanel");
  const originalWarning = vscode.window.showWarningMessage;

  let rootPath: string;
  let context: vscode.ExtensionContext;
  let wsConfig: WorkspaceConfig;
  let globalConfig: GlobalConfig;

  setup(() => {
    rootPath = path.toUnix(fs.mkdtempSync(path.join(os.tmpdir(), "zide-sidebar-")));
    for (const file of ["blinky/src/main.cpp", "blinky/CMakeLists.txt", ".west/config", "zephyr/boards/nordic/nrf52840dk/nrf52840dk_nrf52840.dts"]) {
      fs.mkdirSync(path.dirname(path.join(rootPath, file)), { recursive: true });
      fs.writeFileSync(path.join(rootPath, file), "");
    }
    fs.mkdirSync(path.join(rootPath, ".vscode"));
    fs.writeFileSync(path.join(rootPath, ".vscode/zephyr-ide.json"), JSON.stringify({
      runnerProfiles: [{
        name: "bench", flash: { kind: "west-flash", runner: "openocd" }, debug: { kind: "cortex-debug", runner: "jlink" }, attach: { kind: "auto" },
      }],
    }));

    const store = new Map<string, unknown>();
    const memento = {
      get: (key: string, fallback?: unknown) => store.get(key) ?? fallback,
      update: async (key: string, value: unknown) => { store.set(key, value); },
      keys: () => [...store.keys()],
    };
    context = {
      workspaceState: memento, globalState: memento, subscriptions: [], extensionPath: extensionRoot,
      environmentVariableCollection: { clear() { }, replace() { }, append() { }, prepend() { }, get: () => undefined },
    } as unknown as vscode.ExtensionContext;

    wsConfig = {
      rootPath,
      activeProject: "blinky",
      projects: {
        blinky: {
          name: "blinky", relPath: "blinky",
          confFiles: { config: [{ path: "blinky/a.conf" }, { path: "blinky/b.conf", extra: true }], overlay: [] },
          buildConfigs: {
            debug: {
              name: "debug", board: "nrf52840dk/nrf52840", revision: "1.0.0", relBoardSubDir: "nordic/nrf52840dk", westBuildArgs: [], westBuildCMakeArgs: ["-DA=1"],
              confFiles: { config: [], overlay: [{ path: "blinky/a.overlay" }] },
            },
            release: { name: "release", board: "native_sim", relBoardSubDir: "native_sim", westBuildArgs: [], westBuildCMakeArgs: [], confFiles: { config: [], overlay: [] } },
          },
          twisterConfigs: { smoke: { name: "smoke", platform: "native_sim", tests: ["a", "b"], args: "" } },
        },
        "sensor-hub": { name: "sensor-hub", relPath: "sensor-hub", confFiles: { config: [], overlay: [] }, buildConfigs: {}, twisterConfigs: {} },
      },
      projectStates: {
        blinky: { activeBuildConfig: "debug", activeTwisterConfig: "smoke", buildStates: { debug: { localActiveProfile: "bench" }, release: {} } },
        "sensor-hub": { buildStates: {} },
      },
      activeSetupState: {
        setupPath: `${rootPath}/`, zephyrDir: `${rootPath}/zephyr`, zephyrVersion: { major: 4, minor: 4, patch: 1 }, initialized: true, westUpdated: true,
      },
    } as unknown as WorkspaceConfig;

    globalConfig = {
      toolsAvailable: true, sdkInstalled: true, sdkVersion: "1.0.1",
      setupStateDictionary: { [rootPath]: {}, [`${rootPath}/`]: {}, [`${rootPath}/blinky`]: {}, [`${rootPath}/gone`]: {} },
    } as unknown as GlobalConfig;
  });

  teardown(async () => {
    (vscode.window as any).showWarningMessage = originalWarning;
    for (const name of ["showBuildPristine", "showBuild", "showFlash", "showBuildFlash", "showDebug", "showBuildDebug", "showAttach", "showBuildDashboard"]) {
      await settings().update(name, undefined, vscode.ConfigurationTarget.Global);
    }
    fs.rmSync(rootPath, { recursive: true, force: true });
  });

  const views = (): Record<string, SidebarView<any>> => ({
    zephyrIdeExtensionSetup: new ExtensionSetupView(context, wsConfig, globalConfig),
    zephyrIdeWestWorkspaces: new WestWorkspaceView(context, wsConfig, globalConfig),
    zephyrIdeSetupReady: new SetupView("ready", context, wsConfig, globalConfig),
    zephyrIdeSetupIncomplete: new SetupView("incomplete", context, wsConfig, globalConfig),
    zephyrIdeProjects: new ProjectTreeView(context, wsConfig),
    zephyrIdeProjectStatus: new ProjectConfigView(context, wsConfig),
    zephyrIdeBuildFiles: new BuildFilesView(context, wsConfig),
    zephyrIdeActiveProject: new ActiveProjectView(context, wsConfig),
  });
  const rows = <D>(view: SidebarView<D>, parent?: SidebarItem<D>): SidebarItem<D>[] =>
    view.getChildren(parent).flatMap(item => [item, ...rows(view, item)]);
  const find = <D>(view: SidebarView<D>, label: string): SidebarItem<D> => {
    const item = rows(view).find(row => row.label === label);
    assert.ok(item, `no row "${label}"`);
    return item;
  };
  const outline = <D>(view: SidebarView<D>, parent?: SidebarItem<D>, indent = ""): string[] =>
    view.getChildren(parent).flatMap(item =>
      [`${indent}${String(item.label)}${item.description ? ` | ${String(item.description)}` : ""}`, ...outline(view, item, `${indent}  `)]);
  const isHighlighted = (item: vscode.TreeItem) => !!(item.iconPath as vscode.ThemeIcon).color;
  const contextOf = <D>(view: SidebarView<D>, label: string) => find(view, label).contextValue;

  test("the projects are listed with their builds, runner profiles and tests", () => {
    assert.deepStrictEqual(outline(views().zephyrIdeProjects), [
      "blinky",
      "  debug | nrf52840dk/nrf52840@1.0.0",
      "    bench (local)",
      "  release | native_sim",
      "    None",
      "  smoke | native_sim",
      "sensor-hub",
      "  Add Build",
    ]);
  });

  test("only what is in use is highlighted, and the rest can be clicked", () => {
    const projects = rows(views().zephyrIdeProjects);
    assert.deepStrictEqual(projects.filter(isHighlighted).map(item => item.label), ["blinky", "debug", "smoke"]);
    assert.deepStrictEqual(projects.filter(item => item.command?.command === "zephyr-ide.tree-view.select").map(item => item.label), ["release", "sensor-hub"]);
    assert.deepStrictEqual(rows(views().zephyrIdeWestWorkspaces).filter(isHighlighted).map(item => item.id), [rootPath]);
  });

  test("the details show the files of the project and what belongs to the build and test", () => {
    assert.deepStrictEqual(outline(views().zephyrIdeProjectStatus), [
      "blinky",
      "  main.cpp | blinky",
      "  CMakeLists.txt",
      "  Kconfig",
      "    Config | blinky/a.conf",
      "    Extra Config | blinky/b.conf",
      "  Devicetree Overlay",
      "debug",
      "  Board | nrf52840dk/nrf52840@1.0.0",
      "  Board Directory | nordic/nrf52840dk",
      "  Kconfig",
      "  Devicetree Overlay",
      "    Overlay | blinky/a.overlay",
      "  West Arguments",
      "  CMake Arguments | -DA=1",
      "bench (local)",
      "  Flash | openocd",
      "  Debug | jlink",
      "  Attach | Auto (runners.yaml)",
      "smoke",
      "  Platform | native_sim",
      "  Tests | a, b",
      "  Arguments",
    ]);
  });

  test("a click on a file opens it", async () => {
    const view = new ProjectConfigView(context, wsConfig);
    fs.writeFileSync(path.join(rootPath, "blinky/a.conf"), "CONFIG_A=y\n");
    for (const [label, file] of [["main.cpp", "blinky/src/main.cpp"], ["Config", "blinky/a.conf"]]) {
      const item = find(view, label);
      assert.strictEqual(item.command?.command, "zephyr-ide.config-view.open-file");
      await view.openFile(item);
      assert.strictEqual(vscode.window.activeTextEditor?.document.uri.fsPath, vscode.Uri.file(path.join(rootPath, file)).fsPath);
    }
    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
  });

  test("the actions show the runner they use", async () => {
    const view = views().zephyrIdeActiveProject;
    assert.deepStrictEqual(outline(view), [
      "Build | debug",
      "Flash | openocd (local)",
      "Debug | jlink (local)",
      "Attach | Auto (runners.yaml) (local)",
      "Run Tests | smoke",
      "Build Dashboard | debug",
    ]);
    wsConfig.projectStates.blinky.buildStates.debug = { localBinds: { flash: "west-flash:pyocd" } };
    assert.strictEqual(find(view, "Flash").description, "pyocd (local bind)");
    assert.strictEqual(find(view, "Debug").description, "Auto (runners.yaml)");
  });

  test("an action without its own row gets a button on a related one", async () => {
    const view = views().zephyrIdeActiveProject;
    assert.strictEqual(contextOf(view, "Build"), "activeProject.build.withPristine");
    assert.strictEqual(contextOf(view, "Flash"), "activeProject.flash.withBuildFlash");
    for (const name of ["showBuildPristine", "showBuildFlash"]) { await settings().update(name, true, vscode.ConfigurationTarget.Global); }
    await settings().update("showBuildDashboard", false, vscode.ConfigurationTarget.Global);
    assert.strictEqual(contextOf(view, "Build"), "activeProject.build.withKconfig");
    assert.strictEqual(contextOf(view, "Flash"), "activeProject.flash");
    assert.strictEqual(contextOf(view, "Build and Flash"), "activeProject.buildFlash");
  });

  test("every button is shown on some row, and every row runs a command that exists", async () => {
    await vscode.extensions.getExtension("mylonics.zephyr-ide")?.activate();
    const contexts: Record<string, Set<string>> = {};
    const clicks = new Set<string>();
    const collect = () => {
      for (const [id, view] of Object.entries(views())) {
        for (const item of rows(view)) {
          if (item.contextValue) { (contexts[id] ??= new Set()).add(item.contextValue); }
          if (item.command) { clicks.add(item.command.command); }
        }
      }
    };
    collect();
    await settings().update("showBuildDashboard", false, vscode.ConfigurationTarget.Global);
    collect();
    await settings().update("showBuildDebug", true, vscode.ConfigurationTarget.Global);
    collect();

    const menus: { command: string; when: string }[] = contributes.menus["view/item/context"];
    for (const { command, when } of menus) {
      const [, view, viewPattern, equal, pattern] = /^view (?:== (\w+)|=~ \/(.+?)\/) && viewItem (?:== (\S+)|=~ \/(.+)\/)$/.exec(when) ?? [];
      const shownIn = Object.keys(contexts).filter(id => view ? id === view : new RegExp(viewPattern).test(id));
      assert.ok(shownIn.length > 0, when);
      for (const id of shownIn) {
        const matches = [...contexts[id]].filter(value => equal ? value === equal : new RegExp(pattern).test(value));
        assert.ok(matches.length > 0, `${command} has no row in ${id}: ${when}`);
      }
    }

    const source = fs.readFileSync(path.join(extensionRoot, "src/tree_views/sidebar.ts"), "utf8");
    const reused = Array.from(source.matchAll(/\brun(?:OnRow\(item, |\()"([\w-]+)"/g), match => `zephyr-ide.${match[1]}`);
    assert.ok(reused.length > 0);
    const existing = new Set(await vscode.commands.getCommands());
    assert.deepStrictEqual([...menus.map(menu => menu.command), ...clicks, ...reused].filter(id => !existing.has(id)), []);
  });

  test("a closed row stays closed after the view is made anew", () => {
    const id = find(views().zephyrIdeProjects, "blinky").id;
    void context.workspaceState.update("zephyr-ide.closed-rows.zephyrIdeProjects", [id]);
    const view = views().zephyrIdeProjects;
    assert.strictEqual(find(view, "blinky").collapsibleState, vscode.TreeItemCollapsibleState.Collapsed);
    assert.strictEqual(find(view, "debug").collapsibleState, vscode.TreeItemCollapsibleState.Expanded);
    assert.strictEqual(find(view, "smoke").collapsibleState, vscode.TreeItemCollapsibleState.None);
  });

  test("a row that starts closed stays open after the user opened it", () => {
    void context.workspaceState.update("zephyr-ide.closed-rows.zephyrIdeBuildFiles", ["config", "application"]);
    const states = () => views().zephyrIdeBuildFiles.getChildren().slice(0, 3).map(item => item.collapsibleState);
    const { Collapsed, Expanded } = vscode.TreeItemCollapsibleState;
    assert.deepStrictEqual(states(), [Collapsed, Expanded, Collapsed]);
  });

  test("the layout decides which views there are", () => {
    const shown = (layout: string, setupStatus: string) => contributes.views["zephyr-ide-main"]
      .filter(({ when }: { when?: string }) => (when?.split(" && ") ?? []).every(condition => {
        const [, key, operator, value] = /^(\S+) ([!=]=) '(.+)'$/.exec(condition)!;
        const actual = { "config.zephyr-ide.sidebarLayout": layout, "zephyr-ide.setupStatus": setupStatus }[key];
        assert.ok(actual, condition);
        return (actual === value) === (operator === "==");
      }))
      .map(({ id }: { id: string }) => id);
    const classic = ["zephyrIdeExtensionSetup", "zephyrIdeWestWorkspaces", "zephyrIdeProjects", "zephyrIdeProjectStatus", "zephyrIdeActiveProject"];
    const { default: layout, enum: layouts } = contributes.configuration.properties["zephyr-ide.sidebarLayout"];
    assert.deepStrictEqual([layout, ...layouts], ["classic", "classic", "build-files"]);
    for (const status of ["ready", "incomplete"]) { assert.deepStrictEqual(shown("classic", status), classic); }
    assert.deepStrictEqual(shown("build-files", "ready"), ["zephyrIdeSetupReady", "zephyrIdeProjects", "zephyrIdeBuildFiles", "zephyrIdeActiveProject"]);
    assert.deepStrictEqual(shown("build-files", "incomplete"), ["zephyrIdeSetupIncomplete", "zephyrIdeProjects", "zephyrIdeBuildFiles", "zephyrIdeActiveProject"]);
  });

  test("the setup view puts what is left to do first", () => {
    const name = path.basename(rootPath);
    const workspaces = [`  ${name} | West workspace`, "  blinky | West workspace", "  gone | Path no longer exists"];
    assert.strictEqual(getSetupStatus(wsConfig, globalConfig), "ready");
    assert.deepStrictEqual(outline(views().zephyrIdeSetupReady), [
      `${name} | West workspace`, ...workspaces,
      "Tools and Setup | Ready", "  Overview", "  Host Tools | Ready", "  Zephyr SDK | v1.0.1", "  Workspace Setup | Initialized", "  West Update | Updated", "  Runner Profiles",
    ]);

    globalConfig.sdkInstalled = false;
    wsConfig.activeSetupState!.westUpdated = false;
    assert.strictEqual(getSetupStatus(wsConfig, globalConfig), "incomplete");
    assert.deepStrictEqual(outline(views().zephyrIdeSetupIncomplete), [
      `${name} | West workspace`, ...workspaces, "Zephyr SDK | Not Installed", "West Update | Not Updated",
      "Tools and Setup", "  Overview", "  Host Tools | Ready", "  Workspace Setup | Initialized", "  Runner Profiles",
    ]);

    wsConfig.activeSetupState = undefined;
    assert.deepStrictEqual(outline(views().zephyrIdeSetupIncomplete).slice(0, 5), ["West Workspaces", ...workspaces, "Zephyr SDK | Not Installed"]);
    globalConfig.setupStateDictionary = undefined;
    assert.strictEqual(views().zephyrIdeSetupIncomplete.getChildren()[0].label, "Zephyr SDK");
  });

  test("a workspace is listed once, and marked when its folder is gone", () => {
    const items = rows(views().zephyrIdeWestWorkspaces);
    assert.deepStrictEqual(items.map(item => [path.basename(item.id!), item.contextValue]), [
      [path.basename(rootPath), "westWorkspace.active"],
      ["blinky", "westWorkspace.inactive"],
      ["gone", "westWorkspace.invalid"],
    ]);
  });

  test("a workspace leaves the registry and the open folder only after a confirmation", async () => {
    const answer = (button: string | undefined) => { (vscode.window as any).showWarningMessage = async () => button; };
    answer(undefined);
    await removeWorkspaceFromRegistry(context, wsConfig, globalConfig, rootPath);
    await deactivateWorkspace(context, wsConfig);
    assert.strictEqual(Object.keys(globalConfig.setupStateDictionary!).length, 4);
    assert.ok(wsConfig.activeSetupState);

    answer("Remove from Registry");
    await removeWorkspaceFromRegistry(context, wsConfig, globalConfig, `${rootPath}/gone`);
    assert.ok(wsConfig.activeSetupState, "another workspace was removed");
    await removeWorkspaceFromRegistry(context, wsConfig, globalConfig, rootPath);
    assert.deepStrictEqual(Object.keys(globalConfig.setupStateDictionary!), [`${rootPath}/blinky`]);
    assert.strictEqual(wsConfig.activeSetupState, undefined);
  });

  test("the next project becomes active when the active one is removed", () => {
    delete wsConfig.projects.blinky;
    const { zephyrIdeProjectStatus: details, zephyrIdeActiveProject: actions } = views();
    assert.deepStrictEqual([...rows(details), ...rows(actions)], [], "without an active project the views are empty");

    ensureActiveProject(wsConfig);
    assert.strictEqual(wsConfig.activeProject, "sensor-hub");
    assert.strictEqual(details.getChildren()[0].label, "sensor-hub");

    delete wsConfig.projects["sensor-hub"];
    ensureActiveProject(wsConfig);
    assert.strictEqual(wsConfig.activeProject, undefined);
  });

  test("a file belongs to the innermost project around it", () => {
    const of = (...relPaths: string[]) => {
      const projects = Object.fromEntries(relPaths.map(relPath => [relPath, { relPath }]));
      return (file: string) => findProjectOfFile({ rootPath, projects } as unknown as WorkspaceConfig, path.join(rootPath, file));
    };
    const similar = of("blinky", "blinky2", "apps/blinky");
    assert.strictEqual(similar("blinky/src/main.c"), "blinky");
    assert.strictEqual(similar("blinky2/src/main.c"), "blinky2");
    assert.strictEqual(similar("apps/blinky/src/main.c"), "apps/blinky");
    assert.strictEqual(similar("docs/blinky.md"), undefined);
    const nested = of(".", "apps", "apps/tests");
    assert.strictEqual(nested("apps/tests/main.c"), "apps/tests");
    assert.strictEqual(nested("apps/main.c"), "apps");
    assert.strictEqual(nested("main.c"), ".");
  });

  test("a flash runner set on this computer goes before the profile", () => {
    const build = () => resolveActiveProjectBuild(wsConfig)!;
    assert.deepStrictEqual(parseLocalFlashBind("west-flash:openocd?probe=x"), { kind: "west-flash", runner: "openocd" });
    assert.deepStrictEqual(parseLocalFlashBind("runner:jlink"), { kind: "west-flash", runner: "jlink" });
    assert.deepStrictEqual(parseLocalFlashBind("nrfjprog"), { kind: "west-flash", runner: "nrfjprog" });

    assert.strictEqual(resolveEffectiveFlashBind(wsConfig, build()).source, "profile");
    build().build.bindOverrides = { flash: { extraArgs: ["--erase"] } };
    const state = wsConfig.projectStates.blinky.buildStates.debug;
    state.localBinds = { flash: "west-flash:pyocd" };
    assert.deepStrictEqual(resolveEffectiveFlashBind(wsConfig, build()),
      { bind: { kind: "west-flash", runner: "pyocd" }, override: { extraArgs: ["--erase"] }, source: "local" });
    wsConfig.projectStates.blinky.buildStates.debug = {};
    assert.strictEqual(resolveEffectiveFlashBind(wsConfig, build()).source, "default");
  });
});
