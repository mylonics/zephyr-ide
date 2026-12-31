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
import * as yaml from "js-yaml";
import * as vscode from "vscode";
import { zephyrHals } from "../defines";
import { WestProject } from "./modules";

/** Names a project's own west.yml offers to a `name-allowlist`. */
export function importableModules(manifest: string): string[] {
  const projects: unknown = (yaml.load(manifest) as any)?.manifest?.projects;
  const names = (Array.isArray(projects) ? projects : []).flatMap(project =>
    // sdk-nrf imports Zephyr with an allowlist of its own; those modules can be picked too.
    [project?.name, ...[project?.import?.["name-allowlist"] ?? []].flat()]);
  return [...new Set(names.filter(Boolean).map(String))].sort();
}

/**
 * Let the user choose the modules `west update` fetches for a project.
 * @param manifestFile The project's own west.yml. It is missing until the project has been downloaded.
 */
export async function pickWestModules(project: string, manifestFile: string, selected: string[]): Promise<string[] | undefined> {
  const halVendors = new Map(zephyrHals.map(hal => [hal.description ?? "", hal.label]));
  const downloaded = await fs.pathExists(manifestFile);
  const available = downloaded ? importableModules(await fs.readFile(manifestFile, "utf8")) : [...halVendors.keys()];
  const names = [...new Set([...available, ...selected])].sort();
  const isHal = (name: string) => name.startsWith("hal_");
  const item = (name: string) => ({ label: name, description: halVendors.get(name), picked: selected.includes(name) });
  const picks = await vscode.window.showQuickPick<vscode.QuickPickItem>([
    { label: vscode.l10n.t("HALs"), kind: vscode.QuickPickItemKind.Separator },
    ...names.filter(isHal).map(item),
    { label: vscode.l10n.t("Other modules"), kind: vscode.QuickPickItemKind.Separator },
    ...names.filter(name => !isHal(name)).map(item),
  ], {
    canPickMany: true,
    matchOnDescription: true,
    title: vscode.l10n.t("Modules imported from {0}", project),
    placeHolder: downloaded
      ? vscode.l10n.t("Check the modules west update should fetch")
      : vscode.l10n.t("{0} is not downloaded yet, so only HALs are listed", project),
  });
  if (picks && !picks.length) {
    void vscode.window.showWarningMessage(vscode.l10n.t("Keep at least one module. With an empty list, west imports every module of {0}.", project));
    return undefined;
  }
  return picks?.map(pick => pick.label);
}

/** Let the user choose which projects of the west manifest to update. */
export async function pickWestProjects(projects: WestProject[]): Promise<string[] | undefined> {
  const items = (downloaded: boolean) => projects.filter(project => project.downloaded === downloaded)
    .sort((a, b) => a.name.localeCompare(b.name, "en"))
    .map(project => ({ label: project.name, description: `${shortRevision(project.revision)} · ${project.path}` }));
  const picks = await vscode.window.showQuickPick<vscode.QuickPickItem>([
    { label: vscode.l10n.t("Not downloaded"), kind: vscode.QuickPickItemKind.Separator },
    ...items(false),
    { label: vscode.l10n.t("Downloaded"), kind: vscode.QuickPickItemKind.Separator },
    ...items(true),
  ], {
    canPickMany: true,
    matchOnDescription: true,
    title: vscode.l10n.t("Update Modules"),
    placeHolder: vscode.l10n.t("Check the modules to download or update to the revision in the manifest"),
  });
  return picks?.map(pick => pick.label);
}

/** Commit hashes are too long to show in full. Tags and branches are kept. */
function shortRevision(revision: string): string {
  return /^[0-9a-f]{40,}$/i.test(revision) ? revision.slice(0, 10) : revision;
}
