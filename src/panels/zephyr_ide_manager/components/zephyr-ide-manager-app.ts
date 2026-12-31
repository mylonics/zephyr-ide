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
import { renderModuleList } from "../../webview_shared/module-list";
import { renderIcon, renderLoading, renderPageHeader } from "../../webview_shared/page-elements";

interface BlobModuleInfo {
  moduleName: string;
  isFetched: boolean;
  fileCount: number;
  fetchedCount: number;
}

interface SampleProjectInfo {
  name: string;
  relPath: string;
}

interface ZephyrIdeCommandsInfo {
  linux?: string[];
  windows?: string[];
  mac?: string[];
}

interface ManagerData {
  toolchains: string[];
  blobs: string[];
  pipPackages: string[];
  pipRequirements: string[];
  sampleProjects: SampleProjectInfo[];
  commands: ZephyrIdeCommandsInfo;
}

@customElement("zephyr-ide-manager-app")
export class ZephyrIDEManagerApp extends ZephyrLitElement {
  @state() private _data: ManagerData | undefined;
  @state() private _blobModules: BlobModuleInfo[] = [];
  @state() private _blobFilter = "";
  @state() private _blobLoading = false;
  @state() private _selectedBlobs = new Set<string>();
  @state() private _blobInstalling = false;
  @state() private _blobProgress = "";

  connectedCallback() {
    super.connectedCallback();
    window.addEventListener("message", this._onMessage);
    this.postCommand("ready");
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    window.removeEventListener("message", this._onMessage);
  }

  private _onMessage = (event: MessageEvent) => {
    const msg = event.data;
    switch (msg.command) {
      case "updateContent":
        this._data = msg.data;
        break;
      case "blobListLoading":
        this._blobLoading = true;
        break;
      case "blobListResult":
        this._blobLoading = false;
        this._blobModules = Array.isArray(msg.data) ? msg.data : [];
        this._selectedBlobs = new Set(Array.from(this._selectedBlobs).filter(s => this._blobModules.some(m => m.moduleName === s && !m.isFetched)));
        break;
      case "blobInstallProgress":
        this._blobProgress = String(msg.data ?? "");
        break;
      case "blobInstallResult":
        // The refreshed list that follows drops fetched modules from the selection; failed ones stay selected.
        this._blobInstalling = false;
        this._blobProgress = msg.data ? panelText("Blob installation completed.") : panelText("Blob installation failed.");
        break;
    }
  };

  private _refresh() {
    this._blobLoading = true;
    this.postCommand("refresh");
  }

  private _installSelectedBlobs() {
    const modules = Array.from(this._selectedBlobs);
    if (modules.length === 0) { return; }
    this._blobInstalling = true;
    this._blobProgress = "";
    this.vscodeApi.postMessage({ command: "installBlobModules", modules });
  }

  private _blobDetail({ isFetched, fileCount, fetchedCount }: BlobModuleInfo): string {
    if (isFetched) { return panelText("Fetched"); }
    if (fetchedCount > 0) { return panelText("{0} of {1} files fetched", fetchedCount, fileCount); }
    return fileCount === 1 ? panelText("1 file") : panelText("{0} files", fileCount);
  }

  render() {
    const header = renderPageHeader({
      title: panelText("Zephyr IDE Manager"),
      onOverview: () => this.postCommand("openSetupPanel"),
      subtitle: panelText("Manage zephyr-ide.json requirements and install workflows for toolchains, west blobs, Python packages, host tools, and sample projects in one place."),
      actions: html`<vscode-button secondary icon="refresh" ?disabled=${this._blobLoading} @click=${() => this._refresh()}>${panelText("Refresh")}</vscode-button>`,
    });
    const d = this._data;
    if (!d) {
      return html`<div class="container">${header}${renderLoading()}</div>`;
    }

    return html`
      <div class="container">
        ${header}
        <div class="card-grid manager-grid">
          ${this._renderCard(panelText("SDK Toolchains"), html`
            <vscode-button secondary @click=${() => this.postCommand("openSdkPanel")}>${panelText("Zephyr SDK")}</vscode-button>
            <vscode-button secondary icon="edit" @click=${() => this.postCommand("modifyToolchains")}>${panelText("Modify")}</vscode-button>
            <vscode-button icon="cloud-download" @click=${() => this.postCommand("installToolchains")}>${panelText("Install")}</vscode-button>`,
            this._renderChips(d.toolchains, panelText("No toolchains declared in zephyr-ide.json.")))}

          ${this._renderCard(panelText("Sample Projects"), html`
            <vscode-button secondary icon="edit" @click=${() => this.postCommand("modifySampleProjects")}>${panelText("Modify")}</vscode-button>`,
            this._renderChips(d.sampleProjects.map(p => `${p.name}: ${p.relPath}`), panelText("No sample projects declared in zephyr-ide.json.")))}

          ${this._renderCard(panelText("Pip Packages & Requirements"), html`
            <vscode-button secondary icon="edit" @click=${() => this.postCommand("modifyPipPackages")}>${panelText("Modify Packages")}</vscode-button>
            <vscode-button secondary icon="edit" @click=${() => this.postCommand("modifyPipRequirements")}>${panelText("Modify Requirements")}</vscode-button>
            <vscode-button icon="cloud-download" @click=${() => this.postCommand("installPipPackages")}>${panelText("Install All")}</vscode-button>`,
            html`
              ${this._renderChips(d.pipPackages, panelText("No pip packages declared in zephyr-ide.json."))}
              ${this._renderChips(d.pipRequirements, panelText("No requirements files declared in zephyr-ide.json."))}`, true)}

          ${this._renderBlobs()}

          ${this._renderCard(panelText("Host/Vendor Tools"), html`
            <vscode-button secondary @click=${() => this.postCommand("openHostToolsPanel")}>${panelText("Host Tools")}</vscode-button>`,
            html`<p class="hint">${panelText("Install platform package manager dependencies and vendor tools via the Host Tools workflow.")}</p>`, true)}

          ${this._renderCard(panelText("Terminal Commands"), html`
            <vscode-button secondary icon="edit" @click=${() => this.postCommand("modifyCommands")}>${panelText("Modify")}</vscode-button>
            <vscode-button icon="run-all" @click=${() => this.postCommand("runCommands")}>${panelText("Run Commands")}</vscode-button>`,
            this._renderCommands(d.commands), true)}
        </div>
      </div>
    `;
  }

