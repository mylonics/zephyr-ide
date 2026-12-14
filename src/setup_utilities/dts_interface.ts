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
 * Zephyr IDE owns the choice of active build and keeps dts-lsp on it:
 *  - It registers the active build and keeps the most recently used few
 *    (MAX_CONTEXTS). Switching back to one of them is then a cheap
 *    setActive, while dts-lsp's cost stays bounded: it parses every new
 *    context in full and re-parses every context containing an edited file
 *    on each keystroke.
 *  - `autoChangeContext: false`: otherwise dts-lsp switches contexts when a
 *    devicetree file is opened or focused, and on Windows a path-case mismatch
 *    in dts-lsp clears the active context on every editor focus.
 *  - Every call is serialized and time-limited and never throws: dts-lsp
 *    requests throw on bad input and can hang if its server gets stuck, and
 *    neither may break a build or block the UI. A failed sync is not retried
 *    until its inputs change or a build finishes.
 *  - Contexts dts-lsp lost (its server restarted) are sent again, and
 *    contexts Zephyr IDE no longer tracks (a request that timed out but
 *    completed later) are removed. Zephyr IDE's contexts are recognised by
 *    CONTEXT_NAME_PREFIX.
 */

import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "upath";
import type { Context, ContextListItem, IntegrationSettings } from "devicetree-language-server-types";
import type { IDeviceTreeAPI } from "devicetree-language-server-vscode-types";

import { SetupState, WorkspaceConfig } from "./types";
import { getModuleList, getModuleDtsRoots } from "./modules";
import { parseWestConfigManifest } from "./west-config-parser";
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
const CONTEXT_NAME_PREFIX = "Zephyr IDE: ";
/** Contexts kept registered with dts-lsp: the active build plus recent ones. */
const MAX_CONTEXTS = 3;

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
  projectName: string;
  buildName: string;
}

interface BuildRef {
  project: ProjectConfig;
  build: BuildConfig;
}

class DtsTimeoutError extends Error { }

let timeouts = { ...DEFAULT_TIMEOUTS };
let api: IDeviceTreeAPI | undefined;
let defaultSettings: IntegrationSettings | undefined;
let lastSetupState: SetupState | undefined;
/** Registered contexts, least recently used first. */
const registered = new Map<string, RegisteredContext>();
/** Key of the last sync that succeeded; an unchanged key needs no work. */
let lastSyncKey: string | undefined;
/** Key of the last sync that failed; not retried until it changes or a sync is forced. */
let failedKey: string | undefined;
/** dts-lsp may hold contexts Zephyr IDE does not track (after a timeout or a loss). */
let mayHaveOrphans = false;
let queue: Promise<void> = Promise.resolve();
let pendingSync: { force: boolean; built: BuildRef[]; wsConfig: WorkspaceConfig; promise: Promise<void> } | undefined;
let pendingCheck: Promise<void> | undefined;
let pendingExtensionCheck: Promise<void> | undefined;
const warnedMessages = new Set<string>();

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function warnOnce(message: string): void {
  if (!warnedMessages.has(message)) {
    warnedMessages.add(message);
    outputWarning(LOG_TASK, message);
  }
}

async function withTimeout<T>(what: string, ms: number, fn: () => PromiseLike<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve(fn()),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new DtsTimeoutError(`${what} did not answer within ${ms / 1000} s`)), ms);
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
  let exports: IDeviceTreeAPI | undefined;
  try {
    exports = ext.isActive
      ? ext.exports
      : await withTimeout("Activating dts-lsp", timeouts.activateMs, () => ext.activate());
  } catch (err) {
    warnOnce(`dts-lsp did not start (${errorMessage(err)}); Zephyr IDE tries again when a devicetree file gets focus.`);
    return undefined;
  }
  if (!exports || typeof exports.requestContext !== "function") {
    warnOnce("The installed dts-lsp extension does not provide the expected API; devicetree integration is off.");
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
 * Settings dts-lsp uses for devicetree files that are not part of a
 * registered build (its "ad hoc" contexts), plus the integration's behaviour
 * flags. dts-lsp also applies `defaultLockRenameEdits` to every context.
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

  // Stop renames from editing the Zephyr tree. Modules are not locked: they
  // cannot be told apart from the user's own west projects (board or driver
  // repositories). dts-lsp matches locks as plain string prefixes, so the
  // lock is dropped when a project folder starts with it (a project inside
  // the Zephyr tree, or a sibling such as "zephyr-app" next to "zephyr").
  const projectFolders = options.projectFolders.map(comparablePath);
  const lockRenameEdits = options.zephyrDir
    && !projectFolders.some((folder) => folder.startsWith(comparablePath(options.zephyrDir!)))
    ? [path.normalize(options.zephyrDir)]
    : [];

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
  return `${CONTEXT_NAME_PREFIX}${project.name}/${build.name}`;
}

