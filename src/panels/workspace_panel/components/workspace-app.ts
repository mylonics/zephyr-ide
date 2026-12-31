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
import { html, nothing } from 'lit';
import { live } from 'lit/directives/live.js';
import { customElement, state } from 'lit/decorators.js';
import { ZephyrLitElement } from '../../webview_shared/lit-base';
import type {
  WorkspacePanelData,
  SetupProgressData,
  SetupProgressStep,
  WorkspacePanelCommand,
  WestModulesData,
} from '../workspace-panel-data';
import type { WestModule } from '../../../setup_utilities/modules';
import { shortRevision } from '../../../utilities/west-revision';
import { renderModuleList } from '../../webview_shared/module-list';
import { indentLines, isDirty, keepEdits, onContent, onError, reload, type WestYmlDraft } from '../west-yml-draft';
import { addProject, changeProject, checkWestManifest, manifestProjects, removeProject, setModules, setRevision, type ManifestProject } from '../west-manifest';

@customElement('workspace-app')
export class WorkspaceApp extends ZephyrLitElement {
  @state() private _data?: WorkspacePanelData;
  @state() private _westYml: WestYmlDraft = { text: '' };
  /** The last edit on the Projects tab could not be written to the text. */
  @state() private _westYmlEditFailed = false;
  /** After Esc, Tab leaves the text editor instead of indenting. */
  private _tabMovesFocus = false;
  @state() private _modules?: WestModulesData;
  @state() private _moduleFilter = '';
  @state() private _selectedModules: Set<string> = new Set();
  @state() private _readingModules = false;
  @state() private _updatingModules = false;
  @state() private _progressData?: SetupProgressData;
  @state() private _workspaceSetupActive = false;
  @state() private _statusAnnouncement = '';

  /** The west workspace that `_modules` belongs to. */
  private _modulesPath?: string;
  private _dismissTimer: ReturnType<typeof setTimeout> | null = null;

  connectedCallback() {
    super.connectedCallback();
    window.addEventListener('message', this._onMessage);
    this._send('ready');
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    window.removeEventListener('message', this._onMessage);
    if (this._dismissTimer) { clearTimeout(this._dismissTimer); }
  }

  private _onMessage = (e: MessageEvent) => {
    const msg = e.data;
    switch (msg.command) {
      case 'updateContent':
        this._data = msg.data as WorkspacePanelData;
        this._statusAnnouncement = panelText("Workspace panel updated");
        if (!this._progressData ||
          this._progressData.type === 'complete' ||
          this._progressData.type === 'failed') {
          this._workspaceSetupActive = false;
        }
        this._loadModules(this._data);
        break;
      case 'westModules':
        this._readingModules = false;
        this._modules = msg.data as WestModulesData;
        this._selectedModules = new Set(this._modules.modules?.filter(module => this._selectedModules.has(module.name) && !module.matches).map(module => module.name));
        break;
      case 'westModulesUpdated':
        this._updatingModules = false;
        break;
      case 'westYmlContent':
        this._westYml = typeof msg.content === 'string'
          ? onContent(this._westYml, msg.content)
          : onError(this._westYml, String(msg.error));
        break;
      case 'westModulesPicked':
        this._editWestYml(text => setModules(text, msg.project, msg.modules));
        break;
      case 'westProjectAdded':
        this._editWestYml(text => addProject(text, msg.project));
        break;
      case 'westProjectChanged':
        this._editWestYml(text => changeProject(text, msg.name, msg.change));
        break;
      case 'workspaceSetupProgress':
        this._handleProgress(msg.data as SetupProgressData);
        break;
    }
  };

  // ── Progress ──────────────────────────────────────────────

  private _handleProgress(data: SetupProgressData) {
    if (data.type === 'start' || data.type === 'step-update') {
      this._workspaceSetupActive = true;
    } else if (data.type === 'complete' || data.type === 'failed') {
      this._workspaceSetupActive = false;
    } else if (!this._workspaceSetupActive) {
      return;
    }
    this._progressData = data;
    // Note: previously auto-dismissed after 2s on completion; that hid
    // important final state (especially failures the user may have missed).
    // The user must now explicitly dismiss via the close button.
    if (this._dismissTimer) { clearTimeout(this._dismissTimer); this._dismissTimer = null; }
  }

  private _dismissProgress() {
    this._progressData = undefined;
    if (this._dismissTimer) { clearTimeout(this._dismissTimer); this._dismissTimer = null; }
  }

  // ── Commands ──────────────────────────────────────────────

  private _send(cmd: WorkspacePanelCommand, extras?: Record<string, unknown>) {
    this.vscodeApi.postMessage({ command: cmd, ...(extras ?? {}) });
  }

