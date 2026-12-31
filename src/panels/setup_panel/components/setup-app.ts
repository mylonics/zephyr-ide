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
import {
  clickOnKey,
  renderActionCard,
  renderBadge,
  renderEmptyState,
  renderIcon,
  renderLoading,
  renderNotice,
  renderPageHeader,
} from "../../webview_shared/page-elements";
import type {
  SetupPanelData,
  ActiveWorkspaceData,
  WorkspaceListItem,
  ProjectListItem,
} from "../setup-panel-data";

@customElement("setup-app")
export class SetupApp extends ZephyrLitElement {
  @state() private _data: SetupPanelData | undefined;
  // Tracks paths/project names with an in-flight destructive action so the
  // matching row can disable its trash button until the extension responds
  // (modal resolved + state refresh sent back).
  @state() private _pendingWorkspaceDeletes = new Set<string>();
  @state() private _pendingProjectRemoves = new Set<string>();
  @state() private _statusAnnouncement = "";

  connectedCallback() {
    super.connectedCallback();
    window.addEventListener("message", this._onMessage);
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
      this._statusAnnouncement = panelText("Overview updated");
      // A fresh data snapshot means any in-flight destructive action has
      // resolved (success or cancel) — clear pending markers so rows reset.
      if (this._pendingWorkspaceDeletes.size) { this._pendingWorkspaceDeletes = new Set(); }
      if (this._pendingProjectRemoves.size) { this._pendingProjectRemoves = new Set(); }
    }
  };

  private _deleteWorkspace(path: string, name: string) {
    if (this._pendingWorkspaceDeletes.has(path)) { return; }
    this._pendingWorkspaceDeletes = new Set(this._pendingWorkspaceDeletes).add(path);
    this.postCommand("deleteWorkspace", { path, name });
  }

  private _removeProject(name: string) {
    if (this._pendingProjectRemoves.has(name)) { return; }
    this._pendingProjectRemoves = new Set(this._pendingProjectRemoves).add(name);
    this.postCommand("removeProject", { name });
  }

  render() {
    const header = renderPageHeader({
      title: panelText("Zephyr IDE Overview"),
      subtitle: panelText("Your development environment at a glance"),
    });
    if (!this._data) {
      return html`<div class="container">${header}${renderLoading()}</div>`;
    }

    const d = this._data;
    // Show workspace list when no workspace is active but known workspaces exist
    const promoteWorkspaceList = d.activeWorkspace === undefined && d.hasWorkspaces;

    return html`
      <div class="container">
        <div class="sr-only" role="status" aria-live="polite">${this._statusAnnouncement}</div>
        ${header}
        ${this._renderReadiness(d)}
        ${this._renderSetupSteps(d, promoteWorkspaceList)}
        ${this._renderActiveWorkspace(d.activeWorkspace)}
        ${promoteWorkspaceList ? this._renderWorkspaceList(d) : nothing}
        ${this._renderProjectList(d)}
        ${this._renderQuickActions(d)}
        ${!promoteWorkspaceList ? this._renderWorkspaceList(d) : nothing}
        ${this._renderDocsLinks()}
      </div>
    `;
  }

  // ---------------------------------------------------------------------------
  // Readiness and setup steps
  // ---------------------------------------------------------------------------

  private _renderReadiness(d: SetupPanelData) {
    const remaining = [d.toolsReady, d.workspaceInitialized, d.sdkReady].filter(ready => !ready).length;
    if (remaining === 0) {
      return renderNotice("success", panelText("Environment Ready — Host tools, workspace, and SDK are configured."));
    }

    const parts: string[] = [];
    if (!d.toolsReady) { parts.push(panelText("set up Host Tools")); }
    if (!d.workspaceInitialized) {
      parts.push(d.activeWorkspace ? panelText("initialize Workspace") : panelText("select a Workspace"));
    }
    if (!d.sdkReady) { parts.push(panelText("install SDK")); }
    parts[0] = parts[0].charAt(0).toUpperCase() + parts[0].slice(1);

    return renderNotice("warning", panelText("{0} of 3 steps remaining — {1} to start building.", remaining, parts.join(", ")));
  }

  private _renderSetupSteps(d: SetupPanelData, promoteWorkspaceList: boolean) {
    if (d.toolsReady && d.sdkReady && d.workspaceInitialized) { return nothing; }

    const done: unknown[] = [];
    const steps: unknown[] = [];
    const addStep = (icon: string, title: string, status: string, description: string, command: string, disabled = false) => {
      steps.push(renderActionCard({
        icon, title, description, disabled,
        before: html`<span class="step-number">${steps.length + 1}</span>`,
        status: renderBadge(status, "warning"),
        onClick: () => this.postCommand(command),
      }));
    };

    if (d.toolsReady) {
      done.push(this._renderDoneStep(panelText("Host Tools"), "openHostToolsPanel"));
    } else {
      addStep("tools", panelText("Host Tools"), panelText("Setup Required"),
        panelText("Install and verify build tools, compilers, and utilities required for Zephyr development."),
        "openHostToolsPanel");
    }

    // The active workspace and the list of known workspaces have their own section.
    if (!d.workspaceInitialized && !d.activeWorkspace && !promoteWorkspaceList) {
      if (d.folderOpen) {
        addStep("root-folder", panelText("West Workspace"), panelText("Setup Required"),
          panelText("Set up a west workspace to initialize your Zephyr development environment."),
          "openWorkspacePanel");
      } else {
        addStep("folder-opened", panelText("Open Folder"), panelText("No Folder Open"),
          panelText("Open a folder to get started with Zephyr development."),
          "openFolder");
      }
    }

    if (d.sdkReady) {
      done.push(this._renderDoneStep(panelText("Zephyr SDK"), "openSDKPanel"));
    } else {
      addStep("package", panelText("Zephyr SDK"),
        d.hasValidSetupState ? panelText("Setup Required") : panelText("Workspace Required"),
        panelText("Install and manage Zephyr SDK for different architectures and toolchains. Requires west workspace."),
        "openSDKPanel", !d.hasValidSetupState);
    }

    return html`
      <div class="card-stack">
        ${done.length ? html`<div class="chip-list">${done}</div>` : nothing}
        ${steps}
      </div>`;
  }

  private _renderDoneStep(label: string, command: string) {
    return html`
      <button type="button" class="chip tone-success" title=${panelText("{0} installed and ready", label)} @click=${() => this.postCommand(command)}>
        ${renderIcon("check")}${label}
      </button>`;
  }

  // ---------------------------------------------------------------------------
  // Workspaces
  // ---------------------------------------------------------------------------

  private _renderActiveWorkspace(ws: ActiveWorkspaceData | undefined) {
    if (!ws) { return nothing; }
    return html`
      <section class="section">
        <div class="section-header"><h2>${panelText("Active Workspace")}</h2></div>
        <div class="card card-row card-action is-active" role="button" tabindex="0"
          aria-label=${panelText("Open workspace {0}", ws.name)}
          @click=${() => this.postCommand("openWorkspacePanelForPath", { path: ws.path })} @keydown=${clickOnKey}>
          <div class="card-row-info">
            <div class="card-title">
              ${renderIcon("root-folder-opened")}${ws.name}
              ${ws.isInitialized ? renderBadge(panelText("Active"), "info") : renderBadge(panelText("Setup Required"), "warning")}
            </div>
            <div class="card-row-detail">
              ${ws.version ? html`<span>${panelText("Zephyr")} ${ws.version}</span>` : nothing}
              <span>${ws.path}</span>
              ${this._renderWorkspaceBadges(ws)}
              ${ws.hasSdk ? renderBadge("SDK", "success", { title: panelText("{0} installed and ready", panelText("Zephyr SDK")) }) : nothing}
            </div>
          </div>
          <vscode-button secondary @click=${(e: Event) => { e.stopPropagation(); this.postCommand("deactivateWorkspace"); }}>${panelText("Deactivate Workspace")}</vscode-button>
        </div>
      </section>`;
  }

  private _renderWorkspaceBadges(ws: { hasPythonEnv: boolean; hasWestUpdated: boolean }) {
    return html`
      ${ws.hasPythonEnv ? renderBadge(panelText("venv"), "success", { title: panelText("Python environment ready") }) : nothing}
      ${ws.hasWestUpdated ? renderBadge(panelText("west"), "success", { title: panelText("West updated") }) : nothing}`;
  }

  private _renderWorkspaceList(d: SetupPanelData) {
    // The active workspace has its own section.
    const workspaces = d.activeWorkspace ? d.workspaces.filter(ws => !ws.isActive) : d.workspaces;

    return html`
      <section class="section">
        <div class="section-header">
          <h2>${d.activeWorkspace ? panelText("Other West Workspaces") : panelText("West Workspaces")}</h2>
          ${d.activeWorkspace || d.hasWorkspaces ? html`
            <vscode-button secondary icon="add" @click=${() => this.postCommand("createNewWestWorkspace")}>${panelText("New Workspace")}</vscode-button>` : nothing}
        </div>
        ${workspaces.length ? html`<div class="card-stack">${workspaces.map(ws => this._renderWorkspaceRow(ws))}</div>`
          : d.activeWorkspace ? html`<p class="empty-hint">${panelText("No additional workspaces registered.")}</p>`
            : renderEmptyState("root-folder", panelText("No Workspaces Yet"), {
              text: panelText("Set up a west workspace to get started with Zephyr development."),
              actions: html`<vscode-button @click=${() => this.postCommand("openWorkspacePanel")}>${panelText("Set Up Workspace")}</vscode-button>`,
            })}
      </section>`;
  }

  private _renderWorkspaceRow(ws: WorkspaceListItem) {
    return html`
      <div class="card card-row card-action" role="button" tabindex="0"
        aria-label=${panelText("Open workspace {0}", ws.name)}
        @click=${() => this.postCommand("openWorkspacePanelForPath", { path: ws.path })} @keydown=${clickOnKey}>
        <div class="card-row-info">
          <div class="card-title">${renderIcon("root-folder")}${ws.name}</div>
          <div class="card-row-detail">
            <span>${ws.description}</span>
            <span>${ws.path}</span>
            ${this._renderWorkspaceBadges(ws)}
          </div>
        </div>
        ${this._renderRemoveButton(panelText("Remove from registry"), this._pendingWorkspaceDeletes.has(ws.path), () => this._deleteWorkspace(ws.path, ws.name))}
      </div>`;
  }

  private _renderRemoveButton(title: string, pending: boolean, onRemove: () => void) {
    return html`
      <vscode-button icon-only icon=${pending ? "loading" : "trash"} ?icon-spin=${pending} ?disabled=${pending}
        title=${pending ? panelText("Removing…") : title}
        @click=${(e: Event) => { e.stopPropagation(); onRemove(); }}></vscode-button>`;
  }

  // ---------------------------------------------------------------------------
  // Projects
  // ---------------------------------------------------------------------------

  private _renderProjectList(d: SetupPanelData) {
    const hasProjects = d.projects.length > 0;
    const actions = html`
      <vscode-button ?secondary=${hasProjects} icon="new-folder" @click=${() => this.postCommand("createProject")}>${panelText("Create Project")}</vscode-button>
      <vscode-button secondary icon="add" @click=${() => this.postCommand("addProject")}>${panelText("Add Existing Project")}</vscode-button>`;
    return html`
      <section class="section">
        <div class="section-header">
          <h2>${panelText("Projects")}</h2>
          ${hasProjects ? html`<div class="button-row">${actions}</div>` : nothing}
        </div>
        ${hasProjects ? html`<div class="card-stack">${d.projects.map(p => this._renderProjectRow(p))}</div>`
          : renderEmptyState("project", panelText("No Projects Yet"), {
            text: panelText("Create a project to configure builds, flash targets, and debug settings."),
            actions,
          })}
      </section>`;
  }

  private _renderProjectRow(project: ProjectListItem) {
    const { name, isActive, buildCount } = project;
    return html`
      <div class="card card-row card-action ${isActive ? "is-active" : ""}" role="button" tabindex="0"
        aria-label=${panelText("Open project {0}", name)}
        @click=${() => this.postCommand("openProject", { project: name })} @keydown=${clickOnKey}>
        <div class="card-row-info">
          <div class="card-title">
            ${renderIcon("project")}${name}
            ${isActive ? renderBadge(panelText("Active"), "info") : nothing}
            ${buildCount > 0 ? html`<span class="hint">${buildCount === 1 ? panelText("1 build") : panelText("{0} builds", buildCount)}</span>` : nothing}
          </div>
        </div>
        ${this._renderRemoveButton(panelText("Remove project"), this._pendingProjectRemoves.has(name), () => this._removeProject(name))}
      </div>`;
  }

  // ---------------------------------------------------------------------------
  // Quick actions and links
  // ---------------------------------------------------------------------------

  private _renderQuickActions(d: SetupPanelData) {
    return html`
      <section class="section">
        <div class="section-header"><h2>${panelText("Quick Actions")}</h2></div>
        <div class="card-grid">
          ${renderActionCard({
            icon: "tools",
            title: panelText("Host Tools"),
            status: d.toolsReady ? renderBadge(panelText("Ready"), "success") : renderBadge(panelText("Setup Required"), "warning"),
            description: panelText("Install and verify build tools, compilers, and utilities for Zephyr development."),
            onClick: () => this.postCommand("openHostToolsPanel"),
          })}
          ${renderActionCard({
            icon: "package",
            title: panelText("Zephyr SDK"),
            status: d.sdkReady ? renderBadge(panelText("Installed"), "success") : renderBadge(panelText("Not Installed"), "warning"),
            description: d.sdkReady
              ? panelText("View installed SDK toolchains and install additional target architectures.")
              : panelText("Download and install Zephyr SDK toolchains for target architectures."),
            onClick: () => this.postCommand("openSDKPanel"),
          })}
          ${renderActionCard({
            icon: "sync",
            title: panelText("West Update"),
            status: d.westUpdated ? renderBadge(panelText("Updated"), "success") : renderBadge(panelText("Not Updated"), "warning"),
            description: panelText("Fetch and update Zephyr modules and dependencies defined in the west manifest."),
            onClick: () => this.postCommand("westUpdate"),
          })}
          ${renderActionCard({
            icon: "chip",
            title: panelText("Runner Profiles"),
            description: panelText("Create and manage reusable flash, debug, and attach profiles for your builds."),
            onClick: () => this.postCommand("openRunnerProfilePanel"),
          })}
          ${renderActionCard({
            icon: "json",
            title: panelText("Zephyr IDE Manager"),
            description: panelText("Manage zephyr-ide.json requirements including blobs, pip packages, sample projects, and install workflows."),
            onClick: () => this.postCommand("openZephyrIDEManager"),
          })}
          ${renderActionCard({
            icon: "gear",
            title: panelText("Settings"),
            description: panelText("Configure global directory, toolchain paths, virtual environment, and extension behavior."),
            onClick: () => this.postCommand("openSettingsPanel"),
          })}
        </div>
      </section>`;
  }

  private _renderDocsLinks() {
    const link = (icon: string, text: string, url: string) =>
      html`<a href=${url} target="_blank" rel="noopener noreferrer">${renderIcon(icon)}${text}</a>`;
    return html`
      <footer class="docs-links">
        ${link("book", panelText("Documentation"), "https://zephyr-ide.mylonics.com")}
        ${link("rocket", panelText("Getting Started"), "https://docs.zephyrproject.org/latest/develop/getting_started/index.html")}
        ${link("tools", panelText("West Docs"), "https://docs.zephyrproject.org/latest/develop/west/index.html")}
        ${link("issues", panelText("Report Issues"), "https://github.com/mylonics/zephyr-ide/issues")}
      </footer>`;
  }
}
