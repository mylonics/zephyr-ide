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
import { html, nothing } from "lit";
import { customElement, state } from "lit/decorators.js";
import { ZephyrLitElement } from "../../webview_shared/lit-base";
import {
  renderBadge,
  renderCollapsible,
  renderEmptyState,
  renderIcon,
  renderLoading,
  renderNotice,
  renderPageHeader,
  renderSetupProgress,
  type SetupProgress,
} from "../../webview_shared/page-elements";
import { hasInstalledToolchains } from "../../../utilities/sdk-install-state";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface SDKVersion {
  version?: string;
  path?: string;
  installedToolchains?: string[];
  availableToolchains?: string[];
}

interface SDKListData {
  success: boolean;
  versions?: SDKVersion[];
  error?: string;
}

interface SDKPanelInitData {
  sdkInstalled: boolean;
  sdkVersionMap?: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Toolchain architecture grouping
// ---------------------------------------------------------------------------

interface ArchGroup {
  label: string;
  prefixes: string[];
}

const ARCH_GROUPS: ArchGroup[] = [
  { label: "ARM / AArch64", prefixes: ["arm-", "aarch64-"] },
  { label: "ARC", prefixes: ["arc-", "arc64-"] },
  { label: "RISC-V", prefixes: ["riscv64-"] },
  { label: "Xtensa", prefixes: ["xtensa-"] },
  { label: "x86", prefixes: ["x86_64-"] },
  { label: "MIPS", prefixes: ["mips-"] },
  { label: "Nios II", prefixes: ["nios2-"] },
  { label: "SPARC", prefixes: ["sparc-"] },
  { label: "MicroBlaze", prefixes: ["microblazeel-"] },
];

/** Group an array of toolchain names by architecture family. */
function groupToolchains(toolchains: string[]): Array<{ label: string; items: string[] }> {
  const buckets = new Map<string, string[]>();
  for (const tc of toolchains) {
    let matched = false;
    for (const group of ARCH_GROUPS) {
      if (group.prefixes.some(p => tc.startsWith(p))) {
        const bucket = buckets.get(group.label) ?? [];
        bucket.push(tc);
        buckets.set(group.label, bucket);
        matched = true;
        break;
      }
    }
    if (!matched) {
      // Catch-all bucket for toolchains that don't match any known architecture prefix.
      // These may be new toolchains added in a future SDK release not yet listed in ARCH_GROUPS.
      const bucket = buckets.get(panelText("Other")) ?? [];
      bucket.push(tc);
      buckets.set(panelText("Other"), bucket);
    }
  }
  return Array.from(buckets.entries()).map(([label, items]) => ({ label, items }));
}

/**
 * Compare two semver strings numerically, descending (newest first).
 * Pads the shorter version with zeros so "1.0" < "1.0.1" rather than equal.
 */
function compareSemverDesc(a: string, b: string): number {
  const parse = (v: string) => v.split(".").map(n => parseInt(n, 10));
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (diff !== 0) { return diff; }
  }
  // All numeric parts are equal; fall back to locale compare for stability
  return b.localeCompare(a);
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

@customElement("sdk-app")
export class SDKApp extends ZephyrLitElement {
  @state() private _initData: SDKPanelInitData | undefined;
  @state() private _sdkList: SDKListData | undefined;
  @state() private _sdkLoading = false;
  @state() private _progressData: SetupProgress | undefined;
  @state() private _buttonsDisabled = false;
  /** SDK versions (by string) whose "Not Installed" toolchains panel is expanded. */
  @state() private _expandedUnavailable = new Set<string>();
  /**
   * Pending toolchain changes keyed by SDK version string.
   * `adds` = toolchains the user wants to install.
   * `removes` = installed toolchains the user wants to uninstall.
   */
  @state() private _pendingAdds = new Map<string, Set<string>>();
  @state() private _pendingRemoves = new Map<string, Set<string>>();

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
    switch (msg.command) {
      case "updateContent":
        this._initData = msg.data;
        break;
      case "sdkListResult":
        this._sdkLoading = false;
        this._sdkList = msg.data;
        this._buttonsDisabled = false;
        // Clear all pending changes — the list is freshly loaded from disk
        this._pendingAdds = new Map();
        this._pendingRemoves = new Map();
        // Auto-expand the "Not Installed" section for any SDK version that has no
        // installed toolchains yet, so the user can immediately see what's available.
        // Only auto-expand versions not yet tracked — preserves manual collapse state
        // so user-collapsed sections do not re-open on subsequent list refreshes.
        if (msg.data?.versions) {
          const autoExpanded = new Set<string>(this._expandedUnavailable);
          for (const v of (msg.data.versions as SDKVersion[])) {
            const ver = v.version ?? "Unknown";
            if (!autoExpanded.has(ver) &&
              (v.installedToolchains?.length ?? 0) === 0 &&
              (v.availableToolchains?.length ?? 0) > 0) {
              autoExpanded.add(ver);
            }
          }
          this._expandedUnavailable = autoExpanded;
        }
        break;
      case "sdkListLoading":
        this._sdkLoading = true;
        break;
      case "sdkInstallProgress":
        this._handleProgress(msg.data);
        break;
    }
  };

