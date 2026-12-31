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

/**
 * End-to-end style tests for the `zephyr-ide` DebugConfigurationProvider.
 *
 * These tests exercise the FULL pipeline used by a real Debug session:
 *   1. A real on-disk `runners.yaml` is written (sysbuild-aware path layout).
 *   2. A real `WorkspaceConfig` is assembled the way the extension would
 *      build one from `.vscode/zephyr-ide.json`.
 *   3. The production `ZephyrIdeDebugConfigurationProvider.resolveDebugConfiguration`
 *      is invoked with a `vscode.DebugConfiguration` of `{type:"zephyr-ide"}` —
 *      the same object VS Code would hand to the provider when a user
 *      presses F5 on a real workspace.
 *   4. The returned cortex-debug configuration is asserted to be COMPLETE:
 *      every field cortex-debug needs to attempt to launch the gdb server is
 *      present, so any subsequent failure could only come from real hardware
 *      being unavailable — never from missing Zephyr-IDE settings.
 *
 * cortex-debug is not installed in the test VS Code, so the suite pretends it
 * is; one test covers the error shown when it isn't.
 */

import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";

import {
    ZephyrIdeCortexDebugConfigurationProvider,
    ZephyrIdeWestDebugConfigurationProvider,
    ZEPHYR_IDE_CORTEX_DEBUG_TYPE,
    ZEPHYR_IDE_WEST_DEBUG_TYPE,
} from "../zephyr_utilities/debug-provider";
import { describeDebugConfiguration } from "../zephyr_utilities/debug-config-preview";
import { resolveActiveProjectBuild } from "../project_utilities/project";
import type { WorkspaceConfig } from "../setup_utilities/types";

const CORTEX_DEBUG_EXTENSION_ID = "marus25.cortex-debug";

function makeTempRoot(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), "zide-dbg-prov-"));
}

function writeFileEnsureDir(p: string, content: string): void {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
}

/**
 * Zephyr writes `elf_file` / `gdb` under runners.yaml's `config:` block, which
 * is where the parser reads them. The fixtures below list them at the top level
 * for readability; move them into `config:` so the provider sees a complete file.
 */
function toZephyrRunnersYaml(contents: string, buildDir: string): string {
    const config: string[] = [];
    const rest: string[] = [];
    for (const line of contents.split("\n")) {
        const m = /^(elf_file|gdb):\s*(.*)$/.exec(line);
        if (!m) { rest.push(line); continue; }
        // elf_file is resolved against <build_dir>/zephyr.
        config.push(`  ${m[1]}: ${m[1] === "elf_file" ? m[2].replace(/^zephyr\//, "") : m[2]}`);
    }
    if (config.length === 0) { return contents; }
    return [...rest, "config:", `  build_dir: ${buildDir}`, ...config, ""].join("\n");
}

/**
 * Build the minimal but realistic WorkspaceConfig + on-disk artifacts for a
 * single-project, single-build workspace that the provider needs to resolve.
 *
 * Returns the assembled wsConfig plus the build directory so the caller can
 * place additional files (e.g. a different runners.yaml variant).
 */
function setupRealWorkspace(opts: {
    runnersYamlContents: string;
    projectName?: string;
    buildName?: string;
}): { wsConfig: WorkspaceConfig; rootPath: string; buildDir: string; cleanup: () => void } {
    const rootPath = makeTempRoot();
    const projectName = opts.projectName ?? "blinky";
    const buildName = opts.buildName ?? "build";
    const relPath = projectName;
    const projectDir = path.join(rootPath, relPath);
    const buildDir = path.join(projectDir, buildName);
    // Lay out the build folder the way Zephyr's build system does so the
    // provider's `resolveRunnersYamlPath` finds the file.
    writeFileEnsureDir(path.join(buildDir, "zephyr", "runners.yaml"), toZephyrRunnersYaml(opts.runnersYamlContents, buildDir));
    // The zephyr.elf path referenced by runners.yaml does not need to be a real
    // ELF, but creating it makes the test more realistic and lets future checks
    // (e.g. cortex-debug's own existsSync) succeed.
    writeFileEnsureDir(path.join(buildDir, "zephyr", "zephyr.elf"), "");

    const wsConfig: WorkspaceConfig = {
        rootPath,
        projects: {
            [projectName]: {
                name: projectName,
                relPath: relPath,
                buildConfigs: {
                    [buildName]: {
                        name: buildName,
                        board: "nrf52840dk/nrf52840",
                        relBoardDir: "",
                        relBoardSubDir: "",
                        debugOptimization: "Debug",
                        westBuildArgs: [],
                        westBuildCMakeArgs: [],
                        runnerConfigs: {},
                        confFiles: { config: [], extraConfig: [], overlay: [], extraOverlay: [] },
                        launchTarget: "",
                        buildDebugTarget: "",
                        attachTarget: "",
                    },
                },
                confFiles: { config: [], extraConfig: [], overlay: [], extraOverlay: [] },
                twisterConfigs: {},
                runnerConfigs: {},
            },
        },
        projectStates: {
            [projectName]: {
                activeBuildConfig: buildName,
                buildStates: { [buildName]: { runnerStates: {} } },
                twisterStates: {},
                runnerStates: {},
            },
        },
        activeProject: projectName,
        initialSetupComplete: true,
        automaticProjectSelection: false,
    } as unknown as WorkspaceConfig;

    return {
        wsConfig,
        rootPath,
        buildDir,
        cleanup: () => {
            try {
                fs.rmSync(rootPath, { recursive: true, force: true });
            } catch {
                /* best-effort cleanup */
            }
        },
    };
}