  private _sendWorkspaceSetup(cmd: WorkspacePanelCommand) {
    // "Mark as complete" completes synchronously on the extension side and
    // doesn't emit setup-progress events; don't show the initializing overlay.
    if (cmd !== 'markWorkspaceComplete' && cmd !== 'markWorkspaceCompleteExternal') {
      this._workspaceSetupActive = true;
    }
    this._send(cmd);
  }

  private _saveWestYml(update: boolean) {
    this._send('saveWestYml', { content: this._westYml.text, base: this._westYml.saved, update });
  }

  private _activateWorkspace(path: string) {
    this._send('activateWorkspace', { path });
  }

  // ── Modules ───────────────────────────────────────────────

  /** Listing the modules runs west, so ask only when another workspace is shown. */
  private _loadModules(data: WorkspacePanelData) {
    const westPath = data.isNonActive ? undefined : data.workspaceInfo?.westWorkspacePath;
    if (westPath === this._modulesPath) { return; }
    this._modulesPath = westPath;
    this._modules = undefined;
    this._selectedModules = new Set();
    if (westPath) { this._readModules('reloadModules'); }
  }

  private _readModules(command: 'reloadModules' | 'checkModules') {
    this._readingModules = true;
    this._send(command);
  }

  private _updateModules() {
    this._updatingModules = true;
    this._send('updateModules', { names: [...this._selectedModules] });
  }

  private _moduleDetail(module: WestModule): string {
    const revision = shortRevision(module.revision);
    if (!module.downloaded) { return panelText("{0} · Not downloaded", revision); }
    if (!module.head || module.matches) { return revision; }
    const head = shortRevision(module.head);
    if (!module.remote) { return panelText("{0} · Checked out: {1}", revision, head); }
    if (module.remote.commit) { return panelText("{0} · Checked out: {1} · Latest: {2}", revision, head, shortRevision(module.remote.commit)); }
    return module.remote.missing ? panelText("{0} · Not found on the server", revision) : panelText("{0} · Could not reach the server", revision);
  }

  // ── Keyboard ──────────────────────────────────────────────

  private _onKeydown(e: KeyboardEvent) {
    const isSpace = e.code === 'Space' || e.key === ' ' || e.key === 'Spacebar';
    if (e.key !== 'Enter' && !isSpace) { return; }
    const target = e.target;
    if (!(target instanceof HTMLElement)) { return; }
    const el = target.closest('[data-keyboard-command="true"]');
    if (!(el instanceof HTMLElement)) { return; }
    if (isSpace) { e.preventDefault(); }
    el.click();
  }

  // ── Render ────────────────────────────────────────────────

  render() {
    if (!this._data) {
      return html`<div class="container"><vscode-progress-ring></vscode-progress-ring></div>`;
    }

    const d = this._data;
    const showInitializing = this._workspaceSetupActive;
    const mode = d.panelMode;
    const showChoice = !showInitializing && mode === 'choice';
    const showNewCurrent = !showInitializing && mode === 'new-current';
    const showNewExternal = !showInitializing && mode === 'new-external';
    const showWorkspaceView = mode === 'workspace-view';
    const showReadyContent = !showInitializing && showWorkspaceView && d.folderOpen && d.workspaceInitialized;
    const showNoFolder = !showInitializing && showWorkspaceView && !d.folderOpen;
    // When an active workspace exists but hasn't been initialized yet, show
    // the current-folder setup tiles so the user can complete the setup.
    const showWorkspaceViewSetup = !showInitializing && showWorkspaceView && d.folderOpen && !d.workspaceInitialized && !d.isNonActive;

    return html`
      <div class="container" @keydown=${this._onKeydown}>
        <div class="sr-only" role="status" aria-live="polite">${this._statusAnnouncement}</div>
        <a class="breadcrumb-link" @click=${() => this._send('openSetupPanel')}>${panelText("← Overview")}</a>
        <div class="page-header">
          <div style="display:flex;align-items:center;gap:12px;">
            <h1 class="page-title">${panelText("Workspace Setup")}</h1>
            <span class="header-status-badge ${d.statusClass}">${d.statusIcon} ${d.statusLabel}</span>
          </div>
          ${d.targetDirectory ? html`
            <div class="header-directory">
              <span class="codicon codicon-folder-opened"></span>
              <code>${d.targetDirectory}</code>
            </div>` : nothing}
        </div>

        ${d.activationBanner ? this._renderActivationBanner(d.activationBanner) : nothing}

        ${showInitializing ? this._renderInitializing() : nothing}
        ${showNoFolder ? this._renderNoFolder() : nothing}
        ${showChoice ? this._renderChoiceScreen(d) : nothing}
        ${showNewCurrent ? this._renderCurrentTiles(d) : nothing}
        ${showNewExternal ? this._renderExternalTiles(d) : nothing}
        ${showWorkspaceViewSetup ? this._renderCurrentTiles(d) : nothing}
        ${showReadyContent ? this._renderReadyContent(d) : nothing}

        ${d.isNonActive && !showInitializing ? this._renderNonActiveNotice() : nothing}
      </div>
    `;
  }