  private _handleProgress(data: SetupProgress) {
    this._progressData = data;
    if (data.type === "complete" || data.type === "failed") {
      this._buttonsDisabled = false;
    }
  }

  private _installSDK() {
    this._buttonsDisabled = true;
    this.vscodeApi.postMessage({ command: "installSDK" });
  }

  private _listSDKs() {
    this._sdkLoading = true;
    this._buttonsDisabled = true;
    this.vscodeApi.postMessage({ command: "listSDKs" });
  }

  private _installZephyrIdeToolchains() {
    this._buttonsDisabled = true;
    this.vscodeApi.postMessage({ command: "installZephyrIdeToolchains" });
  }

  private _toggleUnavailable(version: string) {
    const next = new Set(this._expandedUnavailable);
    if (next.has(version)) {
      next.delete(version);
    } else {
      next.add(version);
    }
    this._expandedUnavailable = next;
  }

  /** Toggle a toolchain's pending state for a given SDK version. */
  private _toggleToolchain(version: string, toolchain: string, isInstalled: boolean) {
    if (isInstalled) {
      // Toggle pending-remove
      const removes = new Map(this._pendingRemoves);
      const set = new Set(removes.get(version) ?? []);
      if (set.has(toolchain)) {
        set.delete(toolchain);
      } else {
        set.add(toolchain);
      }
      removes.set(version, set);
      this._pendingRemoves = removes;
    } else {
      // Toggle pending-add
      const adds = new Map(this._pendingAdds);
      const set = new Set(adds.get(version) ?? []);
      if (set.has(toolchain)) {
        set.delete(toolchain);
      } else {
        set.add(toolchain);
      }
      adds.set(version, set);
      this._pendingAdds = adds;
    }
  }

  /** Send the pending changes for a version to the backend and clear local state. */
  private _applyChanges(version: string) {
    const toAdd = Array.from(this._pendingAdds.get(version) ?? []);
    const toRemove = Array.from(this._pendingRemoves.get(version) ?? []);
    if (toAdd.length === 0 && toRemove.length === 0) { return; }
    this._buttonsDisabled = true;
    this.vscodeApi.postMessage({ command: "applyToolchainChanges", version, toAdd, toRemove });
  }

  render() {
    if (!this._initData) {
      return html`<div class="container">${this._renderHeader()}${renderLoading()}</div>`;
    }

    const sdkIsInstalled = this._sdkList?.success
      ? (this._sdkList.versions ?? []).some(hasInstalledToolchains)
      : this._initData.sdkInstalled;

    return html`
      <div class="container">
        ${this._renderHeader(sdkIsInstalled ? renderBadge(panelText("Installed"), "success") : renderBadge(panelText("Not Installed"), "warning"))}
        ${this._progressData ? renderSetupProgress(this._progressData, {
          onDismiss: () => { this._progressData = undefined; },
          onRetry: () => this._installSDK(),
        }) : nothing}
        ${this._renderSDKList()}
        <p class="hint">
          ${panelText("SDK search location priority: zephyr-ide.toolchainDirectory (settings.json), then ZEPHYR_SDK_INSTALL_DIR (environment), then ~/.zephyr_ide/toolchains. If your SDKs are not visible here, set zephyr-ide.toolchainDirectory in settings.json.")}
        </p>
      </div>
    `;
  }