/**
 * The dts-lsp context for a build, from its build_info.yml, or undefined
 * when the build has no output (never built, cleaned, or a pristine build is
 * running).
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
      warnOnce(`Overlay ${file} from the last build of ${project.name}/${build.name} no longer exists; leaving it out of the devicetree context.`);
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

/** Whether a context dts-lsp reports was built from exactly this request. */
function sameInputs(item: ContextListItem, context: Context): boolean {
  const list = (paths: string[] | undefined) => (paths ?? []).map(comparablePath);
  const settings = item.settings;
  return comparablePath(settings.dtsFile ?? "") === comparablePath(context.dtsFile ?? "")
    && JSON.stringify(list(settings.overlays)) === JSON.stringify(list(context.overlays))
    && JSON.stringify(list(settings.includePaths)) === JSON.stringify(list(context.includePaths))
    && JSON.stringify(list(settings.zephyrBindings)) === JSON.stringify(list(context.zephyrBindings));
}

function touch(entry: RegisteredContext): void {
  registered.delete(entry.name);
  registered.set(entry.name, entry);
}

async function removeContextQuietly(dts: IDeviceTreeAPI, id: string, name: string): Promise<void> {
  try {
    await withTimeout("dts-lsp removeContext", timeouts.callMs, () => dts.removeContext(id, name));
  } catch (err) {
    outputWarning(LOG_TASK, `Could not remove devicetree context "${name}": ${errorMessage(err)}`);
  }
}

async function forget(dts: IDeviceTreeAPI, name: string): Promise<void> {
  const entry = registered.get(name);
  if (entry) {
    registered.delete(name);
    await removeContextQuietly(dts, entry.id, entry.name);
  }
}

/** Removes contexts of builds or projects that no longer exist. */
async function pruneRemovedBuilds(dts: IDeviceTreeAPI, wsConfig: WorkspaceConfig): Promise<void> {
  for (const entry of [...registered.values()]) {
    if (!wsConfig.projects[entry.projectName]?.buildConfigs?.[entry.buildName]) {
      await forget(dts, entry.name);
    }
  }
}

async function evictLeastRecentlyUsed(dts: IDeviceTreeAPI, keep: string): Promise<void> {
  for (const name of [...registered.keys()]) {
    if (registered.size <= MAX_CONTEXTS) {
      break;
    }
    if (name !== keep) {
      await forget(dts, name);
    }
  }
}

/**
 * Makes dts-lsp's list of Zephyr IDE contexts match `registered`: removes
 * contexts Zephyr IDE does not track (for example a request that timed out
 * but completed later), keeps one that matches the current inputs of the
 * build it is named after, and forgets tracked contexts dts-lsp no longer has.
 */
async function reconcile(dts: IDeviceTreeAPI, wsConfig: WorkspaceConfig, contexts: ContextListItem[]): Promise<void> {
  const present = new Set<string>();
  for (const item of contexts) {
    for (const name of item.ctxNames) {
      if (!name.startsWith(CONTEXT_NAME_PREFIX)) {
        continue;
      }
      present.add(name);
      const known = registered.get(name);
      if (known?.id === item.id) {
        continue;
      }
      const ref = findBuildForName(wsConfig, name);
      const context = ref ? buildDtsContext(wsConfig, ref.project, ref.build) : undefined;
      if (ref && context && sameInputs(item, context)) {
        registered.set(name, { name, id: item.id, request: JSON.stringify(context), projectName: ref.project.name, buildName: ref.build.name });
        continue;
      }
      registered.delete(name);
      await removeContextQuietly(dts, item.id, name);
      present.delete(name);
    }
  }
  for (const name of [...registered.keys()]) {
    if (!present.has(name)) {
      registered.delete(name);
    }
  }
  mayHaveOrphans = false;
}