  // ── Activation banner ─────────────────────────────────────

  private _renderActivationBanner(b: { name: string; path: string }) {
    return html`
      <div class="activation-banner" role="alert">
        <div class="activation-banner-content">
          <span class="codicon codicon-info"></span>
          <span>
            ${panelParts(panelText("Viewing {0} (inactive). Setup and management actions are hidden until this workspace is activated."), html`<strong>${b.name}</strong>`)}
          </span>
        </div>
        <vscode-button @click=${() => this._activateWorkspace(b.path)}>${panelText("Activate")}</vscode-button>
      </div>`;
  }

  private _renderNonActiveNotice() {
    return html`
      <div class="ws-state">
        <p class="description muted">
          ${panelParts(panelText("Setup and management actions are hidden while viewing an inactive workspace. Use {0} in the banner above to switch to it."), html`<strong>${panelText("Activate")}</strong>`)}
        </p>
      </div>`;
  }

  // ── Initializing state ────────────────────────────────────

  private _renderInitializing() {
    return html`
      <div class="ws-state ws-state-initializing">
        <div class="status-banner status-info">
          <vscode-progress-ring></vscode-progress-ring>
          <span class="status-text">${panelText("Initializing workspace…")}</span>
        </div>
        <p class="description">${panelText("Follow the prompts in the VS Code dialog to configure your workspace.")}</p>
        ${this._progressData ? this._renderProgress(this._progressData) : nothing}
      </div>`;
  }

  private _renderProgress(data: SetupProgressData) {
    let bannerClass: string, bannerIcon: string, bannerText: string;
    switch (data.type) {
      case 'complete':
        bannerClass = 'status-success'; bannerIcon = 'check'; bannerText = 'Setup Complete'; break;
      case 'failed':
        bannerClass = 'status-error'; bannerIcon = 'error'; bannerText = 'Setup Failed'; break;
      default:
        bannerClass = 'status-info'; bannerIcon = ''; bannerText = 'Setting Up Workspace...'; break;
    }
    const showSpinner = data.type === 'start' || data.type === 'step-update';
    const showDismiss = data.type === 'complete' || data.type === 'failed';
    return html`
      <div class="setup-progress-panel">
        <div class="setup-progress-header ${bannerClass}">
          ${showSpinner ? html`<vscode-progress-ring></vscode-progress-ring>` : nothing}
          ${bannerIcon ? html`<span class="status-icon"><span class="codicon codicon-${bannerIcon}"></span></span>` : nothing}
          <span class="setup-progress-title">${data.operationLabel} — ${bannerText}</span>
          ${showDismiss ? html`<button class="setup-progress-dismiss" @click=${() => this._dismissProgress()} title="${panelText("Dismiss")}"><span class="codicon codicon-close"></span></button>` : nothing}
        </div>
        <div class="setup-progress-body">
          <div class="setup-progress-steps">
            ${data.steps.map(step => this._renderProgressStep(step))}
          </div>
          ${data.message ? html`<p class="setup-progress-message">${data.message}</p>` : nothing}
        </div>
      </div>`;
  }

  private _renderProgressStep(step: SetupProgressStep) {
    const iconMap: Record<string, string> = {
      'completed': 'check',
      'in-progress': 'sync codicon-modifier-spin',
      'failed': 'error',
      'skipped': 'dash',
    };
    const iconClass = iconMap[step.status] || 'circle-outline';
    return html`
      <div class="setup-step-item ${step.status}">
        <span class="setup-step-icon ${step.status}"><span class="codicon codicon-${iconClass}"></span></span>
        <div class="setup-step-content">
          <span class="setup-step-label">${step.label}</span>
          ${step.detail ? html`<span class="setup-step-detail">${step.detail}</span>` : nothing}
        </div>
      </div>`;
  }

  // ── No-folder state ───────────────────────────────────────

  private _renderNoFolder() {
    return html`
      <div class="ws-state ws-state-setup-required">
        <div class="status-banner status-info">
          <span class="codicon codicon-folder"></span>
          <span class="status-text">${panelText("No Folder Opened")}</span>
        </div>
        <p class="description">${panelText("Open a folder in VS Code to set up your Zephyr workspace.")}</p>
        <div class="section-container centered">
          <div class="empty-state">
            <div class="empty-state-icon">📁</div>
            <h3>${panelText("No Folder Open")}</h3>
            <p>${panelText("A workspace folder is required for Zephyr development.")}</p>
          </div>
          <div class="button-group">
            <vscode-button @click=${() => this._send('openFolder')}>
              <vscode-icon slot="start-icon" name="folder-opened"></vscode-icon>
              ${panelText("Open Folder")}
            </vscode-button>
          </div>
        </div>
      </div>`;
  }

