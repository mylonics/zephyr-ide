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

/**
 * Pure helpers for the Workspace panel's west.yml editor (issue #543).
 *
 * - `analyzeWestManifest` validates the YAML and summarizes the projects
 *   (revision, path, module allowlist) for the structured view.
 * - `setProjectRevision`, `addAllowlistEntries` and `removeAllowlistEntry`
 *   edit the manifest *as text*, touching only the affected lines, so the
 *   user's comments and formatting survive. (Round-tripping through a YAML
 *   dumper would drop every comment in the file.)
 *
 * No `vscode` import: unit-testable and safe to reuse from the setup wizard.
 */

import * as yaml from "js-yaml";

export interface ManifestIssue {
  message: string;
  /** 1-based line number, when known. */
  line?: number;
}

export interface ManifestProjectSummary {
  name: string;
  revision?: string;
  path?: string;
  /** Remote name or URL the project is fetched from. */
  source?: string;
  /** Entries of `import: { name-allowlist: [...] }`, when present. */
  allowlist?: string[];
  /** True when the project imports its own west.yml without an allowlist. */
  importsAll?: boolean;
}

export interface ManifestAnalysis {
  /** Blocking problems: the file should not be saved while any exist. */
  errors: ManifestIssue[];
  projects: ManifestProjectSummary[];
}

export type ManifestEditResult = { text: string } | { error: string };

/** Parse and sanity-check a west.yml. Never throws. */
export function analyzeWestManifest(text: string): ManifestAnalysis {
  let doc: unknown;
  try {
    doc = yaml.load(text);
  } catch (e) {
    const err = e as { reason?: string; message?: string; mark?: { line?: number } };
    return {
      errors: [{
        message: err.reason ?? err.message ?? String(e),
        line: typeof err.mark?.line === "number" ? err.mark.line + 1 : undefined,
      }],
      projects: [],
    };
  }

  const errors: ManifestIssue[] = [];
  const manifest = isObject(doc) ? doc.manifest : undefined;
  if (!isObject(manifest)) {
    return { errors: [{ message: "Top-level 'manifest:' mapping is missing." }], projects: [] };
  }

  const remotes = new Set<string>();
  if (manifest.remotes !== undefined) {
    if (!Array.isArray(manifest.remotes)) {
      errors.push({ message: "'manifest.remotes' must be a list." });
    } else {
      for (const r of manifest.remotes) {
        if (isObject(r) && typeof r.name === "string") { remotes.add(r.name); }
      }
    }
  }
  const defaultRemote = isObject(manifest.defaults) && typeof manifest.defaults.remote === "string"
    ? manifest.defaults.remote
    : undefined;
  if (defaultRemote && remotes.size > 0 && !remotes.has(defaultRemote)) {
    errors.push({ message: `Default remote '${defaultRemote}' is not declared under 'remotes'.`, line: findLine(text, /^\s*remote:\s*/, defaultRemote) });
  }

  const projects: ManifestProjectSummary[] = [];
  if (manifest.projects !== undefined && !Array.isArray(manifest.projects)) {
    errors.push({ message: "'manifest.projects' must be a list." });
  }
  const seen = new Set<string>();
  for (const p of Array.isArray(manifest.projects) ? manifest.projects : []) {
    if (!isObject(p) || typeof p.name !== "string" || !p.name) {
      errors.push({ message: "Every project needs a 'name'." });
      continue;
    }
    const name = p.name;
    if (seen.has(name)) {
      errors.push({ message: `Project '${name}' is listed more than once.`, line: findNameLine(text, name) });
    }
    seen.add(name);
    const remote = typeof p.remote === "string" ? p.remote : undefined;
    if (remote && remotes.size > 0 && !remotes.has(remote)) {
      errors.push({ message: `Project '${name}' uses remote '${remote}', which is not declared under 'remotes'.`, line: findNameLine(text, name) });
    }
    if (!remote && typeof p.url !== "string" && !defaultRemote) {
      errors.push({ message: `Project '${name}' has no 'url' or 'remote', and there is no default remote.`, line: findNameLine(text, name) });
    }

    const summary: ManifestProjectSummary = { name };
    if (p.revision !== undefined && p.revision !== null) { summary.revision = String(p.revision); }
    if (typeof p.path === "string") { summary.path = p.path; }
    summary.source = remote ?? (typeof p.url === "string" ? p.url : defaultRemote);
    if (p.import === true || typeof p.import === "string") {
      summary.importsAll = true;
    } else if (isObject(p.import)) {
      const allow = p.import["name-allowlist"];
      if (Array.isArray(allow)) {
        summary.allowlist = allow.map(String);
      } else if (typeof allow === "string") {
        summary.allowlist = [allow];
      } else {
        summary.importsAll = true;
      }
    }
    projects.push(summary);
  }

  return { errors, projects };
}

