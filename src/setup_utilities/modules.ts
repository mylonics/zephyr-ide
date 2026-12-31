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

import * as vscode from "vscode";
import { execFile } from "child_process";
import { promisify } from "util";
import * as fs from "fs-extra";
import * as path from "upath";

import { executeShellCommandInPythonEnv, findDefinitionFile, loadYamlFile, SAMPLE_DEFINITION_FILENAMES } from "../utilities/utils";
import { outputInfo, outputWarning, outputError, outputCommandFailure, showOutput } from "../utilities/output";
import { isCommitHash } from "../utilities/west-revision";
import { SetupState, formatZephyrVersion } from "./types";
import { parseWestConfigManifest } from "./west-config-parser";


export interface ZephyrVersionNumber {
  major: number;
  minor: number;
  patch: number;
  tweak: number;
  extra: number;
}

/**
 * Result returned by {@link executeWestList}.
 *
 * On success `ok` is `true` and `lines` contains the raw output lines.
 * On failure `ok` is `false` and `needsWestUpdate` indicates whether the
 * west error message suggests running `west update` (e.g. deleted module
 * files that need to be re-cloned).
 */
type WestListOutcome =
  | { ok: true; lines: string[] }
  | { ok: false; needsWestUpdate: boolean };

async function executeWestList(setupState: SetupState, format = "{name}|{abspath}|{revision}|{url}"): Promise<WestListOutcome> {
  // Verify .west/config and manifest file exist before invoking west.
  // Uses the shared west-config-parser to avoid duplicating INI parsing logic.
  const manifest = parseWestConfigManifest(setupState.setupPath);
  if (!manifest || !manifest.path) {
    outputError("West List", `.west/config not found or manifest section missing at: ${setupState.setupPath}. West is not initialized.`);
    return { ok: false, needsWestUpdate: false };
  }

  const manifestFile = manifest.file ?? "west.yml";
  const fullManifestPath = path.join(setupState.setupPath, manifest.path, manifestFile);

  if (!fs.existsSync(fullManifestPath)) {
    outputError("West List", `Manifest file not found at: ${fullManifestPath}. West list will fail.`);
    return { ok: false, needsWestUpdate: false };
  }

  // Use pipe separator to avoid paths with spaces being split incorrectly.
  // On Windows, use PowerShell instead of the default cmd.exe to avoid
  // quoting / environment issues that cause west to fail with
  // "manifest file not found: None".
  const cmd = `west list -f "${format}"`;
  const res = await executeShellCommandInPythonEnv(cmd, setupState.setupPath, setupState, false);

  if (!res.stdout) {
    outputCommandFailure("West List", res);
    // Detect whether the west error message advises running `west update`
    // (e.g. a module repo was manually deleted).
    const needsWestUpdate = typeof res.stderr === 'string' && res.stderr.includes("west update");
    return { ok: false, needsWestUpdate };
  }

  return { ok: true, lines: res.stdout.split(/\r?\n/) };
}

/**
 * Show an actionable error notification after a `west list` failure.
 *
 * When `needsWestUpdate` is true (detected from west's own stderr hint),
 * offer a "Run West Update" button so the user can restore deleted module
 * files with a single click.  Always include "Show Output" so the user can
 * inspect the full error details logged by {@link outputCommandFailure}.
 */
function notifyWestListFailure(needsWestUpdate: boolean): void {
  const message = needsWestUpdate
    ? vscode.l10n.t("West module files are missing or outdated. Run 'west update' to restore them.")
    : vscode.l10n.t("West list failed. Check the Zephyr IDE output for details.");
  const update = vscode.l10n.t("Run West Update");
  const output = vscode.l10n.t("Show Output");
  const actions = needsWestUpdate ? [update, output] : [output];
  void vscode.window.showErrorMessage(message, ...actions).then(selection => {
    if (selection === update) {
      void vscode.commands.executeCommand("zephyr-ide.west-update");
    } else if (selection === output) {
      showOutput();
    }
  });
}

