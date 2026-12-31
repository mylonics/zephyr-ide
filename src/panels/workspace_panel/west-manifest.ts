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

import * as yaml from "js-yaml";
import { panelText } from "../webview_shared/panel-text";

export interface ManifestIssue {
  message: string;
  /** 1-based line number, when known. */
  line?: number;
}

/** Mistakes in a west.yml that `west` would refuse to load, found without running it. */
export function checkWestManifest(text: string): ManifestIssue[] {
  let doc: unknown;
  try {
    doc = yaml.load(text);
  } catch (error) {
    if (!(error instanceof yaml.YAMLException)) { throw error; }
    return [{ message: error.reason, line: error.mark && error.mark.line + 1 }];
  }
  const manifest = isObject(doc) ? doc.manifest : undefined;
  if (!isObject(manifest)) {
    return [{ message: panelText("The file needs a top-level \"manifest:\" section.") }];
  }

  const issues: ManifestIssue[] = [];
  const list = (key: "remotes" | "projects"): Record<string, unknown>[] => {
    const value = manifest[key] ?? [];
    if (!Array.isArray(value)) {
      issues.push({ message: panelText("\"{0}\" must be a list.", key), line: findLine(text, key) });
      return [];
    }
    const named = value.filter(item => isObject(item) && item.name);
    if (named.length < value.length) {
      issues.push({ message: panelText("Every entry in \"{0}\" needs a name.", key), line: findLine(text, key) });
    }
    return named;
  };

  const remotes = new Set(list("remotes").map(remote => String(remote.name)));
  const defaultRemote = isObject(manifest.defaults) ? manifest.defaults.remote : undefined;
  if (defaultRemote && !remotes.has(String(defaultRemote))) {
    issues.push({ message: panelText("Remote \"{0}\" is not listed under \"remotes\".", defaultRemote), line: findLine(text, "remote", defaultRemote) });
  }
  const names = new Set<string>();
  for (const project of list("projects")) {
    const name = String(project.name);
    const line = findLine(text, "name", name);
    if (names.has(name)) {
      issues.push({ message: panelText("Project \"{0}\" is listed twice.", name), line: findLine(text, "name", name, true) });
    }
    names.add(name);
    if (project.remote && project.url) {
      issues.push({ message: panelText("Project \"{0}\" has both a url and a remote. Use one of them.", name), line });
    } else if (project.remote && !remotes.has(String(project.remote))) {
      issues.push({ message: panelText("Remote \"{0}\" is not listed under \"remotes\".", project.remote), line: findLine(text, "remote", project.remote) });
    } else if (!project.remote && !project.url && !defaultRemote) {
      issues.push({ message: panelText("Project \"{0}\" needs a url or a remote.", name), line });
    }
  }
  return issues;
}

export interface ManifestProject {
  name: string;
  revision?: string;
  /** Remote name or URL the project is fetched from. */
  source?: string;
  /** Address of the repository. Unknown while the remote is missing. */
  url?: string;
  /** Folder below the west workspace. */
  path: string;
  /** The part of `path` that `import: path-prefix:` adds. */
  prefix?: string;
  /** `import: name-allowlist:` entries. */
  modules?: string[];
  /** The project's own manifest, relative to `path`, when it is imported. */
  importFile?: string;
}

/** The projects a west.yml declares. Empty while the file has a syntax error. */
export function manifestProjects(text: string): ManifestProject[] {
  let doc: any;
  try { doc = yaml.load(text); } catch { return []; }
  const projects: unknown = doc?.manifest?.projects;
  return (Array.isArray(projects) ? projects : []).filter(project => isObject(project) && project.name).map((project: any) => {
    const imports = isObject(project.import) ? project.import : undefined;
    const allowlist = imports?.["name-allowlist"];
    const prefix = pathPrefix(project);
    return {
      name: String(project.name),
      revision: project.revision === undefined || project.revision === null ? undefined : String(project.revision),
      source: project.url ?? project.remote ?? doc.manifest.defaults?.remote,
      url: projectAddress(doc.manifest, project),
      path: [prefix, project.path ?? project.name].filter(Boolean).join("/"),
      prefix,
      modules: Array.isArray(allowlist) && allowlist.length ? allowlist.map(String) : undefined,
      importFile: project.import ? String(typeof project.import === "string" ? project.import : imports?.file ?? "west.yml") : undefined,
    };
  });
}

function pathPrefix(project: any): string | undefined {
  const prefix = isObject(project.import) && project.import["path-prefix"];
  return prefix ? String(prefix).replace(/\/+$/, "") : undefined;
}

function projectAddress(manifest: any, project: any): string | undefined {
  if (project.url) { return String(project.url); }
  const base = findRemote(manifest, remote => remote.name === (project.remote ?? manifest.defaults?.remote))?.["url-base"];
  return base ? `${base}/${project["repo-path"] ?? project.name}` : undefined;
}

