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
 * Unit tests for the shared debug-bind lookup and the profile-level
 * cortex-debug options (issue #639). These run without cortex-debug.
 */

import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { parseLocalDebugBind, resolveEffectiveDebugBind } from "../project_utilities/debug-bind-resolution";
import { sanitizeDebugBind, RunnerVarContext } from "../project_utilities/runner_profiles";
import { resolveActiveProjectBuild } from "../project_utilities/project";
import {
    planBind,
    planForRunner,
    applyCortexDebugOptions,
    resolveCortexDebugOptionValue,
    buildCortexDebugConfig,
} from "../zephyr_utilities/debug-provider";
import type { WorkspaceConfig } from "../setup_utilities/types";
import type { RunnersYaml } from "../zephyr_utilities/runners-yaml";

function makeWorkspace(opts: { profiles?: unknown[]; activeProfile?: string; localBinds?: Record<string, string> } = {}) {
    const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "zide-dbg-bind-"));
    if (opts.profiles) {
        fs.mkdirSync(path.join(rootPath, ".vscode"), { recursive: true });
        fs.writeFileSync(
            path.join(rootPath, ".vscode", "zephyr-ide.json"),
            JSON.stringify({ runnerProfiles: opts.profiles }),
        );
    }
    const buildDir = path.join(rootPath, "app", "build");
    fs.mkdirSync(path.join(buildDir, "zephyr"), { recursive: true });
    fs.writeFileSync(path.join(buildDir, "zephyr", ".config"), "CONFIG_SYS_CLOCK_HW_CYCLES_PER_SEC=64000000\nCONFIG_BOARD=\"nrf52840dk\"\n");
    const wsConfig = {
        rootPath,
        projects: {
            app: {
                name: "app",
                relPath: "app",
                buildConfigs: {
                    build: {
                        name: "build",
                        board: "nrf52840dk/nrf52840",
                        westBuildArgs: [],
                        westBuildCMakeArgs: [],
                        confFiles: { config: [], extraConfig: [], overlay: [], extraOverlay: [] },
                        ...(opts.activeProfile ? { activeProfile: opts.activeProfile } : {}),
                        bindOverrides: { debug: { extraArgs: ["--override-arg"] } },
                    },
                },
                confFiles: { config: [], extraConfig: [], overlay: [], extraOverlay: [] },
                twisterConfigs: {},
            },
        },
        projectStates: {
            app: {
                activeBuildConfig: "build",
                buildStates: { build: { ...(opts.localBinds ? { localBinds: opts.localBinds } : {}) } },
                twisterStates: {},
            },
        },
        activeProject: "app",
        initialSetupComplete: true,
        automaticProjectSelection: false,
    } as unknown as WorkspaceConfig;
    const varCtx: RunnerVarContext = {
        workspaceFolder: rootPath,
        buildFolder: buildDir,
        board: "nrf52840dk/nrf52840",
        boardRevision: "",
        project: "app",
        build: "build",
        buildVars: { serial: "683000123" },
    };
    return { wsConfig, varCtx, cleanup: () => fs.rmSync(rootPath, { recursive: true, force: true }) };
}