/**
 * Module names that are safe in a shell command. Manifests and zephyr-ide.json come
 * with the repository, so a name must not be able to run other commands.
 */
export const VALID_MODULE_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.\-]*$/;

/** A project of the west manifest, whether or not it has been downloaded. */
export interface WestProject {
  name: string;
  /** Checkout folder, relative to the west workspace. */
  path: string;
  url: string;
  revision: string;
  downloaded: boolean;
}

const WEST_PROJECT_FORMAT = "{name}|{cloned}|{revision}|{url}|{path}";

/** Read the output of `west list` in {@link WEST_PROJECT_FORMAT}. */
export function parseWestProjects(lines: string[]): WestProject[] {
  return lines.map(line => line.trim().split("|"))
    // West lists the manifest repository under the reserved name "manifest". Warnings have no columns.
    .filter(([name, cloned]) => name !== "manifest" && VALID_MODULE_NAME.test(name) && /^(not-)?cloned$/.test(cloned ?? ""))
    .map(([name, cloned, revision, url, ...rest]) => ({ name, path: rest.join("|"), url, revision, downloaded: cloned === "cloned" }));
}

/**
 * The active projects of the west manifest, or undefined when west can't list them.
 * @param notify Also tell the user about a failure.
 */
export async function listWestProjects(setupState: SetupState, notify = true): Promise<WestProject[] | undefined> {
  const outcome = await executeWestList(setupState, WEST_PROJECT_FORMAT);
  if (!outcome.ok) {
    if (notify) { notifyWestListFailure(outcome.needsWestUpdate); }
    return undefined;
  }
  return parseWestProjects(outcome.lines);
}

/** A project of the west manifest, compared with what is on disk. */
export interface WestModule extends WestProject {
  /** The checked out commit. Missing when the module isn't downloaded or git can't tell. */
  head?: string;
  /** Whether `head` is the revision in the manifest. For a branch, or a tag that wasn't fetched, only the server knows. */
  matches?: boolean;
  /** What the server said about the revision, once it was asked. */
  remote?: RemoteRevision;
}

export interface RemoteRevision {
  /** The commit that the branch or tag points to. */
  commit?: string;
  /** The server was reached, but has no such branch or tag. */
  missing?: boolean;
}

/** Find out which commit each project has checked out, and whether the manifest asks for it. */
export async function readWestCheckouts(setupPath: string, projects: WestProject[]): Promise<WestModule[]> {
  return Promise.all(projects.map(async project => {
    if (!project.downloaded) { return project; }
    const folder = path.join(setupPath, project.path);
    const head = await readHead(folder);
    if (!head) { return project; }
    const wanted = await wantedCommit(folder, project.revision);
    return { ...project, head, matches: wanted ? wanted === head : undefined };
  }));
}

async function wantedCommit(folder: string, revision: string): Promise<string | undefined> {
  if (isCommitHash(revision)) { return revision.toLowerCase(); }
  return await resolveCommit(folder, `refs/tags/${revision}`)
    // West also accepts shortened commit hashes.
    ?? (/^[0-9a-f]{7,}$/i.test(revision) ? resolveCommit(folder, revision) : undefined);
}

/** Makes git fail where it would ask for a password. */
export const UNATTENDED_GIT_ENV = {
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GCM_INTERACTIVE: "never",
  GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes",
};

/** Ask the server which commit a branch or tag points to. Never asks for a password. */
export async function readRemoteRevision(url: string, revision: string): Promise<RemoteRevision> {
  const tag = `refs/tags/${revision}`;
  try {
    const { stdout } = await promisify(execFile)("git", ["ls-remote", "--", url, tag, `${tag}^{}`, `refs/heads/${revision}`, revision],
      { timeout: 20000, windowsHide: true, env: UNATTENDED_GIT_ENV });
    const commits = new Map(stdout.split(/\r?\n/).map(line => line.split("\t")).map(([commit, ref]) => [ref, commit]));
    // Git's own order. "^{}" is the commit of an annotated tag.
    const ref = [`${tag}^{}`, tag, `refs/heads/${revision}`, revision].find(name => commits.has(name));
    return ref ? { commit: commits.get(ref) } : { missing: true };
  } catch (error) {
    outputWarning("Modules", `Could not ask ${url} for ${revision}: ${error instanceof Error ? error.message : String(error)}`);
    return {};
  }
}