function findBuildForName(wsConfig: WorkspaceConfig, name: string): BuildRef | undefined {
  for (const project of Object.values(wsConfig.projects)) {
    for (const build of Object.values(project.buildConfigs ?? {})) {
      if (dtsContextName(project, build) === name) {
        return { project, build };
      }
    }
  }
  return undefined;
}

/**
 * Registers a build's context, or refreshes it when its inputs changed.
 * Returns undefined when the build has no output and no context yet; a
 * context that exists is kept while the output is missing, because a
 * pristine build deletes it until the build finishes.
 */
async function ensureRegistered(dts: IDeviceTreeAPI, wsConfig: WorkspaceConfig, ref: BuildRef): Promise<RegisteredContext | undefined> {
  const name = dtsContextName(ref.project, ref.build);
  const existing = registered.get(name);
  const context = buildDtsContext(wsConfig, ref.project, ref.build);
  if (!context) {
    return existing;
  }
  const request = JSON.stringify(context);
  if (existing?.request === request) {
    touch(existing);
    return existing;
  }
  let result: ContextListItem;
  try {
    // A request with an existing name replaces that context inside dts-lsp.
    result = await withTimeout("dts-lsp requestContext", timeouts.requestContextMs, () => dts.requestContext(context));
  } catch (err) {
    if (err instanceof DtsTimeoutError) {
      // dts-lsp may still create it; clean up once it answers again.
      mayHaveOrphans = true;
    }
    throw err;
  }
  const entry: RegisteredContext = { name, id: result.id, request, projectName: ref.project.name, buildName: ref.build.name };
  touch(entry);
  await evictLeastRecentlyUsed(dts, name);
  outputInfo(LOG_TASK, `Devicetree context "${name}": ${context.dtsFile}${context.overlays?.length ? ` + ${context.overlays.length} overlay(s)` : ""}`);
  return entry;
}

async function isActive(dts: IDeviceTreeAPI, name: string): Promise<boolean> {
  const active = await withTimeout("dts-lsp getActiveContext", timeouts.callMs, () => dts.getActiveContext());
  return !!active?.ctxNames.includes(name);
}

async function setActive(dts: IDeviceTreeAPI, name: string): Promise<boolean> {
  // Its boolean result means "the active context changed", not "succeeded".
  await withTimeout("dts-lsp setActiveContextByName", timeouts.callMs, () => dts.setActiveContextByName(name));
  return isActive(dts, name);
}

/** Re-sends the default settings after dts-lsp lost its state. */
async function resendSettings(dts: IDeviceTreeAPI): Promise<void> {
  const settings = defaultSettings;
  if (settings) {
    await withTimeout("dts-lsp setDefaultSettings", timeouts.callMs, () => dts.setDefaultSettings(settings));
  }
}

async function activateBuild(dts: IDeviceTreeAPI, wsConfig: WorkspaceConfig, target: BuildRef): Promise<void> {
  const name = dtsContextName(target.project, target.build);
  if (!await ensureRegistered(dts, wsConfig, target)) {
    return;
  }
  // Checked first: every setActive makes dts-lsp refresh all editors.
  if (await isActive(dts, name) || await setActive(dts, name)) {
    return;
  }
  // dts-lsp does not have the context (its server restarted): send the
  // settings and the context again, once.
  outputInfo(LOG_TASK, `dts-lsp no longer has devicetree context "${name}" (its server may have restarted); sending it again.`);
  registered.clear();
  mayHaveOrphans = true;
  await resendSettings(dts);
  if (!await ensureRegistered(dts, wsConfig, target)) {
    return;
  }
  if (!await setActive(dts, name)) {
    throw new Error(`dts-lsp did not switch to devicetree context "${name}"`);
  }
}

