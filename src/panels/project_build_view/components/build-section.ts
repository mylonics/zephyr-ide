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

import { panelParts, panelText } from "../../webview_shared/panel-text";
import { html, nothing } from "lit";
import { live } from "lit/directives/live.js";
import { customElement, property } from "lit/decorators.js";
import { renderBadge, renderIcon } from "../../webview_shared/page-elements";
import { renderTextList } from "../../webview_shared/text-list";
import type { WebviewBuildDetails, WebviewSlotBind, WebviewVariableCommandInfo } from "../project-build-data";
import { CollapsibleSectionsElement } from "./collapsible-sections";

import "./config-file-group";
import "./variables-table";

@customElement("build-section")
export class BuildSection extends CollapsibleSectionsElement {
  @property({ type: Object }) buildDetails!: WebviewBuildDetails;
  @property({ type: Object }) buildVars: Record<string, string> = {};
  @property({ type: Boolean }) isActive = false;
  @property() projectName = "";
  @property({ type: Array }) variableCommands: WebviewVariableCommandInfo[] = [];
  /**
   * Build/flash/debug action currently in flight (or null when idle). When
   * set, the matching button shows a spinner and all of them are disabled to
   * prevent overlapping commands.
   */
  @property() activeAction: string | null = null;

  /** Post a command for this build. */
  private _post(command: string, data: Record<string, string> = {}) {
    this.postCommand(command, { project: this.projectName, build: this.buildDetails.name, ...data });
  }

  private _renderAction(action: string, icon: string, label: string, primary = false) {
    const running = this.activeAction === action;
    return html`
      <vscode-button ?secondary=${!primary} icon=${running ? "loading" : icon} ?icon-spin=${running} ?disabled=${this.activeAction !== null}
        title=${running ? panelText("{0} in progress…", label) : label} @click=${() => this._post(action)}>${label}</vscode-button>`;
  }

  private _renderBuildArgs(title: string, kind: "west" | "cmake", args: string[]) {
    return html`
      <h3>${title}</h3>
      ${renderTextList({
        label: title,
        placeholder: panelText("Add {0} argument…", kind === "cmake" ? "CMake" : "west"),
        values: args,
        onChange: (index, value) => this._post(value ? "upsertBuildArg" : "removeBuildArg", { kind, index: String(index), ...(value ? { value } : {}) }),
        onAdd: value => this._post("upsertBuildArg", { kind, index: "-1", value }),
      })}`;
  }

  // --- Build log ---

  private _renderLogging(b: WebviewBuildDetails) {
    const update = (key: string, value: unknown) => this.vscodeApi.postMessage({ command: "updateBuildLogSetting", build: b.name, key, value });
    return html`
      <vscode-checkbox .checked=${live(b.saveBuildLog)} @change=${(e: Event) => update("saveBuildLog", (e.target as HTMLInputElement).checked)}>
        ${panelText("Save build output to a log file")}
      </vscode-checkbox>
      <div class="input-row">
        <span class="field-label">${panelText("Log directory")}</span>
        <vscode-textfield label=${panelText("Log directory")} .value=${live(b.buildLogDir)} placeholder="logs" ?disabled=${!b.saveBuildLog}
          @change=${(e: Event) => update("buildLogDir", (e.target as HTMLInputElement).value)}></vscode-textfield>
      </div>
      <p class="hint">${panelText("Saved in this build's zephyr-ide.json configuration. Each build writes stdout and stderr to a timestamped file while keeping terminal output. The directory defaults to logs, relative to the workspace root; absolute paths are supported. Keep logs outside the build directory so pristine builds do not delete them.")}</p>`;
  }

  // --- Runner profile ---

