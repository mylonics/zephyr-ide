/*
Copyright 2024 mylonics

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
import * as path from "path";
import * as vscode from "vscode";
import { ProjectBuildPanel } from "../panels/project_build_view/ProjectBuildPanel";
import type { BuildConfig } from "../project_utilities/build_selector";
import type { SetupState, WorkspaceConfig } from "../setup_utilities/types";

suite("Projects panel config files", () => {
  let root: string;
  let ws: WorkspaceConfig;
  let panel: any;
  const original = { showOpenDialog: vscode.window.showOpenDialog, showQuickPick: vscode.window.showQuickPick };
  const stub = (name: keyof typeof original, value: unknown) =>
    Object.defineProperty(vscode.window, name, { value, configurable: true, writable: true });

  setup(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "zephyr-conf-files-"));
    const build = (name: string): BuildConfig => ({
      name, board: name, westBuildArgs: [], westBuildCMakeArgs: [],
      confFiles: { config: [{ path: "shared.conf", extra: true }], overlay: [] },
    });
    ws = {
      rootPath: root,
      projects: {
        app: {
          name: "app", relPath: "app", confFiles: { config: [], overlay: [] }, twisterConfigs: {},
          buildConfigs: { active: build("active"), shown: build("shown") },
        },
      },
      projectStates: { app: { buildStates: {}, twisterStates: {}, activeBuildConfig: "active" } },
      activeProject: "app",
      initialSetupComplete: true,
      activeSetupState: { initialized: true } as unknown as SetupState,
    } as WorkspaceConfig;

    // The panel shows a build other than the active one.
    panel = Object.create(ProjectBuildPanel.prototype);
    Object.assign(panel, {
      _wsConfig: ws, _selectedProject: "app", _selectedBuildOrTest: "build:shown",
      _context: { workspaceState: { update: async () => { } } },
      updateHtml: () => { }, refreshAfterChange: async () => { },
    });
    stub("showOpenDialog", async () => [vscode.Uri.file(path.join(root, "new.conf"))]);
    stub("showQuickPick", async (items: any[]) => items[1]);
  });

  teardown(async () => {
    stub("showOpenDialog", original.showOpenDialog);
    stub("showQuickPick", original.showQuickPick);
    await fs.remove(root);
  });

  const files = (build: string, kind: "config" | "overlay" = "config") =>
    ws.projects.app.buildConfigs[build].confFiles[kind].map(file => file.path);

  for (const [command, kind] of [["addBuildConfigFile", "config"], ["addBuildOverlayFile", "overlay"]] as const) {
    for (const build of ["shown", undefined]) {
      test(`${command} changes the build on screen ${build ? "" : "even when the message names no build"}`, async () => {
        const untouched = files("active", kind);
        await panel.handleMessage({ command, build });
        assert.ok(files("shown", kind).includes("new.conf"));
        assert.deepStrictEqual(files("active", kind), untouched);
      });
    }
  }

  test("remove and Extra/Override act on the build named in the message", async () => {
    panel._selectedBuildOrTest = "build:active";
    const file = { file: "shared.conf", build: "shown" };
    await panel.handleMessage({ ...file, command: "toggleFileExtra", isKConfig: "true", isProject: "false" });
    assert.ok(!ws.projects.app.buildConfigs.shown.confFiles.config[0].extra);
    assert.strictEqual(ws.projects.app.buildConfigs.active.confFiles.config[0].extra, true);
    await panel.handleMessage({ ...file, command: "removeBuildConfigFile", extra: "false" });
    assert.deepStrictEqual(files("shown"), []);
    assert.deepStrictEqual(files("active"), ["shared.conf"]);
  });
});
