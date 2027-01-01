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

import * as fs from "fs";
import * as path from "upath";
import { parseCMakeCache, readBuildInfoSourceFiles } from "./build-artifact-reader";

export interface ModuleFiles {
  name: string;
  folder: string;
  files: string[];
}

/** The files that went into and came out of a build. All paths are absolute, with forward slashes. */
export interface BuildFiles {
  /** Folders are empty when they are not known. */
  buildDir: string;
  appDir: string;
  zephyrDir: string;
  boardDir: string;
  /** Compiled files, by where they are. */
  application: string[];
  zephyr: string[];
  modules: ModuleFiles[];
  generated: string[];
  other: string[];
  /** Kconfig fragments in the order they are applied, and what they add up to. */
  kconfig: string[];
  dotConfig?: string;
  /** The board's devicetree and the overlays in the order they are applied, and what they add up to. */
  devicetree: string[];
  mergedDevicetree?: string;
  /** What the outputs are called, without the extension. */
  firmwareName: string;
  outputs: string[];
}

/** Compares paths the way the file system does: CMake and VS Code write the drive letter differently. */
const comparable = (file: string) => process.platform === "win32" ? file.toLowerCase() : file;

export function isSameFile(a: string, b: string): boolean {
  return comparable(path.normalize(a)) === comparable(path.normalize(b));
}

export function isInFolder(file: string, folder: string): boolean {
  return folder !== "" && comparable(file).startsWith(`${comparable(folder)}/`);
}

type InputFiles = Omit<BuildFiles, "outputs">;

/** What was read for a build folder, until one of the files it comes from changes. */
const cache = new Map<string, { version: string; files: InputFiles | undefined }>();

/**
 * Reads the files of a build from its folder, or from the folder of an image
 * when sysbuild is used. Returns undefined before CMake ran for the first time.
 */
export function readBuildFiles(buildFolder: string): BuildFiles | undefined {
  const buildDir = path.normalize(buildFolder);
  const version = ["compile_commands.json", "build_info.yml", "CMakeCache.txt"].map(name => {
    const stat = fs.statSync(path.join(buildDir, name), { throwIfNoEntry: false });
    return stat ? `${stat.mtimeMs}:${stat.size}` : "";
  }).join();
  let entry = cache.get(buildDir);
  if (entry?.version !== version) {
    entry = { version, files: readInputFiles(buildDir) };
    cache.set(buildDir, entry);
  }
  return entry.files && { ...entry.files, outputs: findOutputs(buildDir, entry.files.firmwareName) };
}

function readInputFiles(buildDir: string): InputFiles | undefined {
  const compiled = readCompiledFiles(buildDir);
  if (!compiled) { return undefined; }
  const cmake = parseCMakeCache(buildDir);
  const folder = (name: string) => cmake[name] ? path.normalize(cmake[name]) : "";
  const appDir = folder("APPLICATION_SOURCE_DIR");
  const zephyrDir = folder("ZEPHYR_BASE");

  const files: InputFiles = {
    buildDir, appDir, zephyrDir,
    boardDir: folder("BOARD_DIR"),
    application: [], zephyr: [], modules: readModules(buildDir), generated: [], other: [],
    kconfig: [], devicetree: [],
    dotConfig: existing(path.join(buildDir, "zephyr", ".config")),
    mergedDevicetree: existing(path.join(buildDir, "zephyr", "zephyr.dts")),
    firmwareName: path.basename(cmake.BYPRODUCT_KERNEL_ELF_NAME ?? "zephyr.elf", ".elf"),
  };
  // The folders can be inside each other. A file belongs to the innermost one.
  const groups = [
    { folder: appDir, files: files.application },
    { folder: zephyrDir, files: files.zephyr },
    { folder: buildDir, files: files.generated },
    ...files.modules,
  ].sort((a, b) => b.folder.length - a.folder.length);
  for (const file of compiled) {
    (groups.find(group => isInFolder(file, group.folder))?.files ?? files.other).push(file);
  }
  files.modules = files.modules.filter(module => module.files.length > 0);

  const info = readBuildInfoSourceFiles(buildDir);
  files.devicetree = (info.dtsFiles.length > 0 ? info.dtsFiles : findDevicetreeFiles(buildDir)).map(file => path.normalize(file));
  files.kconfig = (info.kconfigFiles.length > 0 ? info.kconfigFiles : findKconfigFiles(cmake, appDir, files.devicetree)).map(file => path.normalize(file));
  return files;
}

function readCompiledFiles(buildDir: string): Set<string> | undefined {
  try {
    const commands: { file: string; directory: string }[] = JSON.parse(fs.readFileSync(path.join(buildDir, "compile_commands.json"), "utf8"));
    return new Set(commands.map(({ file, directory }) => path.resolve(directory, file)));
  } catch {
    // Not there yet, or CMake is writing it right now.
    return undefined;
  }
}

/** Zephyr writes a line `"name":"folder":"cmake folder"` for each module. */
function readModules(buildDir: string): ModuleFiles[] {
  const list = existing(path.join(buildDir, "zephyr_modules.txt"));
  if (!list) { return []; }
  return Array.from(fs.readFileSync(list, "utf8").matchAll(/^"([^"]+)":"([^"]+)"/gm),
    ([, name, folder]) => ({ name, folder: path.normalize(folder), files: [] }));
}

/** For Zephyr before 4.0, which has no build_info.yml: the preprocessor notes the files it goes through. */
function findDevicetreeFiles(buildDir: string): string[] {
  const preprocessed = existing(path.join(buildDir, "zephyr", "zephyr.dts.pre"));
  if (!preprocessed) { return []; }
  const files = Array.from(fs.readFileSync(preprocessed, "utf8").matchAll(/^# \d+ "([^"]+\.(?:dts|overlay))"/gm), match => match[1]);
  return [...new Set(files)];
}

/** For Zephyr before 4.0, which has no build_info.yml. */
function findKconfigFiles(cmake: Record<string, string>, appDir: string, devicetree: string[]): string[] {
  const boardConfig = devicetree[0]?.replace(/\.dts$/, "_defconfig");
  const fragments = ["CONF_FILE", "EXTRA_CONF_FILE"].flatMap(name => (cmake[name] ?? "").split(";")).filter(Boolean);
  return [
    ...(boardConfig && fs.existsSync(boardConfig) ? [boardConfig] : []),
    ...fragments.map(file => path.resolve(appDir, file)),
  ];
}

/** The firmware in all its formats, such as zephyr.elf and zephyr.signed.bin, but not the steps to it, such as zephyr_pre0.elf. */
function findOutputs(buildDir: string, firmwareName: string): string[] {
  const folder = path.join(buildDir, "zephyr");
  const order = [".elf", ".hex", ".bin", ".uf2", ".map"];
  if (!fs.existsSync(folder)) { return []; }
  return fs.readdirSync(folder)
    .filter(name => name.startsWith(`${firmwareName}.`) && order.includes(path.extname(name)))
    .sort((a, b) => order.indexOf(path.extname(a)) - order.indexOf(path.extname(b)) || a.localeCompare(b))
    .map(name => path.join(folder, name));
}

function existing(file: string): string | undefined {
  return fs.existsSync(file) ? file : undefined;
}
