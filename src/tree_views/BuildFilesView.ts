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

import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "upath";
import { BuildFiles, isInFolder, isSameFile, readBuildFiles } from "../build_data/build-files";
import { getBuildFolder, getProjectFolder, getResolvedTestConfig, ResolvedProject, ResolvedProjectBuild, resolveActiveProject, resolveActiveProjectBuild, resolveBoardPath } from "../project_utilities/project";
import { findMainSourceFile } from "../project_utilities/project_info";
import { ConfigFileEntry, ConfigFiles } from "../project_utilities/config_selector";
import { joinBuildArgs } from "../project_utilities/build_args";
import { WorkspaceConfig } from "../setup_utilities/types";
import { getSysbuildDomains, resolveEffectiveBuildDir } from "../zephyr_utilities/runners-yaml";
import { showQuickPick } from "../utilities/multistepQuickPick";
import { activeProjectName } from "./ActiveProjectView";
import { boardDevicetreeFile, ConfigItem, DetailsRow, openFile, testItem } from "./ProjectConfigView";
import { SidebarItem, SidebarView } from "./SidebarView";

/** With more files than this, the application gets folders like the other groups. */
const MAX_FILES_WITHOUT_FOLDERS = 10;

/** A Kconfig or overlay file that the user added to the project, or to one build of it. */
interface AddedFile {
  entry: ConfigFileEntry;
  file: string;
  build?: string;
}

/** One firmware image, which is the whole build unless sysbuild is used. */
interface Image {
  /** Starts the IDs of the rows, which have to be different for each image. Empty for the application. */
  id: string;
  row: DetailsRow;
  files: BuildFiles;
  /** Whether the files come from a build. Before the first one, they are what can be told without it. */
  built: boolean;
}

/** Every file that went into the active build, and what came out of it. */
export class BuildFilesView extends SidebarView<DetailsRow> {
  constructor(context: vscode.ExtensionContext, wsConfig: WorkspaceConfig) {
    super("zephyrIdeBuildFiles", context, wsConfig);
  }

  protected getDescription(): string | undefined {
    return activeProjectName(this.wsConfig);
  }

  protected createItems(): ConfigItem[] {
    const project = resolveActiveProject(this.wsConfig);
    if (!project) { return []; }
    const build = resolveActiveProjectBuild(this.wsConfig);
    const test = getResolvedTestConfig(this.wsConfig, project);
    const buildFolder = build && path.normalize(getBuildFolder(this.wsConfig, build.project, build.build));
    const imageFolder = buildFolder && path.normalize(resolveEffectiveBuildDir(buildFolder));
    const builtFiles = imageFolder ? readBuildFiles(imageFolder) : undefined;
    const row: DetailsRow = { project: project.projectName, build: build?.buildName };
    const image: Image = { id: "", row, files: builtFiles ?? this.expectedFiles(project, build), built: !!builtFiles };
    return [
      this.applicationItem(image),
      this.configItem(image, "config", this.addedFiles("config", project, build)),
      this.configItem(image, "overlay", this.addedFiles("overlay", project, build)),
      ...this.otherItems(image),
      ...(buildFolder && buildFolder !== imageFolder ? this.otherImageItems(row, buildFolder, imageFolder) : []),
      ...(build ? [this.argumentsItem(row, build)] : []),
      ...(build && !image.built ? [new SidebarItem(vscode.l10n.t("Build to list every file"), "play", row, { command: "zephyr-ide.build" })] : []),
      ...(test ? [testItem(project.projectName, test, true)] : []),
    ];
  }

  /** Lets the user search the files of the active build by name or folder. */
  async openBuildFile(): Promise<void> {
    if (!resolveActiveProject(this.wsConfig, { caller: "Build Files" })) { return; }
    const items = this.createItems().flatMap((group): (vscode.QuickPickItem & { file?: string })[] => {
      const files = filesBelow(group);
      return files.length === 0 ? [] : [
        { label: String(group.label), kind: vscode.QuickPickItemKind.Separator },
        ...files.map(file => ({ label: path.basename(file), description: this.folderName(path.dirname(file)), file })),
      ];
    });
    const pick = await showQuickPick({
      title: vscode.l10n.t("Open Build File"),
      placeholder: vscode.l10n.t("Search by file name or folder"),
      matchOnDescription: true,
      items,
    });
    if (pick?.file) { await openFile(pick.file); }

    function filesBelow(item: ConfigItem): string[] {
      return item.resourceUri ? [path.toUnix(item.resourceUri.fsPath)] : item.children.flatMap(filesBelow);
    }
  }

