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
import "@vscode-elements/elements/dist/vscode-textfield/index.js";
import { html } from "lit";
import { live } from "lit/directives/live.js";
import { panelText } from "./panel-text";

export interface TextListOptions {
  /** Names the fields for screen readers. */
  label: string;
  /** Shown in the empty field at the end. */
  placeholder: string;
  values: string[];
  /** Called with an empty value to remove the item. */
  onChange: (index: number, value: string) => void;
  onAdd: (value: string) => void;
}

/** An editable list of texts, for example the arguments of a command. */
export function renderTextList({ label, placeholder, values, onChange, onAdd }: TextListOptions) {
  const add = (e: Event) => {
    const field = e.target as HTMLInputElement;
    const value = field.value.trim();
    field.value = "";
    if (value) { onAdd(value); }
  };
  // Leaving the field already added its text, so what is left to do is to start the next one.
  const focusField = (e: Event) => (e.target as HTMLElement).closest(".input-row")?.querySelector("vscode-textfield")?.focus();
  return html`
    <div class="input-rows">
      ${values.map((value, i) => html`
        <div class="input-row">
          <vscode-textfield label=${label} .value=${live(value)} @change=${(e: Event) => onChange(i, (e.target as HTMLInputElement).value.trim())}></vscode-textfield>
          <vscode-button icon-only icon="trash" title="${panelText("Remove")}" @click=${() => onChange(i, "")}></vscode-button>
        </div>`)}
      <div class="input-row">
        <vscode-textfield label=${placeholder} placeholder=${placeholder} @change=${add}></vscode-textfield>
        <vscode-button icon-only icon="add" title="${panelText("Add")}" @click=${focusField}></vscode-button>
      </div>
    </div>`;
}
