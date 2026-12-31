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

import { execFile } from "child_process";
import * as path from "upath";
import { promisify } from "util";
import * as vscode from "vscode";
import { validateGitUrl } from "../utilities/utils";
import { GitHubRepository, isLabeledModule, isZephyrModule, listZephyrRepositories, searchRepositories } from "./github-repositories";
import { UNATTENDED_GIT_ENV } from "./modules";
import type { ManifestProject, ProjectChange } from "../panels/workspace_panel/west-manifest";

/** A project to add to a west.yml. */
export interface NewWestProject {
  name: string;
  url: string;
  revision: string;
  /** Checkout folder, relative to the west workspace. */
  path: string;
}

export interface RepositoryAddress {
  name: string;
  url: string;
  /** Taken from a link to a commit, branch or tag. */
  revision?: string;
}

/** Understands what git does, and also `owner/name` and links to pages on GitHub. Undefined when it is none of these. */
export function parseRepositoryAddress(input: string): RepositoryAddress | undefined {
  let url = input.trim().replace(/\/+$/, "");
  let revision: string | undefined;
  if (/^[\w-]+\/[\w.-]+$/.test(url)) { url = `https://github.com/${url}`; }
  const page = /^(https:\/\/github\.com\/[\w-]+\/[\w.-]+)\/(?:commit|tree|releases\/tag|pull\/\d+\/commits)\/([^?#]+)/i.exec(url);
  if (page) { [, url, revision] = page; }
  const name = /[/:]([\w][\w.-]*?)(?:\.git)?$/.exec(url)?.[1];
  return name && !/\s/.test(url) && !validateGitUrl(url) ? { name, url, revision } : undefined;
}

/** Where Zephyr's own manifest puts modules of this kind. */
export function defaultProjectPath(name: string): string {
  return name.startsWith("hal_") ? `modules/hal/${name.slice(4)}` : `modules/lib/${name}`;
}

/** The reason why west could not use this checkout folder, if there is one. */
export function checkProjectPath(folder: string, usedPaths: string[]): string | undefined {
  if (!folder || path.isAbsolute(folder) || /^[a-z]:/i.test(folder) || !folder.split("/").every(part => /^[\w.-]+$/.test(part) && !/^\.+$/.test(part))) {
    return vscode.l10n.t("Enter a folder inside the west workspace, such as modules/lib/name.");
  }
  // West clones into this folder, so it can't share one with another project. Windows and macOS ignore case.
  const contains = (parent: string, child: string) => `${child}/`.toLowerCase().startsWith(`${parent}/`.toLowerCase());
  const other = usedPaths.find(used => contains(used, folder) || contains(folder, used));
  return other && vscode.l10n.t("{0} is already used by another project.", other);
}

/** `path-prefix` puts the project and its modules below one folder. */
function checkChangedPath(folder: string, project: Pick<ManifestProject, "path" | "prefix">, usedPaths: string[]): string | undefined {
  if (folder === project.path) { return undefined; }
  return project.prefix && !folder.startsWith(`${project.prefix}/`)
    ? vscode.l10n.t("The folder must start with {0}/, because west.yml sets that as the path-prefix of this project.", project.prefix)
    : checkProjectPath(folder, usedPaths);
}

/** The default branch, or undefined when the server doesn't answer. */
export async function readDefaultBranch(url: string): Promise<string | undefined> {
  try {
    const { stdout } = await promisify(execFile)("git", ["ls-remote", "--symref", "--", url, "HEAD"],
      { timeout: 20000, windowsHide: true, env: UNATTENDED_GIT_ENV });
    return /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(stdout)?.[1];
  } catch {
    return undefined;
  }
}

interface AddressItem extends vscode.QuickPickItem {
  /** Missing on rows that only tell something. */
  address?: RepositoryAddress;
}

export interface FoundRepositories {
  zephyr?: GitHubRepository[];
  github?: GitHubRepository[];
  error?: string;
}

/** The rows for what the user typed: an address to use as it is, or matching repositories on GitHub. */
export function repositoryItems(typed: string, found: FoundRepositories, listedNames: string[]): AddressItem[] {
  const address = parseRepositoryAddress(typed);
  if (address) {
    return listedNames.includes(address.name)
      ? [{ label: `$(error) ${vscode.l10n.t("west.yml already has a project named {0}.", address.name)}`, alwaysShow: true }]
      : [{ label: address.name, description: address.url, address, alwaysShow: true }];
  }
  const words = typed.toLowerCase().split(/\s+/).filter(Boolean);
  const group = (label: string, repositories: GitHubRepository[] = []): AddressItem[] => {
    const items = repositories.map(({ full_name, description, default_branch, stargazers_count }) => {
      const name = full_name.split("/")[1];
      return {
        label: full_name,
        description: [stargazers_count ? `$(star-empty) ${stargazers_count}` : "", description].filter(Boolean).join("  "),
        address: { name, url: `https://github.com/${full_name}`, revision: default_branch },
        alwaysShow: true,
      };
    }).filter(({ address: { name } }) => !listedNames.includes(name));
    return items.length ? [{ label, kind: vscode.QuickPickItemKind.Separator }, ...items] : [];
  };
  const zephyr = found.zephyr?.filter(repository => words.length
    ? words.every(word => repository.full_name.split("/")[1].toLowerCase().includes(word))
    : isLabeledModule(repository));
  const known = new Set(zephyr?.map(repository => repository.full_name));
  const items = [
    ...group("zephyrproject-rtos", zephyr?.sort((a, b) => Number(isLabeledModule(b)) - Number(isLabeledModule(a)) || b.stargazers_count - a.stargazers_count)),
    ...group("GitHub", words.length ? found.github?.filter(repository => !known.has(repository.full_name)) : []),
  ];
  if (found.github && !items.length) {
    items.push({ label: `$(info) ${vscode.l10n.t("No Zephyr repository found for {0}. You can also enter owner/name or a Git address.", typed.trim())}`, alwaysShow: true });
  }
  if (found.error) { items.push({ label: `$(warning) ${vscode.l10n.t("Could not search GitHub: {0}", found.error)}`, alwaysShow: true }); }
  return items;
}

/** Let the user type an address, or find a repository on GitHub. */
function pickRepository(title: string, listedNames: string[]): Promise<RepositoryAddress | undefined> {
  return new Promise(resolve => {
    const picker = vscode.window.createQuickPick<AddressItem>();
    let found: FoundRepositories = {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    let open = true;
    const show = (update: FoundRepositories) => {
      if (!open) { return; }
      found = { ...found, ...update };
      picker.items = repositoryItems(picker.value, found, listedNames);
    };
    const message = (error: unknown) => error instanceof Error ? error.message : String(error);
    const search = async (typed: string) => {
      try {
        const github = await searchRepositories(typed);
        if (typed === picker.value) { show({ github, error: undefined }); }
      } catch (error) {
        if (typed === picker.value) { show({ error: message(error) }); }
      }
      if (open && typed === picker.value) { picker.busy = false; }
    };

    // Not in the public API yet. Without it, VS Code sorts by name while the user types, and drops the groups.
    (picker as { sortByLabel?: boolean }).sortByLabel = false;
    picker.title = title;
    picker.placeholder = vscode.l10n.t("Enter a Git address or owner/name, or search GitHub for Zephyr repositories");
    picker.ignoreFocusOut = true;
    picker.busy = true;
    picker.onDidChangeValue(typed => {
      clearTimeout(timer);
      show({ github: undefined, error: undefined });
      picker.busy = typed.trim().length > 1 && !parseRepositoryAddress(typed);
      // GitHub allows ten searches a minute, so wait for a pause in typing.
      if (picker.busy) { timer = setTimeout(() => void search(typed), 600); }
    });
    picker.onDidAccept(() => {
      const address = picker.selectedItems[0]?.address;
      if (address) {
        resolve(address);
        picker.hide();
      }
    });
    picker.onDidHide(() => {
      open = false;
      clearTimeout(timer);
      picker.dispose();
      resolve(undefined);
    });
    picker.show();
    listZephyrRepositories().then(zephyr => show({ zephyr }), error => show({ error: message(error) }))
      .finally(() => { if (open && !picker.value) { picker.busy = false; } });
  });
}

/**
 * Ask the user for a repository to add to the manifest.
 * @param listed Projects that the manifest already lists itself.
 * @param imported Modules that come from an import. A project with the same name replaces such a module.
 */
export async function askForWestProject(
  listed: { name: string; path: string }[], imported: { name: string; path: string }[],
): Promise<NewWestProject | undefined> {
  const title = vscode.l10n.t("Add Project to west.yml");
  const address = await pickRepository(title, listed.map(project => project.name));
  if (!address) { return undefined; }

  const branch = address.revision ?? await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: vscode.l10n.t("Contacting {0}…", address.url) },
    () => readDefaultBranch(address.url));
  const revision = await askForRevision(title, branch, branch ? vscode.l10n.t("Branch, tag or commit of {0}", address.name)
    : vscode.l10n.t("Branch, tag or commit of {0}. The server did not answer, so check that the address is right.", address.name));
  if (!revision) { return undefined; }

  const isModule = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: vscode.l10n.t("Contacting {0}…", address.url) },
    () => Promise.race([isZephyrModule(address.url, revision), new Promise<undefined>(resolve => setTimeout(resolve, 5000, undefined))]));

  // A replacement goes where the build already looks for the module.
  const replaced = imported.find(project => project.name === address.name);
  const usedPaths = [...listed, ...imported].filter(project => project !== replaced).map(project => project.path);
  const folder = await vscode.window.showInputBox({
    title,
    prompt: isModule === false ? vscode.l10n.t("Folder in the west workspace. Zephyr's build won't use {0} by itself, because it has no zephyr/module.yml.", address.name)
      : replaced ? vscode.l10n.t("Folder in the west workspace. This project replaces the {0} that another project imports.", address.name)
        : vscode.l10n.t("Folder in the west workspace"),
    value: replaced?.path ?? defaultProjectPath(address.name),
    ignoreFocusOut: true,
    validateInput: value => checkProjectPath(value.trim(), usedPaths),
  });
  return folder ? { name: address.name, url: address.url, revision, path: folder.trim() } : undefined;
}

