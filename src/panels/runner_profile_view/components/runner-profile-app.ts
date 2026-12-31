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
import { live } from "lit/directives/live.js";
import { formatOptions, optionPresets, parseOptions } from "../cortex-debug-options";
import { ZephyrLitElement } from "../../webview_shared/lit-base";
import { renderBadge, renderEmptyState, renderIcon, renderLoading, renderPageHeader } from "../../webview_shared/page-elements";
import { renderTextList } from "../../webview_shared/text-list";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type BindKind = "auto" | "west-flash" | "launch" | "cortex-debug" | "west-debug";

/** How a debug slot starts its session. */
type DebugMethod = Exclude<BindKind, "west-flash">;
type DebugSlot = "buildDebug" | "debug" | "attach";
type Slot = "flash" | DebugSlot;
const DEBUG_SLOTS: DebugSlot[] = ["buildDebug", "debug", "attach"];

/** Whether cortex-debug options have an effect. A Build and Debug slot on "auto" uses the Debug slot instead. */
const hasOptions = (slot: DebugSlot, method: DebugMethod) => method !== "launch" && !(slot === "buildDebug" && method === "auto");

interface ProfileBind {
  kind: BindKind;
  runner?: string;
  extraArgs?: string[];   // west-flash and west-debug only
  name?: string;         // launch only
  enableRtt?: boolean;   // cortex-debug only
  probe?: string;        // cortex-debug only
  cortexDebugOptions?: Record<string, unknown>; // all debug kinds but launch
}

interface Profile {
  name: string;
  flash: ProfileBind;
  buildDebug?: ProfileBind;
  debug: ProfileBind;
  attach: ProfileBind;
}

type Scope = "user" | "workspace";

interface PanelData {
  userProfiles: Profile[];
  workspaceProfiles: Profile[];
  hasWorkspace: boolean;
  knownRunners: string[];
  knownCortexDebugRunners: string[];
  knownWestDebugRunners: string[];
  /** All launch.json config names (any type); shown in a combined dropdown for the "launch" bind kind. */
  launchConfigNames: string[];
  activeProfileName?: string;
  /** "local" = BuildState override wins; "workspace" = JSON value; "none" = no profile set. */
  activeProfileScope?: "local" | "workspace" | "none";
  activeBuildLabel?: string;
  /** From the active build's runners.yaml: its defaults, and the known runners it doesn't list. */
  activeBuildRunners?: { flash?: string; debug?: string; unlisted: string[] };
  /** profile name -> list of "<project> / <build>" strings using it */
  usageByName?: Record<string, string[]>;
  /** Fields that cortex-debug options can't set. */
  reservedOptions: string[];
  /** Mirror of `zephyr-ide.separateBuildDebugProfile` setting. */
  separateBuildDebugProfile?: boolean;
  /**
   * When set, the webview should scroll the named profile card into view after
   * the next render. Typically set after profile creation or duplication.
   */
  scrollToProfile?: string;
}

/**
 * Single-page editor for Runner Profiles. Profiles are listed grouped by
 * scope (workspace + user); each card has an inline editor that posts a
 * `saveProfile` message on demand. Deletes and creates round-trip through
 * the extension host which prompts for confirmation when destructive.
 */
@customElement("runner-profile-app")
export class RunnerProfileApp extends ZephyrLitElement {
  @state() private _data: PanelData | undefined;

  /** Local working copy of every profile keyed by `<scope>:<originalName>`.
   *  Drives "Save" / "Revert" affordances and lets users abandon edits. */
  @state() private _drafts: Map<string, Profile> = new Map();

  /** Tracks which arg editors are showing the variable substitution help.
   *  Key: `<scope>:<originalName>:<slot>` */
  @state() private _showVarHelp: Set<string> = new Set();