  private _renderHeader(status?: unknown) {
    return renderPageHeader({
      title: panelText("Zephyr SDK"),
      onOverview: () => this.postCommand("openSetupPanel"),
      status,
      subtitle: panelParts(panelText("The Zephyr SDK provides GNU toolchains for cross-compiling to supported target architectures. Click any toolchain chip to toggle it for installation or removal, then click {0} on the SDK version card to install or remove the selected toolchains. For west blobs, pip packages, host tools, and sample project management, use {1}."),
        html`<strong>${panelText("Apply")}</strong>`, html`<strong>${panelText("Zephyr IDE Manager")}</strong>`),
      actions: html`
        <vscode-button icon="cloud-download" ?disabled=${this._buttonsDisabled} @click=${() => this._installSDK()}>${panelText("Install / Update")}</vscode-button>
        <vscode-button secondary icon="json" ?disabled=${this._buttonsDisabled} @click=${() => this._installZephyrIdeToolchains()}
          title="${panelText("Install toolchains declared in .vscode/zephyr-ide.json")}">${panelText("Install from zephyr-ide.json")}</vscode-button>
        <vscode-button secondary icon="refresh" ?disabled=${this._buttonsDisabled} @click=${() => this._listSDKs()}>${panelText("Refresh")}</vscode-button>
        <vscode-button secondary @click=${() => this.postCommand("openZephyrIDEManager")}
          title="${panelText("Open Zephyr IDE Manager for blobs, pip packages, and sample projects")}">${panelText("Zephyr IDE Manager")}</vscode-button>`,
    });
  }

  private _renderSDKList() {
    if (this._sdkLoading) { return renderLoading(panelText("Loading SDK information...")); }

    const data = this._sdkList;
    if (!data) { return nothing; }

    if (!data.success) {
      return renderNotice("error", data.error || panelText("Failed to list SDKs"), {
        actions: html`<vscode-button secondary icon="refresh" @click=${() => this._listSDKs()}>${panelText("Retry")}</vscode-button>`,
      });
    }

    const versions = [...data.versions ?? []].sort((a, b) => compareSemverDesc(a.version ?? "", b.version ?? ""));
    if (versions.length === 0) {
      return html`<div class="card-stack sdk-list">
        ${renderEmptyState("package", panelText("No SDK Installed"), {
          text: panelText("Install the Zephyr SDK to get the toolchains that build your projects."),
          actions: html`<vscode-button icon="cloud-download" ?disabled=${this._buttonsDisabled} @click=${() => this._installSDK()}>${panelText("Install SDK")}</vscode-button>`,
        })}
      </div>`;
    }
    return html`<div class="card-stack sdk-list">${versions.map(v => this._renderSDKVersion(v))}</div>`;
  }

