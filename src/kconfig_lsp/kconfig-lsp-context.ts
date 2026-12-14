/*
Copyright 2026 mylonics
Author Rijesh Augustine
SPDX-License-Identifier: Apache-2.0
*/

/**
 * Build context for the Kconfig language server (resources/kconfig_lsp.py).
 *
 * The server needs the same environment the Kconfig dashboard uses (derived
 * from the active build's CMakeCache.txt) plus the list of configuration
 * fragments that build merged, so it only reports "assignment has no effect"
 * diagnostics for files that really feed the active build.
 */

import * as crypto from "crypto";
import * as fs from "fs-extra";
import * as path from "upath";
import { parseCMakeCache } from "../build_data/build-artifact-reader";
import {
  buildEnvFromCMakeCache,
  resolveDotConfig,
  resolveKconfigRoot,
  resolveKconfigSrctree,
} from "../build_data/kconfig-session";

/** Payload of `initializationOptions.context` / `zephyr-ide/kconfig/setContext`. */
export interface KconfigLspContext {
  /** Human-readable name of the context, e.g. "blinky/build_nrf52840dk". */
  label: string;
  kconfigRoot: string;
  /** Kconfig srctree; Zephyr always uses ZEPHYR_BASE (kconfig.cmake). */
  srctree?: string;
  env: Record<string, string>;
  dotConfig?: string;
  buildDir?: string;
  appDir?: string;
  /** Absolute paths of the fragments merged into the build's .config. */
  confFiles: string[];
  /** "allHardware" before the first build; see contextAllHardware. */
  mode?: "allHardware";
  /** West workspace root, for module discovery in "allHardware" mode. */
  westTopdir?: string;
  /** Where "allHardware" inputs are generated and cached. */
  workDir?: string;
}

/** CMakeCache keys that hold application-selected Kconfig fragments. */
const FRAGMENT_CACHE_KEYS = [
  "CACHED_CONF_FILE",
  "CONF_FILE",
  "EXTRA_CONF_FILE",
  "CACHED_EXTRA_CONF_FILE",
  "OVERLAY_CONFIG",
];

/**
 * Board-specific file stems Zephyr considers for `boards/<stem>.conf` and
 * `<BOARD_DIR>/<stem>_defconfig`: the board name, the name with its
 * qualifiers (slashes become underscores), and both with the revision.
 */