  // ── Ready content (initialized workspace) ─────────────────

  private _renderReadyContent(d: WorkspacePanelData) {
    const info = d.workspaceInfo;
    if (!info) { return nothing; }
    const disabled = d.isNonActive;

    // Readiness-aware banner. When fully ready: success. When initialized
    // but west/python still pending: info banner inviting the user to finish.
    let readyBanner;
    if (d.readiness === 'ready') {
      readyBanner = html`
        <div class="status-banner status-success">
          <span class="codicon codicon-check"></span>
          <span class="status-text">${panelText("Workspace Ready")}</span>
        </div>`;
    } else {
      const missing: string[] = [];
      if (!d.pythonEnvReady) { missing.push(panelText("python environment")); }
      if (!d.westUpdated) { missing.push('west update'); }
      readyBanner = html`
        <div class="status-banner status-info">
          <span class="codicon codicon-info"></span>
          <span class="status-text">${panelText("Workspace initialized — pending:")} ${missing.join(', ')}</span>
        </div>`;
    }

    return html`
      <div class="ws-state ws-state-ready">
        ${readyBanner}

        <div class="section-container">
          <h3>${panelText("Workspace Information")}</h3>
          <dl class="info-box workspace-paths">
            <dt>${panelText("Current Folder:")}</dt><dd><code>${info.currentFolderPath}</code></dd>
            <dt>${panelText("West Workspace Path:")}</dt><dd><code>${info.westWorkspacePath}</code></dd>
            <dt>${panelText("West.yml Location:")}</dt><dd><code>${info.westYmlPath}</code></dd>
            <dt>${panelText("Python .venv Location:")}</dt><dd><code>${info.venvPath}</code></dd>
            <dt>${panelText("Zephyr Version:")}</dt><dd><code>${info.zephyrVersion}</code></dd>
          </dl>
          ${d.readiness === 'ready' ? html`
            <div class="button-group" style="margin-top:12px;">
              <vscode-button secondary @click=${() => this._send('openProjectPanel')}>
                <vscode-icon slot="start-icon" name="rocket"></vscode-icon>
                ${panelText("Open Projects")}
              </vscode-button>
            </div>` : (disabled ? nothing : html`
            <div class="button-group" style="margin-top:12px;">
              <vscode-button @click=${() => this._send('rerunWestSetup')}>
                <vscode-icon slot="start-icon" name="sync"></vscode-icon>
                ${panelText("Finish West Setup")}
              </vscode-button>
            </div>`)}
        </div>

        <div class="section-container">
          <h3>${panelText("West Configuration")}</h3>
          ${this._renderWestYmlEditor(disabled)}
        </div>

        ${!d.isNonActive ? html`
          <div class="section-container">${this._renderModules()}</div>
          ${this._renderWorkspaceManagement()}` : nothing}
      </div>`;
  }

  // ── west.yml editor ───────────────────────────────────────