  private _renderRunnerProfile(b: WebviewBuildDetails) {
    const { flash, debug, attach, buildDebug } = b.slotBinds;
    return html`
      <p class="hint">
        ${panelParts(panelText("A Runner Profile bundles three slot binds ({0}, {1}, {2}) for this build. Each bind picks Auto (runners.yaml), a Zephyr runner with extra args, or a launch.json entry (debug / attach only). Per-build override args are appended after the profile's runner args."),
          html`<strong>${panelText("flash")}</strong>`, html`<strong>${panelText("debug")}</strong>`, html`<strong>${panelText("attach")}</strong>`)}
      </p>
      <div class="card-header">
        <h3 class="card-title">
          ${panelText("Active profile")}: ${b.activeProfile ?? panelText("(none — using runners.yaml defaults)")}
          ${b.activeProfile && b.activeProfileScope === "local" ? renderBadge(panelText("Local"), "warning", { title: panelText("Local override — not committed to zephyr-ide.json") }) : nothing}
        </h3>
        <div class="button-row">
          <vscode-button secondary icon="chip" title="${panelText("Select a named Runner Profile (stored as local override; does not modify zephyr-ide.json)")}"
            @click=${() => this._post("selectActiveProfile")}>${panelText("Select Profile…")}</vscode-button>
          <vscode-button secondary icon="target" title="${panelText("Set a local per-slot runner without using a profile (stored locally, not committed)")}"
            @click=${() => this._post("selectLocalBind")}>${panelText("Local Bind…")}</vscode-button>
          <vscode-button secondary @click=${() => this.postCommand("openRunnerProfilePanel")}>${panelText("Runner Profiles")}</vscode-button>
        </div>
      </div>
      <table class="data-table">
        <tbody>
          ${this._renderSlot(flash, panelText("Flash"), "zap")}
          ${buildDebug ? this._renderSlot(buildDebug, panelText("Build and Debug"), "debug-all") : nothing}
          ${this._renderSlot(debug, panelText("Debug"), "debug-alt")}
          ${this._renderSlot(attach, panelText("Attach"), "debug-console")}
        </tbody>
      </table>
      ${this._renderRunnersYaml(b.runnersYamlHint)}`;
  }

  private _renderSlot(slot: WebviewSlotBind, label: string, icon: string) {
    const canOverride = slot.kind === "west-flash" || slot.kind === "west-debug";
    return html`
      <tr>
        <td><span class="slot-name">${renderIcon(icon)}${label}</span></td>
        <td class="is-main">
          ${slot.label}
          ${slot.localOverride !== undefined ? renderBadge(panelText("Local"), "warning", { title: panelText("Local bind — not committed; use Local Bind… to change or clear") }) : nothing}
          ${slot.hasOverride ? renderBadge(panelText("Override"), "info", { title: panelText("Per-build extra args override") }) : nothing}
        </td>
        <td>
          ${slot.localOverride !== undefined ? html`
            <vscode-button icon-only icon="discard" title="${panelText("Clear local bind — revert {0} to profile / runners.yaml default", label)}"
              @click=${() => this._post("clearLocalBind", { slot: slot.slot })}></vscode-button>` : nothing}
          ${canOverride ? html`
            <vscode-button icon-only icon=${slot.hasOverride ? "edit" : "add"}
              title=${slot.hasOverride ? panelText("Edit extra args (current: {0})", slot.overrideExtraArgs) : panelText("Add per-build extra args")}
              @click=${() => this._post("setBindExtraArgs", { slot: slot.slot }) /* Without a value the extension asks for it. */}></vscode-button>` : nothing}
          ${canOverride && slot.hasOverride ? html`
            <vscode-button icon-only icon="discard" title="${panelText("Clear per-build override")}"
              @click=${() => this._post("setBindExtraArgs", { slot: slot.slot, value: "" })}></vscode-button>` : nothing}
        </td>
      </tr>`;
  }

