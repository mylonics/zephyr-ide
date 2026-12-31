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
 * Single source of truth for "which bind runs for this build".
 *
 * A Flash / Debug / Attach / Build-and-Debug action can be driven by, in priority order:
 *
 *   1. A per-developer local bind (`BuildState.localBinds[slot]`), stored as a
 *      prefixed string such as `cortex-debug:openocd?probe=interface%2Fstlink.cfg`,
 *      `west-debug:nrfjprog`, `west-flash:openocd`, the legacy `runner:jlink`,
 *      or a bare launch.json configuration name.
 *   2. The active runner profile's slot (`flash`, `debug`, `attach`, or `buildDebug`
 *      when `zephyr-ide.separateBuildDebugProfile` is enabled and the slot is
 *      not "auto").
 *   3. Nothing — runners.yaml defaults ("auto").
 *
 * The Flash, Debug, Attach and Build-and-Debug commands and both debug
 * providers all use this, so what runs is always what the panels and tree views
 * show.
 */

import * as vscode from "vscode";
import { WorkspaceConfig } from "../setup_utilities/types";
import { BindOverride, DebugBind, findRunnerProfile, FlashBind, loadRunnerProfiles } from "./runner_profiles";
import { getBindOverride, getEffectiveActiveProfileName, getResolvedProfile, ResolvedProjectBuild } from "./project";
import { WEST_DEBUG_RUNNERS } from "./runner_selector";
import { CORTEX_DEBUG_PREFIX, RUNNER_TARGET_PREFIX, WEST_DEBUG_PREFIX, WEST_FLASH_PREFIX } from "../utilities/utils";

export type DebugMode = "debug" | "attach" | "build-debug";

/** `default` is runners.yaml. */
export type BindSource = "local" | "profile" | "default";

export interface EffectiveDebugBind {
  /** The bind that will run. `{kind: "auto"}` when nothing is configured. */
  bind: DebugBind;
  /** Per-build extra args; only applied to `west-debug` binds. */
  override?: BindOverride;
  /** Where the bind came from. */
  source: BindSource;
  /** Active profile name, when `source === "profile"`. */
  profileName?: string;
  /** True when the profile's dedicated `buildDebug` slot was used. */
  usedBuildDebugSlot: boolean;
}

/**
 * Parse a stored local-bind string into a `DebugBind`.
 *
 * Legacy `runner:X` binds don't say how to debug, so they use `west debugserver`
 * for the runners it supports. A string without a known prefix is a launch.json
 * name.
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
  if (runnerPart.startsWith(CORTEX_DEBUG_PREFIX)) {
    const bind: DebugBind = { kind: "cortex-debug", runner: runnerPart.slice(CORTEX_DEBUG_PREFIX.length) };
    if (probe) { bind.probe = probe; }
    return bind;
  }
  if (runnerPart.startsWith(RUNNER_TARGET_PREFIX)) {
    const runner = runnerPart.slice(RUNNER_TARGET_PREFIX.length);
    return { kind: WEST_DEBUG_RUNNERS.includes(runner) ? "west-debug" : "cortex-debug", runner };
  }
  if (runnerPart.startsWith(WEST_DEBUG_PREFIX)) {
    return { kind: "west-debug", runner: runnerPart.slice(WEST_DEBUG_PREFIX.length) };
  }
  return { kind: "launch", name: raw };
}

/** Parse a stored local-bind string for the Flash slot. The oldest ones are just the runner. */
export function parseLocalFlashBind(raw: string): FlashBind {
  const [runner] = raw.split("?");
  const prefix = [WEST_FLASH_PREFIX, RUNNER_TARGET_PREFIX].find(p => runner.startsWith(p)) ?? "";
  return { kind: "west-flash", runner: runner.slice(prefix.length) };
}

/** Resolve the bind that Flash and Build-and-Flash run for `resolved`. */
export function resolveEffectiveFlashBind(
  wsConfig: WorkspaceConfig,
  resolved: ResolvedProjectBuild,
): { bind: FlashBind; override?: BindOverride; source: BindSource } {
  // The per-build extra args also apply to a local bind.
  const override = getBindOverride(resolved.build, "flash");
  const local = wsConfig.projectStates?.[resolved.projectName]?.buildStates?.[resolved.buildName]?.localBinds?.flash;
  if (local) { return { bind: parseLocalFlashBind(local), override, source: "local" }; }
  const profile = getResolvedProfile(wsConfig, resolved);
  return profile ? { bind: profile.flash, override, source: "profile" } : { bind: { kind: "auto" }, source: "default" };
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