  private _renderWestYmlEditor(readOnly: boolean) {
    const { saved, text, onDisk, error } = this._westYml;
    const dirty = isDirty(this._westYml);
    const issues = saved === undefined || error ? [] : checkWestManifest(text);
    const canSave = dirty && !error && onDisk === undefined && !issues.length;
    const hint = !dirty ? panelText("No pending changes") : issues.length ? panelText("Fix the problems above to save") : undefined;
    return html`
      <div class="west-yml-editor">
        <div class="editor-header">
          <span class="editor-title">west.yml${dirty ? ' •' : ''}</span>
          <vscode-button secondary @click=${() => this._send('openWestYml')}>
            <vscode-icon slot="start-icon" name="go-to-file"></vscode-icon>
            ${panelText("Open in Editor")}
          </vscode-button>
        </div>
        ${error ? html`
          <div class="west-yml-notice west-yml-notice-error" role="alert">
            <span class="codicon codicon-error"></span>
            <span>${error}</span>
            <vscode-button secondary @click=${() => this._send('reloadWestYml')}>${panelText("Retry")}</vscode-button>
          </div>` : onDisk !== undefined ? html`
          <div class="west-yml-notice" role="alert">
            <span class="codicon codicon-warning"></span>
            <span>${panelText("west.yml changed on disk while you have unsaved edits here.")}</span>
            <vscode-button secondary @click=${() => { this._westYml = reload(this._westYml); }}>${panelText("Reload from disk")}</vscode-button>
            <vscode-button secondary @click=${() => { this._westYml = keepEdits(this._westYml); }}>${panelText("Keep my edits")}</vscode-button>
          </div>` : nothing}
        ${saved === undefined ? (error ? nothing : html`<p class="description">${panelText("Loading west.yml...")}</p>`) : html`
          <vscode-tabs>
            <vscode-tab-header slot="header">${panelText("Projects")}</vscode-tab-header>
            <vscode-tab-panel>${this._renderWestYmlProjects(manifestProjects(text), readOnly || !!error)}</vscode-tab-panel>
            <vscode-tab-header slot="header">${panelText("Text")}</vscode-tab-header>
            <vscode-tab-panel>
              <textarea class="west-yml-textarea" rows="15" aria-label="west.yml"
                ?readonly=${readOnly || !!error}
                .value=${live(text)}
                @input=${this._onWestYmlInput}
                aria-describedby="west-yml-tab-hint"
                @keydown=${this._onTextareaKeydown}></textarea>
              <p class="description" id="west-yml-tab-hint">${panelText("Tab indents. Press Esc first to move on with Tab.")}</p>
            </vscode-tab-panel>
          </vscode-tabs>
          ${issues.length ? html`
            <ul class="west-yml-issues" role="status">
              ${issues.map(issue => html`<li>
                <span class="codicon codicon-error"></span>
                ${issue.line ? html`<strong>${panelText("Line {0}", issue.line)}</strong>` : nothing}
                ${issue.message}
              </li>`)}
            </ul>` : nothing}
          ${readOnly ? nothing : html`
            <div class="editor-actions">
              <vscode-button ?disabled=${!canSave} title=${hint ?? panelText("Save edits and run west update")}
                @click=${() => this._saveWestYml(true)}>
                <vscode-icon slot="start-icon" name="sync"></vscode-icon>
                ${panelText("Save and West Update")}
              </vscode-button>
              <vscode-button secondary ?disabled=${!canSave} title=${hint ?? panelText("Save edits. Nothing is downloaded until the next west update.")}
                @click=${() => this._saveWestYml(false)}>
                <vscode-icon slot="start-icon" name="save"></vscode-icon>
                ${panelText("Save")}
              </vscode-button>
              ${dirty && onDisk === undefined ? html`
                <vscode-button secondary title="${panelText("Drop the edits and show the saved file")}"
                  @click=${() => { this._westYml = reload(this._westYml); }}>
                  <vscode-icon slot="start-icon" name="discard"></vscode-icon>
                  ${panelText("Revert")}
                </vscode-button>` : nothing}
            </div>`}`}
      </div>`;
  }

  private _renderWestYmlProjects(projects: ManifestProject[], readOnly: boolean) {
    return html`
      <div class="west-projects">
        ${this._westYmlEditFailed ? html`
          <div class="west-yml-notice" role="alert">
            <span class="codicon codicon-warning"></span>
            <span>${panelText("This part of west.yml is written in a way the Projects tab can't change. Edit it on the Text tab.")}</span>
          </div>` : nothing}
        ${projects.length ? nothing : html`<p class="description">${panelText("No projects to show. Use the Text tab to edit the file.")}</p>`}
        ${projects.map(project => html`
          <div class="west-project">
            <div class="west-project-row">
              <strong>${project.name}</strong>
              <label>
                ${panelText("Revision")}
                <vscode-textfield .value=${live(project.revision ?? '')} ?readonly=${readOnly}
                  placeholder="${panelText("(default revision)")}"
                  @change=${(e: Event) => this._onRevisionChange(e, project)}></vscode-textfield>
              </label>
              <span class="muted-text">${project.source} → <code>${project.path}</code></span>
              ${readOnly ? nothing : html`
                <span class="west-project-actions">
                  <vscode-button icon-only icon="edit" title="${panelText("Edit the address and folder of {0}", project.name)}"
                    @click=${() => this._send('editWestProject', { project, others: this._namesAndPaths(projects.filter(other => other !== project)) })}></vscode-button>
                  <vscode-button icon-only icon="trash" title="${panelText("Remove {0}", project.name)}"
                    @click=${() => this._editWestYml(text => removeProject(text, project.name))}></vscode-button>
                </span>`}
            </div>
            ${project.modules ? html`
              <div class="west-project-row">
                ${project.modules.map(module => html`
                  <span class="west-module">${module}${readOnly || project.modules!.length === 1 ? nothing : html`
                    <vscode-button icon-only icon="close" title="${panelText("Remove {0}", module)}"
                      @click=${() => this._editWestYml(text => setModules(text, project.name, project.modules!.filter(name => name !== module)))}></vscode-button>`}
                  </span>`)}
                ${readOnly ? nothing : html`
                  <vscode-button secondary icon="list-selection"
                    @click=${() => this._send('pickWestModules', { project: project.name, modules: project.modules, manifest: `${project.path}/${project.importFile}` })}>
                    ${panelText("Choose Modules…")}
                  </vscode-button>`}
              </div>` : project.importFile ? html`
              <div class="muted-text">${panelText("Imports every module it lists (no name-allowlist).")}</div>` : nothing}
          </div>`)}
        ${readOnly ? nothing : html`
          <vscode-button secondary icon="add"
            @click=${() => this._send('addWestProject', { listed: this._namesAndPaths(projects) })}>
            ${panelText("Add Project…")}
          </vscode-button>`}
      </div>`;
  }