suite("Debug bind resolution", () => {
    test("local bind strings parse into structured binds", () => {
        assert.deepStrictEqual(
            parseLocalDebugBind("cortex-debug:openocd?probe=interface%2Fstlink.cfg"),
            { kind: "cortex-debug", runner: "openocd", probe: "interface/stlink.cfg" },
        );
        assert.deepStrictEqual(parseLocalDebugBind("west-debug:nrfjprog"), { kind: "west-debug", runner: "nrfjprog" });
        // Legacy runner:X is driven by the cortex provider, which bridges when needed.
        assert.deepStrictEqual(parseLocalDebugBind("runner:jlink"), { kind: "cortex-debug", runner: "jlink" });
        assert.deepStrictEqual(parseLocalDebugBind("My Debug Config"), { kind: "launch", name: "My Debug Config" });
    });

    test("no profile -> auto from runners.yaml defaults", () => {
        const ws = makeWorkspace();
        try {
            const resolved = resolveActiveProjectBuild(ws.wsConfig)!;
            const eff = resolveEffectiveDebugBind(ws.wsConfig, resolved, "debug", false);
            assert.deepStrictEqual(eff.bind, { kind: "auto" });
            assert.strictEqual(eff.source, "default");
        } finally { ws.cleanup(); }
    });

    test("local bind wins over the active profile", () => {
        const ws = makeWorkspace({
            profiles: [{ name: "P", flash: { kind: "auto" }, debug: { kind: "cortex-debug", runner: "jlink" }, attach: { kind: "auto" } }],
            activeProfile: "P",
            localBinds: { debug: "west-debug:nrfjprog" },
        });
        try {
            const resolved = resolveActiveProjectBuild(ws.wsConfig)!;
            const debug = resolveEffectiveDebugBind(ws.wsConfig, resolved, "debug", false);
            assert.strictEqual(debug.source, "local");
            assert.deepStrictEqual(debug.bind, { kind: "west-debug", runner: "nrfjprog" });
            // The attach slot has no local bind, so it comes from the profile.
            const attach = resolveEffectiveDebugBind(ws.wsConfig, resolved, "attach", false);
            assert.strictEqual(attach.source, "profile");
            assert.strictEqual(attach.profileName, "P");
        } finally { ws.cleanup(); }
    });

    test("build-debug uses the dedicated slot only when enabled and not auto", () => {
        const ws = makeWorkspace({
            profiles: [{
                name: "P", flash: { kind: "auto" },
                debug: { kind: "cortex-debug", runner: "jlink" },
                buildDebug: { kind: "cortex-debug", runner: "openocd" },
                attach: { kind: "auto" },
            }],
            activeProfile: "P",
        });
        try {
            const resolved = resolveActiveProjectBuild(ws.wsConfig)!;
            const on = resolveEffectiveDebugBind(ws.wsConfig, resolved, "build-debug", true);
            assert.strictEqual(on.usedBuildDebugSlot, true);
            assert.strictEqual((on.bind as any).runner, "openocd");
            const off = resolveEffectiveDebugBind(ws.wsConfig, resolved, "build-debug", false);
            assert.strictEqual(off.usedBuildDebugSlot, false);
            assert.strictEqual((off.bind as any).runner, "jlink");
        } finally { ws.cleanup(); }
    });

    test("west-debug plan resolves extraArgs and appends the per-build override", () => {
        const ws = makeWorkspace();
        try {
            const plan = planBind({
                bind: { kind: "west-debug", runner: "nrfjprog", extraArgs: ["--dev-id", "${buildvar:serial}"] },
                override: { extraArgs: ["--override-arg"] },
                source: "profile",
                usedBuildDebugSlot: false,
            }, ws.varCtx);
            assert.strictEqual(plan.forceWestBridge, true);
            assert.strictEqual(plan.runner, "nrfjprog");
            assert.deepStrictEqual(plan.westArgs, ["--dev-id", "683000123", "--override-arg"]);
        } finally { ws.cleanup(); }
    });

    test("a launch.json runner that differs from the bind drops the bind's runner-specific args", () => {
        const plan = {
            runner: "nrfjprog", westArgs: ["--dev-id", "1"], forceWestBridge: true,
            cortexDebugOptions: { runToEntryPoint: "main" },
        };
        assert.strictEqual(planForRunner(plan, undefined), plan);
        assert.strictEqual(planForRunner(plan, "nrfjprog"), plan);
        assert.deepStrictEqual(planForRunner(plan, "jlink"), {
            westArgs: [], forceWestBridge: false, cortexDebugOptions: { runToEntryPoint: "main" },
        });
    });

    test("cortex-debug plan turns RTT and probe into runner tokens", () => {
        const ws = makeWorkspace();
        try {
            const plan = planBind({
                bind: { kind: "cortex-debug", runner: "openocd", enableRtt: true, probe: "interface/stlink.cfg" },
                source: "profile",
                usedBuildDebugSlot: false,
            }, ws.varCtx);
            assert.strictEqual(plan.forceWestBridge, false);
            assert.deepStrictEqual(plan.cortexUserArgs, ["--enable-rtt", "--openocd-config", "interface/stlink.cfg"]);
            assert.deepStrictEqual(plan.westArgs, []);
        } finally { ws.cleanup(); }
    });
});

