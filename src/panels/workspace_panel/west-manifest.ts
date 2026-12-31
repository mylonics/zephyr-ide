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