  private _renderSDKVersion(version: SDKVersion) {
    const ver = version.version ?? "Unknown";
    const installed = version.installedToolchains ?? [];
    const available = version.availableToolchains ?? [];
    const notInstalled = available.filter(tc => !installed.includes(tc));
    const zephyrLabel = this._initData?.sdkVersionMap?.[ver];

    const adds = this._pendingAdds.get(ver)?.size ?? 0;
    const removes = this._pendingRemoves.get(ver)?.size ?? 0;

    return html`
      <div class="card card-flush">
        <div>
          <div class="card-header">
            <h2 class="card-title">${panelText("Zephyr SDK")} ${ver} ${zephyrLabel ? renderBadge(zephyrLabel) : nothing}</h2>
            <div class="button-row">
              ${adds || removes ? html`
                ${adds ? renderBadge(`+${adds}`, "info") : nothing}
                ${removes ? renderBadge(`−${removes}`, "error") : nothing}
                <vscode-button icon="check" ?disabled=${this._buttonsDisabled} @click=${() => this._applyChanges(ver)}>${panelText("Apply")}</vscode-button>
                <vscode-button secondary icon="discard" ?disabled=${this._buttonsDisabled} @click=${() => this._discardChanges(ver)}>${panelText("Revert")}</vscode-button>
              ` : nothing}
              <span class="hint">${panelText("{0} / {1} toolchains", installed.length, installed.length + notInstalled.length)}</span>
              ${version.path ? html`
                <vscode-button icon-only icon="trash" ?disabled=${this._buttonsDisabled} @click=${() => this._removeSDKVersion(ver)}
                  title="${panelText("Remove entire SDK {0} from disk", ver)}"></vscode-button>` : nothing}
            </div>
          </div>
          <code>${version.path ?? "—"}</code>
        </div>

        <div>
          ${installed.length > 0 ? html`
            <h3>${panelText("Installed Toolchains ({0})", installed.length)}</h3>
            ${this._renderToolchains(installed, ver, true)}` : html`
            <p class="empty-hint">${panelParts(panelText("No toolchains installed yet. Select toolchains below and click {0}."), html`<strong>${panelText("Apply")}</strong>`)}</p>`}
        </div>

        ${notInstalled.length > 0 ? renderCollapsible({
          title: panelText("Available Toolchains ({0})", notInstalled.length),
          expanded: this._expandedUnavailable.has(ver),
          onToggle: () => this._toggleUnavailable(ver),
          body: () => this._renderToolchains(notInstalled, ver, false),
        }) : nothing}
      </div>
    `;
  }

  /** Remove the entire SDK version directory (after backend confirmation). */
  private _removeSDKVersion(version: string) {
    // Do NOT disable buttons here — the backend shows a modal first and may
    // cancel without doing anything. Buttons lock automatically if the backend
    // proceeds, via the sdkListLoading → sdkListResult cycle.
    this.vscodeApi.postMessage({ command: "removeSDKVersion", version });
  }

  /** Discard all pending changes for a version without applying them. */
  private _discardChanges(version: string) {
    const adds = new Map(this._pendingAdds);
    const removes = new Map(this._pendingRemoves);
    adds.delete(version);
    removes.delete(version);
    this._pendingAdds = adds;
    this._pendingRemoves = removes;
  }

  /** Toolchains as chips to select for installation or removal. */
  private _renderToolchains(toolchains: string[], version: string, isInstalled: boolean) {
    const pending = (isInstalled ? this._pendingRemoves : this._pendingAdds).get(version);
    return html`
      <div class="toolchain-groups">
        ${groupToolchains(toolchains).map(({ label, items }) => html`
          <div class="toolchain-group ${items.length > 4 ? "is-wide" : ""}">
            <div class="hint">${label}</div>
            <div class="chip-list">
              ${items.map(toolchain => {
                const isPending = pending?.has(toolchain) ?? false;
                const [tone, icon, title] = isInstalled
                  ? (isPending ? ["tone-error", "trash", panelText("Click to keep this toolchain")] : ["tone-success", "check", panelText("Click to mark for removal")])
                  : (isPending ? ["tone-info", "cloud-download", panelText("Click to deselect")] : ["", "add", panelText("Click to select for installation")]);
                return html`
                  <button type="button" class="chip ${tone}" aria-pressed=${isPending ? "true" : "false"} title=${title}
                    ?disabled=${this._buttonsDisabled} @click=${() => this._toggleToolchain(version, toolchain, isInstalled)}>
                    ${renderIcon(icon)}<span class=${isInstalled && isPending ? "is-removed" : ""}>${toolchain}</span>
                  </button>`;
              })}
            </div>
          </div>`)}
      </div>`;
  }
}