async function syncNow(wsConfig: WorkspaceConfig, force: boolean, built: BuildRef[] = []): Promise<void> {
  const dts = api;
  if (!dts) {
    return;
  }
  await pruneRemovedBuilds(dts, wsConfig);

  const resolved = resolveActiveProjectBuild(wsConfig);
  const target = resolved ? { project: resolved.project, build: resolved.build } : undefined;
  let key = "";
  if (target) {
    const buildDir = resolveEffectiveBuildDir(getBuildFolder(wsConfig, target.project, target.build));
    let mtimeMs: number | undefined;
    try {
      mtimeMs = fs.statSync(path.join(buildDir, "build_info.yml")).mtimeMs;
    } catch {
      // Not built, cleaned, or a pristine build is running.
    }
    key = JSON.stringify([dtsContextName(target.project, target.build), buildDir, mtimeMs]);
  }
  if (!force && (key === lastSyncKey || key === failedKey)) {
    return;
  }
  lastSyncKey = undefined;
  try {
    if (mayHaveOrphans) {
      await reconcile(dts, wsConfig, await withTimeout("dts-lsp getContexts", timeouts.callMs, () => dts.getContexts()));
    }
    if (target) {
      await activateBuild(dts, wsConfig, target);
    }
    // A build that is not active is registered too, so switching to it later is cheap.
    for (const ref of built) {
      if (!target || ref.project.name !== target.project.name || ref.build.name !== target.build.name) {
        await ensureRegistered(dts, wsConfig, ref);
      }
    }
    lastSyncKey = key;
    failedKey = undefined;
  } catch (err) {
    failedKey = key;
    throw err;
  }
}

async function initNow(state: SetupState, wsConfig: WorkspaceConfig): Promise<void> {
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
  failedKey = undefined;
  mayHaveOrphans = true;
  await syncNow(wsConfig, true);
}

/**
 * Connects to dts-lsp, sends Zephyr IDE's default settings and registers the
 * active build. Does nothing when dts-lsp is not installed. Never rejects.
 */
export function initializeDtsExt(state: SetupState, wsConfig: WorkspaceConfig): Promise<void> {
  lastSetupState = state;
  return enqueue("Setting up dts-lsp", () => initNow(state, wsConfig));
}

/**
 * Whether dts-lsp can be set up for a workspace: its Python environment is
 * set up and west is initialized (.west/config names a manifest). Before
 * that, listing the modules with west fails.
 */
export function isWorkspaceReadyForDts(state: SetupState): boolean {
  return !!state.pythonEnvironmentSetup && !!parseWestConfigManifest(state.setupPath)?.path;
}

/**
 * `initializeDtsExt` for every way a workspace becomes ready (setup,
 * adoption, Mark as Complete, Configure Environment). Does nothing until
 * `isWorkspaceReadyForDts`. Never rejects.
 */
export function initializeDtsExtIfReady(state: SetupState, wsConfig: WorkspaceConfig): Promise<void> {
  return isWorkspaceReadyForDts(state) ? initializeDtsExt(state, wsConfig) : Promise.resolve();
}

/**
 * Makes dts-lsp use the active build's devicetree. Cheap when nothing
 * changed (one stat of build_info.yml), so it can run on every UI refresh.
 * After a build, pass `force` (re-check even if build_info.yml looks
 * unchanged, and retry a failed sync) and the `built` build, which is
 * registered even when it is not the active one. Never rejects.
 */
export function syncDtsContext(wsConfig: WorkspaceConfig, options: { force?: boolean; built?: BuildRef } = {}): Promise<void> {
  if (!api) {
    return Promise.resolve();
  }
  // Coalesce with a sync that is queued but not started: it reads the
  // workspace state when it runs, so it covers this request too.
  if (pendingSync) {
    pendingSync.force ||= !!options.force;
    pendingSync.wsConfig = wsConfig;
    if (options.built) {
      pendingSync.built.push(options.built);
    }
    return pendingSync.promise;
  }
  const pending = { force: !!options.force, built: options.built ? [options.built] : [], wsConfig, promise: Promise.resolve() };
  pending.promise = enqueue("Updating the devicetree context", async () => {
    pendingSync = undefined;
    await syncNow(pending.wsConfig, pending.force, pending.built);
  });
  pendingSync = pending;
  return pending.promise;
}