/** Set (or add) `revision:` on the named project. */
export function setProjectRevision(text: string, projectName: string, revision: string): ManifestEditResult {
  const value = revision.trim();
  if (!value) { return { error: "Revision cannot be empty." }; }
  const lines = splitLines(text);
  const item = findProjectItem(lines, projectName);
  if (!item) { return { error: `Project '${projectName}' was not found in west.yml.` }; }

  for (let i = item.start; i < item.end; i++) {
    const m = /^(\s*(?:-\s+)?)revision:(\s*)([^#]*?)(\s*#.*)?$/.exec(lines[i]);
    if (m && indentOf(lines[i]) <= item.keyIndent) {
      lines[i] = `${m[1]}revision:${m[2] || " "}${yamlScalar(value)}${m[4] ?? ""}`;
      return { text: joinLines(lines, text) };
    }
  }
  // No revision line: add one right after the `name:` line.
  lines.splice(item.nameLine + 1, 0, `${" ".repeat(item.keyIndent)}revision: ${yamlScalar(value)}`);
  return { text: joinLines(lines, text) };
}

/** Append entries (skipping ones already present) to a project's `name-allowlist`. */
export function addAllowlistEntries(text: string, projectName: string, entries: string[]): ManifestEditResult {
  const lines = splitLines(text);
  const located = findAllowlist(lines, projectName);
  if ("error" in located) { return located; }
  const { list } = located;
  const existing = new Set(list.entries.map(e => e.value));
  const toAdd = entries.map(e => e.trim()).filter(e => e && !existing.has(e));
  if (toAdd.length === 0) { return { text }; }

  if (list.flow) {
    // `name-allowlist: [a, b]` → keep it on one line.
    const all = [...list.entries.map(e => e.value), ...toAdd];
    lines[list.keyLine] = `${list.keyPrefix}name-allowlist: [${all.join(", ")}]${list.trailingComment}`;
    return { text: joinLines(lines, text) };
  }
  const entryIndent = list.entries.length > 0 ? indentOf(lines[list.entries[0].line]) : list.keyIndent + 2;
  const insertAt = list.entries.length > 0 ? list.entries[list.entries.length - 1].line + 1 : list.keyLine + 1;
  lines.splice(insertAt, 0, ...toAdd.map(e => `${" ".repeat(entryIndent)}- ${e}`));
  return { text: joinLines(lines, text) };
}

/** Remove one entry from a project's `name-allowlist`. */
export function removeAllowlistEntry(text: string, projectName: string, entry: string): ManifestEditResult {
  const lines = splitLines(text);
  const located = findAllowlist(lines, projectName);
  if ("error" in located) { return located; }
  const { list } = located;
  const target = list.entries.find(e => e.value === entry);
  if (!target) { return { error: `'${entry}' is not in the allowlist of '${projectName}'.` }; }
  if (list.flow) {
    const rest = list.entries.filter(e => e !== target).map(e => e.value);
    lines[list.keyLine] = `${list.keyPrefix}name-allowlist: [${rest.join(", ")}]${list.trailingComment}`;
  } else {
    lines.splice(target.line, 1);
  }
  return { text: joinLines(lines, text) };
}

// ---------------------------------------------------------------------------
// Line-level helpers
// ---------------------------------------------------------------------------

interface ProjectItem {
  /** First line of the list item (the `- ` line). */
  start: number;
  /** One past the last line belonging to the item. */
  end: number;
  /** Line holding `name: <project>`. */
  nameLine: number;
  /** Indentation of the item's keys (`name:`, `revision:`, …). */
  keyIndent: number;
}

interface AllowlistLocation {
  keyLine: number;
  keyIndent: number;
  /** Text before `name-allowlist:` on its line (indent and an optional "- "). */
  keyPrefix: string;
  trailingComment: string;
  flow: boolean;
  entries: { line: number; value: string }[];
}

function findProjectItem(lines: string[], projectName: string): ProjectItem | undefined {
  const projectsLine = lines.findIndex(l => /^\s*projects:\s*(#.*)?$/.test(l));
  if (projectsLine < 0) { return undefined; }
  const projectsIndent = indentOf(lines[projectsLine]);

  // Collect the list items under `projects:`.
  let itemIndent = -1;
  const starts: number[] = [];
  let end = lines.length;
  for (let i = projectsLine + 1; i < lines.length; i++) {
    const line = lines[i];
    if (isBlankOrComment(line)) { continue; }
    const indent = indentOf(line);
    const isItem = /^\s*-(\s|$)/.test(line);
    if (itemIndent < 0) {
      if (!isItem) { return undefined; }
      itemIndent = indent;
    }
    if (indent < itemIndent || (indent === itemIndent && !isItem) || (indent <= projectsIndent && !isItem)) {
      end = i;
      break;
    }
    if (isItem && indent === itemIndent) { starts.push(i); }
  }

  for (let k = 0; k < starts.length; k++) {
    const start = starts[k];
    const itemEnd = k + 1 < starts.length ? starts[k + 1] : end;
    for (let i = start; i < itemEnd; i++) {
      const m = /^(\s*(?:-\s+)?)name:\s*["']?([^"'\s#]+)["']?\s*(#.*)?$/.exec(lines[i]);
      if (m && m[2] === projectName) {
        return { start, end: trimTrailingBlank(lines, start, itemEnd), nameLine: i, keyIndent: m[1].length };
      }
    }
  }
  return undefined;
}

function findAllowlist(lines: string[], projectName: string): { list: AllowlistLocation } | { error: string } {
  const item = findProjectItem(lines, projectName);
  if (!item) { return { error: `Project '${projectName}' was not found in west.yml.` }; }
  for (let i = item.start; i < item.end; i++) {
    const m = /^(\s*(?:-\s+)?)name-allowlist:\s*(.*?)(\s*#.*)?$/.exec(lines[i]);
    if (!m) { continue; }
    const keyIndent = m[1].length;
    const inline = m[2].trim();
    if (inline.startsWith("[")) {
      const body = inline.replace(/^\[/, "").replace(/\]$/, "");
      const values = body.split(",").map(v => v.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
      return {
        list: {
          keyLine: i, keyIndent, keyPrefix: m[1], trailingComment: m[3] ?? "", flow: true,
          entries: values.map(value => ({ line: i, value })),
        },
      };
    }
    const entries: { line: number; value: string }[] = [];
    for (let j = i + 1; j < item.end; j++) {
      const line = lines[j];
      if (isBlankOrComment(line)) { continue; }
      if (indentOf(line) < keyIndent) { break; }
      const em = /^\s*-\s+["']?([^"'\s#]+)["']?\s*(#.*)?$/.exec(line);
      if (!em || indentOf(line) < keyIndent) { break; }
      entries.push({ line: j, value: em[1] });
    }
    return { list: { keyLine: i, keyIndent, keyPrefix: m[1], trailingComment: m[3] ?? "", flow: false, entries } };
  }
  return { error: `'${projectName}' imports every module (no name-allowlist), so there is nothing to add or remove.` };
}

function trimTrailingBlank(lines: string[], start: number, end: number): number {
  let e = end;
  while (e > start + 1 && isBlankOrComment(lines[e - 1])) { e--; }
  return e;
}

function isObject(v: unknown): v is Record<string, any> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

function isBlankOrComment(line: string): boolean {
  const t = line.trim();
  return t === "" || t.startsWith("#");
}

/** Quote a scalar only when YAML would otherwise misread it. */
function yamlScalar(value: string): string {
  return /^[A-Za-z0-9_./+-]+$/.test(value) && !/^(true|false|null|yes|no|on|off|~)$/i.test(value) && !/^[-+]?\d/.test(value)
    ? value
    : JSON.stringify(value);
}

function splitLines(text: string): string[] {
  return text.split(/\r?\n/);
}

function joinLines(lines: string[], original: string): string {
  return lines.join(original.includes("\r\n") ? "\r\n" : "\n");
}

function findNameLine(text: string, name: string): number | undefined {
  const lines = splitLines(text);
  const idx = lines.findIndex(l => new RegExp(`^\\s*(?:-\\s+)?name:\\s*["']?${escapeRegExp(name)}["']?\\s*(#.*)?$`).test(l));
  return idx >= 0 ? idx + 1 : undefined;
}

function findLine(text: string, key: RegExp, value: string): number | undefined {
  const lines = splitLines(text);
  const idx = lines.findIndex(l => key.test(l) && l.includes(value));
  return idx >= 0 ? idx + 1 : undefined;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