  private _renderCard(title: string, actions: unknown, body: unknown, wide = false) {
    return html`
      <section class="card ${wide ? "is-wide" : ""}">
        <div class="card-header">
          <h2 class="card-title">${title}</h2>
          <div class="button-row">${actions}</div>
        </div>
        ${body}
      </section>`;
  }

  private _renderChips(items: string[], empty: string) {
    return items.length
      ? html`<div class="chip-list">${items.map(item => html`<span class="chip">${item}</span>`)}</div>`
      : html`<p class="empty-hint">${empty}</p>`;
  }

  private _renderBlobs() {
    const modules = this._blobModules;
    const fetchedCount = modules.filter(m => m.isFetched).length;
    const selectedCount = this._selectedBlobs.size;
    return this._renderCard(panelText("West Blobs"), html`
      <vscode-button secondary icon="edit" @click=${() => this.postCommand("modifyBlobs")}>${panelText("Modify")}</vscode-button>
      <vscode-button secondary icon="json" @click=${() => this.postCommand("installBlobsFromJson")}>${panelText("Install from zephyr-ide.json")}</vscode-button>
      <vscode-button icon="cloud-download" ?disabled=${selectedCount === 0 || this._blobInstalling} @click=${() => this._installSelectedBlobs()}>${panelText("Fetch Selected ({0})", selectedCount)}</vscode-button>`,
      html`
        ${this._blobLoading ? renderLoading(panelText("Loading blob modules…"))
          : modules.length === 0 ? html`<p class="empty-hint">${panelText("No west blob modules discovered. Run west update and refresh.")}</p>`
            : html`
              <p class="hint">${panelText("Fetched:")} ${fetchedCount} / ${modules.length}</p>
              ${renderModuleList({
                items: modules.map(m => ({ name: m.moduleName, detail: this._blobDetail(m), done: m.isFetched })),
                filter: this._blobFilter,
                selected: this._selectedBlobs,
                disabled: this._blobInstalling,
                onFilter: filter => { this._blobFilter = filter; },
                onSelect: selected => { this._selectedBlobs = selected; },
              })}`}
        ${!this._blobProgress ? nothing
          : this._blobInstalling ? renderLoading(this._blobProgress)
            : html`<p class="hint" role="status">${this._blobProgress}</p>`}`, true);
  }

  private _renderCommands(commands: ZephyrIdeCommandsInfo) {
    const platforms = ([["linux", "Linux"], ["windows", "Windows"], ["mac", "macOS"]] as const)
      .map(([key, label]) => ({ key, label, list: commands[key] ?? [] }))
      .filter(({ list }) => list.length > 0);
    if (platforms.length === 0) {
      return html`<p class="empty-hint">${panelText("No commands declared in zephyr-ide.json.")}</p>`;
    }
    return html`
      <p class="hint">${panelText("Click a command to run it.")}</p>
      ${platforms.map(({ key, label, list }) => html`
        <div class="command-group">
          <h3>${label}</h3>
          <div class="chip-list">
            ${list.map(command => html`
              <button type="button" class="chip" title="${panelText("Run this command")}"
                @click=${() => this.postCommand("runSingleCommand", { platform: key, commandText: command })}>
                ${renderIcon("play")}${command}
              </button>`)}
          </div>
        </div>`)}`;
  }
}
