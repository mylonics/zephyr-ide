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

import { panelText } from "../../webview_shared/panel-text";
import { html, nothing } from "lit";
import { customElement, state } from "lit/decorators.js";
import { ZephyrLitElement } from "../../webview_shared/lit-base";
import { renderEmptyState, renderLoading, renderPageHeader } from "../../webview_shared/page-elements";
import type { ProjectBuildPanelData } from "../project-build-data";

import "./project-section";
import "./build-section";
import "./test-section";

@customElement("project-build-app")
export class ProjectBuildApp extends ZephyrLitElement {
  @state() private _data: ProjectBuildPanelData | undefined;
  /** Build/flash/debug/test action currently in flight, or null when idle. */
  @state() private _activeBuildAction: string | null = null;
  @state() private _statusAnnouncement = "";

  connectedCallback() {
    super.connectedCallback();
    window.addEventListener("message", this._onMessage);
    // Tell the extension host we are ready to receive data.
    this.vscodeApi.postMessage({ command: "ready" });
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    window.removeEventListener("message", this._onMessage);
  }

  private _onMessage = (event: MessageEvent) => {
    const msg = event.data;
    if (msg.command === "updateContent" && msg.data) {
      this._data = msg.data;
      this._statusAnnouncement = panelText("Project details updated");
    } else if (msg.command === "buildActionStatus") {
      if (msg.state === "started") {
        this._activeBuildAction = msg.action ?? null;
      } else if (msg.state === "finished") {
        // Only clear if the finished action matches the active one — guards
        // against late finished events from a previous click.
        if (!msg.action || this._activeBuildAction === msg.action) {
          this._activeBuildAction = null;
        }
      }
    }
  };

  render() {
    const d = this._data;
    return html`
      <div class="container">
        <div class="sr-only" role="status" aria-live="polite">${this._statusAnnouncement}</div>
        ${renderPageHeader({
          title: panelText("Project Details"),
          onOverview: () => this.postCommand("openSetupPanel"),
          actions: d?.projectOptions.length ? this._renderSelectors(d) : undefined,
        })}
        ${!d ? renderLoading()
          : !d.projectOptions.length ? this._renderNoProjects()
            : this._renderProject(d)}
      </div>
    `;
  }

  private _renderSelectors(d: ProjectBuildPanelData) {
    const select = (label: string, options: { value: string; label: string; selected: boolean }[], onChange: (value: string) => void) => html`
      <label class="field">
        <span class="field-label">${label}</span>
        <vscode-single-select @change=${(e: Event) => onChange((e.target as HTMLSelectElement).value)}>
          ${options.map(option => html`<vscode-option value=${option.value} ?selected=${option.selected}>${option.label}</vscode-option>`)}
        </vscode-single-select>
      </label>`;
    return html`
      ${select(panelText("Project"), d.projectOptions.map(({ name, selected }) => ({ value: name, label: name, selected })),
        project => this.postCommand("switchProject", { project }))}
      ${d.buildTestOptions.length ? select(panelText("Build / Test"), d.buildTestOptions,
        selection => this.postCommand("switchBuildOrTest", { selection })) : nothing}`;
  }

  private _renderNoProjects() {
    return renderEmptyState("project", panelText("No Projects Yet"), {
      text: panelText("Create a project to configure builds, flash targets, and debug settings."),
      actions: html`
        <vscode-button icon="new-folder" @click=${() => this.postCommand("createProject")}>${panelText("Create Project")}</vscode-button>
        <vscode-button secondary icon="add" @click=${() => this.postCommand("addProject")}>${panelText("Add Existing Project")}</vscode-button>`,
    });
  }

  private _renderProject(d: ProjectBuildPanelData) {
    const project = d.selectedProject ?? "";
    return html`
      ${d.projectInfo ? html`
        <project-section
          .projectInfo=${d.projectInfo}
          .projectVars=${d.projectVars}
          .variableCommands=${d.variableCommands}
        ></project-section>` : nothing}
      ${d.buildDetails ? html`
        <build-section
          .buildDetails=${d.buildDetails}
          .buildVars=${d.buildVars}
          .isActive=${d.isBuildActive}
          .projectName=${project}
          .variableCommands=${d.variableCommands}
          .activeAction=${this._activeBuildAction}
        ></build-section>` : nothing}
      ${d.testDetails ? html`
        <test-section .testDetails=${d.testDetails} .projectName=${project} .activeAction=${this._activeBuildAction}></test-section>` : nothing}
      ${d.projectInfo && !d.buildTestOptions.length ? renderEmptyState("tools", panelText("No Builds or Tests Yet"), {
        text: panelText("Add a build to compile the project for a board, or a test to run it with Twister."),
        actions: html`
          <vscode-button icon="add" @click=${() => this.postCommand("addBuild", { project })}>${panelText("Add Build")}</vscode-button>
          <vscode-button secondary icon="beaker" @click=${() => this.postCommand("addTest", { project })}>${panelText("Add Test")}</vscode-button>`,
      }) : nothing}
    `;
  }
}
