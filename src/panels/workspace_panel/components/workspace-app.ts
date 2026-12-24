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
import { html, nothing } from 'lit';
import { live } from 'lit/directives/live.js';
import { customElement, state } from 'lit/decorators.js';
import { ZephyrLitElement } from '../../webview_shared/lit-base';
import type {
  WorkspacePanelData,
  SetupProgressData,
  SetupProgressStep,
  WorkspacePanelCommand,
  ManifestAnalysis,
} from '../workspace-panel-data';

@customElement('workspace-app')
export class WorkspaceApp extends ZephyrLitElement {
  @state() private _data?: WorkspacePanelData;
  /** west.yml as last loaded from / saved to disk. */
  @state() private _westYml: { loaded: boolean; baseline: string; mtime?: number; path?: string; error?: string } = { loaded: false, baseline: '' };
  /** Current editor text (may differ from the baseline = unsaved edits). */
  @state() private _westYmlText = '';
  @state() private _westYmlAnalysis?: ManifestAnalysis;
  /** Newer on-disk content that arrived while there were unsaved edits. */
  @state() private _westYmlExternal?: { content: string; mtime?: number; analysis?: ManifestAnalysis };
  @state() private _westYmlSaving = false;
  @state() private _westYmlView: 'structured' | 'raw' = 'structured';
  private _analysisTimer: ReturnType<typeof setTimeout> | null = null;
  private _analysisRequest = 0;
  private _tabReleased = false;
  @state() private _progressData?: SetupProgressData;
  @state() private _workspaceSetupActive = false;
  @state() private _statusAnnouncement = '';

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
    if (this._analysisTimer) { clearTimeout(this._analysisTimer); }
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
        break;
      case 'westYmlContent':
        this._onWestYmlContent(msg);
        break;
      case 'westYmlSaved':
        this._onWestYmlSaved(msg);
        break;
      case 'westYmlAnalysis':
        if (msg.requestId === this._analysisRequest) { this._westYmlAnalysis = msg.analysis; }
        break;
      case 'westYmlEdited':
        this._westYmlText = msg.content ?? this._westYmlText;
        this._westYmlAnalysis = msg.analysis;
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