async function askForRevision(title: string, value: string | undefined, prompt: string): Promise<string | undefined> {
  const revision = await vscode.window.showInputBox({
    title,
    prompt,
    value,
    ignoreFocusOut: true,
    validateInput: typed => typed.trim() && !/\s/.test(typed.trim()) ? undefined : vscode.l10n.t("Enter a branch, tag or commit."),
  });
  return revision?.trim();
}

/**
 * Ask the user for another address or folder for a project of the manifest.
 * @param usedPaths Folders of the other projects.
 * @returns What is different, or undefined when nothing is or the user cancels.
 */
export async function askForProjectChange(project: ManifestProject, usedPaths: string[]): Promise<ProjectChange | undefined> {
  const title = vscode.l10n.t("Edit {0} in west.yml", project.name);
  const change: ProjectChange = {};
  const typed = await vscode.window.showInputBox({
    title,
    prompt: vscode.l10n.t("Address of the Git repository. A link to a branch, tag or commit on GitHub works too."),
    value: project.url,
    ignoreFocusOut: true,
    validateInput: value => value.trim() === project.url || parseRepositoryAddress(value) ? undefined
      : vscode.l10n.t("Enter a Git address, or owner/name for a repository on GitHub."),
  });
  if (!typed) { return undefined; }
  const address = typed.trim() === project.url ? undefined : parseRepositoryAddress(typed);
  if (address) {
    // The other repository may not have the revision.
    const revision = await askForRevision(title, address.revision ?? project.revision, vscode.l10n.t("Branch, tag or commit of {0}", address.url));
    if (!revision) { return undefined; }
    if (address.url !== project.url) { change.url = address.url; }
    if (revision !== project.revision) { change.revision = revision; }
  }

  const folder = await vscode.window.showInputBox({
    title,
    prompt: vscode.l10n.t("Folder in the west workspace. West downloads the project again into a new folder, and leaves the old one on disk."),
    value: project.path,
    ignoreFocusOut: true,
    validateInput: value => checkChangedPath(value.trim(), project, usedPaths),
  });
  if (!folder) { return undefined; }
  if (folder.trim() !== project.path) { change.path = folder.trim(); }
  return Object.keys(change).length ? change : undefined;
}
