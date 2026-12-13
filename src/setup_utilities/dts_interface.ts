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

/**
 * Integration with the dts-lsp extension (KyleMicallefBonnici.dts-lsp).
 *
 * Zephyr IDE owns the choice of active build, so it registers exactly one
 * dts-lsp context, for the active build, and keeps dts-lsp on it:
 *  - Only one context: dts-lsp re-parses every context that contains an
 *    edited file on each keystroke and parses each new context in full
 *    before answering, so registering every build costs CPU and memory for
 *    contexts the user is not looking at.
 *  - `autoChangeContext: false`: otherwise dts-lsp switches contexts when a
 *    devicetree file is opened or focused, and on Windows a path-case mismatch
 *    in dts-lsp clears the active context on every editor focus.
 *  - Every call is serialized and time-limited and never throws: dts-lsp
 *    requests throw on bad input and can hang if its server gets stuck, and
 *    neither may break a build or block the UI.
 *  - The context is re-sent if dts-lsp loses it, e.g. after its server
 *    crashed and was restarted.
 */

import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "upath";
import type { Context, IntegrationSettings } from "devicetree-language-server-types";
import type { IDeviceTreeAPI } from "devicetree-language-server-vscode-types";

import { SetupState, WorkspaceConfig } from "./types";
import { getModuleList, getModuleDtsRoots } from "./modules";
import {
  resolveActiveProjectBuild, ProjectConfig, getBuildFolder, getProjectFolder
} from "../project_utilities/project";
import { BuildConfig } from "../project_utilities/build_selector";
import { outputInfo, outputWarning } from "../utilities/output";
import { loadBuildInfoYml } from "../build_data/build-artifact-reader";
import { parseBuildInfo } from "../zephyr_utilities/build";
import { resolveEffectiveBuildDir } from "../zephyr_utilities/runners-yaml";

const DTS_LSP_EXTENSION_ID = "kylemicallefbonnici.dts-lsp";
const LOG_TASK = "DTS";

const DEFAULT_TIMEOUTS = {
  /** Activating dts-lsp starts its language server. */
  activateMs: 60_000,
  /** requestContext answers only after dts-lsp has parsed the whole devicetree. */
  requestContextMs: 120_000,
  callMs: 30_000,
};

interface RegisteredContext {
  name: string;
  /** The id dts-lsp returned; removeContext needs it. */
  id: string;
  /** The serialized request, to tell whether the build's inputs changed. */
  request: string;
}