  /** What can be told before the first build. */
  private expectedFiles({ project }: ResolvedProject, build: ResolvedProjectBuild | undefined): BuildFiles {
    const appDir = path.normalize(getProjectFolder(this.wsConfig, project));
    const main = findMainSourceFile(appDir);
    const appConfig = path.join(appDir, "prj.conf");
    const isReplaced = [...project.confFiles.config, ...build?.build.confFiles.config ?? []].some(entry => !entry.extra);
    const boardDir = build && resolveBoardPath(this.wsConfig, build.build, this.wsConfig.activeSetupState);
    const board = build && boardDir ? path.normalize(boardDevicetreeFile(boardDir, build.build.board)) : undefined;
    return {
      buildDir: "", appDir, zephyrDir: "", boardDir: boardDir ? path.normalize(boardDir) : "",
      application: main ? [main] : [], zephyr: [], modules: [], generated: [], other: [],
      kconfig: !isReplaced && fs.existsSync(appConfig) ? [appConfig] : [],
      devicetree: board && fs.existsSync(board) ? [board] : [],
      firmwareName: "", outputs: [],
    };
  }

  private addedFiles(kind: keyof ConfigFiles, { project }: ResolvedProject, build: ResolvedProjectBuild | undefined): AddedFile[] {
    const files = (entries: ConfigFileEntry[] = [], buildName?: string) =>
      entries.map(entry => ({ entry, file: path.resolve(this.wsConfig.rootPath, entry.path), build: buildName }));
    return [...files(project.confFiles[kind]), ...files(build?.build.confFiles[kind], build?.buildName)];
  }

  private applicationItem({ id, row, files: { appDir, application }, built }: Image): ConfigItem {
    const isMain = (file: string) => /\/main\.(c|cpp)$/.test(file);
    const files = [...application].sort((a, b) => Number(isMain(b)) - Number(isMain(a)) || a.localeCompare(b));
    const cmakeLists = path.join(appDir, "CMakeLists.txt");
    return new SidebarItem(vscode.l10n.t("Application"), "folder", row, {
      id: `${id}application`,
      description: built ? String(files.length) : undefined,
      startsClosed: id !== "",
      children: [
        ...(files.length > MAX_FILES_WITHOUT_FOLDERS ? folderItems(id, row, files, appDir)
          : files.map(file => fileItem(row, file, path.relative(appDir, path.dirname(file))))),
        ...(fs.existsSync(cmakeLists) ? [fileItem(row, cmakeLists)] : []),
      ],
    });
  }

  /** The Kconfig or devicetree files. With `added`, the user can add and remove files. */
  private configItem({ id, row, files, built }: Image, kind: keyof ConfigFiles, added?: AddedFile[]): ConfigItem {
    const isKconfig = kind === "config";
    const used = isKconfig ? files.kconfig : files.devicetree;
    const merged = isKconfig ? files.dotConfig : files.mergedDevicetree;
    const notUsed = (added ?? []).filter(({ file }) => !used.some(other => isSameFile(file, other)));
    // The files of the user say more than the ones that each build of the board has.
    const own = [...used.filter(file => !isInFolder(file, files.boardDir) && !isInFolder(file, files.buildDir)), ...notUsed.map(({ file }) => file)];
    return new SidebarItem(isKconfig ? "Kconfig" : vscode.l10n.t("Devicetree"), isKconfig ? "settings" : "circuit-board", { ...row, files: kind }, {
      id: `${id}${kind}`,
      description: (own.length > 0 ? own : used.slice(0, 1)).map(file => path.basename(file)).join(", "),
      context: added ? "configFileGroup" : undefined,
      startsClosed: true,
      children: [
        ...used.flatMap(file => {
          const matches = (added ?? []).filter(entry => isSameFile(entry.file, file));
          return matches.length > 0 ? matches.map(match => addedFileItem(row, kind, match, true)) : [this.configFileItem(row, files, file, !!added)];
        }),
        ...notUsed.map(entry => addedFileItem(row, kind, entry, !built)),
        ...(merged ? [fileItem(row, merged, vscode.l10n.t("Merged result"))] : []),
      ],
    });
  }

  /** A Kconfig or devicetree file that Zephyr found by itself. */
  private configFileItem(row: DetailsRow, { appDir, boardDir, buildDir }: BuildFiles, file: string, isOfActiveBoard: boolean): ConfigItem {
    if (isInFolder(file, boardDir)) {
      // package.json adds a button that opens the folder of the board.
      return fileItem(row, file, vscode.l10n.t("Board"), isOfActiveBoard && path.extname(file) === ".dts" ? "boardFile" : undefined);
    }
    if (path.basename(file) === "extra_kconfig_options.conf") {
      return fileItem(row, file, vscode.l10n.t("From build arguments"));
    }
    return fileItem(row, file, isInFolder(file, buildDir) ? vscode.l10n.t("Generated") : this.folderName(path.dirname(file), appDir));
  }

  /** The groups after the application and its configuration. */
  private otherItems({ id, row, files: { zephyr, zephyrDir, modules, generated, buildDir, other, outputs } }: Image): ConfigItem[] {
    const group = (name: string, label: string, icon: string, description: string, children: ConfigItem[]) =>
      children.length === 0 ? [] : [new SidebarItem(label, icon, row, { id: `${id}${name}`, description, startsClosed: true, children })];
    return [
      ...group("zephyr", "Zephyr", "library", String(zephyr.length), folderItems(id, row, zephyr, zephyrDir)),
      ...group("modules", vscode.l10n.t("Modules"), "extensions", String(count(modules.map(module => module.files))),
        modules.map(({ name, folder, files }) => new SidebarItem(name, "folder", row, {
          id: `${id}module:${name}`, description: String(files.length), startsClosed: true, children: folderItems(id, row, files, folder),
        }))),
      ...group("generated", vscode.l10n.t("Generated"), "gear", String(generated.length), folderItems(id, row, generated, buildDir)),
      ...group("other", vscode.l10n.t("Other Files"), "files", String(other.length),
        other.map(file => fileItem(row, file, this.folderName(path.dirname(file))))),
      ...group("outputs", vscode.l10n.t("Outputs"), "file-binary", [...new Set(outputs.map(file => path.extname(file)))].join(" "),
        outputs.map(file => fileItem(row, file, formatSize(file)))),
    ];
  }