  /** Text being typed into the options editors. Kept after leaving the field only while it has mistakes.
   *  Key: `<scope>:<originalName>:<slot>` */
  @state() private _optionTexts: Map<string, string> = new Map();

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
    if (msg?.command === "svdFilePicked") {
      this._addOptions(msg.scope, msg.name, msg.slot, { svdFile: msg.path });
      return;
    }
    if (msg?.command === "updateContent" && msg.data) {
      this._data = msg.data as PanelData;
      // Drop drafts whose original profile no longer exists in the new payload,
      // and drop drafts that now match the saved server state (e.g. after a
      // successful save the panel should revert to clean).
      const next = new Map<string, Profile>();
      for (const [k, v] of this._drafts) {
        const [scopeStr, ...nameParts] = k.split(":");
        const pName = nameParts.join(":");
        const serverList = scopeStr === "user"
          ? this._data.userProfiles
          : this._data.workspaceProfiles;
        const serverProfile = serverList.find(p => p.name === pName);
        // Keep draft only if profile still exists AND the draft differs from server.
        if (serverProfile && !profilesEqual(v, serverProfile)) {
          next.set(k, v);
        }
      }
      this._drafts = next;
      // Scroll newly created / duplicated profile into view after render.
      const scrollTo = this._data.scrollToProfile;
      if (scrollTo) {
        this.updateComplete.then(() => {
          const id = "profile-card--" + CSS.escape(scrollTo);
          const el = this.renderRoot?.querySelector(`#${id}`) as HTMLElement | null;
          el?.scrollIntoView({ behavior: "smooth", block: "nearest" });
          el?.focus();
        });
      }
    }
  };

  // -- Draft helpers --

  private _key(scope: Scope, originalName: string): string {
    return `${scope}:${originalName}`;
  }

  private _draftFor(scope: Scope, original: Profile): Profile {
    const key = this._key(scope, original.name);
    return this._drafts.get(key) ?? original;
  }

  private _updateDraft(scope: Scope, originalName: string, patch: (p: Profile) => Profile) {
    const key = this._key(scope, originalName);
    const original = this._findOriginal(scope, originalName);
    if (!original) { return; }
    const base = this._drafts.get(key) ?? cloneProfile(original);
    const updated = patch(cloneProfile(base));
    const next = new Map(this._drafts);
    if (profilesEqual(updated, original)) {
      next.delete(key);
    } else {
      next.set(key, updated);
    }
    this._drafts = next;
  }

  private _findOriginal(scope: Scope, name: string): Profile | undefined {
    const list = scope === "user"
      ? this._data?.userProfiles ?? []
      : this._data?.workspaceProfiles ?? [];
    return list.find(p => p.name === name);
  }

  private _isDirty(scope: Scope, originalName: string): boolean {
    return this._drafts.has(this._key(scope, originalName)) || this._hasOptionErrors(scope, originalName);
  }

  // -- Action handlers --

  private _onCreate(scope: Scope) {
    this.postCommand("createProfile", { scope });
  }

  private _onSave(scope: Scope, originalName: string) {
    const draft = this._drafts.get(this._key(scope, originalName));
    if (!draft) { return; }
    // Posting a non-string nested object is fine via raw postMessage.
    this.vscodeApi.postMessage({
      command: "saveProfile",
      scope,
      originalName,
      profile: draft,
    });
  }

  private _onRevert(scope: Scope, originalName: string) {
    const next = new Map(this._drafts);
    next.delete(this._key(scope, originalName));
    this._drafts = next;
    DEBUG_SLOTS.forEach(slot => this._setOptionText(scope, originalName, slot, undefined));
  }

  private _onDelete(scope: Scope, name: string) {
    this.vscodeApi.postMessage({ command: "deleteProfile", scope, name });
  }

  private _onDuplicate(scope: Scope, name: string) {
    this.vscodeApi.postMessage({ command: "duplicateProfile", scope, name });
  }

  private _openBuildDebugSetting() {
    this.postCommand("openBuildDebugSetting");
  }

  private _onSelectActiveProfile() {
    // Omit `name` -> host opens the QuickPick.
    this.vscodeApi.postMessage({ command: "setActiveProfile" });
  }

  private _onUseForActiveBuild(name: string) {
    this.vscodeApi.postMessage({ command: "setActiveProfile", name });
  }

  private _onClearActiveBuildProfile() {
    this.vscodeApi.postMessage({ command: "setActiveProfile", name: null });
  }

  private _onSaveActiveProfileToWorkspace() {
    this.vscodeApi.postMessage({ command: "saveActiveProfileToWorkspace" });
  }

  private _onResetActiveProfileToWorkspace() {
    this.vscodeApi.postMessage({ command: "resetActiveProfileToWorkspace" });
  }

  // -- Field editors --

  private _onNameInput(scope: Scope, originalName: string, e: Event) {
    const value = stringFromEvent(e);
    this._updateDraft(scope, originalName, (p) => ({ ...p, name: value }));
  }

  private _onFlashMethodChange(scope: Scope, originalName: string, e: Event) {
    const kind = stringFromEvent(e);
    this._updateDraft(scope, originalName, (p) => {
      if (p.flash.kind === kind) { return p; }
      const runners = this._runnersFor("west-flash");
      const runner = runners.find(name => name === this._data!.activeBuildRunners?.flash) ?? runners[0];
      return { ...p, flash: kind === "west-flash" ? { kind, runner, extraArgs: [] } : { kind: "auto" } };
    });
  }

  private _onFlashRunnerChange(scope: Scope, originalName: string, e: Event) {
    const runner = stringFromEvent(e);
    this._updateDraft(scope, originalName, (p) => ({ ...p, flash: { ...p.flash, runner } }));
  }

  private _onDebugMethodChange(scope: Scope, originalName: string, slot: DebugSlot, e: Event) {
    const kind = stringFromEvent(e) as DebugMethod;
    this._setOptionText(scope, originalName, slot, undefined);
    this._updateDraft(scope, originalName, (p) => {
      const current: ProfileBind = p[slot] ?? { kind: "auto" };
      if (current.kind === kind) { return p; }
      const bind: ProfileBind = { kind };
      if (kind === "launch") {
        bind.name = this._data!.launchConfigNames[0] ?? "";
      } else if (kind !== "auto") {
        // Keep the runner when the other method knows it too.
        const runners = this._runnersFor(kind);
        bind.runner = runners.find(name => name === current.runner) ?? runners[0];
      }
      if (hasOptions(slot, kind) && current.cortexDebugOptions) { bind.cortexDebugOptions = current.cortexDebugOptions; }
      return { ...p, [slot]: bind };
    });
  }

  private _onDebugRunnerChange(scope: Scope, originalName: string, slot: DebugSlot, e: Event) {
    const runner = stringFromEvent(e);
    this._updateDraft(scope, originalName, (p) => {
      const current = p[slot] ?? { kind: "auto" };
      if (current.runner === runner) { return p; }
      const bind: ProfileBind = { ...current, runner };
      // A probe is named differently for every runner, and not every runner has RTT.
      delete bind.probe;
      if (!RTT_CAPABLE_RUNNERS.has(runner)) { delete bind.enableRtt; }
      return { ...p, [slot]: bind };
    });
  }

  // -- cortex-debug options --

  private _setOptionText(scope: Scope, originalName: string, slot: DebugSlot, text: string | undefined) {
    const next = new Map(this._optionTexts);
    const key = this._slotKey(scope, originalName, slot);
    if (text === undefined) { next.delete(key); } else { next.set(key, text); }
    this._optionTexts = next;
  }

  private _hasOptionErrors(scope: Scope, originalName: string): boolean {
    return DEBUG_SLOTS.some(slot => {
      const text = this._optionTexts.get(this._slotKey(scope, originalName, slot));
      return text !== undefined && "error" in parseOptions(text, this._data!.reservedOptions);
    });
  }

  private _setOptions(scope: Scope, originalName: string, slot: DebugSlot, change: (options: Record<string, unknown>) => Record<string, unknown>) {
    this._updateDraft(scope, originalName, p => {
      const { cortexDebugOptions, ...bind } = p[slot] ?? { kind: "auto" as const };
      const options = change(cortexDebugOptions ?? {});
      return { ...p, [slot]: Object.keys(options).length > 0 ? { ...bind, cortexDebugOptions: options } : bind };
    });
  }

  private _addOptions(scope: Scope, originalName: string, slot: DebugSlot, added: Record<string, unknown>) {
    this._setOptionText(scope, originalName, slot, undefined);
    this._setOptions(scope, originalName, slot, options => ({ ...options, ...added }));
  }

  private _onOptionsInput(scope: Scope, originalName: string, slot: DebugSlot, e: Event) {
    const text = stringFromEvent(e);
    this._setOptionText(scope, originalName, slot, text);
    const parsed = parseOptions(text, this._data!.reservedOptions);
    if ("options" in parsed) { this._setOptions(scope, originalName, slot, () => parsed.options); }
  }

  /** Tidy up the text when leaving the field, unless there is something to fix. */
  private _onOptionsChange(scope: Scope, originalName: string, slot: DebugSlot, e: Event) {
    if ("options" in parseOptions(stringFromEvent(e), this._data!.reservedOptions)) {
      this._setOptionText(scope, originalName, slot, undefined);
    }
  }

  private _onAddOption(scope: Scope, originalName: string, slot: DebugSlot, bind: ProfileBind, e: Event) {
    const id = stringFromEvent(e);
    // Back to "Add an option…".
    (e.target as HTMLSelectElement).value = "";
    if (id === "json") {
      this._setOptionText(scope, originalName, slot, formatOptions(bind.cortexDebugOptions));
      return;
    }
    const preset = optionPresets(slot, bind.runner).find(p => p.id === id);
    if (preset?.options) {
      this._addOptions(scope, originalName, slot, preset.options);
    } else if (preset) {
      this.vscodeApi.postMessage({ command: "pickSvdFile", scope, name: originalName, slot });
    }
  }

  private _renderOptions(scope: Scope, originalName: string, slot: DebugSlot, bind: ProfileBind) {
    const options = bind.cortexDebugOptions ?? {};
    const typed = this._optionTexts.get(this._slotKey(scope, originalName, slot));
    const text = typed ?? formatOptions(options);
    const parsed = parseOptions(text, this._data!.reservedOptions);
    const error = "error" in parsed ? parsed.error : undefined;
    const isShown = typed !== undefined || Object.keys(options).length > 0;
    const label = panelText("Options");

    return html`
      ${this._renderField(label, html`
        <vscode-single-select label=${label} ?disabled=${!!error} @change=${(e: Event) => this._onAddOption(scope, originalName, slot, bind, e)}>
          <vscode-option value="" selected>${panelText("Add an option…")}</vscode-option>
          ${optionPresets(slot, bind.runner).map(preset => html`
            <vscode-option value=${preset.id} description=${preset.description} ?disabled=${preset.id in options}>${preset.label}</vscode-option>`)}
          <vscode-option value="json" description=${panelText("Type any cortex-debug setting as JSON.")} ?disabled=${isShown}>${panelText("Other")}</vscode-option>
        </vscode-single-select>`)}
      ${isShown ? html`
        <vscode-textarea class="options-editor" monospace resize="vertical" label=${panelText("cortex-debug options as JSON")}
          rows=${Math.min(text.split("\n").length + 2, 20)} ?invalid=${!!error} .value=${live(text)}
          @input=${(e: Event) => this._onOptionsInput(scope, originalName, slot, e)}
          @change=${(e: Event) => this._onOptionsChange(scope, originalName, slot, e)}></vscode-textarea>` : nothing}
      ${error ? html`<p class="hint-error" role="alert">${error}</p>` : nothing}
      ${"swoConfig" in options ? html`<p class="hint">${panelParts(
        panelText("The build needs {0} and an SWO speed that your probe supports, for example {1}."),
        html`<code>CONFIG_LOG_BACKEND_SWO=y</code>`, html`<code>CONFIG_LOG_BACKEND_SWO_FREQ_HZ=2000000</code>`)}</p>` : nothing}
      ${bind.runner === "external" && !("gdbTarget" in options)
        ? html`<p class="hint-warning">${panelText("Start the GDB server yourself, and add its address as an option.")}</p>` : nothing}`;
  }

  private _onLaunchConfigChange(scope: Scope, originalName: string, slot: DebugSlot, e: Event) {
    const name = stringFromEvent(e);
    this._updateDraft(scope, originalName, (p) => ({ ...p, [slot]: { kind: "launch", name } }));
  }

  private _runnersFor(kind: BindKind): string[] {
    const d = this._data!;
    if (kind === "west-flash") { return d.knownRunners.length ? d.knownRunners : ["openocd"]; }
    if (kind === "west-debug") { return d.knownWestDebugRunners; }
    return d.knownCortexDebugRunners.length ? d.knownCortexDebugRunners : ["openocd"];
  }

  private _updateArgs(scope: Scope, originalName: string, slot: Slot, change: (args: string[]) => void) {
    this._updateDraft(scope, originalName, (p) => {
      const current: ProfileBind = p[slot] ?? { kind: "auto" };
      const extraArgs = [...(current.extraArgs ?? [])];
      change(extraArgs);
      return { ...p, [slot]: { ...current, extraArgs } };
    });
  }

  /** Identifies a slot of a profile, for the state that is kept per slot. */
  private _slotKey(scope: Scope, originalName: string, slot: string): string {
    return `${scope}:${originalName}:${slot}`;
  }

  private _toggleVarHelp(scope: Scope, originalName: string, slot: string) {
    const key = this._slotKey(scope, originalName, slot);
    const next = new Set(this._showVarHelp);
    if (next.has(key)) { next.delete(key); } else { next.add(key); }
    this._showVarHelp = next;
  }

  private _copySlot(
    scope: Scope, originalName: string,
    fromSlot: Slot,
    toSlot: Slot,
    draft: Profile,
  ) {
    const sourceBind = (draft[fromSlot] as ProfileBind | undefined) ?? { kind: "auto" as const };
    if (toSlot !== "flash") { this._setOptionText(scope, originalName, toSlot, undefined); }
    this._updateDraft(scope, originalName, (p) => ({
      ...p,
      [toSlot]: JSON.parse(JSON.stringify(sourceBind)),
    }));
  }

  private _onRttToggle(
    scope: Scope, originalName: string,
    slot: Slot,
    checked: boolean,
  ) {
    this._updateDraft(scope, originalName, (p) => {
      const current: ProfileBind = p[slot] ?? { kind: "auto" };
      // enableRtt is a structured field on cortex-debug bind only.
      if (current.kind === "cortex-debug") {
        const updated = { ...current };
        if (checked) { updated.enableRtt = true; } else { delete updated.enableRtt; }
        return { ...p, [slot]: updated };
      }
      return p;
    });
  }

  private _onProbeChange(
    scope: Scope, originalName: string,
    slot: Slot,
    e: Event,
  ) {
    const value = stringFromEvent(e);
    this._updateDraft(scope, originalName, (p) => {
      const current: ProfileBind = p[slot] ?? { kind: "auto" };
      if (current.kind === "cortex-debug") {
        const updated = { ...current };
        if (value) { updated.probe = value; } else { delete updated.probe; }
        return { ...p, [slot]: updated };
      }
      return p;
    });
  }

  private _renderVariableHelp() {
    return html`
      <table class="data-table">
        <thead><tr><th>${panelText("Expression")}</th><th>${panelText("Resolves to")}</th></tr></thead>
        <tbody>
          <tr><td><code>\${workspaceFolder}</code></td><td>${panelText("Workspace root path")}</td></tr>
          <tr><td><code>\${buildFolder}</code></td><td>${panelText("Build output directory")}</td></tr>
          <tr><td><code>\${board}</code></td><td>${panelParts(panelText("Board name (e.g. {0})"), html`<code>nucleo_f401re</code>`)}</td></tr>
          <tr><td><code>\${boardRevision}</code></td><td>${panelParts(panelText("Board revision, or {0} when not set"), html`<code>""</code>`)}</td></tr>
          <tr><td><code>\${project}</code></td><td>${panelText("Project name")}</td></tr>
          <tr><td><code>\${build}</code></td><td>${panelText("Build configuration name")}</td></tr>
          <tr><td><code>\${buildvar:<em>key</em>}</code></td><td>${panelParts(panelText("Per-build custom variable ({0})"), html`<code>BuildConfig.customVars</code>`)}</td></tr>
          <tr><td><code>\${projectvar:<em>key</em>}</code></td><td>${panelParts(panelText("Per-project custom variable ({0})"), html`<code>ProjectConfig.customVars</code>`)}</td></tr>
          <tr><td><code>\${cmake:<em>VAR</em>}</code></td><td>${panelParts(panelText("Value from {0} (case-insensitive)"), html`<code>CMakeCache.txt</code>`)}</td></tr>
          <tr><td><code>\${kconfig:<em>VAR</em>}</code></td><td>${panelParts(panelText("Kconfig value from {0} (strings unquoted; {1} prefix optional)"), html`<code>zephyr/.config</code>`, html`<code>CONFIG_</code>`)}</td></tr>
          <tr><td><code>\${env:<em>VAR</em>}</code></td><td>${panelParts(panelText("{0} value, or {1} when unset"), html`<code>process.env</code>`, html`<code>""</code>`)}</td></tr>
          <tr><td><code>\${config:<em>some.key</em>}</code></td><td>${panelText("VS Code workspace/user configuration value")}</td></tr>
          <tr><td>${panelText("anything else")}</td><td>${panelText("Left unchanged (VS Code resolves later)")}</td></tr>
        </tbody>
      </table>
    `;
  }

  /** The extra arguments of a west-flash / west-debug bind. */
  private _renderArgEditor(scope: Scope, originalName: string, slot: Slot, bind: ProfileBind) {
    const varHelpOpen = this._showVarHelp.has(this._slotKey(scope, originalName, slot));
    return html`
      ${renderTextList({
        label: panelText("argument"),
        placeholder: panelText("Add argument…"),
        values: bind.extraArgs ?? [],
        onChange: (index, value) => this._updateArgs(scope, originalName, slot, args => value ? args.splice(index, 1, value) : args.splice(index, 1)),
        onAdd: value => this._updateArgs(scope, originalName, slot, args => args.push(value)),
      })}
      <button type="button" class="link-button hint" aria-expanded=${varHelpOpen ? "true" : "false"}
        @click=${() => this._toggleVarHelp(scope, originalName, slot)}>${panelText("Variable help")}</button>
      ${varHelpOpen ? this._renderVariableHelp() : nothing}
    `;
  }

  /** RTT checkbox + probe dropdown of a cortex-debug bind. */
  private _renderCortexDebugOptions(scope: Scope, originalName: string, slot: DebugSlot, bind: ProfileBind) {
    const runner = bind.runner!;
    const currentProbe = bind.probe ?? "";
    return html`
      ${RTT_CAPABLE_RUNNERS.has(runner) ? html`
        <vscode-checkbox .checked=${live(bind.enableRtt === true)}
          @change=${(e: Event) => this._onRttToggle(scope, originalName, slot, (e.target as HTMLInputElement).checked)}>
          ${panelText("Enable RTT")}
        </vscode-checkbox>
        ${bind.enableRtt ? html`<p class="hint">${panelParts(
          panelText("Shows RTT output in a terminal while debugging. The build needs {0}."), html`<code>CONFIG_USE_SEGGER_RTT=y</code>`)}</p>` : nothing}` : nothing}
      ${(RUNNER_SECONDARY_SELECTS[runner] ?? []).map(cfg => html`
        ${this._renderSelect(cfg.label, currentProbe, e => this._onProbeChange(scope, originalName, slot, e), html`
          <vscode-option value="" ?selected=${!currentProbe}>${cfg.placeholder}</vscode-option>
          ${cfg.options.map(o => html`
            <vscode-option value=${o.value} description=${o.description ?? ""} ?selected=${currentProbe === o.value}>${o.label}</vscode-option>`)}
          ${currentProbe && !cfg.options.some(o => o.value === currentProbe) ? html`
            <vscode-option value=${currentProbe} selected>${currentProbe} ${panelText("(custom)")}</vscode-option>` : nothing}`)}
        <p class=${cfg.required && !currentProbe ? "hint-warning" : "hint"}>${cfg.hint}</p>`)}
    `;
  }

  // -- Render --

  render() {
    const d = this._data;
    return html`
      <div class="container">
        ${renderPageHeader({
          title: panelText("Runner Profiles"),
          onOverview: () => this.postCommand("openSetupPanel"),
          subtitle: d ? this._renderSubtitle(d) : undefined,
        })}
        ${d ? html`
          ${this._renderActiveBuild(d)}
          ${this._renderScope("workspace", d.workspaceProfiles)}
          ${this._renderScope("user", d.userProfiles)}` : renderLoading()}
      </div>
    `;
  }

  private _renderSubtitle(d: PanelData) {
    const [flash, buildDebug, debug, attach] = [panelText("flash"), panelText("build & debug"), panelText("debug"), panelText("attach")]
      .map(name => html`<strong>${name}</strong>`);
    return html`
      ${d.separateBuildDebugProfile
        ? panelParts(panelText("Reusable bundles of {0}, {1}, {2}, and {3} binds."), flash, buildDebug, debug, attach)
        : panelParts(panelText("Reusable bundles of {0}, {1}, and {2} binds."), flash, debug, attach)}
      ${panelText("A workspace profile replaces a user profile with the same name.")}
      ${d.separateBuildDebugProfile ? nothing : panelParts(panelText("Tip: enable {0} to configure Build and Debug separately from Debug."),
        html`<button type="button" class="link-button" @click=${() => this._openBuildDebugSetting()}>zephyr-ide.separateBuildDebugProfile</button>`)}`;
  }

  /** The build that Flash and Debug use now, and its profile. */
  private _renderActiveBuild(d: PanelData) {
    if (!d.activeBuildLabel) { return nothing; }
    return html`
      <section class="card card-flush">
        <div class="card-header">
          <h2 class="card-title">${renderIcon("tools")}${d.activeBuildLabel}${renderBadge(panelText("Active"), "info")}</h2>
          <div class="button-row">
            <vscode-button secondary icon="chip" @click=${() => this._onSelectActiveProfile()}>${panelText("Select Profile…")}</vscode-button>
            <vscode-button secondary icon="json" title="${panelText("See what Debug and Attach start for this build, without starting it")}"
              @click=${() => this.postCommand("showDebugConfig")}>${panelText("Show Debug Configuration")}</vscode-button>
          </div>
        </div>
        <div class="card-header">
          <dl class="detail-list">
            <dt>${panelText("Active profile")}</dt>
            <dd>
              ${d.activeProfileName ?? panelText("(none — using runners.yaml defaults)")}
              ${d.activeProfileName && d.activeProfileScope === "local"
                ? renderBadge(panelText("Local"), "warning", { title: panelText("Local override — not committed to zephyr-ide.json") }) : nothing}
            </dd>
          </dl>
          <div class="button-row">
            ${d.activeProfileScope === "local" ? html`
              <vscode-button icon-only icon="save" title="${panelText("Save local override to workspace (.vscode/zephyr-ide.json)")}"
                @click=${() => this._onSaveActiveProfileToWorkspace()}></vscode-button>
              <vscode-button icon-only icon="discard" title="${panelText("Reset to workspace default (discard local override)")}"
                @click=${() => this._onResetActiveProfileToWorkspace()}></vscode-button>` : nothing}
            ${d.activeProfileName ? html`
              <vscode-button icon-only icon="close" title="${panelText("Clear active profile (revert to runners.yaml defaults)")}"
                @click=${() => this._onClearActiveBuildProfile()}></vscode-button>` : nothing}
          </div>
        </div>
      </section>`;
  }

  private _renderScope(scope: Scope, profiles: Profile[]) {
    const isWorkspace = scope === "workspace";
    const title = isWorkspace ? panelText("Workspace") : panelText("User");
    if (isWorkspace && !this._data!.hasWorkspace) {
      return html`
        <section class="section">
          <div class="section-header"><h2>${title}</h2></div>
          ${renderEmptyState("folder", panelText("No Folder Open"), {
            text: panelText("Open a folder to add profiles that are shared with the workspace."),
          })}
        </section>`;
    }

    const create = (secondary: boolean) => html`
      <vscode-button ?secondary=${secondary} icon="add" @click=${() => this._onCreate(scope)}>${panelText("New Profile")}</vscode-button>`;
    return html`
      <section class="section">
        <div class="section-header">
          <h2>${title}</h2>
          <span class="hint">${isWorkspace
            ? panelParts(panelText("Saved to {0}. Shared with anyone who clones the repo."), html`<code>.vscode/zephyr-ide.json</code>`)
            : panelParts(panelText("Saved to the {0} user setting. Available across all workspaces."), html`<code>zephyr-ide.runnerProfiles</code>`)}</span>
          ${profiles.length ? create(true) : nothing}
        </div>
        ${profiles.length ? html`<div class="card-grid profile-grid">${profiles.map(p => this._renderProfileCard(scope, p))}</div>`
          : renderEmptyState("chip", isWorkspace ? panelText("No Workspace Profiles Yet") : panelText("No User Profiles Yet"), { actions: create(false) })}
      </section>
    `;
  }

  private _renderProfileCard(scope: Scope, original: Profile) {
    const { name } = original;
    const d = this._data!;
    const draft = this._draftFor(scope, original);
    const dirty = this._isDirty(scope, name);
    const hasErrors = this._hasOptionErrors(scope, name);
    const isActive = d.activeProfileName === name;
    const usage = d.usageByName?.[name] ?? [];
    const onName = (e: Event) => this._onNameInput(scope, name, e);

    return html`
      <section class="card card-flush ${isActive ? "is-active" : ""}" id=${"profile-card--" + name} tabindex="-1">
        <div class="card-header">
          <vscode-textfield label=${panelText("Profile name")} placeholder="${panelText("Profile name")}"
            .value=${live(draft.name)} @change=${onName} @input=${onName}></vscode-textfield>
          <div class="button-row">
            ${isActive ? renderBadge(panelText("Active"), "info", { title: panelText("Active profile for the current build") }) : nothing}
            ${usage.length ? renderBadge(usage.length, "neutral", {
              icon: "link",
              title: usage.length === 1 ? panelText("Used by 1 build:\n{0}", usage[0]) : panelText("Used by {0} builds:\n{1}", usage.length, usage.join("\n")),
            }) : nothing}
            <vscode-button icon-only icon="copy" title="${panelText("Duplicate profile")}" @click=${() => this._onDuplicate(scope, name)}></vscode-button>
            <vscode-button icon-only icon="trash" title="${panelText("Delete profile")}" @click=${() => this._onDelete(scope, name)}></vscode-button>
          </div>
        </div>

        ${this._renderFlashSlot(scope, name, draft)}
        ${d.separateBuildDebugProfile ? this._renderDebugSlot(scope, name, draft, "buildDebug", panelText("Build and Debug"), "debug-all") : nothing}
        ${this._renderDebugSlot(scope, name, draft, "debug", panelText("Debug"), "debug-alt")}
        ${this._renderDebugSlot(scope, name, draft, "attach", panelText("Attach"), "debug-console")}

        ${dirty ? html`
          <div class="button-row profile-actions">
            <span class="hint-warning">${panelText("Unsaved changes")}</span>
            <vscode-button secondary icon="discard" @click=${() => this._onRevert(scope, name)}>${panelText("Revert")}</vscode-button>
            <vscode-button icon="save" ?disabled=${hasErrors} title=${hasErrors ? panelText("Correct the options first") : ""}
              @click=${() => this._onSave(scope, name)}>${panelText("Save")}</vscode-button>
          </div>`
          : d.activeBuildLabel && !isActive ? html`
            <div class="button-row profile-actions">
              <vscode-button secondary icon="check" title="${panelText("Set as active profile for the current build")}"
                @click=${() => this._onUseForActiveBuild(name)}>${panelText("Use for Active Build")}</vscode-button>
            </div>` : nothing}
      </section>
    `;
  }

  /** A label with its control. */
  private _renderField(label: string, control: unknown) {
    return html`<div class="field"><span class="field-label">${label}</span>${control}</div>`;
  }

  private _renderSelect(label: string, value: string | undefined, onChange: (e: Event) => void, options: unknown) {
    return this._renderField(label, html`
      <vscode-single-select label=${label} .value=${value ?? ""} @change=${onChange}>${options}</vscode-single-select>`);
  }

  private _renderRunnerSelect(bind: ProfileBind, onChange: (e: Event) => void) {
    const runners = this._runnersFor(bind.kind);
    return this._renderSelect(panelText("Runner"), bind.runner, onChange, html`
      ${runners.map(name => html`<vscode-option value=${name} ?selected=${bind.runner === name}>${name}</vscode-option>`)}
      ${bind.runner && !runners.includes(bind.runner) ? html`
        <vscode-option value=${bind.runner} selected>${bind.runner} ${panelText("(custom)")}</vscode-option>` : nothing}`);
  }

  private _renderSlot(label: string, icon: string, body: unknown, action: unknown = nothing) {
    return html`
      <div class="profile-slot">
        <div class="card-header"><h3 class="card-title">${renderIcon(icon)}${label}</h3>${action}</div>
        ${body}
      </div>`;
  }

  private _renderFlashSlot(scope: Scope, originalName: string, draft: Profile) {
    const bind = draft.flash;
    const activeRunner = this._data!.activeBuildRunners?.flash;
    const methods = [
      ["auto", panelText("Auto (runners.yaml)"), panelText("Use the board's default flash runner.")],
      ["west-flash", "west flash", panelText("west flashes the board with the runner you pick.")],
    ];
    return this._renderSlot(panelText("Flash"), "zap", html`
      ${this._renderSelect(panelText("How"), bind.kind, e => this._onFlashMethodChange(scope, originalName, e), methods.map(([value, text, description]) => html`
        <vscode-option value=${value} description=${description} ?selected=${bind.kind === value}>${text}</vscode-option>`))}
      ${bind.kind === "west-flash" ? html`
        ${this._renderRunnerSelect(bind, e => this._onFlashRunnerChange(scope, originalName, e))}
        ${this._renderArgEditor(scope, originalName, "flash", bind)}
        ${this._renderUnlistedWarning(originalName, bind)}`
        : html`<p class="hint">${activeRunner
          ? panelParts(panelText("Uses {0}, the default flash runner of the active build."), html`<code>${activeRunner}</code>`)
          : panelText("Uses runners.yaml defaults.")}</p>`}`);
  }

  /** The active profile picks a runner that the active build's board doesn't support. */
  private _renderUnlistedWarning(profileName: string, bind: ProfileBind) {
    const d = this._data!;
    return d.activeProfileName === profileName && bind.runner && d.activeBuildRunners?.unlisted.includes(bind.runner)
      ? html`<p class="hint-warning">${panelText("The active build does not list {0} in runners.yaml, so it may not work with this board.", bind.runner)}</p>`
      : nothing;
  }

  private _renderDebugSlot(scope: Scope, originalName: string, draft: Profile, slot: DebugSlot, label: string, icon: string) {
    const { launchConfigNames } = this._data!;
    const bind: ProfileBind = draft[slot] ?? { kind: "auto" };
    const method = bind.kind as DebugMethod;
    const methods: [DebugMethod, string, string][] = [
      ["auto", panelText("Auto (runners.yaml)"), panelText("Use the board's default debug runner.")],
      ["cortex-debug", "cortex-debug", panelText("cortex-debug starts the GDB server for the runner you pick.")],
      ["west-debug", "west debugserver", panelText("west starts the GDB server and cortex-debug connects to it. For runners cortex-debug can't start.")],
      ["launch", "launch.json", panelText("Start a configuration from launch.json as it is.")],
    ];
    const missingLaunch = method === "launch" && !!bind.name && !launchConfigNames.includes(bind.name);
    const copy = (to: DebugSlot, copyIcon: string, text: string) => html`
      <vscode-button icon-only icon=${copyIcon} title=${text} @click=${() => this._copySlot(scope, originalName, slot, to, draft)}></vscode-button>`;

    return this._renderSlot(label, icon, html`
      ${this._renderSelect(panelText("How"), method, e => this._onDebugMethodChange(scope, originalName, slot, e), methods.map(([value, text, description]) => html`
        <vscode-option value=${value} description=${description} ?selected=${method === value}
          ?disabled=${value === "launch" && method !== "launch" && !launchConfigNames.length}>${text}</vscode-option>`))}
      ${method === "cortex-debug" || method === "west-debug"
        ? this._renderRunnerSelect(bind, e => this._onDebugRunnerChange(scope, originalName, slot, e)) : nothing}
      ${method === "launch" ? this._renderSelect(panelText("Configuration"), bind.name, e => this._onLaunchConfigChange(scope, originalName, slot, e), html`
        ${launchConfigNames.map(name => html`<vscode-option value=${name} ?selected=${bind.name === name}>${name}</vscode-option>`)}
        ${missingLaunch ? html`<vscode-option value=${bind.name!} selected>${bind.name} ${panelText("(not found)")}</vscode-option>` : nothing}`) : nothing}
      ${method === "cortex-debug" && bind.runner ? this._renderCortexDebugOptions(scope, originalName, slot, bind) : nothing}
      ${method === "west-debug" && bind.runner ? this._renderArgEditor(scope, originalName, slot, bind) : nothing}
      ${this._renderDebugHint(slot, method, missingLaunch)}
      ${hasOptions(slot, method) ? this._renderOptions(scope, originalName, slot, bind) : nothing}
      ${this._renderUnlistedWarning(originalName, bind)}`,
    slot === "debug" ? copy("attach", "arrow-down", panelText("Copy to Attach"))
      : slot === "attach" ? copy("debug", "arrow-up", panelText("Copy to Debug")) : nothing);
  }

  private _renderDebugHint(slot: DebugSlot, method: DebugMethod, missingLaunch: boolean) {
    const d = this._data!;
    const activeRunner = d.activeBuildRunners?.debug;
    switch (method) {
      case "auto":
        return html`<p class="hint">${slot === "buildDebug"
          ? panelParts(panelText("Falls back to the {0} slot."), html`<strong>${panelText("Debug")}</strong>`)
          : html`
            ${activeRunner ? panelParts(panelText("Uses {0}, the default debug runner of the active build."), html`<code>${activeRunner}</code>`)
              : panelText("Uses runners.yaml defaults.")}
            ${slot === "debug" && !d.separateBuildDebugProfile ? panelText("Also used by Build and Debug.") : nothing}`}</p>`;
      case "launch":
        return d.launchConfigNames.length || missingLaunch ? nothing
          : html`<p class="hint-warning">${panelText("No launch.json configs detected.")}</p>`;
      case "cortex-debug":
        return html`<p class="hint">${panelText("The ELF file, GDB and target come from the build.")}</p>`;
      case "west-debug":
        return html`<p class="hint">${panelParts(panelText("Always uses the {0} bridge — connects cortex-debug as external GDB server."), html`<code>west debugserver</code>`)}</p>`;
    }
  }
}

