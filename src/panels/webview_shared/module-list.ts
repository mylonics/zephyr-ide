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

import "@vscode-elements/elements/dist/vscode-button/index.js";
import "@vscode-elements/elements/dist/vscode-checkbox/index.js";
import "@vscode-elements/elements/dist/vscode-icon/index.js";
import "@vscode-elements/elements/dist/vscode-textfield/index.js";
import { html, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { live } from "lit/directives/live.js";
import { panelText } from "./panel-text";

export interface ModuleListItem {
  name: string;
  /** Where the module is in the west workspace. The filter looks at it too. */
  folder?: string;
  detail: string;
  /** Nothing left to do for this module. It gets a check mark instead of a checkbox and is listed last. */
  done?: boolean;
}

export interface ModuleListOptions {
  items: ModuleListItem[];
  filter: string;
  selected: ReadonlySet<string>;
  disabled?: boolean;
  onFilter: (filter: string) => void;
  onSelect: (selected: Set<string>) => void;
}

/** A filterable list of west modules to choose from. The host keeps the filter and the selection. */
export function renderModuleList(options: ModuleListOptions) {
  const { filter, selected, disabled = false, onFilter, onSelect } = options;
  const query = filter.trim().toLowerCase();
  const shown = options.items
    .filter(item => [item.name, item.folder].some(text => text?.toLowerCase().includes(query)))
    .sort((a, b) => Number(a.done ?? false) - Number(b.done ?? false) || a.name.localeCompare(b.name, "en"));
  const selectable = shown.filter(item => !item.done);

  const toggle = (name: string) => {
    const next = new Set(selected);
    if (!next.delete(name)) { next.add(name); }
    onSelect(next);
  };

  return html`
    <div class="module-list-toolbar">
      <vscode-textfield placeholder="${panelText("Filter modules…")}" label="${panelText("Filter modules…")}" .value=${live(filter)}
        @input=${(e: Event) => onFilter((e.target as HTMLInputElement).value)}>
        <vscode-icon slot="content-before" name="search"></vscode-icon>
      </vscode-textfield>
      <vscode-button secondary ?disabled=${disabled || selectable.every(item => selected.has(item.name))}
        @click=${() => onSelect(new Set([...selected, ...selectable.map(item => item.name)]))}>${panelText("Select all")}</vscode-button>
      <vscode-button secondary ?disabled=${disabled || selected.size === 0}
        @click=${() => onSelect(new Set())}>${panelText("Clear selection")}</vscode-button>
    </div>
    <div class="module-list">
      ${repeat(shown, item => item.name, item => html`
        <div class="module-list-row">
          ${item.done
            ? html`<vscode-icon name="check"></vscode-icon><span>${item.name}</span>`
            : html`<vscode-checkbox label=${item.name} .checked=${live(selected.has(item.name))} ?disabled=${disabled}
                @change=${() => toggle(item.name)}></vscode-checkbox>`}
          ${item.folder ? html`<span class="module-list-detail module-list-folder" title=${item.folder}>${item.folder}</span>` : nothing}
          <span class="module-list-detail">${item.detail}</span>
        </div>
      `)}
      ${shown.length === 0 ? html`<div class="module-list-row module-list-detail">${panelText("No modules match “{0}”.", filter.trim())}</div>` : nothing}
    </div>
  `;
}