  private _activateWorkspace(path: string) {
    this._send('activateWorkspace', { path });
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
            ${panelText("Viewing")} <strong>${b.name}</strong> ${panelText("(inactive). Setup and management actions are hidden until this workspace is activated.")}
          </span>
        </div>
        <vscode-button @click=${() => this._activateWorkspace(b.path)}>${panelText("Activate")}</vscode-button>
      </div>`;
  }

  private _renderNonActiveNotice() {
    return html`
      <div class="ws-state">
        <p class="description muted">
          ${panelText("Setup and management actions are hidden while viewing an inactive workspace. Use")} <strong>${panelText("Activate")}</strong> ${panelText("in the banner above to switch to it.")}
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
          <div class="info-box">
            <p><strong>${panelText("Current Folder:")}</strong> <code>${info.currentFolderPath}</code></p>
            <p><strong>${panelText("West Workspace Path:")}</strong> <code>${info.westWorkspacePath}</code></p>
            <p><strong>${panelText("West.yml Location:")}</strong> <code>${info.westYmlPath}</code></p>
            <p><strong>${panelText("Python .venv Location:")}</strong> <code>${info.venvPath}</code></p>
            <p><strong>${panelText("Zephyr Version:")}</strong> <code>${info.zephyrVersion}</code></p>
          </div>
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

        ${!d.isNonActive ? this._renderWorkspaceManagement() : nothing}
      </div>`;
  }

  // ── west.yml editor (issue #543) ──────────────────────────

  private get _westYmlDirty(): boolean {
    return this._westYml.loaded && !this._westYml.error && this._westYmlText !== this._westYml.baseline;
  }

  private _onWestYmlContent(msg: Record<string, any>) {
    if (typeof msg.error === 'string') {
      // Keep unsaved text, but never let it be saved over a file we can't read.
      this._westYml = { ...this._westYml, loaded: true, error: msg.error, path: msg.path };
      return;
    }
    const content = typeof msg.content === 'string' ? msg.content : '';
    const hadError = !!this._westYml.error;
    if (!this._westYml.loaded || hadError || !this._westYmlDirty) {
      this._westYml = { loaded: true, baseline: content, mtime: msg.mtime, path: msg.path };
      this._westYmlText = content;
      this._westYmlAnalysis = msg.analysis;
      this._westYmlExternal = undefined;
    } else if (content !== this._westYml.baseline) {
      // Changed on disk while the user has unsaved edits: ask, don't clobber.
      this._westYmlExternal = { content, mtime: msg.mtime, analysis: msg.analysis };
    }
  }

  private _onWestYmlSaved(msg: Record<string, any>) {
    this._westYmlSaving = false;
    if (msg.analysis) { this._westYmlAnalysis = msg.analysis; }
    if (msg.ok && typeof msg.content === 'string') {
      this._westYml = { ...this._westYml, baseline: msg.content, mtime: msg.mtime, error: undefined };
      this._westYmlExternal = undefined;
    }
  }

  private _onWestYmlInput(e: Event) {
    this._westYmlText = (e.target as HTMLTextAreaElement).value;
    this._scheduleWestYmlAnalysis();
  }

  private _scheduleWestYmlAnalysis() {
    if (this._analysisTimer) { clearTimeout(this._analysisTimer); }
    this._analysisTimer = setTimeout(() => {
      this._analysisTimer = null;
      this._analysisRequest++;
      this._send('analyzeWestYml', { content: this._westYmlText, requestId: this._analysisRequest });
    }, 300);
  }

  private _saveWestYml(runUpdate: boolean) {
    if (this._westYmlSaving || this._westYml.error) { return; }
    this._westYmlSaving = true;
    this._send('saveWestYml', { content: this._westYmlText, runUpdate, baseMtime: this._westYml.mtime });
  }

  private _revertWestYml() {
    this._westYmlText = this._westYml.baseline;
    this._scheduleWestYmlAnalysis();
  }

  private _reloadExternalWestYml() {
    const ext = this._westYmlExternal;
    if (!ext) { return; }
    this._westYml = { ...this._westYml, baseline: ext.content, mtime: ext.mtime };
    this._westYmlText = ext.content;
    this._westYmlAnalysis = ext.analysis;
    this._westYmlExternal = undefined;
  }

  private _keepWestYmlEdits() {
    // Keep the user's text; the next save will warn before overwriting.
    this._westYmlExternal = undefined;
  }

  private _editWestYml(op: 'addModules' | 'removeModule' | 'setRevision', project: string, entry?: string) {
    this._send('editWestYml', { op, project, entry, content: this._westYmlText });
  }

  private _onTextareaKeydown(e: KeyboardEvent) {
    // Escape releases the Tab key so keyboard users can leave the editor.
    if (e.key === 'Escape') {
      this._tabReleased = true;
      return;
    }
    if (e.key === 'Tab' && !e.shiftKey && !this._tabReleased) {
      e.preventDefault();
      const ta = e.target as HTMLTextAreaElement;
      const start = ta.selectionStart;
      const end = ta.selectionEnd;
      ta.value = ta.value.substring(0, start) + '  ' + ta.value.substring(end);
      ta.selectionStart = ta.selectionEnd = start + 2;
      this._westYmlText = ta.value;
      this._scheduleWestYmlAnalysis();
      return;
    }
    this._tabReleased = false;
  }

  private _renderWestYmlEditor(readOnly: boolean) {
    const st = this._westYml;
    if (!st.loaded) {
      return html`<p class="description">${panelText("Loading west.yml...")}</p>`;
    }
    if (st.error && !this._westYmlText) {
      return html`
        <div class="west-yml-message west-yml-message-error" role="alert">
          <span class="codicon codicon-error"></span>
          <span>${st.error}</span>
          <vscode-button secondary @click=${() => this._send('reloadWestYml')}>${panelText("Retry")}</vscode-button>
        </div>`;
    }
    const analysis = this._westYmlAnalysis;
    const errors = analysis?.errors ?? [];
    const dirty = this._westYmlDirty;
    const canSave = !readOnly && !st.error && !this._westYmlSaving && errors.length === 0;

    return html`
      <div class="west-yml-editor">
        <div class="editor-header">
          <div class="west-yml-tabs" role="tablist" aria-label="${panelText("west.yml view")}">
            <button type="button" role="tab" class="west-yml-tab ${this._westYmlView === 'structured' ? 'active' : ''}"
              aria-selected=${this._westYmlView === 'structured' ? 'true' : 'false'}
              @click=${() => { this._westYmlView = 'structured'; }}>${panelText("Projects")}</button>
            <button type="button" role="tab" class="west-yml-tab ${this._westYmlView === 'raw' ? 'active' : ''}"
              aria-selected=${this._westYmlView === 'raw' ? 'true' : 'false'}
              @click=${() => { this._westYmlView = 'raw'; }}>
              west.yml${dirty ? ' •' : ''}
            </button>
          </div>
          <vscode-button secondary @click=${() => this._send('openWestYml')}>
            <vscode-icon slot="start-icon" name="go-to-file"></vscode-icon>
            ${panelText("Open in Editor")}
          </vscode-button>
        </div>
        ${st.path ? html`<div class="west-yml-path"><code>${st.path}</code></div>` : nothing}

        ${this._westYmlExternal ? html`
          <div class="west-yml-message west-yml-message-warning" role="status">
            <span class="codicon codicon-warning"></span>
            <span>${panelText("west.yml changed on disk while you have unsaved edits here.")}</span>
            <vscode-button secondary @click=${() => this._reloadExternalWestYml()}>${panelText("Reload from disk")}</vscode-button>
            <vscode-button secondary @click=${() => this._keepWestYmlEdits()}>${panelText("Keep my edits")}</vscode-button>
          </div>` : nothing}
        ${st.error ? html`
          <div class="west-yml-message west-yml-message-error" role="alert">
            <span class="codicon codicon-error"></span><span>${st.error}</span>
          </div>` : nothing}
        ${errors.length > 0 ? html`
          <div class="west-yml-message west-yml-message-error" role="alert">
            <span class="codicon codicon-error"></span>
            <ul class="west-yml-errors">
              ${errors.map(err => html`<li>${err.line ? html`<strong>${panelText("Line {0}:", err.line)}</strong> ` : nothing}${err.message}</li>`)}
            </ul>
          </div>` : nothing}

        ${this._westYmlView === 'structured'
        ? this._renderWestYmlProjects(readOnly)
        : html`
          <label class="sr-only" for="westYmlEditor">west.yml</label>
          <textarea id="westYmlEditor" class="west-yml-textarea" rows="18" spellcheck="false"
            aria-describedby="westYmlKeyboardHint"
            ?readonly=${readOnly || !!st.error}
            .value=${live(this._westYmlText)}
            @input=${this._onWestYmlInput}
            @keydown=${this._onTextareaKeydown}></textarea>
          <p id="westYmlKeyboardHint" class="description">${panelText("Tab inserts two spaces; press Esc, then Tab to move focus out of the editor.")}</p>`}

        ${readOnly ? nothing : html`
          <div class="editor-actions">
            ${dirty ? html`
              <vscode-button secondary @click=${() => this._revertWestYml()}>
                <vscode-icon slot="start-icon" name="discard"></vscode-icon>
                ${panelText("Revert")}
              </vscode-button>` : nothing}
            <vscode-button secondary @click=${() => this._saveWestYml(false)}
              ?disabled=${!canSave || !dirty}
              title=${errors.length ? panelText("Fix the errors above before saving") : dirty ? panelText("Save west.yml without updating") : panelText("No pending changes")}>
              <vscode-icon slot="start-icon" name="save"></vscode-icon>
              ${panelText("Save")}
            </vscode-button>
            <vscode-button @click=${() => this._saveWestYml(true)}
              ?disabled=${!canSave || !dirty}
              title=${errors.length ? panelText("Fix the errors above before saving") : panelText("Save west.yml, then run west update to fetch the changes")}>
              <vscode-icon slot="start-icon" name=${this._westYmlSaving ? 'loading' : 'sync'} ?spin=${this._westYmlSaving}></vscode-icon>
              ${panelText("Save & West Update")}
            </vscode-button>
          </div>`}
      </div>`;
  }

  private _renderWestYmlProjects(readOnly: boolean) {
    const projects = this._westYmlAnalysis?.projects ?? [];
    if (projects.length === 0) {
      return html`<p class="description">${panelText("No projects found. Switch to the west.yml tab to edit the file directly.")}</p>`;
    }
    return html`
      <p class="description">${panelText("Edits here change the text of west.yml (comments are kept). Review them on the west.yml tab, then save.")}</p>
      <div class="west-yml-projects">
        ${projects.map(p => html`
          <div class="west-yml-project">
            <div class="west-yml-project-head">
              <span class="codicon codicon-repo"></span>
              <strong>${p.name}</strong>
              <span class="west-yml-revision">
                <code>${p.revision ?? panelText("(default revision)")}</code>
                ${readOnly ? nothing : html`
                  <vscode-button appearance="icon" icon-only icon="edit"
                    title="${panelText("Change the revision of {0}", p.name)}"
                    aria-label="${panelText("Change the revision of {0}", p.name)}"
                    @click=${() => this._editWestYml('setRevision', p.name)}></vscode-button>`}
              </span>
              ${p.path ? html`<span class="west-yml-meta">${panelText("path:")} <code>${p.path}</code></span>` : nothing}
              ${p.source ? html`<span class="west-yml-meta">${panelText("from:")} <code>${p.source}</code></span>` : nothing}
            </div>
            ${p.allowlist ? html`
              <div class="west-yml-modules">
                <span class="west-yml-meta">${panelText("Modules fetched (name-allowlist):")}</span>
                <div class="west-yml-chips">
                  ${p.allowlist.map(m => html`
                    <span class="west-yml-chip">
                      ${m}
                      ${readOnly ? nothing : html`
                        <button type="button" class="west-yml-chip-remove"
                          title="${panelText("Remove {0}", m)}" aria-label="${panelText("Remove {0}", m)}"
                          @click=${() => this._editWestYml('removeModule', p.name, m)}>
                          <span class="codicon codicon-close"></span>
                        </button>`}
                    </span>`)}
                  ${readOnly ? nothing : html`
                    <vscode-button secondary icon="add" @click=${() => this._editWestYml('addModules', p.name)}>
                      ${panelText("Add HAL / module…")}
                    </vscode-button>`}
                </div>
              </div>` : p.importsAll ? html`
              <div class="west-yml-modules west-yml-meta">${panelText("Imports every module listed in its west.yml (no allowlist).")}</div>` : nothing}
          </div>`)}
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
          <vscode-button secondary @click=${() => this._send('westUpdate')}
            title="${panelText("Run 'west update' to pull manifest dependencies.")}">
            <vscode-icon slot="start-icon" name="sync"></vscode-icon>
            ${panelText("West Update")}
          </vscode-button>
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
            ${panelText("Choose how to proceed. You can work in the currently open folder")}
            ${hasFolder && rootPath ? html`(<code>${rootPath}</code>)` : nothing}
            ${panelText("or set up a workspace in an external directory.")}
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
