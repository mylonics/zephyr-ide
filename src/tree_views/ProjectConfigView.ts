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
import * as path from "upath";
import * as fs from "fs-extra";
import { getBindOverride, getEffectiveActiveProfileName, getEffectiveBuildDebugBind, getProjectFolder, getResolvedProfile, getResolvedTestConfig, ResolvedProject, ResolvedProjectBuild, resolveActiveProject, resolveActiveProjectBuild, resolveBoardPath } from "../project_utilities/project";
import { findMainSourceFile } from "../project_utilities/project_info";
import { BuildConfig, formatBoard } from "../project_utilities/build_selector";
import { ConfigFiles } from "../project_utilities/config_selector";
import { joinBuildArgs } from "../project_utilities/build_args";
import { isSeparateBuildDebugEnabled } from "../project_utilities/debug-bind-resolution";
import { formatBindLabel } from "../project_utilities/runner_profiles";
import { TwisterConfig } from "../project_utilities/twister_selector";
import { WorkspaceConfig } from "../setup_utilities/types";
import { getSetupState } from "../setup_utilities/workspace-config";
import { notifyError } from "../utilities/output";
import { SidebarItem, SidebarView } from "./SidebarView";

/** What a row of the active project shows. */
export interface DetailsRow {
  project: string;
  /** Not set for what belongs to the project itself. */
  build?: string;
  /** Absolute, or relative to the open folder. */
  file?: string;
  /** Whether the row is about Kconfig or devicetree overlay files. */
  files?: keyof ConfigFiles;
}

export type ConfigItem = SidebarItem<DetailsRow>;

/** The files, arguments and runners of the active project, build and test. */
export class ProjectConfigView extends SidebarView<DetailsRow> {
  constructor(context: vscode.ExtensionContext, wsConfig: WorkspaceConfig) {
    super("zephyrIdeProjectStatus", context, wsConfig);
  }

  protected createItems(): ConfigItem[] {
    const project = resolveActiveProject(this.wsConfig);
    if (!project) { return []; }
    const build = resolveActiveProjectBuild(this.wsConfig);
    const test = getResolvedTestConfig(this.wsConfig, project);
    return [
      this.projectItem(project),
      ...(build ? [this.buildItem(build), this.runnerItem(build)] : []),
      ...(test ? [testItem(project.projectName, test)] : []),
    ];
  }

  private projectItem({ projectName, project }: ResolvedProject): ConfigItem {
    const row: DetailsRow = { project: projectName };
    const folder = getProjectFolder(this.wsConfig, project);
    const main = findMainSourceFile(folder) ?? path.join(folder, "src", "main.c");
    const file = (icon: string, filePath: string, description?: string) =>
      new SidebarItem(path.basename(filePath), icon, { ...row, file: filePath }, { description, rowCommand: "zephyr-ide.config-view.open-file" });
    return new SidebarItem(projectName, "folder", row, {
      id: "project",
      children: [
        file("file-code", main, project.relPath),
        file("file", path.join(folder, "CMakeLists.txt")),
        ...this.fileGroups(row, project.confFiles),
      ],
    });
  }

  private buildItem({ projectName, buildName, build }: ResolvedProjectBuild): ConfigItem {
    const row: DetailsRow = { project: projectName, build: buildName };
    const args = (label: string, value: string) =>
      new SidebarItem(label, "terminal", row, { description: value, command: "zephyr-ide.modify-build-arguments" });
    return new SidebarItem(buildName, "project", row, {
      id: "build",
      children: [
        new SidebarItem(vscode.l10n.t("Board"), "circuit-board", row,
          { description: formatBoard(build), rowCommand: "zephyr-ide.config-view.open-board-dtc" }),
        new SidebarItem(vscode.l10n.t("Board Directory"), "file-submodule", row,
          { description: build.relBoardSubDir, rowCommand: "zephyr-ide.config-view.open-board-dir" }),
        ...this.fileGroups(row, build.confFiles),
        args(vscode.l10n.t("West Arguments"), joinBuildArgs(build.westBuildArgs)),
        args(vscode.l10n.t("CMake Arguments"), joinBuildArgs(build.westBuildCMakeArgs)),
      ],
    });
  }

  /** The Kconfig and devicetree overlay files of a project or build. */
  private fileGroups(row: DetailsRow, confFiles: ConfigFiles | undefined): ConfigItem[] {
    const group = (files: keyof ConfigFiles, label: string, icon: string, override: string, extra: string) =>
      new SidebarItem(label, icon, { ...row, files }, {
        id: `${row.build ? "build" : "project"}.${files}`,
        context: "configFileGroup",
        children: (confFiles?.[files] ?? []).map(entry =>
          new SidebarItem(entry.extra ? extra : override, "file", { ...row, files, file: entry.path },
            { description: entry.path, context: "configFile", rowCommand: "zephyr-ide.config-view.open-file" })),
      });
    return [
      group("config", "Kconfig", "settings", vscode.l10n.t("Config"), vscode.l10n.t("Extra Config")),
      group("overlay", vscode.l10n.t("Devicetree Overlay"), "circuit-board", vscode.l10n.t("Overlay"), vscode.l10n.t("Extra Overlay")),
    ];
  }