  private _namesAndPaths(projects: ManifestProject[]) {
    return projects.map(({ name, path }) => ({ name, path }));
  }

  /** Apply an edit made on the Projects tab to the text. */
  private _editWestYml(change: (text: string) => string | undefined) {
    const text = change(this._westYml.text);
    this._westYmlEditFailed = text === undefined;
    if (text !== undefined) { this._westYml = { ...this._westYml, text }; }
  }

  private _onRevisionChange(e: Event, project: ManifestProject) {
    const revision = (e.target as HTMLInputElement).value.trim();
    if (revision && revision !== project.revision) {
      this._editWestYml(text => setRevision(text, project.name, revision));
    }
    this.requestUpdate(); // Shows the old value again after an empty or failed change.
  }

  private _onWestYmlInput(e: Event) {
    this._westYmlEditFailed = false;
    this._westYml = { ...this._westYml, text: (e.target as HTMLTextAreaElement).value };
  }

  private _renderModules() {
    const modules = this._modules?.modules;
    const missing = modules?.filter(module => !module.downloaded).length ?? 0;
    return html`
      <div class="editor-header">
        <h3>${panelText("Modules")}</h3>
        <vscode-button secondary ?disabled=${this._readingModules || this._updatingModules} @click=${() => this._readModules('checkModules')}
          title="${panelText("Read the modules again, and ask the servers where branches and tags point to now.")}">
          <vscode-icon slot="start-icon" name="refresh"></vscode-icon>
          ${panelText("Check for Updates")}
        </vscode-button>
      </div>
      <p class="description">
        ${this._readingModules ? panelText("Reading the modules…")
          : !modules ? panelText("West can't list the modules. If Zephyr isn't downloaded yet, run West Update.")
          : html`${panelText("{0} modules, {1} not downloaded.", modules.length, missing)}
              ${panelText("A check mark means that a module is at the revision in the manifest.")}`}
      </p>
      ${modules ? renderModuleList({
        items: modules.map(module => ({ name: module.name, folder: module.path, detail: this._moduleDetail(module), done: module.matches })),
        filter: this._moduleFilter,
        selected: this._selectedModules,
        disabled: this._updatingModules,
        onFilter: filter => { this._moduleFilter = filter; },
        onSelect: selected => { this._selectedModules = selected; },
      }) : nothing}
      <div class="editor-actions">
        <vscode-button ?disabled=${this._updatingModules || !this._selectedModules.size} @click=${() => this._updateModules()}
          title="${panelText("Download the selected modules, or bring them to the revision in the manifest.")}">
          <vscode-icon slot="start-icon" name="cloud-download"></vscode-icon>
          ${panelText("Update Selected ({0})", this._selectedModules.size)}
        </vscode-button>
        <vscode-button secondary ?disabled=${this._updatingModules} @click=${() => this._send('westUpdate')}
          title="${panelText("Run 'west update' to pull manifest dependencies.")}">
          <vscode-icon slot="start-icon" name="sync"></vscode-icon>
          ${panelText("West Update")}
        </vscode-button>
      </div>`;
  }

