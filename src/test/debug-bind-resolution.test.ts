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
 * Unit tests for the shared debug-bind lookup: which bind a Debug, Attach or
 * Build-and-Debug action runs, and what that bind adds to the session.
 */

import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { parseLocalDebugBind, resolveEffectiveDebugBind } from "../project_utilities/debug-bind-resolution";
import { RunnerVarContext } from "../project_utilities/runner_profiles";
import { resolveActiveProjectBuild } from "../project_utilities/project";
import { createDebugConfiguration, planBind, planForRunner } from "../zephyr_utilities/debug-provider";
import type { WorkspaceConfig } from "../setup_utilities/types";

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
        // Older workspaces stored only the runner; west drives the ones it supports.
        assert.deepStrictEqual(parseLocalDebugBind("runner:jlink"), { kind: "cortex-debug", runner: "jlink" });
        assert.deepStrictEqual(parseLocalDebugBind("runner:nrfjprog"), { kind: "west-debug", runner: "nrfjprog" });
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

    test("auto starts the same session with and without a profile", () => {
        const ws = makeWorkspace({
            profiles: [{ name: "P", flash: { kind: "auto" }, debug: { kind: "auto" }, attach: { kind: "auto" } }],
            activeProfile: "P",
        });
        const none = makeWorkspace();
        try {
            const configs = [ws, none].map(({ wsConfig }) => createDebugConfiguration(
                resolveEffectiveDebugBind(wsConfig, resolveActiveProjectBuild(wsConfig)!, "debug", false), "debug"));
            assert.deepStrictEqual(configs[0], configs[1]);
            assert.strictEqual(configs[0].type, "zephyr-ide-cortex");
        } finally { ws.cleanup(); none.cleanup(); }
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

    test("RTT is dropped from pyOCD profiles, where it never did anything", () => {
        for (const [runner, enableRtt] of [["pyocd", undefined], ["jlink", true]] as const) {
            const ws = makeWorkspace({
                profiles: [{ name: "P", debug: { kind: "cortex-debug", runner, enableRtt: true } }],
                activeProfile: "P",
            });
            try {
                const { bind } = resolveEffectiveDebugBind(ws.wsConfig, resolveActiveProjectBuild(ws.wsConfig)!, "debug", false);
                assert.strictEqual(bind.kind === "cortex-debug" && bind.enableRtt, enableRtt, runner);
            } finally { ws.cleanup(); }
        }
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
        };
        assert.strictEqual(planForRunner(plan, undefined), plan);
        assert.strictEqual(planForRunner(plan, "nrfjprog"), plan);
        assert.deepStrictEqual(planForRunner(plan, "jlink"), { westArgs: [], forceWestBridge: false });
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
