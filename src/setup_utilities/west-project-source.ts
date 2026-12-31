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
import { UNATTENDED_GIT_ENV } from "./modules";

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

/**
 * Ask the user for a repository to add to the manifest.
 * @param listed Projects that the manifest already lists itself.
 * @param imported Modules that come from an import. A project with the same name replaces such a module.
 */
export async function askForWestProject(
  listed: { name: string; path: string }[], imported: { name: string; path: string }[],
): Promise<NewWestProject | undefined> {
  const title = vscode.l10n.t("Add Project to west.yml");
  const input = await vscode.window.showInputBox({
    title,
    prompt: vscode.l10n.t("Address of the Git repository. A link to a branch, tag or commit on GitHub works too."),
    placeHolder: "https://github.com/owner/name",
    ignoreFocusOut: true,
    validateInput: value => {
      const address = parseRepositoryAddress(value);
      if (!address) { return value.trim() ? vscode.l10n.t("Enter a Git address, or owner/name for a repository on GitHub.") : undefined; }
      return listed.some(project => project.name === address.name) ? vscode.l10n.t("west.yml already has a project named {0}.", address.name) : undefined;
    },
  });
  const address = input && parseRepositoryAddress(input);
  if (!address) { return undefined; }

  const branch = address.revision ?? await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: vscode.l10n.t("Contacting {0}…", address.url) },
    () => readDefaultBranch(address.url));
  const revision = await vscode.window.showInputBox({
    title,
    prompt: branch ? vscode.l10n.t("Branch, tag or commit of {0}", address.name)
      : vscode.l10n.t("Branch, tag or commit of {0}. The server did not answer, so check that the address is right.", address.name),
    value: branch,
    ignoreFocusOut: true,
    validateInput: value => value.trim() && !/\s/.test(value.trim()) ? undefined : vscode.l10n.t("Enter a branch, tag or commit."),
  });
  if (!revision) { return undefined; }

  // A replacement goes where the build already looks for the module.
  const replaced = imported.find(project => project.name === address.name);
  const usedPaths = [...listed, ...imported].filter(project => project !== replaced).map(project => project.path);
  const folder = await vscode.window.showInputBox({
    title,
    prompt: replaced ? vscode.l10n.t("Folder in the west workspace. This project replaces the {0} that another project imports.", address.name)
      : vscode.l10n.t("Folder in the west workspace"),
    value: replaced?.path ?? defaultProjectPath(address.name),
    ignoreFocusOut: true,
    validateInput: value => checkProjectPath(value.trim(), usedPaths),
  });
  return folder ? { name: address.name, url: address.url, revision: revision.trim(), path: folder.trim() } : undefined;
}
