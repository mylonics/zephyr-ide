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

/** What the Workspace panel knows about west.yml while the user edits it. */
export interface WestYmlDraft {
  /** File content the edits are based on. Undefined until the file has been read. */
  saved?: string;
  /** Editor text. */
  text: string;
  /** Content that appeared on disk while there were unsaved edits. */
  onDisk?: string;
  /** Why the file could not be read. The editor is read-only while this is set. */
  error?: string;
}

export function isDirty(draft: WestYmlDraft): boolean {
  return draft.saved !== undefined && draft.text !== draft.saved;
}

/** The file was read, which happens on every panel refresh. Unsaved edits are kept. */
export function onContent(draft: WestYmlDraft, content: string): WestYmlDraft {
  if (!isDirty(draft) || content === draft.text) {
    return { saved: content, text: content };
  }
  return { saved: draft.saved, text: draft.text, onDisk: content === draft.saved ? undefined : content };
}

export function onError(draft: WestYmlDraft, error: string): WestYmlDraft {
  return { ...draft, error };
}

/** Drop the unsaved edits in favour of the file. */
export function reload(draft: WestYmlDraft): WestYmlDraft {
  const content = draft.onDisk ?? draft.saved ?? "";
  return { saved: content, text: content };
}

/** Keep the unsaved edits. Saving replaces the version on disk from here on. */
export function keepEdits(draft: WestYmlDraft): WestYmlDraft {
  return { saved: draft.onDisk ?? draft.saved, text: draft.text };
}

/** Add or remove one level of indentation on the selected lines. `from` and `to` are the text that `lines` replaces. */
export function indentLines(text: string, start: number, end: number, remove: boolean): { from: number; to: number; lines: string } {
  const from = text.slice(0, start).lastIndexOf("\n") + 1;
  // A selection that ends at the start of a line doesn't include that line.
  const last = end > start && text[end - 1] === "\n" ? end - 1 : end;
  const next = text.indexOf("\n", last);
  const to = next < 0 ? text.length : next;
  const lines = text.slice(from, to).split("\n").map(line => remove ? line.replace(/^ {1,2}/, "") : line && `  ${line}`);
  return { from, to, lines: lines.join("\n") };
}