async function readHead(folder: string): Promise<string | undefined> {
  // West checks out a commit rather than a branch, so this file already has the answer for nearly all modules.
  const head = (await fs.readFile(path.join(folder, ".git", "HEAD"), "utf8").catch(() => "")).trim();
  return isCommitHash(head) ? head : resolveCommit(folder, "HEAD");
}

async function resolveCommit(folder: string, ref: string): Promise<string | undefined> {
  try {
    const { stdout } = await promisify(execFile)("git", ["rev-parse", "--quiet", "--verify", `${ref}^{commit}`], { cwd: folder, windowsHide: true });
    return stdout.trim();
  } catch {
    return undefined; // There is no such ref, or it isn't a git repository.
  }
}

/**
 * Check if a directory is a Zephyr repository by looking for VERSION file
 */
function isZephyrRepository(dirPath: string): boolean {
  const versionFile = path.join(dirPath, "VERSION");
  return fs.existsSync(versionFile);
}

export async function getModuleList(setupState: SetupState) {

  const outputList: Array<string[]> = [];
  const outcome = await executeWestList(setupState);

  if (!outcome.ok) {
    notifyWestListFailure(outcome.needsWestUpdate);
    return outputList;
  }

  for (const line of outcome.lines) {
    if (!line.trim()) {
      continue;
    }
    const data = line.split('|').map(s => s.trim());
    if (data[0] !== "manifest" && data[0] !== "") {
      outputList.push(data);
    }
  }
  return outputList;
}

export function getModuleVersion(modulePath: string): ZephyrVersionNumber | undefined {
  const filePath = path.join(modulePath, "VERSION");

  if (fs.existsSync(filePath)) {
    const file = fs.readFileSync(filePath, 'utf8');
    const majorMatch = file.match(/VERSION_MAJOR\s*=\s*(\d+)/);
    const minorMatch = file.match(/VERSION_MINOR\s*=\s*(\d+)/);
    const patchMatch = file.match(/PATCHLEVEL\s*=\s*(\d+)/);
    const tweakMatch = file.match(/VERSION_TWEAK\s*=\s*(\d+)/);
    const extraMatch = file.match(/EXTRAVERSION\s*=\s*(\S*)/);

    if (!majorMatch || !minorMatch || !patchMatch) {
      outputInfo("Modules", `Could not parse VERSION file at: ${filePath}`);
      return undefined;
    }

    const versionNumber: ZephyrVersionNumber = {
      major: parseInt(majorMatch[1]),
      minor: parseInt(minorMatch[1]),
      patch: parseInt(patchMatch[1]),
      tweak: tweakMatch ? parseInt(tweakMatch[1]) : 0,
      extra: extraMatch && extraMatch[1].trim() !== "" ? (Number.isNaN(parseInt(extraMatch[1].trim())) ? 0 : parseInt(extraMatch[1].trim())) : 0,
    };
    outputInfo("Modules", `Version: ${formatZephyrVersion(versionNumber)}`);
    return versionNumber;
  }
}

function compareVersion(version: ZephyrVersionNumber, major: number, minor: number, patch: number): number {
  if (version.major !== major) { return version.major - major; }
  if (version.minor !== minor) { return version.minor - minor; }
  return version.patch - patch;
}

export function isVersionNumberGreaterEqual(version: ZephyrVersionNumber, major: number, minor: number, patch: number) {
  return compareVersion(version, major, minor, patch) >= 0;
}

export function isVersionNumberGreater(version: ZephyrVersionNumber, major: number, minor: number, patch: number) {
  return compareVersion(version, major, minor, patch) > 0;
}