  private _renderWorkspaceManagement() {
    return html`
      <div class="action-section">
        <h3>${panelText("Workspace Management")}</h3>
        <p class="description">
          ${panelText("Scope each action carefully — they affect how this workspace is tracked.")}
        </p>
        <div class="button-group">
          <vscode-button secondary @click=${() => this._send('rerunWestSetup')}
            title="${panelText("Clear python-env and west-update state, then re-run setup. Keeps the workspace initialized.")}">
            <vscode-icon slot="start-icon" name="debug-restart"></vscode-icon>
            ${panelText("Re-run West Setup")}
          </vscode-button>
          <vscode-button secondary @click=${() => this._send('resetWorkspace')}
            title="${panelText("Mark this workspace as uninitialized. .west/ is preserved on disk; next setup flow can re-adopt it.")}">
            <vscode-icon slot="start-icon" name="refresh"></vscode-icon>
            ${panelText("Reset Workspace")}
          </vscode-button>
          <vscode-button secondary @click=${() => this._send('deactivateWorkspace')}
            title="${panelText("Unbind this folder from its active workspace. The workspace stays in the registry.")}">
            <vscode-icon slot="start-icon" name="debug-disconnect"></vscode-icon>
            ${panelText("Deactivate")}
          </vscode-button>
          <vscode-button secondary @click=${() => this._send('unregisterWorkspace')}
            title="${panelText("Remove this workspace from Zephyr IDE's registry. Files on disk are not deleted.")}">
            <vscode-icon slot="start-icon" name="trash"></vscode-icon>
            ${panelText("Unregister")}
          </vscode-button>
        </div>
      </div>

      <div class="action-section">
        <h3>${panelText("Advanced Commands")}</h3>
        <p class="description">${panelText("Low-level commands for troubleshooting.")}</p>
        <div class="button-group">
          <vscode-button secondary @click=${() => this._send('westConfig')}>
            <vscode-icon slot="start-icon" name="settings"></vscode-icon>
            ${panelText("West Config")}
          </vscode-button>
          <vscode-button secondary @click=${() => this._send('westInit')}>
            <vscode-icon slot="start-icon" name="repo-create"></vscode-icon>
            ${panelText("West Init")}
          </vscode-button>
        </div>
      </div>`;
  }

  // ── Tab handling in textarea ──────────────────────────────

  private _onTextareaKeydown(e: KeyboardEvent) {
    const editor = e.target as HTMLTextAreaElement;
    if (e.key !== 'Tab' || editor.readOnly || this._tabMovesFocus) {
      if (e.key !== 'Shift') { this._tabMovesFocus = e.key === 'Escape'; }
      return;
    }
    e.preventDefault();
    const { selectionStart: start, selectionEnd: end, value } = editor;
    // Unlike setting the value, these commands can be undone. They also fire the input event.
    if (start === end && !e.shiftKey) {
      document.execCommand('insertText', false, '  ');
      return;
    }
    const { from, to, lines } = indentLines(value, start, end, e.shiftKey);
    if (lines === value.slice(from, to)) { return; }
    editor.setSelectionRange(from, to);
    document.execCommand(lines ? 'insertText' : 'delete', false, lines);
    if (start === end) {
      const caret = Math.max(from, start + lines.length - (to - from));
      editor.setSelectionRange(caret, caret);
    } else {
      editor.setSelectionRange(from, from + lines.length);
    }
  }

  private _renderOptionCard(
    icon: string,
    title: string,
    description: string,
    usage: string,
    command: WorkspacePanelCommand,
  ) {
    return html`
      <button type="button" class="workspace-option-card"
           @click=${() => this._sendWorkspaceSetup(command)}
           aria-label="${title}">
        <div class="option-header">
          <span class="option-icon">${icon}</span>
          <h4>${title}</h4>
        </div>
        <p class="option-description">${description}</p>
        <p class="option-usage"><em>${panelText("Best for:")} ${usage}</em></p>
      </button>`;
  }

  // ── Choice screen ─────────────────────────────────────────
  // Shown when no workspace is active and no specific workspace path was
  // passed to the panel. Offers two primary paths: operate in the current
  // VS Code folder, or pick an external directory.
  private _renderChoiceScreen(d: WorkspacePanelData) {
    const rootPath = d.workspaceInfo?.currentFolderPath || '';
    const hasFolder = d.folderOpen;
    const firstButtonLabel = d.preexistingWorkspaceDetected
      ? panelText("Activate Preexisting Workspace in Current Folder")
      : panelText("Create New Workspace in Current Folder");
    const firstButtonDesc = d.preexistingWorkspaceDetected
      ? panelText("A .west/ directory was detected. Register it with Zephyr IDE and activate it.")
      : panelText("Configure the currently open folder as a new Zephyr workspace.");
    const firstCommand: WorkspacePanelCommand = d.preexistingWorkspaceDetected
      ? 'activatePreexisting'
      : 'chooseNewInCurrent';

    return html`
      <div class="ws-state ws-state-choice">
        <div class="section-container">
          <h3>${panelText("No Active Workspace")}</h3>
          <p class="description">
            ${panelParts(panelText("Choose how to proceed. You can work in the currently open folder {0} or set up a workspace in an external directory."),
              hasFolder && rootPath ? html`(<code>${rootPath}</code>)` : nothing)}
          </p>
          <div class="choice-grid">
            <div class="choice-card${hasFolder ? '' : ' disabled'}"
                 @click=${() => { if (hasFolder) { this._send(firstCommand); } }}
                 role="button" tabindex=${hasFolder ? '0' : '-1'}
                 data-keyboard-command=${hasFolder ? 'true' : 'false'}
                 aria-label=${firstButtonLabel}>
              <div class="choice-icon">📂</div>
              <h4>${firstButtonLabel}</h4>
              <p>${firstButtonDesc}</p>
              ${!hasFolder ? html`<p class="muted"><em>${panelText("Open a folder first.")}</em></p>` : nothing}
            </div>
            <div class="choice-card"
                 @click=${() => this._send('chooseNewInExternal')}
                 role="button" tabindex="0" data-keyboard-command="true"
                 aria-label="${panelText("Activate new workspace in external directory")}">
              <div class="choice-icon">🔗</div>
              <h4>${panelText("Create New Workspace in External Directory")}</h4>
              <p>${panelText("Pick any directory outside the current folder and configure it as a Zephyr workspace.")}</p>
            </div>
          </div>
        </div>
      </div>`;
  }