  private _renderRunnersYaml(hint: WebviewBuildDetails["runnersYamlHint"]) {
    if (!hint) { return nothing; }
    return html`
      <h3>${panelText("runners.yaml defaults")} <span class="hint">${panelText("(read-only, from last build)")}</span></h3>
      <dl class="detail-list">
        <dt>${panelText("Flash")}</dt><dd>${hint.flashRunner ?? "—"}</dd>
        <dt>${panelText("Debug")}</dt><dd>${hint.debugRunner ?? "—"}</dd>
        <dt>${panelText("Available")}</dt><dd>${hint.availableRunners.join(", ") || "—"}</dd>
        ${hint.sysbuildImage ? html`<dt>${panelText("Sysbuild image")}</dt><dd>${hint.sysbuildImage}</dd>` : nothing}
        <dt>${panelText("File")}</dt>
        <dd><button type="button" class="link-button" title="${panelText("Open runners.yaml in editor")}"
          @click=${() => this.postCommand("openFile", { file: hint.runnersYamlPath })}>${hint.runnersYamlPath}</button></dd>
      </dl>`;
  }

  render() {
    const b = this.buildDetails;
    if (!b) { return nothing; }

    const boardDir = b.relBoardDir || b.relBoardSubDir;
    return html`
      <section class="card card-flush">
        <div class="card-header">
          <h2 class="card-title">
            ${renderIcon("tools")}${b.name}
            ${this.isActive ? renderBadge(panelText("Active"), "info") : renderBadge(panelText("Inactive"))}
          </h2>
          <div class="button-row">
            ${this._renderAction("build", "play", panelText("Build"), true)}
            ${this._renderAction("buildPristine", "debug-rerun", panelText("Build Pristine"))}
            ${this._renderAction("flash", "zap", panelText("Flash"))}
            ${this._renderAction("debug", "debug-alt", panelText("Debug"))}
            ${this._renderAction("runDashboard", "dashboard", panelText("Build Dashboard"))}
            <vscode-button icon-only icon="trash" title="${panelText("Remove Build")}" ?disabled=${this.activeAction !== null}
              @click=${() => this._post("removeBuild")}></vscode-button>
          </div>
        </div>
        <dl class="detail-list">
          <dt>${panelText("Board")}</dt><dd>${b.boardDisplayName}</dd>
          ${boardDir ? html`
            <dt>${panelText("Board directory")}</dt>
            <dd><button type="button" class="link-button" @click=${() => this.postCommand("openFolder", { file: b.resolvedBoardPath ?? boardDir })}>${boardDir}</button></dd>` : nothing}
          <dt>${panelText("Optimization")}</dt><dd>${b.compilerOptimization ?? panelText("not set")}</dd>
        </dl>

        ${this.renderSection("config", panelText("Configuration Files"),
          panelText("{0} Kconfig, {1} overlay", b.confFiles.config.length, b.confFiles.overlay.length),
          () => html`<config-file-group .buildName=${b.name} .files=${b.confFiles}></config-file-group>`, true)}
        ${this.renderSection("args", panelText("Build Arguments"), `${b.westBuildArgs.length} west, ${b.westBuildCMakeArgs.length} CMake`,
          () => html`
            ${this._renderBuildArgs(panelText("West Build Arguments"), "west", b.westBuildArgs)}
            ${this._renderBuildArgs(panelText("CMake Arguments"), "cmake", b.westBuildCMakeArgs)}`)}
        ${this.renderSection("logging", panelText("Build Output Logging"), b.saveBuildLog ? panelText("Enabled") : panelText("Disabled"),
          () => this._renderLogging(b))}
        ${this.renderSection("variables", panelText("Variables"), panelText("{0} set", Object.keys(this.buildVars ?? {}).length),
          () => html`<variables-table .projectName=${this.projectName} .buildName=${b.name} .vars=${this.buildVars} .commands=${this.variableCommands}></variables-table>`)}
        ${this.renderSection("runners", panelText("Runner Profile"), b.activeProfile ?? panelText("None"),
          () => this._renderRunnerProfile(b))}
      </section>
    `;
  }
}