let timeouts = { ...DEFAULT_TIMEOUTS };
let api: IDeviceTreeAPI | undefined;
let defaultSettings: IntegrationSettings | undefined;
let lastSetupState: SetupState | undefined;
let registered: RegisteredContext | undefined;
let lastSyncKey: string | undefined;
let queue: Promise<void> = Promise.resolve();
let pendingSync: { force: boolean; wsConfig: WorkspaceConfig; promise: Promise<void> } | undefined;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function withTimeout<T>(what: string, ms: number, fn: () => PromiseLike<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve(fn()),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} did not answer within ${ms / 1000} s`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Runs `task` after every earlier dts-lsp task; failures are logged, never thrown. */
function enqueue(description: string, task: () => Promise<void>): Promise<void> {
  const run = queue.then(task).catch((err) => {
    outputWarning(LOG_TASK, `${description} failed: ${errorMessage(err)}`);
  });
  queue = run;
  return run;
}

async function connect(): Promise<IDeviceTreeAPI | undefined> {
  if (api) {
    return api;
  }
  const ext = vscode.extensions.getExtension<IDeviceTreeAPI>(DTS_LSP_EXTENSION_ID);
  if (!ext) {
    return undefined;
  }
  const exports = ext.isActive
    ? ext.exports
    : await withTimeout("Activating dts-lsp", timeouts.activateMs, () => ext.activate());
  if (!exports || typeof exports.requestContext !== "function") {
    outputWarning(LOG_TASK, "The installed dts-lsp extension does not provide the expected API; devicetree integration is off.");
    return undefined;
  }
  api = exports;
  return api;
}

function existingDirs(dirs: string[]): string[] {
  return dirs.filter((dir) => {
    try {
      return fs.statSync(dir).isDirectory();
    } catch {
      return false;
    }
  });
}

function comparablePath(p: string): string {
  const normalized = path.normalize(p);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

/**
 * Settings dts-lsp uses for devicetree files that are not part of the active
 * build (its "ad hoc" contexts), plus the integration's behaviour flags.
 * The user's own `devicetree.*` settings take precedence over these.
 */
export function buildDefaultDtsSettings(options: {
  setupPath: string;
  zephyrDir?: string;
  modulePaths: string[];
  projectFolders: string[];
}): IntegrationSettings {
  const dtsRoots = [...new Set([
    ...(options.zephyrDir ? [options.zephyrDir] : []),
    ...getModuleDtsRoots(options.modulePaths),
  ])];

  // Same order as Zephyr's dts.cmake uses for each dts root. The
  // architecture is not known without a build, so every arch dir is added.
  const includePaths: string[] = [];
  const bindingDirs: string[] = [];
  for (const root of dtsRoots) {
    const dtsDir = path.join(root, "dts");
    let archDirs: string[] = [];
    try {
      archDirs = fs.readdirSync(dtsDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name !== "bindings" && entry.name !== "common")
        .map((entry) => path.join(dtsDir, entry.name))
        .sort();
    } catch {
      // No dts directory in this root.
    }
    includePaths.push(...existingDirs([
      path.join(root, "include"),
      path.join(root, "include", "zephyr"),
      path.join(dtsDir, "common"),
      ...archDirs,
      dtsDir,
    ]));
    bindingDirs.push(...existingDirs([path.join(dtsDir, "bindings")]));
  }

  // Stop renames from editing Zephyr and module sources. dts-lsp matches
  // these as plain string prefixes, so a root is left unlocked when a
  // project folder starts with it (a project inside the Zephyr tree, or a
  // sibling such as "zephyr-app" next to "zephyr").
  const projectFolders = options.projectFolders.map(comparablePath);
  const lockRenameEdits = [...new Set([
    ...(options.zephyrDir ? [options.zephyrDir] : []),
    ...options.modulePaths,
  ].map((p) => path.normalize(p)))]
    .filter((root) => !projectFolders.some((folder) => folder.startsWith(comparablePath(root))));

  return {
    cwd: options.setupPath,
    defaultBindingType: "Zephyr",
    defaultZephyrBindings: bindingDirs,
    defaultIncludePaths: includePaths,
    defaultLockRenameEdits: lockRenameEdits,
    autoChangeContext: false,
    allowAdhocContexts: true,
  };
}

/** The dts-lsp context name for a build. */
function dtsContextName(project: ProjectConfig, build: BuildConfig): string {
  return project.name + "-" + build.name;
}

/**
 * The dts-lsp context for a build, from its build_info.yml, or undefined
 * when the build has not produced one.
 */
export function buildDtsContext(wsConfig: WorkspaceConfig, project: ProjectConfig, build: BuildConfig): Context | undefined {
  const buildDir = resolveEffectiveBuildDir(getBuildFolder(wsConfig, project, build));
  const info = parseBuildInfo(loadBuildInfoYml(buildDir));
  if (!info?.dtsFile || !fs.existsSync(info.dtsFile)) {
    return undefined;
  }
  // dts-lsp refuses a context when any overlay is missing, so drop overlays
  // deleted since the last build rather than losing the whole context.
  const overlays = info.otherDtsFiles.filter((file) => {
    const exists = fs.existsSync(file);
    if (!exists) {
      outputWarning(LOG_TASK, `Overlay ${file} from the last build of ${project.name}/${build.name} no longer exists; leaving it out of the devicetree context.`);
    }
    return exists;
  });
  return {
    ctxName: dtsContextName(project, build),
    cwd: getProjectFolder(wsConfig, project),
    dtsFile: info.dtsFile,
    overlays,
    includePaths: info.includeDirs,
    bindingType: "Zephyr",
    zephyrBindings: info.bindingsDirs,
  };
}

/**
 * Connects to dts-lsp, sends Zephyr IDE's default settings and registers the
 * active build. Does nothing when dts-lsp is not installed. Never rejects.
 */
export function initializeDtsExt(state: SetupState, wsConfig: WorkspaceConfig): Promise<void> {
  lastSetupState = state;
  return enqueue("Setting up dts-lsp", async () => {
    const dts = await connect();
    if (!dts) {
      return;
    }
    const modulePaths = (await getModuleList(state))
      .map((module) => module[1])
      .filter((modulePath): modulePath is string => !!modulePath);
    const settings = buildDefaultDtsSettings({
      setupPath: state.setupPath,
      zephyrDir: state.zephyrDir,
      modulePaths,
      projectFolders: Object.values(wsConfig.projects).map((project) => getProjectFolder(wsConfig, project)),
    });
    await withTimeout("dts-lsp setDefaultSettings", timeouts.callMs, () => dts.setDefaultSettings(settings));
    defaultSettings = settings;
    lastSyncKey = undefined;
  }).then(() => syncDtsContext(wsConfig, { force: true }));
}

interface SyncTarget {
  project: ProjectConfig;
  build: BuildConfig;
  key: string;
}

function resolveSyncTarget(wsConfig: WorkspaceConfig): SyncTarget | undefined {
  const resolved = resolveActiveProjectBuild(wsConfig);
  if (!resolved) {
    return undefined;
  }
  const buildDir = resolveEffectiveBuildDir(getBuildFolder(wsConfig, resolved.project, resolved.build));
  const buildInfoPath = path.join(buildDir, "build_info.yml");
  let mtimeMs: number | undefined;
  try {
    mtimeMs = fs.statSync(buildInfoPath).mtimeMs;
  } catch {
    // Not built (or cleaned).
  }
  return {
    project: resolved.project,
    build: resolved.build,
    key: JSON.stringify([dtsContextName(resolved.project, resolved.build), buildInfoPath, mtimeMs]),
  };
}

async function removeContextQuietly(dts: IDeviceTreeAPI, ctx: RegisteredContext): Promise<void> {
  try {
    await withTimeout("dts-lsp removeContext", timeouts.callMs, () => dts.removeContext(ctx.id, ctx.name));
  } catch (err) {
    outputWarning(LOG_TASK, `Could not remove devicetree context "${ctx.name}": ${errorMessage(err)}`);
  }
}

async function removeRegistered(dts: IDeviceTreeAPI): Promise<void> {
  const previous = registered;
  registered = undefined;
  if (previous) {
    await removeContextQuietly(dts, previous);
  }
}

async function makeActive(dts: IDeviceTreeAPI, name: string): Promise<void> {
  // Check first: every setActive call makes dts-lsp refresh all editors, even
  // when nothing changes. Its boolean result means "the active context
  // changed", not "succeeded", so the outcome is checked separately.
  const current = await withTimeout("dts-lsp getActiveContext", timeouts.callMs, () => dts.getActiveContext());
  if (current?.ctxNames.includes(name)) {
    return;
  }
  await withTimeout("dts-lsp setActiveContextByName", timeouts.callMs, () => dts.setActiveContextByName(name));
  const now = await withTimeout("dts-lsp getActiveContext", timeouts.callMs, () => dts.getActiveContext());
  if (!now?.ctxNames.includes(name)) {
    outputWarning(LOG_TASK, `dts-lsp did not switch to devicetree context "${name}".`);
  }
}

async function syncNow(wsConfig: WorkspaceConfig, force: boolean): Promise<void> {
  const dts = api;
  if (!dts) {
    return;
  }
  const target = resolveSyncTarget(wsConfig);
  const key = target?.key ?? "";
  if (!force && key === lastSyncKey) {
    return;
  }
  // Only remembered once the sync succeeds, so a failure is retried.
  lastSyncKey = undefined;

  const context = target ? buildDtsContext(wsConfig, target.project, target.build) : undefined;
  if (!context) {
    await removeRegistered(dts);
    lastSyncKey = key;
    return;
  }

  const name = String(context.ctxName);
  const request = JSON.stringify(context);
  if (registered?.request !== request) {
    // If this throws, `registered` still names the previous context, so it
    // is removed on a later sync.
    const result = await withTimeout("dts-lsp requestContext", timeouts.requestContextMs, () => dts.requestContext(context));
    const previous = registered;
    registered = { name, id: result.id, request };
    // A request with the same name replaces the old context inside dts-lsp;
    // a different build's context has to be removed explicitly.
    if (previous && previous.name !== name) {
      await removeContextQuietly(dts, previous);
    }
    outputInfo(LOG_TASK, `Devicetree context "${name}": ${context.dtsFile}${context.overlays?.length ? ` + ${context.overlays.length} overlay(s)` : ""}`);
  }
  await makeActive(dts, name);
  lastSyncKey = key;
}

/**
 * Makes dts-lsp use the active build's devicetree. Cheap when nothing
 * changed (one stat of build_info.yml), so it can run on every UI refresh.
 * Pass `force` after a build, when the context must be re-checked even if
 * build_info.yml looks unchanged. Never rejects.
 */
export function syncDtsContext(wsConfig: WorkspaceConfig, options: { force?: boolean } = {}): Promise<void> {
  if (!api) {
    return Promise.resolve();
  }
  // Coalesce with a sync that is queued but not started: it reads the
  // workspace state when it runs, so it covers this request too.
  if (pendingSync) {
    pendingSync.force ||= !!options.force;
    pendingSync.wsConfig = wsConfig;
    return pendingSync.promise;
  }
  const pending = { force: !!options.force, wsConfig, promise: Promise.resolve() };
  pending.promise = enqueue("Updating the devicetree context", async () => {
    pendingSync = undefined;
    await syncNow(pending.wsConfig, pending.force);
  });
  pendingSync = pending;
  return pending.promise;
}

/**
 * Re-sends the settings and the context if dts-lsp no longer has the
 * context, which happens when its server crashed and was restarted.
 */
export function checkDtsContext(wsConfig: WorkspaceConfig): Promise<void> {
  if (!api || !registered) {
    return Promise.resolve();
  }
  return enqueue("Checking the devicetree context", async () => {
    const dts = api;
    const expected = registered;
    if (!dts || !expected) {
      return;
    }
    const contexts = await withTimeout("dts-lsp getContexts", timeouts.callMs, () => dts.getContexts());
    if (contexts.some((ctx) => ctx.ctxNames.includes(expected.name))) {
      return;
    }
    outputInfo(LOG_TASK, `dts-lsp no longer has devicetree context "${expected.name}" (its server may have restarted); sending it again.`);
    registered = undefined;
    lastSyncKey = undefined;
    const settings = defaultSettings;
    if (settings) {
      await withTimeout("dts-lsp setDefaultSettings", timeouts.callMs, () => dts.setDefaultSettings(settings));
    }
  }).then(() => syncDtsContext(wsConfig));
}

async function onExtensionsChanged(wsConfig: WorkspaceConfig | undefined): Promise<void> {
  const ext = vscode.extensions.getExtension(DTS_LSP_EXTENSION_ID);
  if (!ext) {
    if (api) {
      outputInfo(LOG_TASK, "dts-lsp was uninstalled or disabled; devicetree integration is off.");
      api = undefined;
      registered = undefined;
      lastSyncKey = undefined;
    }
    return;
  }
  if (!api && lastSetupState && wsConfig) {
    outputInfo(LOG_TASK, "dts-lsp is now available; setting up devicetree integration.");
    await initializeDtsExt(lastSetupState, wsConfig);
  }
}

/**
 * Picks up dts-lsp being installed or removed while Zephyr IDE runs, and
 * checks that dts-lsp still has the context when a devicetree editor gets
 * focus.
 */
export function registerDtsLspListeners(context: vscode.ExtensionContext, getWsConfig: () => WorkspaceConfig | undefined): void {
  let checkTimer: ReturnType<typeof setTimeout> | undefined;
  context.subscriptions.push(
    vscode.extensions.onDidChange(() => {
      void onExtensionsChanged(getWsConfig());
    }),
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (editor?.document.languageId !== "devicetree") {
        return;
      }
      clearTimeout(checkTimer);
      checkTimer = setTimeout(() => {
        const wsConfig = getWsConfig();
        if (wsConfig) {
          void checkDtsContext(wsConfig);
        }
      }, 2000);
    }),
    { dispose: () => clearTimeout(checkTimer) },
  );
}

export function printContexts(): Promise<void> {
  return enqueue("Listing devicetree contexts", async () => {
    const dts = api;
    if (dts) {
      const contexts = await withTimeout("dts-lsp getContexts", timeouts.callMs, () => dts.getContexts());
      outputInfo("DTS Interface", JSON.stringify(contexts));
    }
  });
}

/**
 * Test hook: resets all integration state and substitutes `fakeApi` for the
 * dts-lsp extension (undefined = not installed).
 */
export async function resetDtsIntegrationForTesting(fakeApi?: IDeviceTreeAPI, testTimeouts: Partial<typeof DEFAULT_TIMEOUTS> = {}): Promise<void> {
  await queue;
  timeouts = { ...DEFAULT_TIMEOUTS, ...testTimeouts };
  api = fakeApi;
  defaultSettings = undefined;
  lastSetupState = undefined;
  registered = undefined;
  lastSyncKey = undefined;
  pendingSync = undefined;
}
