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
import {
  renderActionCard,
  renderBadge,
  renderEmptyState,
  renderIcon,
  renderLoading,
  renderNotice,
  renderPageHeader,
  renderSetupProgress,
  type Tone,
} from '../../webview_shared/page-elements';
import type {
  WorkspacePanelData,
  SetupProgressData,
  WorkspacePanelCommand,
  WorkspaceReadiness,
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

  connectedCallback() {
    super.connectedCallback();
    window.addEventListener('message', this._onMessage);
    this._send('ready');
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    window.removeEventListener('message', this._onMessage);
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

  /** The result stays until the user dismisses it, so that a failure is not missed. */
  private _handleProgress(data: SetupProgressData) {
    this._workspaceSetupActive = data.type === 'start' || data.type === 'step-update';
    this._progressData = data;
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

  // ── Render ────────────────────────────────────────────────

  render() {
    if (!this._data) {
      return html`<div class="container">${this._renderHeader()}${renderLoading()}</div>`;
    }

    const d = this._data;
    return html`
      <div class="container">
        <div class="sr-only" role="status" aria-live="polite">${this._statusAnnouncement}</div>
        ${this._renderHeader(d)}
        ${d.activationBanner ? this._renderActivationNotice(d.activationBanner) : nothing}
        ${this._progressData ? renderSetupProgress(this._progressData, { onDismiss: () => { this._progressData = undefined; } }) : nothing}
        ${this._workspaceSetupActive ? this._renderInitializing() : this._renderContent(d)}
      </div>
    `;
  }

  private _renderHeader(d?: WorkspacePanelData) {
    const badges: Record<WorkspaceReadiness, [text: string, tone: Tone]> = {
      'not-initialized': [panelText("Not Initialized"), 'warning'],
      'needs-setup': [panelText("Needs West Setup"), 'warning'],
      'ready': [panelText("Ready"), 'success'],
    };
    return renderPageHeader({
      title: panelText("Workspace Setup"),
      onOverview: () => this._send('openSetupPanel'),
      status: d && renderBadge(...badges[d.readiness]),
      subtitle: d?.targetDirectory && html`<code>${d.targetDirectory}</code>`,
    });
  }

  private _renderContent(d: WorkspacePanelData) {
    switch (d.panelMode) {
      case 'choice': return this._renderChoiceScreen(d);
      case 'new-current': return this._renderCurrentTiles(true);
      case 'new-external': return this._renderExternalTiles();
    }
    if (!d.folderOpen) { return this._renderNoFolder(); }
    if (d.workspaceInitialized) { return this._renderReadyContent(d); }
    // The active workspace isn't initialized yet: show the setup options so
    // the user can complete the setup.
    return d.isNonActive ? nothing : this._renderCurrentTiles(false);
  }

  private _renderActivationNotice({ name, path }: { name: string; path: string }) {
    return renderNotice('info',
      html`<span>${panelParts(panelText("Viewing {0} (inactive). Setup and management actions are hidden until this workspace is activated."), html`<strong>${name}</strong>`)}</span>`,
      { actions: html`<vscode-button @click=${() => this._activateWorkspace(path)}>${panelText("Activate")}</vscode-button>` });
  }

  private _renderInitializing() {
    // The steps say what is going on, once they are known.
    if (this._progressData) { return nothing; }
    return renderNotice('info', html`
      <strong>${panelText("Initializing workspace…")}</strong>
      <span>${panelText("Follow the prompts in the VS Code dialog to configure your workspace.")}</span>`,
      { icon: 'loading', spin: true });
  }

  private _renderNoFolder() {
    return renderEmptyState('folder-opened', panelText("No Folder Open"), {
      text: panelText("Open a folder in VS Code to set up your Zephyr workspace."),
      actions: html`<vscode-button icon="folder-opened" @click=${() => this._send('openFolder')}>${panelText("Open Folder")}</vscode-button>`,
    });
  }

  // ── Ready content (initialized workspace) ─────────────────

  private _renderReadyContent(d: WorkspacePanelData) {
    const info = d.workspaceInfo;
    if (!info) { return nothing; }

    const pending: string[] = [];
    if (!d.pythonEnvReady) { pending.push(panelText("python environment")); }
    if (!d.westUpdated) { pending.push(panelText("West Update")); }

    return html`
      ${pending.length ? renderNotice('warning', panelText("Workspace initialized — pending: {0}", pending.join(', ')), {
        actions: d.isNonActive ? undefined
          : html`<vscode-button icon="sync" @click=${() => this._send('rerunWestSetup')}>${panelText("Finish West Setup")}</vscode-button>`,
      }) : nothing}

      <section class="section">
        <div class="section-header">
          <h2>${panelText("Workspace Information")}</h2>
          ${d.readiness === 'ready' && !d.isNonActive ? html`
            <vscode-button secondary icon="project" @click=${() => this._send('openProjectPanel')}>${panelText("Project Details")}</vscode-button>` : nothing}
        </div>
        <div class="card">
          <dl class="detail-list">
            <dt>${panelText("Current Folder")}</dt><dd><code>${info.currentFolderPath}</code></dd>
            <dt>${panelText("West Workspace Path")}</dt><dd><code>${info.westWorkspacePath}</code></dd>
            <dt>${panelText("West.yml Location")}</dt><dd><code>${info.westYmlPath}</code></dd>
            <dt>${panelText("Python .venv Location")}</dt><dd><code>${info.venvPath}</code></dd>
            <dt>${panelText("Zephyr Version")}</dt><dd><code>${info.zephyrVersion}</code></dd>
          </dl>
        </div>
      </section>

      ${this._renderWestYmlEditor(d.isNonActive)}
      ${d.isNonActive ? nothing : html`
        ${this._renderModules()}
        ${this._renderWorkspaceManagement()}`}`;
  }

  // ── west.yml editor ───────────────────────────────────────

  private _renderWestYmlEditor(readOnly: boolean) {
    const { saved, text, onDisk, error } = this._westYml;
    const dirty = isDirty(this._westYml);
    const issues = saved === undefined || error ? [] : checkWestManifest(text);
    const canSave = dirty && !error && onDisk === undefined && !issues.length;
    const hint = !dirty ? panelText("No pending changes") : issues.length ? panelText("Fix the problems above to save") : undefined;
    return html`
      <section class="section">
        <div class="section-header">
          <h2>${panelText("West Configuration")} <code>west.yml</code>${dirty ? ' •' : ''}</h2>
          <vscode-button secondary icon="go-to-file" @click=${() => this._send('openWestYml')}>${panelText("Open in Editor")}</vscode-button>
        </div>
        ${error ? renderNotice('error', error, {
          actions: html`<vscode-button secondary icon="refresh" @click=${() => this._send('reloadWestYml')}>${panelText("Retry")}</vscode-button>`,
        }) : onDisk !== undefined ? renderNotice('warning', panelText("west.yml changed on disk while you have unsaved edits here."), {
          actions: html`
            <vscode-button secondary @click=${() => { this._westYml = reload(this._westYml); }}>${panelText("Reload from Disk")}</vscode-button>
            <vscode-button secondary @click=${() => { this._westYml = keepEdits(this._westYml); }}>${panelText("Keep My Edits")}</vscode-button>`,
        }) : nothing}
        ${saved === undefined ? (error ? nothing : renderLoading(panelText("Loading west.yml..."))) : html`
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
              <p class="hint" id="west-yml-tab-hint">${panelText("Tab indents. Press Esc first to move on with Tab.")}</p>
            </vscode-tab-panel>
          </vscode-tabs>
          ${issues.length ? html`
            <ul class="west-yml-issues" role="status">
              ${issues.map(issue => html`<li>
                ${renderIcon('error')}
                <span>${issue.line ? html`<strong>${panelText("Line {0}", issue.line)}</strong> ` : nothing}${issue.message}</span>
              </li>`)}
            </ul>` : nothing}
          ${readOnly ? nothing : html`
            <div class="button-row section-actions">
              <vscode-button icon="sync" ?disabled=${!canSave} title=${hint ?? panelText("Save edits and run west update")}
                @click=${() => this._saveWestYml(true)}>${panelText("Save and West Update")}</vscode-button>
              <vscode-button secondary icon="save" ?disabled=${!canSave} title=${hint ?? panelText("Save edits. Nothing is downloaded until the next west update.")}
                @click=${() => this._saveWestYml(false)}>${panelText("Save")}</vscode-button>
              ${dirty && onDisk === undefined ? html`
                <vscode-button secondary icon="discard" title="${panelText("Drop the edits and show the saved file")}"
                  @click=${() => { this._westYml = reload(this._westYml); }}>${panelText("Revert")}</vscode-button>` : nothing}
            </div>`}`}
      </section>`;
  }

  private _renderWestYmlProjects(projects: ManifestProject[], readOnly: boolean) {
    return html`
      <div class="west-projects card-stack">
        ${this._westYmlEditFailed ? renderNotice('warning', panelText("This part of west.yml is written in a way the Projects tab can't change. Edit it on the Text tab.")) : nothing}
        ${projects.length ? nothing : html`<p class="empty-hint">${panelText("No projects to show. Use the Text tab to edit the file.")}</p>`}
        ${projects.map(project => html`
          <div class="card west-project">
            <div class="west-project-row">
              <strong>${project.name}</strong>
              <label class="field">
                <span class="field-label">${panelText("Revision")}</span>
                <vscode-textfield .value=${live(project.revision ?? '')} ?readonly=${readOnly}
                  placeholder="${panelText("(default revision)")}"
                  @change=${(e: Event) => this._onRevisionChange(e, project)}></vscode-textfield>
              </label>
              <span class="hint">${project.source} → <code>${project.path}</code></span>
              ${readOnly ? nothing : html`
                <span class="west-project-actions">
                  <vscode-button icon-only icon="edit" title="${panelText("Edit the address and folder of {0}", project.name)}"
                    @click=${() => this._send('editWestProject', { project, others: this._namesAndPaths(projects.filter(other => other !== project)) })}></vscode-button>
                  <vscode-button icon-only icon="trash" title="${panelText("Remove {0}", project.name)}"
                    @click=${() => this._editWestYml(text => removeProject(text, project.name))}></vscode-button>
                </span>`}
            </div>
            ${project.modules ? html`
              <div class="chip-list">
                ${project.modules.map(module => html`
                  <span class="chip">${module}${readOnly || project.modules!.length === 1 ? nothing : html`
                    <vscode-button icon-only icon="close" title="${panelText("Remove {0}", module)}"
                      @click=${() => this._editWestYml(text => setModules(text, project.name, project.modules!.filter(name => name !== module)))}></vscode-button>`}
                  </span>`)}
                ${readOnly ? nothing : html`
                  <vscode-button secondary icon="list-selection"
                    @click=${() => this._send('pickWestModules', { project: project.name, modules: project.modules, manifest: `${project.path}/${project.importFile}` })}>
                    ${panelText("Choose Modules…")}
                  </vscode-button>`}
              </div>` : project.importFile ? html`
              <p class="hint">${panelText("Imports every module it lists (no name-allowlist).")}</p>` : nothing}
          </div>`)}
        ${readOnly ? nothing : html`
          <div>
            <vscode-button secondary icon="add"
              @click=${() => this._send('addWestProject', { listed: this._namesAndPaths(projects) })}>
              ${panelText("Add Project…")}
            </vscode-button>
          </div>`}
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
      <section class="section">
        <div class="section-header">
          <h2>${panelText("Modules")}</h2>
          <vscode-button secondary icon="refresh" ?disabled=${this._readingModules || this._updatingModules} @click=${() => this._readModules('checkModules')}
            title="${panelText("Read the modules again, and ask the servers where branches and tags point to now.")}">${panelText("Check for Updates")}</vscode-button>
        </div>
        ${this._readingModules ? renderLoading(panelText("Reading the modules…"))
          : !modules ? html`<p class="empty-hint">${panelText("West can't list the modules. If Zephyr isn't downloaded yet, run West Update.")}</p>`
          : html`<p class="hint">
              ${panelText("{0} modules, {1} not downloaded.", modules.length, missing)}
              ${panelText("A check mark means that a module is at the revision in the manifest.")}
            </p>`}
        ${modules ? renderModuleList({
          items: modules.map(module => ({ name: module.name, folder: module.path, detail: this._moduleDetail(module), done: module.matches })),
          filter: this._moduleFilter,
          selected: this._selectedModules,
          disabled: this._updatingModules,
          onFilter: filter => { this._moduleFilter = filter; },
          onSelect: selected => { this._selectedModules = selected; },
        }) : nothing}
        <div class="button-row section-actions">
          <vscode-button icon="cloud-download" ?disabled=${this._updatingModules || !this._selectedModules.size} @click=${() => this._updateModules()}
            title="${panelText("Download the selected modules, or bring them to the revision in the manifest.")}">${panelText("Update Selected ({0})", this._selectedModules.size)}</vscode-button>
          <vscode-button secondary icon="sync" ?disabled=${this._updatingModules} @click=${() => this._send('westUpdate')}
            title="${panelText("Run 'west update' to pull manifest dependencies.")}">${panelText("West Update")}</vscode-button>
        </div>
      </section>`;
  }

  private _renderWorkspaceManagement() {
    return html`
      <section class="section">
        <div class="section-header">
          <h2>${panelText("Workspace Management")}</h2>
          <span class="hint">${panelText("Scope each action carefully — they affect how this workspace is tracked.")}</span>
        </div>
        <div class="button-row">
          <vscode-button secondary icon="debug-restart" @click=${() => this._send('rerunWestSetup')}
            title="${panelText("Clear python-env and west-update state, then re-run setup. Keeps the workspace initialized.")}">${panelText("Re-run West Setup")}</vscode-button>
          <vscode-button secondary icon="clear-all" @click=${() => this._send('resetWorkspace')}
            title="${panelText("Mark this workspace as uninitialized. .west/ is preserved on disk; next setup flow can re-adopt it.")}">${panelText("Reset Workspace")}</vscode-button>
          <vscode-button secondary icon="debug-disconnect" @click=${() => this._send('deactivateWorkspace')}
            title="${panelText("Unbind this folder from its active workspace. The workspace stays in the registry.")}">${panelText("Deactivate Workspace")}</vscode-button>
          <vscode-button secondary icon="trash" @click=${() => this._send('unregisterWorkspace')}
            title="${panelText("Remove this workspace from Zephyr IDE's registry. Files on disk are not deleted.")}">${panelText("Remove from Registry")}</vscode-button>
        </div>
      </section>

      <section class="section">
        <div class="section-header">
          <h2>${panelText("Advanced Commands")}</h2>
          <span class="hint">${panelText("Low-level commands for troubleshooting.")}</span>
        </div>
        <div class="button-row">
          <vscode-button secondary icon="settings" @click=${() => this._send('westConfig')}>${panelText("West Config")}</vscode-button>
          <vscode-button secondary icon="repo-create" @click=${() => this._send('westInit')}>${panelText("West Init")}</vscode-button>
        </div>
      </section>`;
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

  // ── Choice screen ─────────────────────────────────────────
  // Shown when no workspace is active and no specific workspace path was
  // passed to the panel. Offers two primary paths: operate in the current
  // VS Code folder, or pick an external directory.
  private _renderChoiceScreen(d: WorkspacePanelData) {
    const { folderOpen, preexistingWorkspaceDetected: preexisting } = d;
    return html`
      <section class="section">
        <div class="section-header">
          <h2>${panelText("No Active Workspace")}</h2>
          <span class="hint">${panelText("Choose how to proceed. You can work in the currently open folder or set up a workspace in an external directory.")}</span>
        </div>
        <div class="card-grid">
          ${renderActionCard({
            icon: 'root-folder',
            title: preexisting ? panelText("Activate Preexisting Workspace in Current Folder") : panelText("Create New Workspace in Current Folder"),
            description: preexisting
              ? panelText("A .west/ directory was detected. Register it with Zephyr IDE and activate it.")
              : panelText("Configure the currently open folder as a new Zephyr workspace."),
            note: folderOpen ? undefined : panelText("Open a folder first."),
            disabled: !folderOpen,
            onClick: () => this._send(preexisting ? 'activatePreexisting' : 'chooseNewInCurrent'),
          })}
          ${renderActionCard({
            icon: 'link-external',
            title: panelText("Create New Workspace in External Directory"),
            description: panelText("Pick any directory outside the current folder and configure it as a Zephyr workspace."),
            onClick: () => this._send('chooseNewInExternal'),
          })}
        </div>
      </section>`;
  }

  // ── Setup options ─────────────────────────────────────────

  private _renderSetupOptions(title: string, canGoBack: boolean, options: unknown) {
    return html`
      <section class="section">
        <div class="section-header">
          <h2>${title}</h2>
          ${canGoBack ? html`<vscode-button secondary icon="arrow-left" @click=${() => this._send('backToChoice')}>${panelText("Back")}</vscode-button>` : nothing}
        </div>
        <div class="card-grid">${options}</div>
      </section>`;
  }

  private _renderOption(icon: string, title: string, description: string, usage: string, command: WorkspacePanelCommand) {
    return renderActionCard({
      icon, title, description,
      note: `${panelText("Best for:")} ${usage}`,
      onClick: () => this._sendWorkspaceSetup(command),
    });
  }

  private _renderCurrentTiles(canGoBack: boolean) {
    return this._renderSetupOptions(panelText("New Workspace in Current Folder"), canGoBack, html`
      ${this._renderOption('repo-clone', panelText("Zephyr IDE Workspace from Git"),
        panelText("Clone a complete Zephyr IDE workspace or repo with projects as subdirectories using Git."),
        panelText("Team collaboration and shared environments"),
        'workspaceSetupFromGit')}
      ${this._renderOption('git-branch', panelText("West Workspace from Git"),
        panelText("Clone a west manifest repo (contains west.yml) using West Init."),
        panelText("Upstream Zephyr projects and community examples"),
        'workspaceSetupFromWestGit')}
      ${this._renderOption('new-folder', panelText("Standard Workspace"),
        panelText("Create a self-contained workspace with Zephyr installed locally."),
        panelText("Individual projects or specific Zephyr versions"),
        'workspaceSetupStandard')}
      ${this._renderOption('folder-library', panelText("Open Current Directory"),
        panelText("Set up the current directory for Zephyr development, preserving existing files."),
        panelText("Existing projects with west.yml or .west folder"),
        'workspaceSetupFromCurrentDirectory')}
      ${this._renderOption('pass', panelText("Mark as Complete"),
        panelText("Register the current directory as an already-set-up workspace without running setup."),
        panelText("Already-configured Zephyr installations"),
        'markWorkspaceComplete')}`);
  }

  private _renderExternalTiles() {
    return this._renderSetupOptions(panelText("New Workspace in External Directory"), true, html`
      ${this._renderOption('git-branch', panelText("West Workspace from Git"),
        panelText("Clone a west manifest repo (contains west.yml) using West Init."),
        panelText("Upstream Zephyr projects and community examples"),
        'workspaceSetupFromWestGitExternal')}
      ${this._renderOption('new-folder', panelText("Standard Workspace"),
        panelText("Create a self-contained workspace with Zephyr installed locally."),
        panelText("Individual projects or specific Zephyr versions"),
        'workspaceSetupStandardExternal')}
      ${this._renderOption('folder-library', panelText("Open External Directory"),
        panelText("Set up the external directory for Zephyr development, preserving existing files."),
        panelText("Existing projects with west.yml or .west folder"),
        'workspaceSetupFromDirectoryExternal')}
      ${this._renderOption('pass', panelText("Mark as Complete"),
        panelText("Register the external directory as an already-set-up workspace without running setup."),
        panelText("Already-configured Zephyr installations"),
        'markWorkspaceCompleteExternal')}`);
  }
}