export function getModuleYamlFile(moduleAbsPath: string): any {
  // Zephyr's zephyr_module.py accepts both spellings.
  for (const fileName of ["module.yml", "module.yaml"]) {
    const filePath = path.join(moduleAbsPath, "zephyr", fileName);
    if (fs.existsSync(filePath)) {
      return loadYamlFile(filePath);
    }
  }
  return undefined;
}

/**
 * Returns the absolute devicetree roots (`build.settings.dts_root`) declared
 * by the given modules. A dts root holds `dts/`, `dts/bindings/` and
 * `include/` the same way the Zephyr tree does.
 */
export function getModuleDtsRoots(modulePaths: string[]): string[] {
  const dtsRoots: string[] = [];
  for (const modulePath of modulePaths) {
    const dtsRoot = getModuleYamlFile(modulePath)?.build?.settings?.dts_root;
    if (typeof dtsRoot === "string" && dtsRoot) {
      dtsRoots.push(path.join(modulePath, dtsRoot));
    }
  }
  return dtsRoots;
}

export async function getModulePathAndVersion(setupState: SetupState, moduleName: string, notifyOnFailure: boolean = true) {
  const outcome = await executeWestList(setupState);

  if (!outcome.ok) {
    if (notifyOnFailure) {
      notifyWestListFailure(outcome.needsWestUpdate);
    }
    return;
  }

  let manifestEntry: string[] | undefined;

  for (const line of outcome.lines) {
    if (!line.trim()) {
      continue;
    }
    const data = line.split('|').map(s => s.trim());
    if (data[0] === moduleName) {
      return { path: data[1], version: data[2] };
    }
    if (data[0] === "manifest") {
      manifestEntry = data;
    }
  }

  // Check if the requested module is the manifest repository
  if (moduleName === "zephyr" && manifestEntry && manifestEntry[1] && isZephyrRepository(manifestEntry[1])) {
    return { path: manifestEntry[1], version: manifestEntry[2] };
  }

  return;
}

/**
 * Result of {@link scanAndSetZephyrDirAndVersion}: `"found"` when
 * zephyrDir/zephyrVersion were set (via `west list` or the VERSION-file
 * fallback), `"unparseable"` when a zephyr/VERSION file exists but couldn't
 * be parsed, `"missing"` when no zephyr module or VERSION file was found at
 * all.
 */
export type ZephyrScanResult = "found" | "unparseable" | "missing";

/**
 * Scan for the zephyr module via `west list` and set `setupState.zephyrDir`
 * / `zephyrVersion`. Falls back to reading `<setupPath>/zephyr/VERSION`
 * directly when the module isn't listed (e.g. `west list` cache is stale).
 * Only logs to the output channel and never pops a notification — callers
 * decide whether/how to surface failure to the user, since the right
 * message depends on the calling flow (e.g. "west update" vs. an explicit
 * "configure existing environment").
 */
export async function scanAndSetZephyrDirAndVersion(setupState: SetupState, contextLabel: string = "Zephyr Scan"): Promise<ZephyrScanResult> {
  const zephyrModuleInfo = await getModulePathAndVersion(setupState, "zephyr", false);
  if (zephyrModuleInfo) {
    setupState.zephyrDir = zephyrModuleInfo.path;
    setupState.zephyrVersion = await getModuleVersion(zephyrModuleInfo.path);
    outputInfo(contextLabel, `Zephyr directory set from west list: ${setupState.zephyrDir}`);
    return "found";
  }

  outputWarning(contextLabel, `Could not find zephyr module via 'west list' in setupPath: ${setupState.setupPath}. Trying fallback VERSION file lookup...`);
  const zephyrFallbackDir = path.join(setupState.setupPath, "zephyr");
  const fallbackVersion = getModuleVersion(zephyrFallbackDir);
  if (fallbackVersion) {
    setupState.zephyrDir = zephyrFallbackDir;
    setupState.zephyrVersion = fallbackVersion;
    outputInfo(contextLabel, `Zephyr version detected from VERSION file: ${formatZephyrVersion(fallbackVersion)}`);
    return "found";
  }

  if (fs.existsSync(path.join(zephyrFallbackDir, "VERSION"))) {
    outputWarning(contextLabel, "Zephyr VERSION file could not be parsed.");
    return "unparseable";
  }
  outputWarning(contextLabel, "Zephyr module information could not be found.");
  return "missing";
}