  private runnerItem(resolved: ResolvedProjectBuild): ConfigItem {
    const { build } = resolved;
    const row: DetailsRow = { project: resolved.projectName, build: resolved.buildName };
    const profile = getResolvedProfile(this.wsConfig, resolved);
    if (!profile) {
      return new SidebarItem(vscode.l10n.t("Set Runner Profile"), "chip", row, {
        tooltip: vscode.l10n.t("No runner profile set — west/runners.yaml defaults apply. Click to select one."),
        command: "zephyr-ide.set-active-profile",
      });
    }

    const slot = (label: string, icon: string, description: string, tooltip?: string) =>
      new SidebarItem(label, icon, row, { description, tooltip });
    const separate = isSeparateBuildDebugEnabled();
    const buildDebug = getEffectiveBuildDebugBind(profile, build);
    const local = getEffectiveActiveProfileName(this.wsConfig, resolved).scope === "local";
    return new SidebarItem(local ? vscode.l10n.t("{0} (local)", profile.name) : profile.name, "chip", row, {
      id: "runner",
      tooltip: local ? vscode.l10n.t("Local override — not committed to zephyr-ide.json.\nWorkspace default: {0}", build.activeProfile ?? vscode.l10n.t("None")) : undefined,
      children: [
        slot(vscode.l10n.t("Flash"), "zap", formatBindLabel(profile.flash, getBindOverride(build, "flash"))),
        ...(separate ? [slot(vscode.l10n.t("Build and Debug"), "debug-all", formatBindLabel(buildDebug.bind, buildDebug.override),
          vscode.l10n.t("Used for Build and Debug (separateBuildDebugProfile is on)"))] : []),
        slot(vscode.l10n.t("Debug"), "debug-alt", formatBindLabel(profile.debug, getBindOverride(build, "debug")),
          separate ? vscode.l10n.t("Used for Debug only (separateBuildDebugProfile is on)") : vscode.l10n.t("Used for Debug and for Build and Debug")),
        slot(vscode.l10n.t("Attach"), "debug-console", formatBindLabel(profile.attach, getBindOverride(build, "attach"))),
      ],
    });
  }

  async openFile({ data }: ConfigItem): Promise<void> {
    if (data.file) { await openFile(path.resolve(this.wsConfig.rootPath, data.file)); }
  }

  async openBoardDevicetree({ data }: ConfigItem): Promise<void> {
    const board = await this.getBoard(data);
    if (!board) { return; }
    await openFile(boardDevicetreeFile(board.folder, board.name));
  }

  async openBoardDirectory({ data }: ConfigItem): Promise<void> {
    const board = await this.getBoard(data);
    if (!board) { return; }
    await showInFileManager(board.folder);
  }

  private async getBoard({ project, build: buildName }: DetailsRow): Promise<{ name: string; folder: string } | undefined> {
    const build: BuildConfig | undefined = buildName ? this.wsConfig.projects[project]?.buildConfigs[buildName] : undefined;
    if (!build) { return undefined; }
    const folder = resolveBoardPath(this.wsConfig, build, this.wsConfig.activeSetupState)
      ?? resolveBoardPath(this.wsConfig, build, await getSetupState(this.context, this.wsConfig));
    if (!folder || !fs.existsSync(folder)) {
      notifyError("Project Details", vscode.l10n.t("{0} not found: {1}", vscode.l10n.t("Board Directory"), folder ?? build.board));
      return undefined;
    }
    return { name: build.board, folder };
  }
}

/** Opens a file in the editor, or shows where it is when it is not a text. */
export async function openFile(file: string): Promise<void> {
  if (!fs.existsSync(file)) {
    notifyError("Project Details", vscode.l10n.t("{0} not found: {1}", path.basename(file), file));
  } else if ([".elf", ".bin", ".uf2"].includes(path.extname(file))) {
    await showInFileManager(file);
  } else {
    await vscode.commands.executeCommand("vscode.open", vscode.Uri.file(file));
  }
}

async function showInFileManager(file: string): Promise<void> {
  // The files of a remote window can't be shown on this computer.
  await vscode.commands.executeCommand(vscode.env.remoteName ? "revealInExplorer" : "revealFileInOS", vscode.Uri.file(file));
}

/** The devicetree of a board, such as "apex/stm32f411xe": apex_stm32f411xe.dts, apex/stm32f411xe.dts, stm32f411xe.dts or apex.dts. */
export function boardDevicetreeFile(folder: string, board: string): string {
  const files = [board.replace(/\//g, "_"), board, path.basename(board), board.split("/")[0]]
    .map(file => path.join(folder, `${file}.dts`));
  return files.find(file => fs.existsSync(file)) ?? files[0];
}

/** The settings of a Twister test. */
export function testItem(project: string, test: TwisterConfig, startsClosed = false): ConfigItem {
  const row: DetailsRow = { project };
  const item = (label: string, icon: string, description?: string, command?: string) =>
    new SidebarItem(label, icon, row, { description, command });
  const reconfigure = "zephyr-ide.reconfigure-active-test";
  return new SidebarItem(test.name, "beaker", row, {
    id: "test",
    startsClosed,
    children: [
      item(vscode.l10n.t("Platform"), "server-environment", test.platform),
      item(vscode.l10n.t("Tests"), "beaker", test.tests.join(", ")),
      item(vscode.l10n.t("Arguments"), "terminal", test.args, reconfigure),
      ...(test.boardConfig ? [
        item(vscode.l10n.t("Board"), "circuit-board", formatBoard(test.boardConfig)),
        item(vscode.l10n.t("Serial Port"), "plug", test.serialPort, reconfigure),
        item(vscode.l10n.t("Baud Rate"), "pulse", test.serialBaud, reconfigure),
      ] : []),
    ],
  });
}