// ---------------------------------------------------------------------------
// Runner secondary selects (interface / probe / target dropdowns)
// ---------------------------------------------------------------------------

interface SecondarySelectOption {
  value: string;
  label: string;
  description?: string;
}

interface SecondarySelectConfig {
  /** Label shown to the left of the dropdown. */
  label: string;
  /** Tooltip shown on the label. */
  hint: string;
  /** When true, a warning icon appears if nothing is selected. */
  required: boolean;
  /** Label for the empty / "none" option. */
  placeholder: string;
  options: SecondarySelectOption[];
}

/** Runners whose GDB server gives cortex-debug (bmp-debug for Black Magic Probe) RTT output. */
const RTT_CAPABLE_RUNNERS = new Set(["openocd", "jlink", "bmp", "blackmagicprobe"]);

const RUNNER_SECONDARY_SELECTS: Partial<Record<string, SecondarySelectConfig[]>> = {
  openocd: [
    {
      label: panelText("Interface / Probe"),
      hint: panelText("OpenOCD interface config. Leave blank if runners.yaml already specifies one."),
      required: false,
      placeholder: panelText("runners.yaml / auto-detect"),
      options: [
        { value: "interface/stlink.cfg", label: "ST-LINK v2/v3", description: panelText("Most common for STM32 / nRF52 with SWD") },
        { value: "interface/cmsis-dap.cfg", label: "CMSIS-DAP", description: panelText("DAPLink, ULINK2, MCU-Link, …") },
        { value: "interface/jlink.cfg", label: "SEGGER J-Link", description: panelText("J-Link via OpenOCD") },
        { value: "interface/ftdi.cfg", label: "FTDI", description: panelText("FTDI-based probe (generic)") },
        { value: "interface/picoprobe.cfg", label: panelText("Raspberry Pi Pico (probe)"), description: panelText("RP2040 Pico used as SWD/JTAG probe") },
        { value: "interface/raspberrypi-swd.cfg", label: panelText("Raspberry Pi GPIO SWD"), description: panelText("Bit-banged SWD via RPi GPIO") },
        { value: "interface/buspirate.cfg", label: "Bus Pirate", description: panelText("Bus Pirate USB probe") },
      ],
    },
  ],
  pyocd: [
    {
      label: panelText("Probe / Interface"),
      hint: panelText("pyOCD probe selection. Specify the probe type or leave blank to auto-detect the first available."),
      required: true,
      placeholder: panelText("— select probe (required) —"),
      options: [
        { value: "cmsis_dap", label: panelText("CMSIS-DAP (generic)"), description: panelText("Any CMSIS-DAP probe — DAPLink, MCU-Link, ULINK2, …") },
        { value: "stlink", label: panelText("ST-Link (v2/v3)"), description: panelText("STMicroelectronics ST-Link v2 or v3 (libusb)") },
        { value: "jlink", label: "SEGGER J-Link", description: panelText("First J-Link probe (requires pyocd-jlink plugin)") },
        { value: "picoprobe", label: panelText("Raspberry Pi Pico (picoprobe)"), description: panelText("RP2040 Pico running picoprobe firmware") },
        { value: "xds110", label: "TI XDS110", description: panelText("Texas Instruments XDS110 debug probe") },
        { value: "cmsisdap", label: panelText("cmsisdap (alternate ID)"), description: panelText("Alternate CMSIS-DAP probe ID for some targets") },
      ],
    },
  ],
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function stringFromEvent(e: Event): string {
  const target = e.target as { value?: unknown } | null;
  if (target && typeof target.value === "string") { return target.value; }
  return "";
}

function cloneProfile(p: Profile): Profile {
  const out: Profile = {
    name: p.name,
    flash: { ...p.flash },
    debug: { ...p.debug },
    attach: { ...p.attach },
  };
  if (p.buildDebug) { out.buildDebug = { ...p.buildDebug }; }
  return out;
}

function bindsEqual(a: ProfileBind, b: ProfileBind): boolean {
  if (a.kind !== b.kind) { return false; }
  if (JSON.stringify(a.cortexDebugOptions ?? {}) !== JSON.stringify(b.cortexDebugOptions ?? {})) { return false; }
  if (a.kind === "auto") { return true; }
  if (a.kind === "launch") {
    return (a.name ?? "") === (b.name ?? "");
  }
  if (a.kind === "west-flash" || a.kind === "west-debug") {
    return (a.runner ?? "") === (b.runner ?? "")
      && JSON.stringify(a.extraArgs ?? []) === JSON.stringify(b.extraArgs ?? []);
  }
  if (a.kind === "cortex-debug") {
    return (a.runner ?? "") === (b.runner ?? "")
      && !!a.enableRtt === !!b.enableRtt
      && (a.probe ?? "") === (b.probe ?? "");
  }
  return false;
}

function profilesEqual(a: Profile, b: Profile): boolean {
  // Both having undefined buildDebug counts as equal; treat undefined as auto for comparison.
  const aBuildDebug = a.buildDebug ?? { kind: "auto" as const };
  const bBuildDebug = b.buildDebug ?? { kind: "auto" as const };
  // Profiles with no buildDebug are equal regardless of whether one is auto.
  const buildDebugEqual = (!a.buildDebug && !b.buildDebug) || bindsEqual(aBuildDebug, bBuildDebug);
  return a.name === b.name
    && bindsEqual(a.flash, b.flash)
    && buildDebugEqual
    && bindsEqual(a.debug, b.debug)
    && bindsEqual(a.attach, b.attach);
}