/** The folders to search for samples, or undefined after telling the user that `west list` failed. */
export async function getModuleSampleFolders(setupState: SetupState): Promise<[string, string][] | undefined> {
  const outcome = await executeWestList(setupState);
  const samplefolders: [string, string][] = [];

  if (!outcome.ok) {
    notifyWestListFailure(outcome.needsWestUpdate);
    return undefined;
  }

  const modules: string[][] = [];
  let manifestEntry: string[] | undefined;

  for (const line of outcome.lines) {
    if (!line.trim()) {
      continue;
    }
    const data = line.split('|').map(s => s.trim());
    if (data[0] === "manifest") {
      manifestEntry = data;
    } else if (data[0] !== "") {
      modules.push(data);
    }
  }

  // Add zephyr samples if zephyrDir is set
  if (setupState.zephyrDir) {
    samplefolders.push(["zephyr", path.join(setupState.zephyrDir, 'samples')]);
  } else if (manifestEntry && manifestEntry[1] && isZephyrRepository(manifestEntry[1])) {
    // Check if zephyr is the manifest repository
    samplefolders.push(["zephyr", path.join(manifestEntry[1], 'samples')]);
  }

  // Scan all non-Zephyr entries for module.yml sample declarations.
  // Include the manifest when it is a custom module repo (e.g. a board library used as the
  // west manifest).  West always reports the manifest project name as the literal string
  // "manifest", so use path.basename to recover the real name for display.
  const entriesToCheck: string[][] = [...modules];
  if (manifestEntry && manifestEntry[1] && !isZephyrRepository(manifestEntry[1])) {
    entriesToCheck.push([path.basename(manifestEntry[1]), manifestEntry[1]]);
  }

  for (const entry of entriesToCheck) {
    const yamlFile = getModuleYamlFile(entry[1]);
    const moduleSamples: string[] | undefined = yamlFile?.build?.samples ?? yamlFile?.samples;
    if (moduleSamples) {
      for (const samplePath of moduleSamples) {
        samplefolders.push([entry[0], path.join(entry[1], samplePath)]);
      }
    }
  }
  return samplefolders;
}

/**
 * Recursively walk the sample folder tree gathering (module, sample name, description, path).
 * Previous implementation mixed sync FS calls inside an async function and relied on implicit
 * synchronous execution. That could appear to "hang" if a directory cycle (via symlink) existed
 * or an exceptionally large tree was traversed. This version:
 *  - Is fully synchronous (no needless async/await overhead)
 *  - Guards against directory cycles / symlinks
 *  - Skips very common non-source dirs (build, .git, node_modules)
 *  - Catches and logs (once) filesystem errors instead of aborting the whole traversal
 */
