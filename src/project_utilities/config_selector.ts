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

import { QuickPickItem } from 'vscode';
import * as vscode from "vscode";
import { showQuickPick, showQuickPickMany } from "../utilities/multistepQuickPick";
import * as path from 'upath';

import { WorkspaceConfig } from "../setup_utilities/types";

/** A single config file entry with an optional "extra" flag. */
export interface ConfigFileEntry {
  path: string;
  /** When true the file is passed as EXTRA_CONF_FILE / EXTRA_DTC_OVERLAY_FILE.
   *  When false or omitted it is an override (CONF_FILE / DTC_OVERLAY_FILE). */
  extra?: boolean;
}

// Config for the extension
export interface ConfigFiles {
  config: ConfigFileEntry[];
  overlay: ConfigFileEntry[];
}

/** Create a default (empty) ConfigFiles object. */
export function emptyConfigFiles(): ConfigFiles {
  return { config: [], overlay: [] };
}

/** Merge all fields from `source` into `target` by concatenating arrays. */
export function mergeConfigFiles(target: ConfigFiles, source: ConfigFiles): void {
  for (const key of ["config", "overlay"] as (keyof ConfigFiles)[]) {
    target[key] = target[key].concat(source[key]);
  }
}

/** Helper: get the paths that are primary (override) entries. */
export function primaryPaths(entries: ConfigFileEntry[]): string[] {
  return entries.filter(e => !e.extra).map(e => e.path);
}

/** Helper: get the paths that are extra entries. */
export function extraPaths(entries: ConfigFileEntry[]): string[] {
  return entries.filter(e => e.extra).map(e => e.path);
}

/** The two ways a build can use a Kconfig or overlay file, named as in the Project Details panel. */
function fileKinds(): (QuickPickItem & { isExtra: boolean })[] {
  return [
    { label: vscode.l10n.t("Override"), description: vscode.l10n.t("Replaces the default files"), isExtra: false },
    { label: vscode.l10n.t("Extra"), description: vscode.l10n.t("Adds to the default files"), isExtra: true },
  ];
}

export async function configSelector(wsConfig: WorkspaceConfig, isKConfigSelector: boolean): Promise<ConfigFiles | undefined> {
  let fileExt: Record<string, string[]> = {
    'dtc': ['overlay']
  };

  if (isKConfigSelector) {
    fileExt = {
      'KConfig': ['conf', '*']
    };
  }

  const fileType = isKConfigSelector ? "Kconfig" : vscode.l10n.t("Devicetree overlay");
  const title = vscode.l10n.t("Add {0} Files", fileType);
  const confFiles = await vscode.window.showOpenDialog({
    title,
    openLabel: vscode.l10n.t("Select Files"),
    canSelectFiles: true,
    canSelectFolders: false,
    canSelectMany: true,
    filters: fileExt
  });

  if (!confFiles || confFiles.length === 0) {
    return undefined;
  }

  const pick = await showQuickPick({
    title,
    placeholder: vscode.l10n.t("Select how to apply the files"),
    items: fileKinds(),
  });

  if (!pick) {
    return undefined;
  }

  const key: keyof ConfigFiles = isKConfigSelector ? "config" : "overlay";
  const state: ConfigFiles = emptyConfigFiles();
  state[key] = confFiles.map(x => ({ path: path.relative(wsConfig.rootPath, x.fsPath), extra: pick.isExtra }));
  return state;
}


/** Lets the user pick files to remove from `confFiles`. Returns whether any were removed. */
export async function configRemover(confFiles: ConfigFiles, isKConfigSelector: boolean, isProjectSelector: boolean): Promise<boolean> {
  const fileType = isKConfigSelector ? "Kconfig" : vscode.l10n.t("Devicetree overlay");
  const key: keyof ConfigFiles = isKConfigSelector ? "config" : "overlay";
  const files = confFiles[key];
  if (files.length === 0) {
    void vscode.window.showInformationMessage(vscode.l10n.t("There are no {0} files to remove.", fileType));
    return false;
  }

  const picked = await showQuickPickMany({
    title: isProjectSelector ? vscode.l10n.t("Remove {0} Files from Project", fileType)
      : vscode.l10n.t("Remove {0} Files from Build", fileType),
    placeholder: vscode.l10n.t("Select the files to remove"),
    items: fileKinds().flatMap(({ label, isExtra }): (QuickPickItem & { file?: ConfigFileEntry })[] => {
      const group = files.filter(file => !!file.extra === isExtra);
      return group.length === 0 ? [] : [
        { label, kind: vscode.QuickPickItemKind.Separator },
        ...group.map(file => ({ label: file.path, file })),
      ];
    }),
  });
  if (!picked?.length) {
    return false;
  }
  confFiles[key] = files.filter(file => !picked.some(item => item.file === file));
  return true;
}