suite("cortex-debug options (issue #639)", () => {
    test("sanitize keeps options on auto/cortex-debug/west-debug, drops reserved keys, ignores launch", () => {
        assert.deepStrictEqual(
            sanitizeDebugBind({ kind: "auto", cortexDebugOptions: { swoConfig: { enabled: true }, type: "x", rtos: "y" } }),
            { kind: "auto", cortexDebugOptions: { swoConfig: { enabled: true } } },
        );
        assert.deepStrictEqual(
            sanitizeDebugBind({ kind: "west-debug", runner: "nrfjprog", cortexDebugOptions: { runToEntryPoint: "main" } }),
            { kind: "west-debug", runner: "nrfjprog", cortexDebugOptions: { runToEntryPoint: "main" } },
        );
        assert.deepStrictEqual(
            sanitizeDebugBind({ kind: "launch", name: "L", cortexDebugOptions: { a: 1 } }),
            { kind: "launch", name: "L" },
        );
        // Non-object / empty options are dropped.
        assert.deepStrictEqual(sanitizeDebugBind({ kind: "auto", cortexDebugOptions: [1] }), { kind: "auto" });
        assert.deepStrictEqual(sanitizeDebugBind({ kind: "auto", cortexDebugOptions: {} }), { kind: "auto" });
    });

    test("a value that is exactly one variable resolving to an integer becomes a number", () => {
        const ws = makeWorkspace();
        try {
            assert.strictEqual(resolveCortexDebugOptionValue("${kconfig:SYS_CLOCK_HW_CYCLES_PER_SEC}", ws.varCtx), 64000000);
            assert.strictEqual(resolveCortexDebugOptionValue("${kconfig:CONFIG_BOARD}", ws.varCtx), "nrf52840dk");
            // Mixed text stays a string.
            assert.strictEqual(resolveCortexDebugOptionValue("clk=${kconfig:SYS_CLOCK_HW_CYCLES_PER_SEC}", ws.varCtx), "clk=64000000");
            // Unknown variables are left for VS Code to resolve.
            assert.strictEqual(resolveCortexDebugOptionValue("${workspaceFolderBasename}", ws.varCtx), "${workspaceFolderBasename}");
            assert.deepStrictEqual(
                resolveCortexDebugOptionValue({ decoders: [{ port: 0, label: "${board}" }] }, ws.varCtx),
                { decoders: [{ port: 0, label: "nrf52840dk/nrf52840" }] },
            );
        } finally { ws.cleanup(); }
    });

    test("options replace generated top-level fields but never reserved ones", () => {
        const ws = makeWorkspace();
        try {
            const cfg: Record<string, any> = { type: "cortex-debug", rtos: "Zephyr", rttConfig: { enabled: true }, servertype: "jlink" };
            applyCortexDebugOptions(cfg, {
                type: "other",
                rtos: "FreeRTOS",
                rttConfig: { enabled: false },
                swoConfig: { enabled: true, cpuFrequency: "${kconfig:SYS_CLOCK_HW_CYCLES_PER_SEC}" },
            }, ws.varCtx);
            assert.strictEqual(cfg.type, "cortex-debug");
            assert.strictEqual(cfg.rtos, "Zephyr");
            assert.deepStrictEqual(cfg.rttConfig, { enabled: false });
            assert.deepStrictEqual(cfg.swoConfig, { enabled: true, cpuFrequency: 64000000 });
        } finally { ws.cleanup(); }
    });

    test("J-Link honours --enable-rtt with an rttConfig", () => {
        const yaml: RunnersYaml = {
            runners: ["jlink"],
            debugRunner: "jlink",
            elfFile: "/b/zephyr/zephyr.elf",
            gdb: "/sdk/gdb",
            args: { jlink: ["--device=nRF52840_xxAA"] },
        } as unknown as RunnersYaml;
        const cfg = buildCortexDebugConfig(yaml, "jlink", { userArgs: ["--enable-rtt"] }) as any;
        assert.strictEqual(cfg.servertype, "jlink");
        assert.strictEqual(cfg.device, "nRF52840_xxAA");
        assert.strictEqual(cfg.rttConfig?.enabled, true);
        assert.strictEqual(cfg.rttConfig?.address, "auto");
    });
});