function getSampleRecursive(
  dir: string,
  moduleName: string,
  sampleList: [string, string, string, string][],
  visited: Set<string>,
  logErrors: boolean = true,
  depth: number = 0,
  maxDepth: number = 8
) {
  if (depth > maxDepth) {
    return;
  }
  let realDir: string;
  try {
    realDir = fs.realpathSync(dir);
  } catch (e) {
    if (logErrors) {
      outputInfo("West Modules", `Skipping unreadable path: ${dir} -> ${(e as Error).message}`);
    }
    return;
  }

  if (visited.has(realDir)) {
    return; // cycle / already processed
  }
  visited.add(realDir);

  // tests.yaml since Zephyr 4.5, sample.yaml before.
  const definitionPath = findDefinitionFile(realDir, SAMPLE_DEFINITION_FILENAMES);
  try {
    const yamlFile: any = definitionPath ? loadYamlFile(definitionPath) : undefined;
    if (yamlFile) {
      if (yamlFile.sample && yamlFile.sample.name) {
        const description = yamlFile.sample.description ? yamlFile.sample.description : "";
        sampleList.push([moduleName, yamlFile.sample.name, description, realDir]);
      }
      // Either way, do not recurse further below a folder that declares a sample or tests
      return;
    }
  } catch (e) {
    if (logErrors) {
      outputInfo("West Modules", `Error reading ${definitionPath} in ${realDir}: ${(e as Error).message}`);
    }
    // continue to try to descend
  }

  let entries: string[] = [];
  try {
    entries = fs.readdirSync(realDir);
  } catch (e) {
    if (logErrors) {
      outputInfo("West Modules", `Cannot read directory ${realDir}: ${(e as Error).message}`);
    }
    return;
  }

  for (const name of entries) {
    // Skip some common large / irrelevant directories
    if (name === 'build' || name === '.git' || name === 'node_modules') {
      continue;
    }
    const childPath = path.join(realDir, name);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(childPath);
    } catch (e) {
      if (logErrors) {
        outputInfo("West Modules", `stat failed for ${childPath}: ${(e as Error).message}`);
      }
      continue;
    }
    // Follow directories (cycle protection is handled by the visited set via realpathSync)
    if (stat.isDirectory()) {
      getSampleRecursive(childPath, moduleName, sampleList, visited, logErrors, depth + 1, maxDepth);
    }
  }
}

/** All samples of the workspace, or undefined after telling the user that `west list` failed. */
export async function getSamples(setupState: SetupState) {
  const folders = await getModuleSampleFolders(setupState);
  return folders && collectSamples(folders);
}

/**
 * Walk each [module name, folder] pair for samples, returning
 * [module name, sample name, description, sample path] entries.
 */
export function collectSamples(samplefolders: [string, string][], maxDepth = 3): [string, string, string, string][] {
  const sampleList: [string, string, string, string][] = [];
  const visited = new Set<string>();
  for (const folder of samplefolders) {
    getSampleRecursive(folder[1], folder[0], sampleList, visited, true, 0, maxDepth);
  }
  return sampleList;
}

export interface ModuleBoardRoot {
  /** Display name derived from the module directory (e.g. "myl_boards") */
  name: string;
  /** Absolute path to pass as `--board-root` to `west boards`.
   *  West expects a `boards/` subdirectory inside this path. */
  absPath: string;
}

/**
 * Return the list of modules (and the manifest, when non-Zephyr) that declare
 * a `build.settings.board_root` in their `zephyr/module.yml`.
 *
 * Zephyr itself is excluded; its boards are already covered by the
 * "Zephyr Directory Only" option in the board picker.
 */
export async function getModuleBoardRoots(setupState: SetupState): Promise<ModuleBoardRoot[]> {
  const outcome = await executeWestList(setupState);
  if (!outcome.ok) {
    notifyWestListFailure(outcome.needsWestUpdate);
    return [];
  }

  const modules: string[][] = [];
  let manifestEntry: string[] | undefined;

  for (const line of outcome.lines) {
    if (!line.trim()) { continue; }
    const data = line.split('|').map(s => s.trim());
    if (data[0] === "manifest") {
      manifestEntry = data;
    } else if (data[0] !== "") {
      modules.push(data);
    }
  }

  const result: ModuleBoardRoot[] = [];

  // Include the manifest repo when it is a custom module (not Zephyr itself).
  const entriesToCheck: string[][] = [...modules];
  if (manifestEntry && manifestEntry[1] && !isZephyrRepository(manifestEntry[1])) {
    entriesToCheck.push([path.basename(manifestEntry[1]), manifestEntry[1]]);
  }

  for (const entry of entriesToCheck) {
    if (isZephyrRepository(entry[1])) { continue; }
    const yamlFile = getModuleYamlFile(entry[1]);
    const boardRoot: string | undefined = yamlFile?.build?.settings?.board_root;
    if (boardRoot !== undefined) {
      result.push({ name: entry[0], absPath: path.join(entry[1], boardRoot) });
    }
  }

  return result;
}

