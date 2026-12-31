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
import { customElement, state } from 'lit/decorators.js';
import { ZephyrLitElement } from '../../webview_shared/lit-base';
import { renderBadge, renderLoading, renderNotice, renderPageHeader } from '../../webview_shared/page-elements';

interface PackageStatus {
  name: string;
  package: string;
  available: boolean;
  /**
   * True when this package was previously installed but is not yet visible on
   * PATH (typically because VS Code wasn't fully restarted after install). The
   * extension persists these across window reloads so the badge survives.
   */
  pendingRestart?: boolean;
}

interface HostToolsStatus {
  managerName: string;
  managerAvailable: boolean;
  managerInstallUrl?: string;
  packages: PackageStatus[];
  /** All packages are waiting for their availability check. */
  checking?: boolean;
  /** Only set on Windows. */
  windowsLongPathsEnabled?: boolean;
  /** Only set on Windows. */
  sevenZipAvailable?: boolean;
}

type PackageState = 'checking' | 'installing' | 'installed' | 'pending-restart' | 'error';

/** "Install All" from the click until its result was shown. */
interface InstallAll {
  total: number;
  current: number;
  /** One package manager command installs all of them, so there is no progress per package. */
  batch?: boolean;
  result?: 'done' | 'pending-restart' | 'error';
}

@customElement('host-tools-app')
export class HostToolsApp extends ZephyrLitElement {
  @state() private _status?: HostToolsStatus;
  @state() private _error?: string;
  /** What is known about a package beyond the last status. */
  @state() private _states: Record<string, PackageState> = {};
  @state() private _installAll?: InstallAll;
  @state() private _sevenZipInstalling = false;

  connectedCallback() {
    super.connectedCallback();
    window.addEventListener('message', this._onMessage);
    this._refresh();
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    window.removeEventListener('message', this._onMessage);
  }

  // ── Messages ──────────────────────────────────────────────

  private _onMessage = (e: MessageEvent) => {
    const msg = e.data as Record<string, any>;
    switch (msg.command) {
      case 'hostToolsUpdateStatus':
        this._error = msg.error;
        if (msg.data) { this._onStatus(msg.data); }
        break;
      case 'hostToolsPackageChecked':
        this._onPackageChecked(msg.packageName, msg.available);
        break;
      case 'hostToolsInstallAllStarted':
        this._installAll = { total: msg.total, current: 0 };
        break;
      case 'hostToolsPackageInstalling':
        if (this._installAll) { this._installAll = { total: msg.total, current: msg.current, batch: msg.batch }; }
        this._setState(msg.packageName, 'installing');
        break;
      case 'hostToolsPackageInstalled':
        this._setState(msg.packageName, !msg.success ? 'error' : msg.pendingRestart ? 'pending-restart' : 'installed');
        break;
      case 'hostToolsInstallAllComplete':
        this._onInstallAllComplete(msg.needsRestart, msg.hasErrors);
        break;
      case 'sevenZipInstalling':
        this._sevenZipInstalling = true;
        break;
      case 'sevenZipInstalled':
        this._sevenZipInstalling = false;
        if (this._status) { this._status = { ...this._status, sevenZipAvailable: msg.available }; }
        break;
    }
  };

  private _onStatus(status: HostToolsStatus) {
    this._status = status;
    if (!status.checking) { return; }
    const states = { ...this._states };
    for (const { name, pendingRestart } of status.packages) {
      // Refresh stays enabled during an installation, and must not hide its progress.
      if (this._installAll && ['installing', 'installed', 'error'].includes(states[name])) { continue; }
      states[name] = pendingRestart ? 'pending-restart' : 'checking';
    }
    this._states = states;
  }

  private _onPackageChecked(name: string, available: boolean) {
    if (this._status) {
      const packages = this._status.packages.map(pkg => pkg.name === name ? { ...pkg, available } : pkg);
      this._status = { ...this._status, packages };
    }
    // An installed package stays unavailable until the restart.
    if (this._states[name] === 'pending-restart' && !available) { return; }
    this._setState(name, undefined);
  }

  private _onInstallAllComplete(needsRestart: boolean, hasErrors: boolean) {
    this._installAll = {
      ...this._installAll ?? { total: 0, current: 0 },
      result: needsRestart ? 'pending-restart' : hasErrors ? 'error' : 'done',
    };
    // Long enough to read the result on the button.
    setTimeout(() => {
      this._installAll = undefined;
      this._refresh();
    }, 2000);
  }

  private _setState(name: string, value: PackageState | undefined) {
    const { [name]: _, ...others } = this._states;
    this._states = value ? { ...others, [name]: value } : others;
  }

  // ── Actions ───────────────────────────────────────────────

