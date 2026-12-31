/*
Copyright 2024-2026 mylonics 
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
 * Known Zephyr runners, for the runner pickers and the profile editor.
 * The old `RunnerConfig` per-build model has been replaced by `RunnerProfile`
 * (see `runner_profiles.ts`).
 */

import * as vscode from 'vscode';

/** All known west runners (used for flash runner pickers). */
export const WEST_RUNNERS = [
  "openocd",
  "jlink",
  "pyocd",
  "stlink",
  "stlink_gdbserver",
  "nrfjprog",
  "nrfutil",
  "nxp_s32dbg",
  "probe-rs",
  "blackmagicprobe",
  "linkserver",
  "dfu-util",
  "uf2",
  "esp32",
  "qemu",
  "bossac",
  "teensy",
  "bflb-mcu-tool",
  "arc-jtag",
  "arc-nsim",
  "native",
  "dediprog",
  "silabs_commander",
  "xsdb",
];

const WEST_RUNNER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function normalizeRunnerNames(names: unknown): string[] {
  if (!Array.isArray(names)) {
    return [];
  }
  return names
    .filter((runner): runner is string => typeof runner === "string")
    .map(runner => runner.trim())
    .filter(runner => runner.length > 0 && WEST_RUNNER_NAME_PATTERN.test(runner));
}

export function isValidWestRunnerName(name: string): boolean {
  return WEST_RUNNER_NAME_PATTERN.test(name);
}

/**
 * Reads the user-configured `zephyr-ide.extraRunners` setting.
 * Lets users add custom/out-of-tree west runners (registered in their own
 * `runners/__init__.py`) to the runner pickers without waiting for a
 * built-in list update. See issue #631.
 */
export function getExtraRunners(): string[] {
  const extra = vscode.workspace.getConfiguration("zephyr-ide").get<string[]>("extraRunners", []);
  return normalizeRunnerNames(extra);
}

/**
 * Cache of runner names discovered dynamically by probing the west Python
 * environment (Option B from issue #631: `runners.core.ZephyrBinaryRunner`
 * subclasses, including out-of-tree/custom runners). Populated asynchronously
 * and best-effort by `discoverRunnersAsync()` in `utils.ts` — empty until
 * that scan completes, so `getAllWestRunners()` always falls back cleanly to
 * `WEST_RUNNERS` + `zephyr-ide.extraRunners`.
 */
const discoveredRunnersByKey = new Map<string, string[]>();
let activeDiscoveredRunnerKey: string | undefined;

/** Replaces the dynamically-discovered runner name cache. See `discoverRunnersAsync` in `utils.ts`. */
export function setDiscoveredRunners(names: string[], key?: string): void {
  const cacheKey = key ?? activeDiscoveredRunnerKey ?? "";
  discoveredRunnersByKey.set(cacheKey, normalizeRunnerNames(names));
  activeDiscoveredRunnerKey = cacheKey;
}

export function setActiveDiscoveredRunnerKey(key: string | undefined): void {
  activeDiscoveredRunnerKey = key;
}

export function clearDiscoveredRunners(key?: string): void {
  if (key === undefined) {
    discoveredRunnersByKey.clear();
    activeDiscoveredRunnerKey = undefined;
    return;
  }
  discoveredRunnersByKey.delete(key);
  if (activeDiscoveredRunnerKey === key) {
    activeDiscoveredRunnerKey = undefined;
  }
}

/** Runner names discovered dynamically via the west Python environment. Empty until a scan has completed. */
export function getDiscoveredRunners(key?: string): string[] {
  const cacheKey = key ?? activeDiscoveredRunnerKey;
  if (cacheKey === undefined) {
    return [];
  }
  return (discoveredRunnersByKey.get(cacheKey) ?? []).slice();
}

/**
 * `WEST_RUNNERS` plus any dynamically-discovered runners and user-configured
 * extra runners (deduplicated; discovered/extra names appended in that order).
 */
export function getAllWestRunners(): string[] {
  const known = new Set(WEST_RUNNERS);
  const merged = [...WEST_RUNNERS];
  for (const r of [...getDiscoveredRunners(), ...getExtraRunners()]) {
    if (!known.has(r)) {
      known.add(r);
      merged.push(r);
    }
  }
  return merged;
}

/**
 * Runners that cortex-debug can drive natively (no west bridge needed).
 * Must stay in sync with the native cases in `runnerToServerType` in `runners-yaml.ts`.
 * `blackmagicprobe` is the canonical name; `bmp` is kept as an alias for compatibility.
 */
export const CORTEX_DEBUG_RUNNERS = [
  "openocd",
  "jlink",
  "pyocd",
  // Represents the whole stlink family (stlink, stlink_gdbserver, stm32cubeprogrammer-stlink).
  // resolveCanonicalRunner() picks the correct variant from runners.yaml at debug time.
  "stlink",
  "stutil",
  "pe",
  // Represents both "blackmagicprobe" and "bmp" runner names.
  // resolveCanonicalRunner() picks the correct variant from runners.yaml at debug time.
  "blackmagicprobe",
  "external",
  "qemu",
];

/**
 * Runners supported by the west-debugserver path.
 *
 * Some runners are also supported natively by cortex-debug (for example `bmp`).
 * Keep this list as "supported by west" (not strictly "bridge-only").
 */
export const WEST_DEBUG_RUNNERS = [
  "nrfjprog",
  "nxp_s32dbg",
  "linkserver",
  "esp32",
  "stm32cubeprogrammer",
  "openocd",
  "probe-rs",
  "teensy",
  "xsdb",
  "arc-nsim",
  "native",
];