  // ── New-in-current tiles ──────────────────────────────────
  private _renderCurrentTiles(d: WorkspacePanelData) {
    const rootPath = d.workspaceInfo?.currentFolderPath || '';
    return html`
      <div class="ws-state ws-state-setup-options">
        ${rootPath ? html`
          <div class="external-dir-banner">
            <span class="codicon codicon-folder-opened"></span>
            <div>
              <div class="muted">${panelText("Target folder")}</div>
              <code>${rootPath}</code>
            </div>
          </div>` : nothing}
        <div class="section-container">
          <h3>${panelText("New Workspace in Current Folder")}</h3>
          <div class="workspace-options-grid">
            ${this._renderOptionCard('🌐', panelText("Workspace from Zephyr IDE"),
      panelText("Clone a complete Zephyr IDE workspace or repo with projects as subdirectories using Git."),
      panelText("Team collaboration and shared environments"),
      'workspaceSetupFromGit')}
            ${this._renderOptionCard('⚙️', panelText("Workspace from Git"),
        panelText("Clone a west manifest repo (contains west.yml) using West Init."),
        panelText("Upstream Zephyr projects and community examples"),
        'workspaceSetupFromWestGit')}
            ${this._renderOptionCard('📦', panelText("New Workspace"),
          panelText("Create a self-contained workspace with Zephyr installed locally."),
          panelText("Individual projects or specific Zephyr versions"),
          'workspaceSetupStandard')}
            ${this._renderOptionCard('📁', panelText("From Workspace Directory"),
            panelText("Set up the current directory for Zephyr development, preserving existing files."),
            panelText("Existing projects with west.yml or .west folder"),
            'workspaceSetupFromCurrentDirectory')}
            ${this._renderOptionCard('✅', panelText("Mark as Complete"),
              panelText("Register the current directory as an already-set-up workspace without running setup."),
              panelText("Already-configured Zephyr installations"),
              'markWorkspaceComplete')}
          </div>
        </div>
      </div>`;
  }

  // ── New-in-external tiles ─────────────────────────────────
  private _renderExternalTiles(d: WorkspacePanelData) {
    const extPath = d.externalDirectoryPath || '';
    return html`
      <div class="ws-state ws-state-setup-options">
        ${extPath ? html`
          <div class="external-dir-banner">
            <span class="codicon codicon-folder-opened"></span>
            <div>
              <div class="muted">${panelText("Target folder")}</div>
              <code>${extPath}</code>
            </div>
          </div>` : nothing}
        <div class="section-container">
          <h3>${panelText("New Workspace in External Directory")}</h3>
          <div class="workspace-options-grid">
            ${this._renderOptionCard('⚙️', panelText("Workspace from Git"),
      panelText("Clone a west manifest repo (contains west.yml) using West Init."),
      panelText("Upstream Zephyr projects and community examples"),
      'workspaceSetupFromWestGitExternal')}
            ${this._renderOptionCard('📦', panelText("New Workspace"),
        panelText("Create a self-contained workspace with Zephyr installed locally."),
        panelText("Individual projects or specific Zephyr versions"),
        'workspaceSetupStandardExternal')}
            ${this._renderOptionCard('📁', panelText("From Workspace Directory"),
          panelText("Set up the external directory for Zephyr development, preserving existing files."),
          panelText("Existing projects with west.yml or .west folder"),
          'workspaceSetupFromDirectoryExternal')}
            ${this._renderOptionCard('✅', panelText("Mark as Complete"),
            panelText("Register the external directory as an already-set-up workspace without running setup."),
            panelText("Already-configured Zephyr installations"),
            'markWorkspaceCompleteExternal')}
          </div>
        </div>
      </div>`;
  }
}