  private _refresh() {
    this.postCommand('hostToolsCheckStatus');
  }

  private _installMissing() {
    if (this._installAll) { return; }
    const packageNames = this._missingPackages().map(pkg => pkg.name);
    // Set before the extension answers, so that a second click does nothing.
    this._installAll = { total: packageNames.length, current: 0 };
    this.vscodeApi.postMessage({ command: 'hostToolsInstallAllMissingPackages', packageNames });
  }

  /** Without the packages that are being checked or installed. */
  private _missingPackages(): PackageStatus[] {
    return this._status?.packages.filter(({ name, available }) =>
      !available && (!this._states[name] || this._states[name] === 'error')) ?? [];
  }

  // ── Render ────────────────────────────────────────────────

  render() {
    const status = this._status;
    return html`
      <div class="container">
        ${this._renderHeader()}
        ${status?.windowsLongPathsEnabled === false ? this._renderLongPathsNotice() : nothing}
        ${this._error ? renderNotice('error', this._error, {
          actions: html`<vscode-button secondary icon="refresh" @click=${() => this._refresh()}>${panelText("Retry")}</vscode-button>`,
        }) : !status ? renderLoading(panelText("Checking package manager..."))
          : html`
            ${this._renderManager(status)}
            ${this._renderPackages(status)}`}
        ${status?.sevenZipAvailable !== undefined ? this._render7Zip(status.sevenZipAvailable) : nothing}
      </div>
    `;
  }

  private _renderHeader() {
    const missing = this._missingPackages().length;
    const checking = Object.values(this._states).includes('checking');
    const known = this._status && !this._error && !checking;
    return renderPageHeader({
      title: panelText("Host Tools"),
      onOverview: () => this.postCommand('openSetupPanel'),
      status: !known ? undefined
        : missing ? renderBadge(panelText("Setup Required"), 'warning') : renderBadge(panelText("Ready"), 'success'),
      subtitle: panelText("Install and maintain local system dependencies for Zephyr development."),
      actions: html`
        ${this._status && !this._error ? this._renderPrimaryButton(missing, checking) : nothing}
        <vscode-button secondary icon="refresh" @click=${() => this._refresh()}>${panelText("Refresh")}</vscode-button>
        ${known && missing ? html`
          <vscode-button secondary icon="check" @click=${() => this.postCommand('markComplete')}>${panelText("Skip & Mark as Complete")}</vscode-button>` : nothing}`,
    });
  }

  /** The next step: wait, install, or go on with the setup. */
  private _renderPrimaryButton(missing: number, checking: boolean) {
    const busy = (icon: string, text: string) =>
      html`<vscode-button disabled icon=${icon} ?icon-spin=${icon === 'loading'}>${text}</vscode-button>`;

    const install = this._installAll;
    if (install) {
      switch (install.result) {
        case 'pending-restart': return busy('warning', panelText("Pending Restart"));
        case 'error': return busy('error', panelText("Installation Failed"));
        case 'done': return busy('check', panelText("All Packages Installed"));
      }
      return busy('loading', install.batch
        ? panelText("Installing {0} package(s)…", install.total)
        : panelText("Installing Packages ({0}/{1})", install.current, install.total));
    }
    if (checking) { return busy('loading', panelText("Checking Packages…")); }
    if (!missing) {
      return html`<vscode-button icon="arrow-right" @click=${() => this.postCommand('openSetupPanel')}>${panelText("Continue to Overview")}</vscode-button>`;
    }
    return html`
      <vscode-button icon="cloud-download" ?disabled=${!this._status?.managerAvailable || this._isInstalling()}
        @click=${() => this._installMissing()}>${panelText("Install All Missing Packages")}</vscode-button>`;
  }

  private _isInstalling() {
    return this._installAll !== undefined || this._sevenZipInstalling || Object.values(this._states).includes('installing');
  }

  private _renderLongPathsNotice() {
    return renderNotice('warning', html`
      <strong>${panelText("Windows Long Path Support is not enabled.")}</strong>
      <span>${panelParts(panelText("Without long path support, building Python packages from source (such as {0}) may fail because the build directories created by pip can exceed Windows' default 260-character path limit."), html`<code>hidapi</code>`)}</span>
      <span>${panelText("Click the button below to enable long path support system-wide. This requires administrator privileges and takes effect immediately — no restart is needed.")}</span>
      <div><vscode-button @click=${() => this.postCommand('enableWindowsLongPaths')}>${panelText("Enable Windows Long Path Support")}</vscode-button></div>`);
  }

