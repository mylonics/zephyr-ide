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
 * Single source of truth for "which debug bind runs for this build".
 *
 * A Debug / Attach / Build-and-Debug action can be driven by, in priority order:
 *
 *   1. A per-developer local bind (`BuildState.localBinds[slot]`), stored as a
 *      prefixed string such as `cortex-debug:openocd?probe=interface%2Fstlink.cfg`,
 *      `west-debug:nrfjprog`, the legacy `runner:jlink`, or a bare launch.json
 *      configuration name.
 *   2. The active runner profile's slot (`debug`, `attach`, or `buildDebug`
 *      when `zephyr-ide.separateBuildDebugProfile` is enabled and the slot is
 *      not "auto").
 *   3. Nothing — runners.yaml defaults ("auto").
 *
 * Before this module existed, the extension entry point and both debug
 * providers each re-implemented this lookup with slightly different rules,
 * so the same "Auto" bind could start a native cortex-debug session in one
 * path and a `west debugserver` bridge in another. Keep all callers on
 * `resolveEffectiveDebugBind`.
 */

import * as vscode from "vscode";
import { WorkspaceConfig } from "../setup_utilities/types";
import { BindOverride, DebugBind, findRunnerProfile, loadRunnerProfiles } from "./runner_profiles";
import { getBindOverride, getEffectiveActiveProfileName, ResolvedProjectBuild } from "./project";
import { CORTEX_DEBUG_PREFIX, RUNNER_TARGET_PREFIX, WEST_DEBUG_PREFIX } from "../utilities/utils";

export type DebugMode = "debug" | "attach" | "build-debug";

export interface EffectiveDebugBind {
  /** The bind that will run. `{kind: "auto"}` when nothing is configured. */
  bind: DebugBind;
  /** Per-build extra args; only applied to `west-debug` binds. */
  override?: BindOverride;
  /** Where the bind came from. */
  source: "local" | "profile" | "default";
  /** Active profile name, when `source === "profile"`. */
  profileName?: string;
  /** True when the profile's dedicated `buildDebug` slot was used. */
  usedBuildDebugSlot: boolean;
}

/**
 * Parse a stored local-bind string into a `DebugBind`.
 *
 * Legacy `runner:X` binds map to a `cortex-debug` bind: the cortex-debug
 * provider routes runners without a native cortex-debug server (nrfjprog,
 * linkserver, …) through `west debugserver` automatically, so this works for
 * every runner. A string without a known prefix is a launch.json name.
 */
export function parseLocalDebugBind(raw: string): DebugBind {
  const [runnerPart, query] = raw.split("?");
  let probe: string | undefined;
  if (query) {
    for (const pair of query.split("&")) {
      const [key, value] = pair.split("=");
      if (key === "probe" && value) {
        try {
          probe = decodeURIComponent(value);
        } catch {
          probe = value;
        }
      }
    }
  }
  if (runnerPart.startsWith(CORTEX_DEBUG_PREFIX) || runnerPart.startsWith(RUNNER_TARGET_PREFIX)) {
    const prefix = runnerPart.startsWith(CORTEX_DEBUG_PREFIX) ? CORTEX_DEBUG_PREFIX : RUNNER_TARGET_PREFIX;
    const bind: DebugBind = { kind: "cortex-debug", runner: runnerPart.slice(prefix.length) };
    if (probe) { bind.probe = probe; }
    return bind;
  }
  if (runnerPart.startsWith(WEST_DEBUG_PREFIX)) {
    return { kind: "west-debug", runner: runnerPart.slice(WEST_DEBUG_PREFIX.length) };
  }
  return { kind: "launch", name: raw };
}

/** Whether the separate Build-and-Debug slot setting is on. */
export function isSeparateBuildDebugEnabled(): boolean {
  return !!vscode.workspace.getConfiguration().get<boolean>("zephyr-ide.separateBuildDebugProfile");
}

/**
 * Resolve the bind that a Debug / Attach / Build-and-Debug action runs for
 * `resolved`. Pure lookup: does not prompt and does not touch the disk except
 * to read runner profiles.
 */
export function resolveEffectiveDebugBind(
  wsConfig: WorkspaceConfig,
  resolved: ResolvedProjectBuild,
  mode: DebugMode,
  separateBuildDebug: boolean = isSeparateBuildDebugEnabled(),
): EffectiveDebugBind {
  const slot: "debug" | "attach" = mode === "attach" ? "attach" : "debug";

  const buildState = wsConfig.projectStates?.[resolved.projectName]?.buildStates?.[resolved.buildName];
  const local = buildState?.localBinds?.[slot];
  if (typeof local === "string" && local.length > 0) {
    return { bind: parseLocalDebugBind(local), source: "local", usedBuildDebugSlot: false };
  }

  const profileName = getEffectiveActiveProfileName(wsConfig, resolved).name;
  const profile = profileName ? findRunnerProfile(profileName, loadRunnerProfiles(wsConfig)) : undefined;
  if (!profile) {
    return { bind: { kind: "auto" }, source: "default", usedBuildDebugSlot: false };
  }

  if (mode === "build-debug" && separateBuildDebug && profile.buildDebug && profile.buildDebug.kind !== "auto") {
    return {
      bind: profile.buildDebug,
      override: getBindOverride(resolved.build, "buildDebug"),
      source: "profile",
      profileName,
      usedBuildDebugSlot: true,
    };
  }
  return {
    bind: profile[slot],
    override: getBindOverride(resolved.build, slot),
    source: "profile",
    profileName,
    usedBuildDebugSlot: false,
  };
}
