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
import * as fs from "fs-extra";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";

import {
    adoptExistingWorkspace,
    describeMissing,
    detectExistingWorkspace,
    formatDetectedWorkspace,
    getAutoSetupMode,
    markDirectoryAsSetup,
    resolveAutoSetupPath,
} from "../setup_utilities/auto-setup";
import { setSetupState, setWorkspaceState } from "../setup_utilities/state-management";
import { generateSetupState, WorkspaceConfig } from "../setup_utilities/types";
import { loadProjectsFromFile } from "../setup_utilities/workspace-config";
import { parseWestConfigZephyrBase } from "../setup_utilities/west-config-parser";
import { parseWorkspaceSetupCommandOptions } from "../setup_utilities/workspace-setup";
import { normalizePath } from "./test-runner";

/**
 * Builds a T2-style west workspace like the one in issue #653:
 *
 *   <top>/.west/config        [manifest] path = app, [zephyr] base = zephyr
 *   <top>/app/west.yml
 *   <top>/zephyr/VERSION
 *   <top>/.venv/bin/west
 *   <sdk>/zephyr-sdk-0.17.0   (one toolchain installed)
 */
suite("Auto Setup Test Suite", () => {
    let topDir: string;
    let sdkDir: string;
    let config: vscode.WorkspaceConfiguration;

    function writeWestConfig(content: string) {
        fs.ensureDirSync(path.join(topDir, ".west"));
        fs.writeFileSync(path.join(topDir, ".west", "config"), content);
    }

    function createManifestRepo() {
        fs.ensureDirSync(path.join(topDir, "app"));
        fs.writeFileSync(path.join(topDir, "app", "west.yml"), "manifest:\n  projects: []\n");
    }

    function createZephyr(dir = path.join(topDir, "zephyr")) {
        fs.ensureDirSync(dir);
        fs.writeFileSync(path.join(dir, "VERSION"),
            "VERSION_MAJOR = 4\nVERSION_MINOR = 2\nPATCHLEVEL = 0\nVERSION_TWEAK = 0\nEXTRAVERSION =\n");
    }

    function createVenv(withWest = true) {
        const bin = path.join(topDir, ".venv", process.platform === "win32" ? "Scripts" : "bin");
        fs.ensureDirSync(bin);
        if (withWest) {
            fs.writeFileSync(path.join(bin, process.platform === "win32" ? "west.exe" : "west"), "");
        }
    }

    function createSdk() {
        const sdk = path.join(sdkDir, "zephyr-sdk-0.17.0");
        const gcc = path.join(sdk, "arm-zephyr-eabi", "bin",
            process.platform === "win32" ? "arm-zephyr-eabi-gcc.exe" : "arm-zephyr-eabi-gcc");
        fs.ensureDirSync(path.dirname(gcc));
        fs.writeFileSync(gcc, "");
        fs.writeFileSync(path.join(sdk, "sdk_version"), "0.17.0\n");
    }

    function createCompleteWorkspace() {
        writeWestConfig("[manifest]\npath = app\nfile = west.yml\n\n[zephyr]\nbase = zephyr\n");
        createManifestRepo();
        createZephyr();
        createVenv();
        createSdk();
    }

    setup(async () => {
        topDir = fs.mkdtempSync(path.join(os.tmpdir(), "zide-auto-setup-"));
        sdkDir = fs.mkdtempSync(path.join(os.tmpdir(), "zide-auto-setup-sdk-"));
        config = vscode.workspace.getConfiguration();
        await config.update("zephyr-ide.toolchainDirectory", sdkDir, vscode.ConfigurationTarget.Global);
    });

    teardown(async () => {
        await config.update("zephyr-ide.toolchainDirectory", undefined, vscode.ConfigurationTarget.Global);
        await config.update("zephyr-ide.autoSetup", undefined, vscode.ConfigurationTarget.Global);
        fs.rmSync(topDir, { recursive: true, force: true });
        fs.rmSync(sdkDir, { recursive: true, force: true });
    });

    test("parseWestConfigZephyrBase reads [zephyr] base and ignores other sections", () => {
        writeWestConfig("[manifest]\npath = app\nbase = wrong\n\n[zephyr]\n# comment\nbase = \"deps/zephyr\"\n");
        assert.strictEqual(parseWestConfigZephyrBase(topDir), "deps/zephyr");
    });

    test("parseWestConfigZephyrBase returns undefined without a [zephyr] section or config", () => {
        assert.strictEqual(parseWestConfigZephyrBase(topDir), undefined);
        writeWestConfig("[manifest]\npath = app\n");
        assert.strictEqual(parseWestConfigZephyrBase(topDir), undefined);
    });

    test("detects a complete workspace whose .west is in a parent of the open folder", async () => {
        createCompleteWorkspace();

        const info = await detectExistingWorkspace(path.join(topDir, "app"));

        assert.strictEqual(normalizePath(info.topDir ?? ""), normalizePath(topDir));
        assert.strictEqual(info.inParentDirectory, true);
        assert.strictEqual(info.manifestFileExists, true);
        assert.strictEqual(normalizePath(info.zephyrBase ?? ""), normalizePath(path.join(topDir, "zephyr")));
        assert.strictEqual(info.zephyrVersion?.major, 4);
        assert.strictEqual(info.westInVenv, true);
        assert.deepStrictEqual(info.sdk.installedVersions, ["0.17.0"]);
        assert.strictEqual(info.sdk.source, "setting");
        assert.strictEqual(info.complete, true);
        assert.deepStrictEqual(describeMissing(info), []);
    });

    test("uses [zephyr] base when Zephyr is not in <topdir>/zephyr", async () => {
        createCompleteWorkspace();
        fs.rmSync(path.join(topDir, "zephyr"), { recursive: true, force: true });
        createZephyr(path.join(topDir, "deps", "zephyr"));
        writeWestConfig("[manifest]\npath = app\nfile = west.yml\n\n[zephyr]\nbase = deps/zephyr\n");

        const info = await detectExistingWorkspace(topDir);

        assert.strictEqual(info.inParentDirectory, false);
        assert.strictEqual(normalizePath(info.zephyrBase ?? ""), normalizePath(path.join(topDir, "deps", "zephyr")));
        assert.strictEqual(info.complete, true);
    });

    test("reports every missing part of an incomplete workspace", async () => {
        writeWestConfig("[manifest]\npath = app\nfile = west.yml\n");
        createVenv(false);

        const info = await detectExistingWorkspace(topDir);
        const missing = describeMissing(info);

        assert.strictEqual(info.complete, false);
        assert.strictEqual(missing.length, 4, missing.join(" | "));
        const details = formatDetectedWorkspace(info);
        assert.ok(details.includes(topDir.replace(/\\/g, "/")) || details.includes(topDir), details);
    });

    test("finds nothing when there is no .west/config", async () => {
        const info = await detectExistingWorkspace(topDir);
        assert.strictEqual(info.topDir, undefined);
        assert.strictEqual(info.complete, false);
        assert.strictEqual(describeMissing(info).length, 1);
    });

    test("an explicit workspace path is used without searching parent folders", async () => {
        createCompleteWorkspace();
        const appDir = path.join(topDir, "app");

        assert.strictEqual((await detectExistingWorkspace(appDir, appDir)).topDir, undefined);
        assert.strictEqual(normalizePath((await detectExistingWorkspace(appDir, topDir)).topDir ?? ""), normalizePath(topDir));
    });

    suite("binding a folder that already has projects", () => {
        const project = {
            name: "app", relPath: "app", confFiles: { config: [], overlay: [] }, twisterConfigs: {},
            buildConfigs: { nrf: { name: "nrf", board: "nrf52840dk/nrf52840", westBuildArgs: [], westBuildCMakeArgs: [], confFiles: { config: [], overlay: [] } } },
        };
        const jsonPath = () => path.join(topDir, ".vscode", "zephyr-ide.json");
        const readJson = () => fs.readJsonSync(jsonPath());

        function fakeContext(): vscode.ExtensionContext {
            const memento = () => {
                const values = new Map<string, unknown>();
                return {
                    get: (key: string, fallback?: unknown) => values.has(key) ? values.get(key) : fallback,
                    update: async (key: string, value: unknown) => { values.set(key, value); },
                    keys: () => [...values.keys()],
                };
            };
            return {
                workspaceState: memento(), globalState: memento(), subscriptions: [], extensionPath: topDir,
                environmentVariableCollection: { replace: () => undefined, prepend: () => undefined, append: () => undefined, delete: () => undefined, clear: () => undefined },
            } as unknown as vscode.ExtensionContext;
        }

        function unboundConfig(): WorkspaceConfig {
            return { rootPath: topDir, projects: {}, projectStates: {} };
        }

        setup(() => {
            createCompleteWorkspace();
            fs.outputJsonSync(jsonPath(), { projects: { app: project }, runnerProfiles: [{ name: "bench" }] });
        });

        test("mark-as-setup keeps the projects in zephyr-ide.json", async () => {
            const wsConfig = unboundConfig();
            await markDirectoryAsSetup(fakeContext(), wsConfig, {}, topDir, "Test", { applyWorkspaceFiles: false });
            assert.deepStrictEqual(Object.keys(readJson().projects), ["app"]);
            assert.deepStrictEqual(Object.keys(wsConfig.projects), ["app"]);
            assert.strictEqual(wsConfig.activeProject, "app");
            assert.strictEqual(readJson().runnerProfiles[0].name, "bench");
        });

        test("adopting an existing workspace keeps the projects in zephyr-ide.json", async () => {
            const wsConfig = unboundConfig();
            const info = await detectExistingWorkspace(topDir);
            assert.ok(await adoptExistingWorkspace(fakeContext(), wsConfig, {}, info, "Test", { applyWorkspaceFiles: false }));
            assert.deepStrictEqual(Object.keys(readJson().projects), ["app"]);
            assert.deepStrictEqual(Object.keys(wsConfig.projects), ["app"]);
        });

        test("binding to a workspace that is already registered keeps the projects", async () => {
            const wsConfig = unboundConfig();
            const registered = { ...generateSetupState(topDir), initialized: true };
            await setSetupState(fakeContext(), wsConfig, { setupStateDictionary: { [topDir]: registered } }, topDir, { applyWorkspaceFiles: false });
            assert.deepStrictEqual(Object.keys(readJson().projects), ["app"]);
        });

        test("removing the last project is still saved", async () => {
            const wsConfig: WorkspaceConfig = { ...unboundConfig(), activeSetupState: { ...generateSetupState(topDir), initialized: true } };
            await loadProjectsFromFile(wsConfig);
            wsConfig.projects = {};
            await setWorkspaceState(fakeContext(), wsConfig);
            assert.deepStrictEqual(readJson().projects, {});
        });

        test("an unreadable zephyr-ide.json is left for the user to fix", async () => {
            fs.writeFileSync(jsonPath(), '{ "projects": { "app": ');
            const wsConfig: WorkspaceConfig = { ...unboundConfig(), activeSetupState: { ...generateSetupState(topDir), initialized: true } };
            await setWorkspaceState(fakeContext(), wsConfig);
            assert.strictEqual(fs.readFileSync(jsonPath(), "utf8"), '{ "projects": { "app": ');
        });
    });

    test("resolveAutoSetupPath expands ${workspaceFolder} and relative paths", () => {
        const root = path.join(topDir, "app");
        assert.strictEqual(resolveAutoSetupPath(undefined, root), undefined);
        assert.strictEqual(resolveAutoSetupPath("  ", root), undefined);
        assert.strictEqual(normalizePath(resolveAutoSetupPath("..", root)!), normalizePath(topDir));
        assert.strictEqual(normalizePath(resolveAutoSetupPath("${workspaceFolder}/..", root)!), normalizePath(topDir));
        assert.strictEqual(normalizePath(resolveAutoSetupPath(topDir, root)!), normalizePath(topDir));
    });

    test("getAutoSetupMode defaults to off and ignores unknown values", async () => {
        assert.strictEqual(getAutoSetupMode(), "off");
        await config.update("zephyr-ide.autoSetup", "existing", vscode.ConfigurationTarget.Global);
        assert.strictEqual(getAutoSetupMode(), "existing");
    });

    test("parseWorkspaceSetupCommandOptions accepts valid options and rejects bad ones", () => {
        assert.deepStrictEqual(parseWorkspaceSetupCommandOptions(undefined), {});
        assert.deepStrictEqual(parseWorkspaceSetupCommandOptions({ option: "mark-as-setup", path: " .. " }),
            { options: { option: "mark-as-setup", path: ".." } });
        assert.deepStrictEqual(parseWorkspaceSetupCommandOptions({}), { options: {} });
        assert.ok(parseWorkspaceSetupCommandOptions({ option: "bogus" }).error);
        assert.ok(parseWorkspaceSetupCommandOptions({ path: 3 }).error);
        assert.ok(parseWorkspaceSetupCommandOptions("detect").error);
        assert.ok(parseWorkspaceSetupCommandOptions(vscode.Uri.file(topDir)).error);
    });
});
