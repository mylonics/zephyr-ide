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

import { panelText, panelParts } from "../../webview_shared/panel-text";
import { html } from "lit";
import { customElement, property } from "lit/decorators.js";
import { ZephyrLitElement } from "../../webview_shared/lit-base";
import type { WebviewVariableCommandInfo } from "../project-build-data";

@customElement("variables-help")
export class VariablesHelp extends ZephyrLitElement {
  @property({ type: Array }) commands: WebviewVariableCommandInfo[] = [];

  private get _builtInCommands() {
    return this.commands.filter(c =>
      !c.command.includes("get-active-project-variable") &&
      !c.command.includes("get-active-build-variable") &&
      !c.command.includes("get-zephyr-ide-json-variable"),
    );
  }

  private get _customVarCommands() {
    return this.commands.filter(c =>
      c.command.includes("get-active-project-variable") ||
      c.command.includes("get-active-build-variable") ||
      c.command.includes("get-zephyr-ide-json-variable"),
    );
  }

  private _renderTable(commands: WebviewVariableCommandInfo[]) {
    return html`
      <table class="data-table">
        <thead><tr><th>${panelText("Variable")}</th><th>${panelText("Description")}</th></tr></thead>
        <tbody>${commands.map(({ command, description }) => html`<tr><td><code>${command}</code></td><td>${description}</td></tr>`)}</tbody>
      </table>
    `;
  }

  render() {
    return html`
      <div class="variables-help">
        <p>
          ${panelParts(panelText("Zephyr IDE exposes project and build information as VS Code command variables. Use them in {0} and {1} with the {2} syntax."),
            html`<code>launch.json</code>`, html`<code>tasks.json</code>`, html`<code>\${command:...}</code>`)}
        </p>

        <h3>${panelText("Built-in Variables")}</h3>
        ${this._renderTable(this._builtInCommands)}

        <h3>${panelText("Example: launch.json")}</h3>
        <pre><code>{
  "version": "0.2.0",
  "configurations": [
    {
      "name": "Zephyr IDE: Debug",
      "type": "cortex-debug",
      "request": "launch",
      "gdbPath": "\${command:zephyr-ide.get-gdb-path}",
      "executable": "\${command:zephyr-ide.get-zephyr-elf}"
    }
  ]
}</code></pre>

        <h3>${panelText("Custom Variables")}</h3>
        <p>
          ${panelText("Define custom key-value pairs in the project or build variable tables and reference them with these commands.")}
        </p>
        ${this._renderTable(this._customVarCommands)}

        <h3>${panelText("Example: tasks.json")}</h3>
        <pre><code>{
  "version": "2.0.0",
  "inputs": [
    {
      "id": "myProjectVar",
      "type": "command",
      "command": "zephyr-ide.get-active-project-variable",
      "args": "my_var"
    },
    {
      "id": "myBuildVar",
      "type": "command",
      "command": "zephyr-ide.get-active-build-variable",
      "args": "bmp_port"
    }
  ]
}</code></pre>

        <h3>${panelText("Example: launch.json using custom variables")}</h3>
        <pre><code>{
  "version": "0.2.0",
  "configurations": [
    {
      "name": "My Custom Debug",
      "type": "cortex-debug",
      "request": "launch",
      "BMPGDBSerialPort": "\${input:myBuildVar}",
      "executable": "\${command:zephyr-ide.get-zephyr-elf}"
    }
  ]
}</code></pre>
      </div>
    `;
  }
}