  private _renderManager({ managerName, managerAvailable, managerInstallUrl }: HostToolsStatus) {
    return html`
      <section class="section">
        <div class="section-header"><h2>${panelText("Package Manager")}</h2></div>
        <div class="card card-row">
          <div class="card-row-info">
            <div class="card-title">${managerName}</div>
            ${managerAvailable ? nothing : html`
              <div class="card-row-detail">${panelText("The {0} package manager is required but not installed.", managerName)}</div>`}
          </div>
          ${managerAvailable ? renderBadge(panelText("Available"), 'success') : html`
            ${renderBadge(panelText("Not Available"), 'error')}
            <vscode-button icon=${managerInstallUrl ? 'link-external' : 'cloud-download'}
              @click=${() => this.postCommand(managerInstallUrl ? 'hostToolsOpenManagerInstallUrl' : 'hostToolsInstallPackageManager')}>${panelText("Install {0}", managerName)}</vscode-button>`}
        </div>
      </section>`;
  }

  private _renderPackages({ packages, managerAvailable }: HostToolsStatus) {
    const available = packages.filter(pkg => pkg.available || this._states[pkg.name] === 'installed').length;
    return html`
      <section class="section">
        <div class="section-header">
          <h2>${panelText("Required Development Tools")}</h2>
          <span class="hint">${panelText("{0} of {1} available", available, packages.length)}</span>
        </div>
        <div class="card card-flush">${packages.map(pkg => this._renderPackage(pkg, managerAvailable))}</div>
        <p class="hint">${panelText("VS Code may need to be restarted after installation for tools to be available in the PATH.")}</p>
      </section>`;
  }

  private _renderPackage(pkg: PackageStatus, managerAvailable: boolean) {
    const packageState = this._states[pkg.name];
    const canInstall = managerAvailable && !pkg.available && (!packageState || packageState === 'error');
    return html`
      <div class="card-row">
        <div class="card-row-info">
          <div class="card-title">${pkg.name}</div>
          ${pkg.package === pkg.name ? nothing : html`<div class="card-row-detail"><code>${pkg.package}</code></div>`}
        </div>
        ${this._renderPackageBadge(pkg.available, packageState)}
        ${canInstall ? html`
          <vscode-button secondary icon="cloud-download" ?disabled=${this._isInstalling()}
            @click=${() => this.postCommand('hostToolsInstallPackage', { packageName: pkg.name })}>${panelText("Install")}</vscode-button>` : nothing}
      </div>`;
  }

  private _renderPackageBadge(available: boolean, packageState?: PackageState) {
    switch (packageState) {
      case 'checking': return renderBadge(panelText("Checking"), 'neutral', { icon: 'loading', spin: true });
      case 'installing': return renderBadge(panelText("Installing"), 'info', { icon: 'loading', spin: true });
      case 'pending-restart': return renderBadge(panelText("Pending Restart"), 'warning', { title: panelText("VS Code may need to be restarted after installation for tools to be available in the PATH.") });
      case 'installed': return renderBadge(panelText("Installed"), 'success');
      case 'error': return renderBadge(panelText("Installation Failed"), 'error');
    }
    return available ? renderBadge(panelText("Installed"), 'success') : renderBadge(panelText("Not Installed"), 'warning');
  }

  private _render7Zip(installed: boolean) {
    return html`
      <section class="section">
        <div class="section-header">
          <h2>${panelText("Optional: 7-Zip")}</h2>
          ${installed ? renderBadge(panelText("Installed"), 'success') : html`
            <vscode-button secondary icon=${this._sevenZipInstalling ? 'loading' : 'cloud-download'} ?icon-spin=${this._sevenZipInstalling}
              ?disabled=${this._sevenZipInstalling} @click=${() => this.postCommand('install7zip')}>
              ${this._sevenZipInstalling ? panelText("Installing…") : panelText("Install 7-Zip")}
            </vscode-button>`}
        </div>
        <div class="card seven-zip">
          <p>
            <strong>${panelText("7-Zip is no longer required for Zephyr IDE SDK installation.")}</strong>
            ${panelParts(panelText("The extension extracts {1} archives with Windows' built-in {0}. If an archive cannot be extracted that way, it downloads the standalone 7-Zip extractor (7zr.exe) automatically."), html`<code>tar.exe</code>`, html`<code>.7z</code>`)}
          </p>
          <p>
            ${panelParts(panelText("If you plan to use the {0} command-line tool directly, you may want 7-Zip available on your PATH."), html`<code>west sdk</code>`)}
            ${panelParts(panelText("For most users, we recommend using the Zephyr IDE SDK panel ({0}) instead — no 7-Zip required."), html`<strong>${panelText("Zephyr SDK")}</strong>`)}
          </p>
        </div>
      </section>
    `;
  }
}