/** The keys for an address: a remote that the file already has when it fits, or a url. */
function sourceKeys(manifest: any, name: string, url: string): { remote: string } | { url: string } {
  const remote = findRemote(manifest, ({ "url-base": base }) => base && url.replace(/\.git$/, "") === `${base}/${name}`);
  return remote ? { remote: String(remote.name) } : { url };
}

function findRemote(manifest: any, matches: (remote: any) => boolean): any {
  return Array.isArray(manifest.remotes) ? manifest.remotes.find((remote: unknown) => isObject(remote) && matches(remote)) : undefined;
}

/**
 * Change the revision of a project.
 *
 * Like `setModules`, this edits only the lines involved, so comments and layout
 * survive. Returns undefined when the file is laid out in a way this can't edit.
 */
export function setRevision(text: string, name: string, revision: string): string | undefined {
  return changeProject(text, name, { revision });
}

/** The new values for a project. What isn't set stays as it is. */
export interface ProjectChange {
  url?: string;
  revision?: string;
  /** Folder below the west workspace, with the prefix of the project. */
  path?: string;
}

/** Change where a project comes from, its revision, or its folder. */
export function changeProject(text: string, name: string, { url, revision, path }: ProjectChange): string | undefined {
  return edit(text, name, (project, manifest) => {
    // The new value of each key, and the keys whose line it takes over.
    const keys: [key: string, value: string | undefined, over: string[]][] = [];
    if (url !== undefined) {
      const [[key, value]] = Object.entries(sourceKeys(manifest, name, url));
      keys.push([key, value, ["url", "remote"]], ["repo-path", undefined, ["repo-path"]]);
    }
    if (revision !== undefined) { keys.push(["revision", revision, ["revision"]]); }
    if (path !== undefined) {
      const prefix = pathPrefix(project);
      if (prefix && !path.startsWith(`${prefix}/`)) { throw new Error(`Not below ${prefix}: ${path}`); }
      keys.push(["path", prefix ? path.slice(prefix.length + 1) : path, ["path"]]);
    }
    for (const [key, value, over] of keys) {
      for (const old of over) { delete project[old]; }
      if (value !== undefined) { project[key] = value; }
    }
    return keys;
  }, (lines, block, keys) => {
    for (const [key, value, over] of keys) { setKey(lines, block, key, value, over); }
  });
}

/** Write a key over the line of one of the `over` keys, or else below the name. Without a value, remove that line. */
function setKey(lines: string[], block: Block, key: string, value: string | undefined, over: string[]) {
  let nameLine = block.start;
  for (let i = block.start; i < block.end; i++) {
    const entry = /^(\s*(?:-\s+)?)([\w-]+):(\s*)("[^"]*"|'[^']*'|[^\s#]*)(.*)$/.exec(lines[i]);
    if (entry?.[1].length !== block.indent) { continue; }
    if (entry[2] === "name") { nameLine = i; }
    if (!over.includes(entry[2])) { continue; }
    if (value === undefined) {
      lines.splice(i, 1);
      block.end--;
    } else {
      lines[i] = `${entry[1]}${key}:${entry[3] || " "}${scalar(value)}${entry[5]}`;
    }
    return;
  }
  if (value !== undefined) {
    lines.splice(nameLine + 1, 0, `${" ".repeat(block.indent)}${key}: ${scalar(value)}`);
    block.end++;
  }
}