  /** What sysbuild built next to the application, such as MCUboot. */
  private otherImageItems(row: DetailsRow, buildFolder: string, mainFolder: string | undefined): ConfigItem[] {
    return (getSysbuildDomains(buildFolder) ?? []).flatMap(({ name, buildDir }) => {
      const files = path.normalize(buildDir) === mainFolder ? undefined : readBuildFiles(buildDir);
      if (!files) { return []; }
      const image: Image = { id: `${name}:`, row, files, built: true };
      const sources = count([files.application, files.zephyr, files.generated, files.other, ...files.modules.map(module => module.files)]);
      return [new SidebarItem(name, "package", row, {
        id: `image:${name}`,
        description: vscode.l10n.t("Image, {0} files", sources),
        startsClosed: true,
        children: [
          this.applicationItem(image),
          this.configItem(image, "config"),
          this.configItem(image, "overlay"),
          ...this.otherItems(image),
        ],
      })];
    });
  }

  private argumentsItem(row: DetailsRow, { build }: ResolvedProjectBuild): ConfigItem {
    const args = [joinBuildArgs(build.westBuildArgs), joinBuildArgs(build.westBuildCMakeArgs)].filter(Boolean).join(" -- ");
    return new SidebarItem(vscode.l10n.t("Build Arguments"), "terminal", row, {
      description: args || vscode.l10n.t("None"), tooltip: args || undefined, command: "zephyr-ide.modify-build-arguments",
    });
  }

  /** The path of a folder from `base` or the open folder on, or the whole path when it is in neither. */
  private folderName(folder: string, base?: string): string {
    const root = [base, path.normalize(this.wsConfig.rootPath)].find(root => root && (isSameFile(folder, root) || isInFolder(folder, root)));
    return root ? path.relative(root, folder) : folder;
  }
}

function fileItem(row: DetailsRow, file: string, description?: string, context?: string): ConfigItem {
  return new SidebarItem(path.basename(file), "file", { ...row, file }, {
    file, description, context, tooltip: file, rowCommand: "zephyr-ide.config-view.open-file",
  });
}

function addedFileItem({ project }: DetailsRow, kind: keyof ConfigFiles, { entry, file, build }: AddedFile, used: boolean): ConfigItem {
  const scope = build ? vscode.l10n.t("This Build") : vscode.l10n.t("Whole Project");
  const label = kind === "config"
    ? entry.extra ? vscode.l10n.t("Extra Config") : vscode.l10n.t("Config")
    : entry.extra ? vscode.l10n.t("Extra Overlay") : vscode.l10n.t("Overlay");
  return new SidebarItem(path.basename(file), "file", { project, build, files: kind, file: entry.path }, {
    file,
    description: used ? scope : vscode.l10n.t("{0}, from the next build on", scope),
    tooltip: `${label}\n${file}`,
    context: "configFile",
    rowCommand: "zephyr-ide.config-view.open-file",
  });
}

/** The folders and files in `root`, with the number of files on each folder. Folders that only hold one other folder are joined with it. */
function folderItems(id: string, row: DetailsRow, files: string[], root: string): ConfigItem[] {
  const folders = new Map<string, string[]>();
  const direct: string[] = [];
  for (const file of files) {
    const [name, ...rest] = path.relative(root, file).split("/");
    if (rest.length === 0) {
      direct.push(file);
    } else {
      folders.set(name, [...folders.get(name) ?? [], file]);
    }
  }
  return [
    ...[...folders].sort(([a], [b]) => a.localeCompare(b)).map(([name, inside]) => {
      let folder = path.join(root, name);
      let children = folderItems(id, row, inside, folder);
      if (children.length === 1 && children[0].children.length > 0) {
        folder = path.join(folder, String(children[0].label));
        children = children[0].children;
      }
      return new SidebarItem(path.relative(root, folder), "folder", row, {
        id: `${id}${folder}`, description: String(inside.length), tooltip: folder, startsClosed: true, children,
      });
    }),
    ...direct.sort((a, b) => a.localeCompare(b)).map(file => fileItem(row, file)),
  ];
}

const count = (groups: string[][]) => groups.reduce((sum, files) => sum + files.length, 0);

function formatSize(file: string): string {
  const kilobytes = (fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) / 1024;
  return kilobytes < 1024 ? `${Math.ceil(kilobytes)} KB` : `${(kilobytes / 1024).toFixed(1)} MB`;
}
