/*
Copyright 2026 mylonics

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

import * as fs from "fs-extra";
import * as os from "os";
import * as path from "upath";
import * as vscode from "vscode";
import { manifestProjects, setModules } from "../panels/workspace_panel/west-manifest";
import { listWestProjects, VALID_MODULE_NAME } from "../setup_utilities/modules";
import { SetupState } from "../setup_utilities/types";
import { parseWestConfigManifestPath } from "../setup_utilities/west-config-parser";
import { importableModules } from "../setup_utilities/west-module-picker";
import { outputWarning } from "../utilities/output";
import { executeShellCommandInPythonEnv } from "../utilities/utils";

/** What a configure step left behind. */
export interface ConfigureResult {
  /** Everything it printed. */
  output: string;
  /** The `.config` of each image. There is none if it stopped before or in Kconfig. */
  configs: string[];
  /** The `zephyr_modules.txt` of each image, which lists the modules that were found. */
  modules: string[];
}

/** HALs that aren't named after the folder of the vendor below `soc/`. */
const SOC_HALS: Record<string, string> = {
  bflb: "hal_bouffalolab", cypress: "hal_infineon", gd: "hal_gigadevice", raspberrypi: "hal_rpi_pico", st: "hal_stm32",
};

/** Module names as Zephyr writes them in `ZEPHYR_<NAME>_MODULE`. */
const moduleKey = (name: string) => name.toUpperCase().replace(/\W/g, "_");

const readText = (file: string) => fs.readFile(file, "utf8").catch(() => "");

/**
 * Find the modules a build uses but couldn't find, from what Zephyr reported and from Zephyr's own files.
 * @returns Names as in {@link moduleKey}. They can include modules that aren't west projects.
 */
export async function findMissingModules(zephyrDir: string, { output, configs, modules }: ConfigureResult): Promise<Set<string>> {
  const needed = new Set<string>();
  const glue = path.join(zephyrDir, "modules");
  const entries = await fs.readdir(glue, { withFileTypes: true }).catch(() => []);
  const enabled = new Set(configs.flatMap(config => Array.from(config.matchAll(/^((?:SB_)?CONFIG_\w+)=y$/gm), match => match[1])));

  // Zephyr's CMake code for a module is in modules/<name>, inside an if() with the options that use the module.
  const conditions = new Map<string, string[]>();
  for (const { name } of entries.filter(entry => entry.isDirectory())) {
    const code = (await readText(path.join(glue, name, "CMakeLists.txt"))).replace(/#.*/g, "").trimStart();
    const condition = /^if\s*\(([^)]*)\)/.exec(code)?.[1] ?? "";
    const options = condition.match(/CONFIG_\w+/g) ?? [];
    conditions.set(moduleKey(name), options);
    if (options.length && (/\bAND\b/.test(condition) ? options.every(option => enabled.has(option)) : options.some(option => enabled.has(option)))) {
      needed.add(moduleKey(name));
    }
  }
  if (enabled.has("SB_CONFIG_BOOTLOADER_MCUBOOT")) { needed.add("MCUBOOT"); }

  // Kconfig warns about options that can't be enabled. Without the module, their dependencies are missing.
  for (const [paragraph] of output.replace(/\r/g, "").matchAll(/^warning: (?:.+\n?)+/gm)) {
    const warning = paragraph.replace(/-\n\s*/g, "-").replace(/\s+/g, " ");
    if (!/(unsatisfied|direct) dependencies/.test(warning)) { continue; }
    const named = [
      ...Array.from(warning.matchAll(/\bmodules\/([\w.-]+)\/[^ :]*Kconfig/g), match => moduleKey(match[1])),
      ...Array.from(warning.matchAll(/\bZEPHYR_(\w+?)_MODULE\b/g), match => match[1]),
    ];
    // Several modules can provide an option, such as cmsis and cmsis_6. Prefer the one that suits what is enabled.
    const suitable = named.filter(key => conditions.get(key)?.some(option => new RegExp(`\\b${option.slice("CONFIG_".length)}\\b`).test(warning)));
    (suitable.length ? suitable : named).forEach(key => needed.add(key));
  }

  // A driver for a chip in the devicetree is left out without a warning when its module is missing. Then linking fails.
  for (const file of enabled.size ? await findFiles(path.join(zephyrDir, "drivers"), /^Kconfig/) : []) {
    for (const entry of (await readText(file)).split(/^(?=\s*(?:menu)?config )/m)) {
      const module = /\bdepends on .*\bZEPHYR_(\w+?)_MODULE\b/.exec(entry)?.[1];
      if (module && entry.match(/\bDT_HAS_\w+_ENABLED\b/g)?.some(option => enabled.has(`CONFIG_${option}`))) { needed.add(module); }
    }
  }

  // Devicetree files come from the vendor's HAL, and a missing one doesn't tell where it belongs.
  const shared = await Promise.all(entries.filter(({ name }) => name.startsWith("Kconfig.")).map(({ name }) => readText(path.join(glue, name))));
  const usesHal = configs.length
    ? shared.some(text => Array.from(text.matchAll(/^\s*config (?!ZEPHYR_)(\w+)/gm)).some(([, option]) => enabled.has(`CONFIG_${option}`)))
    : /No such file or directory/.test(output);
  const soc = usesHal && /^-- Board: .*qualifiers: (\w+)/m.exec(output)?.[1];
  const vendor = soc && await findSocVendor(path.join(zephyrDir, "soc"), soc);
  if (vendor) { needed.add(moduleKey(SOC_HALS[vendor] ?? `hal_${vendor}`)); }

  for (const [, name] of modules.join("\n").matchAll(/^"([^"]+)":/gm)) { needed.delete(moduleKey(name)); }
  return needed;
}