/** Make `modules` the `name-allowlist` of a project. It must not be empty: west reads that as "import everything". */
export function setModules(text: string, name: string, modules: string[]): string | undefined {
  if (!modules.length) { return undefined; }
  return edit(text, name, project => { project.import["name-allowlist"] = modules; }, (lines, { start, end }) => {
    const key = lines.findIndex((line, i) => i >= start && i < end && /^\s*name-allowlist:/.test(line));
    if (key < 0) { return; }
    const inline = /^(\s*name-allowlist:\s*)\[[^\]]*\](.*)$/.exec(lines[key]);
    if (inline) {
      lines[key] = `${inline[1]}[${modules.map(scalar).join(", ")}]${inline[2]}`;
      return;
    }
    const missing = new Set(modules);
    let last = key;
    let bullet = `${" ".repeat(indentOf(lines[key]) + 2)}- `;
    for (let i = key + 1; i < end; i++) {
      if (isBlankOrComment(lines[i])) { continue; }
      const entry = /^(\s*-\s+)("[^"]*"|'[^']*'|[^\s#]+)/.exec(lines[i]);
      if (!entry) { break; }
      bullet = entry[1];
      if (missing.delete(entry[2].replace(/^["']|["']$/g, ""))) {
        last = i;
      } else {
        lines.splice(i--, 1);
        end--;
      }
    }
    lines.splice(last + 1, 0, ...Array.from(missing, module => bullet + scalar(module)));
  });
}

/** Add a project to the end of the list. Uses a remote that the file already has when its address fits. */
export function addProject(text: string, project: { name: string; url: string; revision: string; path: string }): string | undefined {
  return editText(text, manifest => {
    const entry = { name: project.name, ...sourceKeys(manifest, project.name, project.url), revision: project.revision, path: project.path };
    manifest.projects = [...manifest.projects ?? [], entry];
    return entry;
  }, (lines, entry) => {
    const empty = lines.findIndex(line => /^\s*projects:\s*\[\s*\]/.test(line));
    if (empty >= 0) { lines[empty] = lines[empty].replace(/\s*\[\s*\]/, ""); }
    const list = findProjectList(lines);
    if (!list) { return; }
    const last = list.blocks.at(-1);
    const dash = " ".repeat(list.indent) + "- ";
    lines.splice(last ? trimmedEnd(lines, last) : list.start, 0,
      ...Object.entries(entry).map(([key, value], i) => `${i ? " ".repeat(dash.length) : dash}${key}: ${scalar(value)}`));
  });
}

/** Remove a project, with the comments inside it. */
export function removeProject(text: string, name: string): string | undefined {
  return editText(text, manifest => {
    const kept = manifest.projects.filter((project: any) => String(project.name) !== name);
    manifest.projects = kept.length ? kept : null;
  }, lines => {
    const block = findProject(lines, name);
    if (block) { lines.splice(block.start, trimmedEnd(lines, block) - block.start); }
  });
}

/** Comments and blank lines after a project belong to whatever follows it. */
function trimmedEnd(lines: string[], { start, end }: { start: number; end: number }): number {
  while (end > start + 1 && isBlankOrComment(lines[end - 1])) { end--; }
  return end;
}

interface Block { start: number; end: number; /** Column of the project's keys. */ indent: number }

/** Run a line edit on one project, and accept it only if it changed exactly what `change` changes. */
function edit<T>(
  text: string, name: string,
  change: (project: any, manifest: any) => T,
  apply: (lines: string[], block: Block, changed: T) => void,
): string | undefined {
  return editText(text, manifest => change(manifest.projects.find((project: any) => String(project.name) === name), manifest), (lines, changed) => {
    const block = findProject(lines, name);
    if (block) { apply(lines, block, changed); }
  });
}

/** Run a line edit on the manifest, and accept it only if it changed exactly what `change` changes. */
function editText<T>(text: string, change: (manifest: any) => T, apply: (lines: string[], changed: T) => void): string | undefined {
  try {
    const wanted: any = yaml.load(text);
    const changed = change(wanted.manifest);
    const lines = text.split("\n");
    apply(lines, changed);
    const result = lines.join("\n");
    return comparable(yaml.load(result)) === comparable(wanted) ? result : undefined;
  } catch {
    return undefined;
  }
}

function findProject(lines: string[], name: string): Block | undefined {
  const block = findProjectList(lines)?.blocks.find(({ start, end }) =>
    String((yaml.load(lines.slice(start, end).join("\n")) as any[])[0]?.name) === name);
  return block && { ...block, indent: /^\s*-\s*/.exec(lines[block.start])![0].length };
}

/** The lines of each project. `start` is where the first one is, or would be, and `indent` is the column of the dashes. */
function findProjectList(lines: string[]): { start: number; indent: number; blocks: { start: number; end: number }[] } | undefined {
  const projects = lines.findIndex(line => /^\s*projects:\s*(#.*)?$/.test(line));
  if (projects < 0) { return undefined; }
  const blocks: { start: number; end: number }[] = [];
  const first = lines.findIndex((line, i) => i > projects && !isBlankOrComment(line));
  const indent = first < 0 ? 0 : indentOf(lines[first]);
  for (let start = first; start >= 0 && start < lines.length && lines[start].startsWith("-", indent);) {
    let end = start + 1;
    while (end < lines.length && (isBlankOrComment(lines[end]) || indentOf(lines[end]) > indent)) { end++; }
    blocks.push({ start, end });
    start = end;
  }
  return blocks.length ? { start: first, indent, blocks } : { start: projects + 1, indent: indentOf(lines[projects]) + 2, blocks };
}

/** Key order doesn't matter in YAML mappings. Order in lists does, except in allowlists. */
function comparable(value: unknown): string {
  return JSON.stringify(value, (key, item) => {
    if (key === "name-allowlist" && Array.isArray(item)) { return item.map(String).sort(); }
    return isObject(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : 1)) : item;
  });
}

/** Quote a value only where YAML would read it as something else. */
function scalar(value: string): string {
  return /^[\w./+-][\w./+:@-]*$/.test(value) && yaml.load(value) === value ? value : JSON.stringify(value);
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

function isBlankOrComment(line: string): boolean {
  return /^\s*(#|$)/.test(line);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Line of the first (or last) `key:` entry, optionally with the given value. */
function findLine(text: string, key: string, value?: unknown, last = false): number | undefined {
  const matches = text.split("\n").flatMap((line, index) => {
    const entry = /^\s*(?:-\s+)?([\w-]+)\s*:\s*["']?([^"'#]*?)["']?\s*(?:#.*)?$/.exec(line);
    return entry?.[1] === key && (value === undefined || entry[2] === String(value)) ? [index + 1] : [];
  });
  return last ? matches.at(-1) : matches[0];
}