export function boardFileStems(env: Record<string, string>): string[] {
  const board = env["BOARD"];
  if (!board) { return []; }
  const stems = [board];
  const qualifiers = (env["BOARD_QUALIFIERS"] ?? "").replace(/^\/+/, "").replace(/\//g, "_");
  if (qualifiers) { stems.push(`${board}_${qualifiers}`); }
  const revision = (env["BOARD_REVISION"] ?? "").replace(/\./g, "_");
  if (revision) {
    for (const stem of [...stems]) { stems.push(`${stem}_${revision}`); }
  }
  return stems;
}

/**
 * Lists the configuration fragments a build merged, most of them taken from
 * CMakeCache.txt.  Only files that exist are returned.
 */
export function listBuildFragments(
  cache: Record<string, string>,
  env: Record<string, string>,
): string[] {
  const appDir = cache["APPLICATION_CONFIG_DIR"] || env["APPLICATION_SOURCE_DIR"];
  const candidates: string[] = [];
  let explicitConf = false;

  for (const key of FRAGMENT_CACHE_KEYS) {
    const value = cache[key];
    if (!value) { continue; }
    for (const entry of value.split(";").map((s) => s.trim()).filter(Boolean)) {
      if (key === "CACHED_CONF_FILE" || key === "CONF_FILE") { explicitConf = true; }
      candidates.push(path.isAbsolute(entry) || !appDir ? entry : path.join(appDir, entry));
    }
  }

  const stems = boardFileStems(env);
  if (appDir) {
    if (!explicitConf) { candidates.push(path.join(appDir, "prj.conf")); }
    for (const stem of stems) { candidates.push(path.join(appDir, "boards", `${stem}.conf`)); }
  }
  const boardDir = env["BOARD_DIR"];
  if (boardDir) {
    for (const stem of stems) { candidates.push(path.join(boardDir, `${stem}_defconfig`)); }
  }

  const seen = new Set<string>();
  const out: string[] = [];
  for (const candidate of candidates) {
    const normalized = path.normalize(candidate);
    const key = process.platform === "win32" ? normalized.toLowerCase() : normalized;
    if (seen.has(key) || !fs.existsSync(normalized)) { continue; }
    seen.add(key);
    out.push(normalized);
  }
  return out;
}

/**
 * Context for a configured Zephyr build directory, or undefined when the
 * directory has not been configured by CMake yet.
 */
export function contextFromBuildDir(buildDir: string, label: string): KconfigLspContext | undefined {
  if (!fs.existsSync(path.join(buildDir, "CMakeCache.txt"))) { return undefined; }
  const env = buildEnvFromCMakeCache(buildDir);
  const kconfigRoot = resolveKconfigRoot(env);
  if (!kconfigRoot || !fs.existsSync(kconfigRoot)) { return undefined; }
  const cache = parseCMakeCache(buildDir);
  return {
    label,
    kconfigRoot,
    srctree: resolveKconfigSrctree(env),
    env,
    dotConfig: resolveDotConfig(buildDir),
    buildDir,
    appDir: env["APPLICATION_SOURCE_DIR"],
    confFiles: listBuildFragments(cache, env),
  };
}

/**
 * The editor's context for the active build. While its CMake cache is
 * missing because Build Pristine deleted the build folder, the build's
 * previous context is kept, so the server keeps that tree (and reloads it
 * when Kconfig writes the new .config) instead of switching to every board.
 */
export function contextForActiveBuild(
  buildDir: string,
  label: string,
  previous: KconfigLspContext | undefined,
): KconfigLspContext | undefined {
  const ctx = contextFromBuildDir(buildDir, label);
  if (ctx || !previous?.buildDir || previous.label !== label) { return ctx; }
  const comparable = (p: string) => {
    const normalized = path.normalize(p);
    return process.platform === "win32" ? normalized.toLowerCase() : normalized;
  };
  return comparable(previous.buildDir) === comparable(buildDir) ? previous : undefined;
}

/**
 * Context when the active build has not been configured yet: the "all
 * hardware" tree - every board, SoC, arch and module of the workspace - as
 * Zephyr's CI compliance check parses it.  The server generates the inputs
 * CMake would normally produce (resources/kconfig_prebuild.py) into
 * `workDir`, cached until Zephyr's commit or the west manifest changes.
 * Symbol names, help, dependencies and definitions are complete; values are
 * not meaningful (every board is loaded at once), so value-based checks are
 * off.  Zephyr trees without hardware model v2 scripts parse the root
 * Kconfig as is.
 */
export function contextAllHardware(
  zephyrBase: string,
  westTopdir: string | undefined,
  storageDir: string,
  label: string,
  appDir?: string,
): KconfigLspContext | undefined {
  // Like a build (see resolveKconfigRoot): the application's own Kconfig is
  // the root when it exists, so its symbols are known before the first build.
  const appKconfig = appDir ? path.join(appDir, "Kconfig") : undefined;
  const kconfigRoot = appKconfig && fs.existsSync(appKconfig) && fs.statSync(appKconfig).isFile()
    ? appKconfig
    : path.join(zephyrBase, "Kconfig");
  if (!fs.existsSync(path.join(zephyrBase, "Kconfig"))) { return undefined; }
  const id = crypto.createHash("sha256").update(path.normalize(zephyrBase)).digest("hex").slice(0, 16);
  return {
    label,
    mode: "allHardware",
    kconfigRoot,
    srctree: zephyrBase,
    env: { ZEPHYR_BASE: zephyrBase, srctree: zephyrBase },
    appDir,
    westTopdir: westTopdir && fs.existsSync(path.join(westTopdir, ".west")) ? westTopdir : undefined,
    workDir: path.join(storageDir, "kconfig-all-hardware", id),
    confFiles: [],
  };
}

/** Stable key used to detect context changes. */
export function contextKey(ctx: KconfigLspContext | undefined): string {
  return ctx ? JSON.stringify([ctx.mode ?? "build", ctx.kconfigRoot, ctx.buildDir ?? "", ctx.label]) : "";
}