/** Removes a build's context, e.g. after its build folder was cleaned. Never rejects. */
export function forgetDtsContext(project: ProjectConfig, build: BuildConfig): Promise<void> {
  if (!api) {
    return Promise.resolve();
  }
  return enqueue("Removing a devicetree context", async () => {
    if (api) {
      await forget(api, dtsContextName(project, build));
      lastSyncKey = undefined;
    }
  });
}

/**
 * Checks that dts-lsp still has Zephyr IDE's contexts and sends them again
 * if not (its server crashed and was restarted). Also retries connecting
 * when dts-lsp failed to start earlier. Never rejects.
 */
export function checkDtsContext(wsConfig: WorkspaceConfig): Promise<void> {
  if (pendingCheck) {
    return pendingCheck;
  }
  if (!api && !lastSetupState) {
    return Promise.resolve();
  }
  const check = enqueue("Checking the devicetree context", async () => {
    pendingCheck = undefined;
    // dts-lsp failed to start, or setup failed before the settings were sent.
    if ((!api || !defaultSettings) && lastSetupState && vscode.extensions.getExtension(DTS_LSP_EXTENSION_ID)) {
      await initNow(lastSetupState, wsConfig);
      return;
    }
    const dts = api;
    if (!dts) {
      return;
    }
    if (registered.size === 0) {
      return;
    }
    const contexts = await withTimeout("dts-lsp getContexts", timeouts.callMs, () => dts.getContexts());
    const names = new Set(contexts.flatMap((item) => item.ctxNames));
    const missing = [...registered.keys()].filter((name) => !names.has(name));
    if (missing.length === 0) {
      return;
    }
    outputInfo(LOG_TASK, `dts-lsp no longer has devicetree context(s) ${missing.map((name) => `"${name}"`).join(", ")} (its server may have restarted); sending them again.`);
    if (missing.length === registered.size) {
      // Everything is gone, so the default settings are too.
      await resendSettings(dts);
    }
    for (const name of missing) {
      registered.delete(name);
    }
    lastSyncKey = undefined;
    failedKey = undefined;
    await syncNow(wsConfig, false);
  });
  pendingCheck = check;
  return check;
}

function onExtensionsChanged(getWsConfig: () => WorkspaceConfig | undefined): Promise<void> {
  if (pendingExtensionCheck) {
    return pendingExtensionCheck;
  }
  const check = enqueue("Checking for dts-lsp", async () => {
    pendingExtensionCheck = undefined;
    const ext = vscode.extensions.getExtension(DTS_LSP_EXTENSION_ID);
    if (!ext) {
      if (api) {
        outputInfo(LOG_TASK, "dts-lsp was uninstalled or disabled; devicetree integration is off.");
        api = undefined;
        registered.clear();
        lastSyncKey = undefined;
        failedKey = undefined;
      }
      return;
    }
    const wsConfig = getWsConfig();
    if (!api && lastSetupState && wsConfig) {
      outputInfo(LOG_TASK, "dts-lsp is available; setting up devicetree integration.");
      await initNow(lastSetupState, wsConfig);
    }
  });
  pendingExtensionCheck = check;
  return check;
}

/**
 * Picks up dts-lsp being installed or removed while Zephyr IDE runs, and
 * checks that dts-lsp still has the contexts when a devicetree editor gets
 * focus.
 */
export function registerDtsLspListeners(context: vscode.ExtensionContext, getWsConfig: () => WorkspaceConfig | undefined): void {
  let checkTimer: ReturnType<typeof setTimeout> | undefined;
  context.subscriptions.push(
    vscode.extensions.onDidChange(() => {
      void onExtensionsChanged(getWsConfig);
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
export async function resetDtsIntegrationForTesting(
  fakeApi?: IDeviceTreeAPI,
  testTimeouts: Partial<typeof DEFAULT_TIMEOUTS> = {},
  testDefaultSettings?: IntegrationSettings,
): Promise<void> {
  await queue;
  timeouts = { ...DEFAULT_TIMEOUTS, ...testTimeouts };
  api = fakeApi;
  defaultSettings = testDefaultSettings;
  lastSetupState = undefined;
  registered.clear();
  lastSyncKey = undefined;
  failedKey = undefined;
  mayHaveOrphans = false;
  pendingSync = undefined;
  pendingCheck = undefined;
  pendingExtensionCheck = undefined;
  warnedMessages.clear();
}
