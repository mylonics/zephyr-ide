/*
Copyright 2025-2026 mylonics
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
import * as path from "path";
import * as vscode from "vscode";

import { getUseClangd, loadProjectsFromFile } from "../setup_utilities/workspace-config";
import { detectInstalledSDKVersion, listAvailableSDKs } from "../setup_utilities/west_sdk";
import { setWorkspaceState } from "../setup_utilities/state-management";
import { WorkspaceConfig } from "../setup_utilities/types";

/**
 * Opening a window must not change user settings or create folders. These
 * cover the read paths that run on every activation.
 */
suite("Activation Side Effects Test Suite", () => {
    const config = () => vscode.workspace.getConfiguration();

    teardown(async () => {
        await config().update("zephyr-ide.useClangd", undefined, vscode.ConfigurationTarget.Global);
        await config().update("zephyr-ide.useClangd", undefined, vscode.ConfigurationTarget.Workspace);
    });

    test("getUseClangd follows an explicit setting in any scope", async () => {
        await config().update("zephyr-ide.useClangd", true, vscode.ConfigurationTarget.Global);
        assert.strictEqual(getUseClangd(), true);
        await config().update("zephyr-ide.useClangd", false, vscode.ConfigurationTarget.Workspace);
        assert.strictEqual(getUseClangd(), false, "workspace value overrides the user value");
    });

    test("getUseClangd without a setting reflects the installed extensions and writes nothing", async () => {
        const expected = !!vscode.extensions.getExtension("llvm-vs-code-extensions.vscode-clangd")
            && !vscode.extensions.getExtension("ms-vscode.cpptools");
        assert.strictEqual(getUseClangd(), expected);
        const inspected = config().inspect<boolean>("zephyr-ide.useClangd");
        assert.strictEqual(inspected?.globalValue, undefined);
        assert.strictEqual(inspected?.workspaceValue, undefined);
    });

    test("SDK scans do not create the default toolchain folder", async () => {
        const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "zide-home-"));
        const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, SDK: process.env.ZEPHYR_SDK_INSTALL_DIR };
        const savedToolchainDir = config().inspect<string | null>("zephyr-ide.toolchainDirectory");
        try {
            process.env.HOME = fakeHome;
            process.env.USERPROFILE = fakeHome;
            delete process.env.ZEPHYR_SDK_INSTALL_DIR;
            if (savedToolchainDir?.globalValue !== undefined) {
                await config().update("zephyr-ide.toolchainDirectory", undefined, vscode.ConfigurationTarget.Global);
            }
            // Only meaningful when nothing else points at a toolchain folder.
            if (config().get<string | null>("zephyr-ide.toolchainDirectory")) {
                return;
            }

            const list = await listAvailableSDKs();
            assert.strictEqual(list.success, true);
            assert.deepStrictEqual(list.versions, []);
            assert.strictEqual(await detectInstalledSDKVersion(), undefined);
            assert.strictEqual(fs.existsSync(path.join(fakeHome, ".zephyr_ide")), false,
                "scanning for SDKs must not create ~/.zephyr_ide");
        } finally {
            for (const [key, value] of [["HOME", saved.HOME], ["USERPROFILE", saved.USERPROFILE], ["ZEPHYR_SDK_INSTALL_DIR", saved.SDK]] as const) {
                if (value === undefined) { delete process.env[key]; } else { process.env[key] = value; }
            }
            if (savedToolchainDir?.globalValue !== undefined) {
                await config().update("zephyr-ide.toolchainDirectory", savedToolchainDir.globalValue, vscode.ConfigurationTarget.Global);
            }
            fs.rmSync(fakeHome, { recursive: true, force: true });
        }
    });

    test("binding a folder without projects does not create .vscode/zephyr-ide.json", async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "zide-bind-"));
        const file = path.join(root, ".vscode", "zephyr-ide.json");
        const context = { workspaceState: { update: async () => { /* no-op */ } } } as unknown as vscode.ExtensionContext;
        const ws = {
            rootPath: root, projects: {}, projectStates: {},
            activeSetupState: { initialized: true, setupPath: path.dirname(root) },
        } as unknown as WorkspaceConfig;
        try {
            // What binding a folder does (startup, automatic setup): load, then save.
            await loadProjectsFromFile(ws);
            await setWorkspaceState(context, ws);
            assert.strictEqual(fs.existsSync(file), false, "an empty project list is not written");

            ws.projects = { app: { name: "app" } } as unknown as WorkspaceConfig["projects"];
            await setWorkspaceState(context, ws);
            assert.deepStrictEqual(Object.keys(JSON.parse(fs.readFileSync(file, "utf8")).projects), ["app"]);

            ws.projects = {};
            await setWorkspaceState(context, ws);
            assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, "utf8")).projects, {},
                "removing the last project still updates an existing file");
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    test("binding a folder keeps the projects in its .vscode/zephyr-ide.json", async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "zide-bind-"));
        const file = path.join(root, ".vscode", "zephyr-ide.json");
        const write = (text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
        const projectsInFile = () => JSON.parse(fs.readFileSync(file, "utf8")).projects;
        const context = { workspaceState: { update: async () => { /* no-op */ } } } as unknown as vscode.ExtensionContext;
        // What setup flows have in memory for a folder that was never opened before, such as a fresh clone.
        const bind = (projects = {}) => ({
            rootPath: root, projects, projectStates: {},
            activeSetupState: { initialized: true, setupPath: path.dirname(root) },
        } as unknown as WorkspaceConfig);
        const app = { relPath: "app", buildConfigs: {} };
        try {
            write(JSON.stringify({ projects: { app }, runnerProfiles: [{ name: "bench" }] }));
            const ws = bind();
            await setWorkspaceState(context, ws);
            assert.deepStrictEqual(projectsInFile(), { app });
            assert.deepStrictEqual(ws.projects, { app }, "and they are available right away");

            // From here on, memory is ahead of the file.
            ws.projects = {};
            await setWorkspaceState(context, ws);
            assert.deepStrictEqual(projectsInFile(), {}, "removing them still works");

            write(JSON.stringify({ projects: { app } }));
            await setWorkspaceState(context, bind({ added: { relPath: "added" }, app: { relPath: "outdated" } }));
            assert.deepStrictEqual(projectsInFile(), { added: { relPath: "added" }, app }, "with a project added before the setup");
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    test("a .vscode/zephyr-ide.json that can't be read is left alone", async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "zide-bind-"));
        const file = path.join(root, ".vscode", "zephyr-ide.json");
        const saved: WorkspaceConfig[] = [];
        const context = { workspaceState: { update: async (_key: string, value: WorkspaceConfig) => { saved.push(value); } } } as unknown as vscode.ExtensionContext;
        const ws = {
            rootPath: root, projects: { app: { relPath: "app" } }, projectStates: {},
            activeSetupState: { initialized: true, setupPath: path.dirname(root) },
        } as unknown as WorkspaceConfig;
        try {
            await loadProjectsFromFile(ws);
            const conflict = '{\n<<<<<<< HEAD\n  "projects": {},\n=======\n  "projects": { "other": {} },\n>>>>>>> branch\n  "runnerProfiles": []\n}\n';
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, conflict);
            await setWorkspaceState(context, ws);
            assert.strictEqual(fs.readFileSync(file, "utf8"), conflict);
            assert.deepStrictEqual(saved, [ws], "the state itself is still saved");
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
});