/** All files with this name below a folder. */
async function findFiles(folder: string, name: RegExp): Promise<string[]> {
  const entries = await fs.readdir(folder, { withFileTypes: true }).catch(() => []);
  const found = await Promise.all(entries.map(async entry => {
    const file = path.join(folder, entry.name);
    return entry.isDirectory() ? findFiles(file, name) : name.test(entry.name) ? [file] : [];
  }));
  return found.flat();
}

/** The folder below `soc/` that describes a SoC. */
async function findSocVendor(socDir: string, soc: string): Promise<string | undefined> {
  const describesSoc = new RegExp(`^\\s*(?:- )?name: *["']?${soc}["']?\\s*$`, "m");
  for (const file of await findFiles(socDir, /^soc\.yml$/)) {
    if (describesSoc.test(await readText(file))) { return path.relative(socDir, file).split("/")[0]; }
  }
  return undefined;
}

/** Whether CMake ran in a build folder since `time`. If not, the modules are the ones of an earlier build that got further. */
export async function hasConfiguredSince(buildFolder: string, time: number): Promise<boolean> {
  // With sysbuild, each image has a folder of its own. Some file systems only store whole seconds.
  const folders = await fs.readdir(buildFolder).catch(() => []);
  const times = await Promise.all(["", ...folders].map(folder =>
    fs.stat(path.join(buildFolder, folder, "CMakeFiles", "cmake.check_cache")).then(stats => stats.mtimeMs, () => 0)));
  return times.some(modified => modified >= time - 1000);
}

/** Repeat the configure step in a folder of its own. The output of the real build only went to the terminal. */
async function configure(setupState: SetupState, command: (buildFolder: string) => string): Promise<ConfigureResult> {
  const folder = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "zephyr-ide-")), "build");
  try {
    const result = await executeShellCommandInPythonEnv(command(folder), setupState.setupPath, setupState, false, 120000);
    const images = [folder, ...(await fs.readdir(folder).catch(() => [])).map(name => path.join(folder, name))];
    const readAll = async (file: string) => (await Promise.all(images.map(image => readText(path.join(image, file))))).filter(Boolean);
    return {
      output: `${result.stdout ?? result.failedStdout ?? ""}\n${result.stderr ?? ""}`,
      configs: await readAll("zephyr/.config"),
      modules: await readAll("zephyr_modules.txt"),
    };
  } finally {
    await fs.remove(path.dirname(folder)).catch(error => outputWarning("Modules", String(error)));
  }
}

interface MissingModule {
  name: string;
  /** The project in the user's west.yml whose name-allowlist leaves the module out. */
  importer?: string;
  /** The west manifest doesn't have the module, for whatever reason. */
  leftOut?: boolean;
}

/** The modules of the west manifest, and of Zephyr's, that are not in the workspace. */
async function listAbsentModules(setupState: SetupState, manifestFile: string | null): Promise<MissingModule[]> {
  const projects = await listWestProjects(setupState, false);
  if (!projects) { return []; }
  const listed = new Set(projects.map(project => project.name));
  const absent = new Map<string, MissingModule>();
  const add = async (manifestFile: string, importer?: string) => {
    for (const name of importableModules(await readText(manifestFile) || "{}")) {
      if (!listed.has(name) && !absent.has(name) && VALID_MODULE_NAME.test(name)) { absent.set(name, { name, importer, leftOut: true }); }
    }
  };
  for (const project of manifestProjects(manifestFile ? await readText(manifestFile) : "")) {
    if (project.modules && project.importFile) { await add(path.join(setupState.setupPath, project.path, project.importFile), project.name); }
  }
  await add(path.join(setupState.zephyrDir, "west.yml"));
  return [...projects.filter(project => !project.downloaded).map(({ name }) => ({ name })), ...absent.values()];
}