/** Minimal fake ExtensionContext exposing the `globalState` API the provider touches. */
function makeFakeContext(): vscode.ExtensionContext {
    const memory = new Map<string, unknown>();
    const globalState = {
        get: <T>(key: string) => memory.get(key) as T | undefined,
        update: (key: string, value: unknown) => {
            memory.set(key, value);
            return Promise.resolve();
        },
        keys: () => Array.from(memory.keys()),
        setKeysForSync: () => { /* noop */ },
    };
    return { globalState } as unknown as vscode.ExtensionContext;
}

suite("Debug Provider Integration Test Suite", () => {
    const getExtension = vscode.extensions.getExtension;
    let isCortexDebugInstalled: boolean;

    setup(() => {
        isCortexDebugInstalled = true;
        vscode.extensions.getExtension = (id: string) => id === CORTEX_DEBUG_EXTENSION_ID
            ? (isCortexDebugInstalled ? {} as vscode.Extension<any> : undefined)
            : getExtension(id);
    });

    teardown(() => {
        vscode.extensions.getExtension = getExtension;
    });

    test("provideDebugConfigurations uses distinct defaults for cortex and west providers", () => {
        const fixture = setupRealWorkspace({ runnersYamlContents: "runners: []" });
        try {
            const cortexProvider = new ZephyrIdeCortexDebugConfigurationProvider(() => fixture.wsConfig, makeFakeContext());
            const westProvider = new ZephyrIdeWestDebugConfigurationProvider(() => fixture.wsConfig, makeFakeContext());

            assert.deepStrictEqual(cortexProvider.provideDebugConfigurations(), [{
                name: "Zephyr IDE: Debug",
                type: ZEPHYR_IDE_CORTEX_DEBUG_TYPE,
                request: "launch",
            }]);
            assert.deepStrictEqual(westProvider.provideDebugConfigurations(), [{
                name: "Zephyr IDE: Debug (west debugserver)",
                type: ZEPHYR_IDE_WEST_DEBUG_TYPE,
                request: "launch",
            }]);
        } finally {
            fixture.cleanup();
        }
    });

    test("missing cortex-debug returns undefined with actionable error (no silent failure)", async () => {
        isCortexDebugInstalled = false;
        const fixture = setupRealWorkspace({
            runnersYamlContents: [
                "elf_file: zephyr/zephyr.elf",
                "gdb: /sdk/arm-zephyr-eabi-gdb",
                "runners:",
                "  - jlink",
                "args:",
                "  jlink:",
                "    - --device=nRF52840_xxAA",
                "    - --speed=4000",
                "",
            ].join("\n"),
        });
        try {
            const provider = new ZephyrIdeCortexDebugConfigurationProvider(() => fixture.wsConfig, makeFakeContext());
            const result = await provider.resolveDebugConfiguration(
                undefined,
                { name: "Zephyr IDE: Debug", type: ZEPHYR_IDE_CORTEX_DEBUG_TYPE, request: "launch" } as vscode.DebugConfiguration,
            );
            assert.strictEqual(
                result,
                undefined,
                "Provider must abort with undefined when cortex-debug is not installed (so VS Code does not start a broken session).",
            );
        } finally {
            fixture.cleanup();
        }
    });

    /**
     * The heart of the request: when the prerequisites are in place, the
     * provider must emit a cortex-debug config so complete that any debug
     * failure would be hardware-related (probe not connected, target halted,
     * gdb-server port busy) — never a missing field or stale Zephyr-IDE
     * configuration.
     */
    test("jlink: produces a launch-ready cortex-debug config from real runners.yaml", async () => {
        const fixture = setupRealWorkspace({
            runnersYamlContents: [
                "elf_file: zephyr/zephyr.elf",
                "gdb: /sdk/arm-zephyr-eabi-gdb",
                "runners:",
                "  - jlink",
                "debug-runner: jlink",
                "args:",
                "  jlink:",
                "    - --device=nRF52840_xxAA",
                "    - --speed=4000",
                "    - --iface=swd",
                "",
            ].join("\n"),
        });
        try {
            const provider = new ZephyrIdeCortexDebugConfigurationProvider(() => fixture.wsConfig, makeFakeContext());
            const result = await provider.resolveDebugConfiguration(
                undefined,
                { name: "Zephyr IDE: Debug", type: ZEPHYR_IDE_CORTEX_DEBUG_TYPE, request: "launch", runner: "jlink" } as vscode.DebugConfiguration,
            ) as any;

            assert.ok(result, "provider must return a resolved cortex-debug config");
            assert.strictEqual(result.type, "cortex-debug");
            assert.strictEqual(result.request, "launch");
            assert.strictEqual(result.servertype, "jlink");
            assert.strictEqual(result.device, "nRF52840_xxAA",
                "JLink device must be extracted from runners.yaml (--device=…)");
            assert.strictEqual(result.interface, "swd",
                "JLink interface must be extracted from runners.yaml (--iface=…)");
            assert.ok(result.executable, "cortex-debug needs `executable` (the ELF) to start");
            assert.ok(result.gdbPath, "cortex-debug needs `gdbPath` to start the JLink/gdb pair");
            // rtos is a Zephyr-IDE value-add: jlink supports it and we set it.
            assert.strictEqual(result.rtos, "Zephyr",
                "Zephyr rtos awareness must be enabled for jlink (cortex-debug supports it)");
        } finally {
            fixture.cleanup();
        }
    });

    test("openocd: produces a launch-ready cortex-debug config (configFiles + searchDirs lifted)", async () => {
        const fixture = setupRealWorkspace({
            runnersYamlContents: [
                "elf_file: zephyr/zephyr.elf",
                "gdb: /sdk/arm-zephyr-eabi-gdb",
                "runners:",
                "  - openocd",
                "debug-runner: openocd",
                "args:",
                "  openocd:",
                "    - --search",
                "    - /opt/openocd/share/openocd/scripts",
                "    - --config",
                "    - interface/stlink.cfg",
                "    - --config",
                "    - target/stm32f4x.cfg",
                "",
            ].join("\n"),
        });
        try {
            const provider = new ZephyrIdeCortexDebugConfigurationProvider(() => fixture.wsConfig, makeFakeContext());
            const result = await provider.resolveDebugConfiguration(
                undefined,
                { name: "Zephyr IDE: Debug", type: ZEPHYR_IDE_CORTEX_DEBUG_TYPE, request: "launch", runner: "openocd" } as vscode.DebugConfiguration,
            ) as any;

            assert.ok(result);
            assert.strictEqual(result.servertype, "openocd");
            assert.ok(Array.isArray(result.configFiles) && result.configFiles.length >= 2,
                "configFiles must include both --config entries from runners.yaml");
            assert.ok(result.configFiles.includes("interface/stlink.cfg"));
            assert.ok(result.configFiles.includes("target/stm32f4x.cfg"));
            assert.ok(Array.isArray(result.searchDir) && result.searchDir.length >= 1,
                "searchDir must include the --search path from runners.yaml");
            assert.ok(result.executable && result.gdbPath);
            assert.strictEqual(result.rtos, "Zephyr",
                "openocd supports rtos=Zephyr and Zephyr-IDE must set it");
        } finally {
            fixture.cleanup();
        }
    });

    test("servertype without runner -> drives runner resolution and arg extraction", async () => {
        const fixture = setupRealWorkspace({
            runnersYamlContents: [
                "elf_file: zephyr/zephyr.elf",
                "gdb: /sdk/arm-zephyr-eabi-gdb",
                "runners:",
                "  - openocd",
                "debug-runner: openocd",
                "args:",
                "  openocd:",
                "    - --config",
                "    - interface/stlink.cfg",
                "    - --config",
                "    - target/stm32f4x.cfg",
                "",
            ].join("\n"),
        });
        try {
            const provider = new ZephyrIdeCortexDebugConfigurationProvider(() => fixture.wsConfig, makeFakeContext());
            const result = await provider.resolveDebugConfiguration(
                undefined,
                // No `runner` — only `servertype`. Provider must map it back to the
                // openocd runner so the runners.yaml configFiles are still lifted.
                { name: "Zephyr IDE: Debug", type: ZEPHYR_IDE_CORTEX_DEBUG_TYPE, request: "launch", servertype: "openocd" } as vscode.DebugConfiguration,
            ) as any;

            assert.ok(result);
            assert.strictEqual(result.servertype, "openocd");
            assert.ok(Array.isArray(result.configFiles) && result.configFiles.includes("interface/stlink.cfg"),
                "servertype-driven resolution must run the openocd arg-extraction branch");
            assert.ok(result.executable && result.gdbPath);
        } finally {
            fixture.cleanup();
        }
    });

    test("bmp without serial port -> provider refuses with actionable error instead of silently launching a broken session", async () => {
        // BMP requires `BMPGDBSerialPort` to drive cortex-debug. If runners.yaml
        // doesn't provide it and the user hasn't set it explicitly, launching
        // would fail deep inside cortex-debug with a confusing message. The
        // provider catches that here so the user gets a clear note.
        const fixture = setupRealWorkspace({
            runnersYamlContents: [
                "elf_file: zephyr/zephyr.elf",
                "gdb: /sdk/arm-zephyr-eabi-gdb",
                "runners:",
                "  - blackmagicprobe",
                "debug-runner: blackmagicprobe",
                "args:",
                "  blackmagicprobe: []",
                "",
            ].join("\n"),
        });
        try {
            const provider = new ZephyrIdeCortexDebugConfigurationProvider(() => fixture.wsConfig, makeFakeContext());
            const result = await provider.resolveDebugConfiguration(
                undefined,
                { name: "Zephyr IDE: Debug", type: ZEPHYR_IDE_CORTEX_DEBUG_TYPE, request: "launch", runner: "blackmagicprobe" } as vscode.DebugConfiguration,
            );
            assert.strictEqual(result, undefined,
                "BMP debug without a serial port must NOT produce a half-baked cortex-debug config");
        } finally {
            fixture.cleanup();
        }
    });

    test("bmp with --gdb-serial in runners.yaml -> launch-ready cortex-debug config", async () => {
        const fakePort = process.platform === "win32" ? "COM3" : "/dev/ttyACM0";
        const fixture = setupRealWorkspace({
            runnersYamlContents: [
                "elf_file: zephyr/zephyr.elf",
                "gdb: /sdk/arm-zephyr-eabi-gdb",
                "runners:",
                "  - blackmagicprobe",
                "debug-runner: blackmagicprobe",
                "args:",
                "  blackmagicprobe:",
                `    - --gdb-serial=${fakePort}`,
                "",
            ].join("\n"),
        });
        try {
            const provider = new ZephyrIdeCortexDebugConfigurationProvider(() => fixture.wsConfig, makeFakeContext());
            const result = await provider.resolveDebugConfiguration(
                undefined,
                { name: "Zephyr IDE: Debug", type: ZEPHYR_IDE_CORTEX_DEBUG_TYPE, request: "launch", runner: "blackmagicprobe" } as vscode.DebugConfiguration,
            ) as any;

            assert.ok(result, "BMP with a serial port must produce a usable cortex-debug config");
            assert.strictEqual(result.servertype, "bmp");
            assert.strictEqual(result.BMPGDBSerialPort, fakePort,
                "BMPGDBSerialPort must be lifted from runners.yaml --gdb-serial= so cortex-debug can connect");
            assert.ok(result.executable && result.gdbPath);
        } finally {
            fixture.cleanup();
        }
    });

    test("missing runners.yaml -> provider refuses (suggests Build Now, never returns a half-baked config)", async () => {
        // Set up the workspace but DELETE the runners.yaml that setupRealWorkspace wrote.
        const fixture = setupRealWorkspace({ runnersYamlContents: "runners: []" });
        try {
            fs.rmSync(path.join(fixture.buildDir, "zephyr", "runners.yaml"));
            const provider = new ZephyrIdeCortexDebugConfigurationProvider(() => fixture.wsConfig, makeFakeContext());
            const result = await provider.resolveDebugConfiguration(
                undefined,
                { name: "Zephyr IDE: Debug", type: ZEPHYR_IDE_CORTEX_DEBUG_TYPE, request: "launch" } as vscode.DebugConfiguration,
            );
            assert.strictEqual(result, undefined,
                "Missing runners.yaml must abort the debug session cleanly, not yield a broken cortex-debug config");
        } finally {
            fixture.cleanup();
        }
    });

    test("west provider with no runner specified -> defaults to runners.yaml runner and launches external", async () => {
        const fixture = setupRealWorkspace({
            runnersYamlContents: [
                "elf_file: zephyr/zephyr.elf",
                "gdb: /sdk/arm-zephyr-eabi-gdb",
                "runners:",
                "  - jlink",
                "debug-runner: jlink",
                "args:",
                "  jlink:",
                "    - --device=nRF52840_xxAA",
                "    - --speed=4000",
                "",
            ].join("\n"),
        });
        try {
            // Provide activeSetupState so the setup state check passes
            (fixture.wsConfig as any).activeSetupState = { setupPath: "/sdk" };

            const provider = new ZephyrIdeWestDebugConfigurationProvider(() => fixture.wsConfig, makeFakeContext());
            // Mock spawnAndAttachDebugServer to return true so the launch succeeds
            (provider as any).spawnAndAttachDebugServer = async (opts: any, cfg: any) => {
                // Assert that the servertype is external because of west debugserver choice
                cfg.gdbTarget = "localhost:1234"; // mock what spawnAndAttachDebugServer does
                return true;
            };

            const result = await provider.resolveDebugConfiguration(
                undefined,
                { name: "Zephyr IDE: Debug", type: ZEPHYR_IDE_WEST_DEBUG_TYPE, request: "launch" } as vscode.DebugConfiguration,
            ) as any;

            assert.ok(result, "provider must return a resolved cortex-debug config");
            assert.strictEqual(result.servertype, "external");
            assert.strictEqual(result.gdbTarget, "localhost:1234");
        } finally {
            fixture.cleanup();
        }
    });

    test("west provider appends westArgs after curated flags", async () => {
        const fixture = setupRealWorkspace({
            runnersYamlContents: [
                "elf_file: zephyr/zephyr.elf",
                "gdb: /sdk/arm-zephyr-eabi-gdb",
                "runners:",
                "  - jlink",
                "debug-runner: jlink",
                "args:",
                "  jlink:",
                "    - --device=nRF52840_xxAA",
                "",
            ].join("\n"),
        });
        try {
            (fixture.wsConfig as any).activeSetupState = { setupPath: "/sdk" };

            const provider = new ZephyrIdeWestDebugConfigurationProvider(() => fixture.wsConfig, makeFakeContext());
            let capturedArgs: string[] | undefined;
            (provider as any).spawnAndAttachDebugServer = async (opts: any, cfg: any) => {
                capturedArgs = opts.extraArgs;
                cfg.gdbTarget = "localhost:1234";
                return true;
            };

            const result = await provider.resolveDebugConfiguration(
                undefined,
                {
                    name: "Zephyr IDE: Debug (west debugserver)",
                    type: ZEPHYR_IDE_WEST_DEBUG_TYPE,
                    request: "launch",
                    runner: "jlink",
                    noReset: true,
                    westArgs: ["--gdb-port", "9999"],
                } as vscode.DebugConfiguration,
            ) as any;

            assert.ok(result, "provider must return a resolved cortex-debug config");
            assert.deepStrictEqual(capturedArgs, ["--no-reset", "--gdb-port", "9999"]);
        } finally {
            fixture.cleanup();
        }
    });

    test("localBind with openocd and probe query parameter -> produces a cortex-debug config with probe injected", async () => {
        const fixture = setupRealWorkspace({
            runnersYamlContents: [
                "elf_file: zephyr/zephyr.elf",
                "gdb: /sdk/arm-zephyr-eabi-gdb",
                "runners:",
                "  - openocd",
                "debug-runner: openocd",
                "args:",
                "  openocd:",
                "    - --search",
                "    - /opt/openocd/share/openocd/scripts",
                "    - --config",
                "    - target/stm32f4x.cfg",
                "",
            ].join("\n"),
        });
        try {
            // Set up localBinds with our new query format
            const activeProj = "blinky";
            const activeBld = "build";
            if (!fixture.wsConfig.projectStates[activeProj]) {
                fixture.wsConfig.projectStates[activeProj] = { buildStates: {} } as any;
            }
            fixture.wsConfig.projectStates[activeProj]!.buildStates![activeBld] = {
                name: activeBld,
                localBinds: {
                    debug: "cortex-debug:openocd?probe=interface%2Fcmsis-dap.cfg",
                },
            } as any;

            const provider = new ZephyrIdeCortexDebugConfigurationProvider(() => fixture.wsConfig, makeFakeContext());
            const result = await provider.resolveDebugConfiguration(
                undefined,
                { name: "Zephyr IDE: Debug", type: ZEPHYR_IDE_CORTEX_DEBUG_TYPE, request: "launch", runner: "openocd" } as vscode.DebugConfiguration,
            ) as any;

            assert.ok(result);
            assert.strictEqual(result.servertype, "openocd");
            assert.ok(Array.isArray(result.configFiles) && result.configFiles.length >= 2,
                "configFiles must contain the target config from runners.yaml and the probe config from localBind query parameter");
            assert.ok(result.configFiles.includes("interface/cmsis-dap.cfg"), "expected cmsis-dap probe config to be injected");
            assert.ok(result.configFiles.includes("target/stm32f4x.cfg"), "expected target stm32f4x config to be present");
        } finally {
            fixture.cleanup();
        }
    });

    const NRF_RUNNERS_YAML = [
        "elf_file: zephyr/zephyr.elf",
        "gdb: /sdk/arm-zephyr-eabi-gdb",
        "runners:",
        "  - nrfjprog",
        "  - jlink",
        "debug-runner: jlink",
        "args:",
        "  jlink:",
        "    - --device=nRF52840_xxAA",
        "",
    ].join("\n");

    test("west-debug profile -> its extra args and the build's override reach west debugserver", async () => {
        const fixture = setupRealWorkspace({ runnersYamlContents: NRF_RUNNERS_YAML });
        try {
            writeFileEnsureDir(path.join(fixture.rootPath, ".vscode", "zephyr-ide.json"), JSON.stringify({
                runnerProfiles: [{
                    name: "Bench",
                    flash: { kind: "auto" },
                    debug: { kind: "west-debug", runner: "nrfjprog", extraArgs: ["--dev-id", "683000123"] },
                    attach: { kind: "auto" },
                }],
            }));
            fixture.wsConfig.activeSetupState = { setupPath: fixture.rootPath } as any;
            Object.assign(fixture.wsConfig.projects["blinky"].buildConfigs["build"], {
                activeProfile: "Bench",
                bindOverrides: { debug: { extraArgs: ["--softreset"] } },
            });

            const provider = new ZephyrIdeWestDebugConfigurationProvider(() => fixture.wsConfig, makeFakeContext());
            let options: any;
            (provider as any).spawnAndAttachDebugServer = async (o: any, target: any) => {
                options = o;
                target.gdbTarget = "localhost:3333";
                return true;
            };
            const start = (extra: object) => provider.resolveDebugConfiguration(undefined, {
                name: "Zephyr IDE: Debug", type: ZEPHYR_IDE_WEST_DEBUG_TYPE, request: "launch", ...extra,
            } as vscode.DebugConfiguration);

            assert.ok(await start({}));
            assert.strictEqual(options.runner, "nrfjprog");
            assert.deepStrictEqual(options.extraArgs, ["--dev-id", "683000123", "--softreset"]);

            // Args written for one runner are not passed to another.
            assert.ok(await start({ runner: "jlink" }));
            assert.strictEqual(options.runner, "jlink");
            assert.deepStrictEqual(options.extraArgs, []);
        } finally {
            fixture.cleanup();
        }
    });

    test("a build bound to a launch.json config, or to a runner by an older version -> starts", async () => {
        const fixture = setupRealWorkspace({ runnersYamlContents: NRF_RUNNERS_YAML });
        try {
            const provider = new ZephyrIdeCortexDebugConfigurationProvider(() => fixture.wsConfig, makeFakeContext());
            for (const bind of ["My board", "runner:jlink"]) {
                fixture.wsConfig.projectStates["blinky"].buildStates!["build"] = { localBinds: { debug: bind } } as any;
                const result = await provider.resolveDebugConfiguration(undefined, {
                    name: "My board", type: ZEPHYR_IDE_CORTEX_DEBUG_TYPE, request: "launch",
                } as vscode.DebugConfiguration) as any;
                assert.strictEqual(result?.servertype, "jlink", `local bind "${bind}"`);
                assert.strictEqual(result.device, "nRF52840_xxAA");
            }
        } finally {
            fixture.cleanup();
        }
    });

    test("runners without a cortex-debug server of their own -> go through west debugserver", async () => {
        const fixture = setupRealWorkspace({
            runnersYamlContents: [
                "elf_file: zephyr/zephyr.elf",
                "gdb: /sdk/arm-zephyr-eabi-gdb",
                "runners:",
                "  - linkserver",
                "  - jlink",
                "debug-runner: linkserver",
                "",
            ].join("\n"),
        });
        try {
            fixture.wsConfig.activeSetupState = { setupPath: fixture.rootPath } as any;
            const provider = new ZephyrIdeCortexDebugConfigurationProvider(() => fixture.wsConfig, makeFakeContext());
            let started: any;
            (provider as any).spawnAndAttachDebugServer = async (options: any, target: any) => {
                started = options;
                target.gdbTarget = "localhost:3333";
                return true;
            };
            const resolve = async (extra: object = {}, localBind?: string) => {
                started = undefined;
                fixture.wsConfig.projectStates["blinky"].buildStates!["build"] = { localBinds: localBind ? { debug: localBind } : {} } as any;
                return await provider.resolveDebugConfiguration(undefined, {
                    name: "Debug", type: ZEPHYR_IDE_CORTEX_DEBUG_TYPE, request: "launch", ...extra,
                } as vscode.DebugConfiguration) as any;
            };

            // The board's default runner, and one that launch.json names.
            for (const extra of [{}, { runner: "linkserver" }]) {
                const result = await resolve(extra);
                assert.strictEqual(started?.runner, "linkserver");
                assert.strictEqual(result.servertype, "external");
                assert.strictEqual(result.gdbTarget, "localhost:3333");
            }
            // A build that is set to use west debugserver, for a runner that cortex-debug also knows.
            assert.strictEqual((await resolve({}, "west-debug:openocd")).servertype, "external");
            assert.strictEqual(started?.runner, "openocd");
            // launch.json asks for a cortex-debug server.
            assert.strictEqual((await resolve({ servertype: "jlink" }, "west-debug:nrfjprog")).servertype, "jlink");
            assert.strictEqual(started, undefined);
        } finally {
            fixture.cleanup();
        }
    });

    test("external runner -> connects to the given GDB server, and needs its address", async () => {
        const fixture = setupRealWorkspace({ runnersYamlContents: NRF_RUNNERS_YAML });
        try {
            const provider = new ZephyrIdeCortexDebugConfigurationProvider(() => fixture.wsConfig, makeFakeContext());
            const resolve = (extra: object) => provider.resolveDebugConfiguration(undefined, {
                name: "Debug", type: ZEPHYR_IDE_CORTEX_DEBUG_TYPE, request: "launch", runner: "external", ...extra,
            } as vscode.DebugConfiguration);
            assert.strictEqual(await resolve({}), undefined);
            const result = await resolve({ gdbTarget: "localhost:2331" }) as any;
            assert.strictEqual(result.servertype, "external");
            assert.strictEqual(result.gdbTarget, "localhost:2331");
        } finally {
            fixture.cleanup();
        }
    });

    suite("cortex-debug options of a profile", () => {
        /** Resolve a session for a workspace whose active profile has `debug` as its Debug bind. */
        async function start(debug: object, launchJson: object = {}) {
            const fixture = setupRealWorkspace({ runnersYamlContents: NRF_RUNNERS_YAML });
            try {
                writeFileEnsureDir(path.join(fixture.rootPath, ".vscode", "zephyr-ide.json"), JSON.stringify({ runnerProfiles: [{ name: "Bench", debug }] }));
                writeFileEnsureDir(path.join(fixture.buildDir, "zephyr", ".config"), 'CONFIG_CPU_HZ=64000000\nCONFIG_LABEL="SWO"\n');
                fixture.wsConfig.activeSetupState = { setupPath: fixture.rootPath } as any;
                const build = fixture.wsConfig.projects["blinky"].buildConfigs["build"];
                Object.assign(build, { activeProfile: "Bench", customVars: { serial: "000123" } });
                const provider = new ZephyrIdeCortexDebugConfigurationProvider(() => fixture.wsConfig, makeFakeContext());
                let isServerStarted = false;
                (provider as any).spawnAndAttachDebugServer = async (_: any, target: any) => {
                    isServerStarted = true;
                    target.gdbTarget = "localhost:3333";
                    return true;
                };
                const config: any = await provider.resolveDebugConfiguration(undefined, {
                    name: "Debug", type: ZEPHYR_IDE_CORTEX_DEBUG_TYPE, request: "launch", ...launchJson,
                } as vscode.DebugConfiguration);
                return { config, isServerStarted };
            } finally {
                fixture.cleanup();
            }
        }

        test("are added to the session, with variables resolved", async () => {
            const cortexDebugOptions = {
                swoConfig: { enabled: true, cpuFrequency: "${kconfig:CPU_HZ}", decoders: [{ port: 0, label: "${kconfig:LABEL} ${board}" }] },
                serialNumber: "${buildvar:serial}",
                svdFile: "${workspaceFolder}/chip.svd",
                preLaunchTask: "${input:task}",
            };
            for (const bind of [{ kind: "auto" }, { kind: "cortex-debug", runner: "jlink" }, { kind: "west-debug", runner: "nrfjprog" }]) {
                const { config } = await start({ ...bind, cortexDebugOptions });
                assert.deepStrictEqual(config.swoConfig, {
                    enabled: true,
                    cpuFrequency: 64000000,
                    decoders: [{ port: 0, label: "SWO nrf52840dk/nrf52840" }],
                }, bind.kind);
                assert.strictEqual(config.serialNumber, "000123", "only Kconfig values become numbers");
                assert.match(config.svdFile, /[^}]\/chip\.svd$/);
                assert.strictEqual(config.preLaunchTask, "${input:task}", "VS Code resolves the variables that Zephyr IDE doesn't know");
            }
        });

        test("replace generated fields, but not the ones that Zephyr IDE controls", async () => {
            const { config } = await start({
                kind: "cortex-debug", runner: "jlink", enableRtt: true,
                cortexDebugOptions: { rttConfig: { enabled: false }, type: "gdb", rtos: "FreeRTOS", servertype: "openocd" },
            });
            assert.deepStrictEqual(config.rttConfig, { enabled: false });
            assert.strictEqual(config.type, "cortex-debug");
            assert.strictEqual(config.rtos, "Zephyr");
            assert.strictEqual(config.servertype, "jlink");
        });

        test("launch.json wins over them, and they are not used for another runner", async () => {
            const debug = { kind: "cortex-debug", runner: "jlink", cortexDebugOptions: { serverArgs: ["-ir"], runToEntryPoint: "main" } };
            const same = (await start(debug, { runToEntryPoint: "init" })).config;
            assert.strictEqual(same.runToEntryPoint, "init");
            assert.deepStrictEqual(same.serverArgs, ["-ir"]);
            const other = (await start(debug, { runner: "external", gdbTarget: "localhost:2331" })).config;
            assert.strictEqual(other.serverArgs, undefined);
        });

        test("can name a GDB server that is already running", async () => {
            for (const bind of [{ kind: "cortex-debug", runner: "external" }, { kind: "west-debug", runner: "nrfjprog" }]) {
                const { config, isServerStarted } = await start({ ...bind, cortexDebugOptions: { gdbTarget: "localhost:2331" } });
                assert.strictEqual(config.gdbTarget, "localhost:2331", bind.kind);
                assert.strictEqual(isServerStarted, false, bind.kind);
            }
        });
    });

    suite("Show Debug Configuration", () => {
        /** Returns the comment lines and the parsed JSON of the shown document. */
        async function describe(wsConfig: WorkspaceConfig, mode: "debug" | "attach") {
            const cortex = new ZephyrIdeCortexDebugConfigurationProvider(() => wsConfig, makeFakeContext());
            const west = new ZephyrIdeWestDebugConfigurationProvider(() => wsConfig, makeFakeContext());
            for (const provider of [cortex, west]) {
                (provider as any).spawnAndAttachDebugServer = () => assert.fail("a preview must not start a GDB server");
            }
            const text = await describeDebugConfiguration(wsConfig, resolveActiveProjectBuild(wsConfig)!, mode, {
                [ZEPHYR_IDE_CORTEX_DEBUG_TYPE]: cortex,
                [ZEPHYR_IDE_WEST_DEBUG_TYPE]: west,
            });
            assert.ok(text);
            const lines = text.split("\n");
            return {
                comments: lines.filter(l => l.startsWith("//")).join("\n"),
                config: JSON.parse(lines.filter(l => !l.startsWith("//")).join("\n")),
            };
        }

        test("without a profile -> the same configuration that Debug starts", async () => {
            const fixture = setupRealWorkspace({ runnersYamlContents: NRF_RUNNERS_YAML });
            try {
                const { comments, config } = await describe(fixture.wsConfig, "debug");
                const provider = new ZephyrIdeCortexDebugConfigurationProvider(() => fixture.wsConfig, makeFakeContext());
                assert.deepStrictEqual(config, JSON.parse(JSON.stringify(await provider.resolveDebugConfiguration(
                    vscode.workspace.workspaceFolders?.[0],
                    { name: "Zephyr IDE: Debug", type: ZEPHYR_IDE_CORTEX_DEBUG_TYPE, request: "launch" } as vscode.DebugConfiguration,
                ))));
                assert.strictEqual(config.servertype, "jlink");
                assert.match(comments, /blinky \/ build/);
                assert.match(comments, /the board's defaults/);

                assert.strictEqual((await describe(fixture.wsConfig, "attach")).config.request, "attach");
            } finally {
                fixture.cleanup();
            }
        });

        test("west debugserver -> lists the server command instead of running it", async () => {
            const fixture = setupRealWorkspace({ runnersYamlContents: NRF_RUNNERS_YAML });
            try {
                fixture.wsConfig.activeSetupState = { setupPath: fixture.rootPath } as any;
                fixture.wsConfig.projectStates["blinky"].buildStates!["build"] = { localBinds: { debug: "west-debug:nrfjprog" } } as any;
                const { comments, config } = await describe(fixture.wsConfig, "debug");
                assert.match(comments, /west debugserver --runner nrfjprog --build-dir .*blinky[\\/]build$/m);
                assert.match(comments, /local bind/);
                assert.strictEqual(config.servertype, "external");
                assert.strictEqual(config.gdbTarget, "localhost:<port>");
            } finally {
                fixture.cleanup();
            }
        });
    });
});