/** The user's west.yml with the modules added to its name-allowlists, or undefined where that isn't possible. */
export async function addToManifest(manifestFile: string | null, missing: MissingModule[]): Promise<{ text: string; changed: boolean } | undefined> {
  const text = manifestFile ? await readText(manifestFile) : "";
  const crlf = text.includes("\r\n");
  let edited: string | undefined = text.replace(/\r\n/g, "\n");
  const leftOut = missing.filter(module => module.leftOut);
  for (const { name, importer } of leftOut) {
    const modules: string[] | undefined = manifestProjects(edited).find(project => importer && project.name === importer)?.modules;
    edited = modules && setModules(edited, importer!, [...modules, name]);
    if (edited === undefined) { return undefined; }
  }
  return { text: crlf ? edited.replace(/\n/g, "\r\n") : edited, changed: leftOut.length > 0 };
}

/** Builds that are being looked at, so that one isn't looked at twice at the same time. */
const checking = new Set<string>();

/**
 * After a build failed: if it lacks west modules, offer to download them and build again.
 * @param title Tells the user which build this is about.
 * @param command The configure command for a build folder.
 */
export async function offerMissingModules(setupState: SetupState, title: string, command: (buildFolder: string) => string, rebuild: () => Promise<unknown>): Promise<void> {
  const settings = vscode.workspace.getConfiguration("zephyr-ide");
  const mode = settings.get<string>("missingModules", "ask");
  if (mode === "off" || !setupState.zephyrDir || checking.has(title)) { return; }
  try {
    const manifestFile = parseWestConfigManifestPath(setupState.setupPath);
    checking.add(title);
    let missing: MissingModule[];
    try {
      missing = await listAbsentModules(setupState, manifestFile);
      // Usually everything is there, and then there is no need to configure again.
      if (missing.length) {
        const needed = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Window, title: vscode.l10n.t("Looking for missing modules") },
          async () => findMissingModules(setupState.zephyrDir, await configure(setupState, command)));
        missing = missing.filter(({ name }) => needed.has(moduleKey(name)));
      }
    } finally {
      checking.delete(title);
    }
    if (!missing.length) { return; }

    const names = missing.map(({ name }) => name);
    const leftOut = vscode.l10n.t("{0} needs west modules that west.yml leaves out: {1}", title, names.join(", "));
    const tellLeftOut = async () => {
      const open = vscode.l10n.t("Open west.yml");
      if (manifestFile && await vscode.window.showWarningMessage(leftOut, open) === open) {
        await vscode.window.showTextDocument(vscode.Uri.file(manifestFile));
      }
    };
    const plan = await addToManifest(manifestFile, missing);
    outputWarning("Modules", `${title} needs west modules that are not in the workspace: ${names.join(", ")}`);
    if (!plan) { return await tellLeftOut(); }

    if (mode !== "download") {
      const download = plan.changed ? vscode.l10n.t("Add to west.yml and Build") : vscode.l10n.t("Download and Build");
      const never = vscode.l10n.t("Don't Ask Again");
      const answer = await vscode.window.showWarningMessage(
        plan.changed ? leftOut : vscode.l10n.t("{0} needs west modules that are not downloaded: {1}", title, names.join(", ")), download, never);
      if (answer === never) { await settings.update("missingModules", "off", vscode.ConfigurationTarget.Global); }
      if (answer !== download) { return; }
    }
    if (manifestFile && plan.changed) {
      const current = await addToManifest(manifestFile, missing);
      if (!current) { return await tellLeftOut(); }
      await fs.writeFile(manifestFile, current.text, "utf8");
    }
    await vscode.commands.executeCommand("zephyr-ide.west-update-modules", names);
    // West reports its own errors. Building again only makes sense with the modules.
    const downloaded = (await listWestProjects(setupState, false))?.filter(project => project.downloaded).map(project => project.name);
    if (names.every(name => downloaded?.includes(name))) { await rebuild(); }
  } catch (error) {
    outputWarning("Modules", `Could not add the modules ${title} needs: ${String(error)}`);
  }
}
