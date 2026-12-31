/*
Copyright 2026 mylonics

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

/**
 * The parts that all webview panels are built from, so that they look and
 * behave the same everywhere. The styles are in webview-base.css.
 */

import "@vscode-elements/elements/dist/vscode-button/index.js";
import { html, nothing, type TemplateResult } from "lit";
import { panelText } from "./panel-text";

export type Tone = "neutral" | "info" | "success" | "warning" | "error";

const TONE_ICONS: Record<Tone, string> = {
  neutral: "info",
  info: "info",
  success: "check",
  warning: "warning",
  error: "error",
};

export function renderIcon(name: string, spin = false) {
  return html`<span class="codicon codicon-${name} ${spin ? "codicon-modifier-spin" : ""}" aria-hidden="true"></span>`;
}

export interface PageHeaderOptions {
  title: string;
  /** Adds the way back to the overview panel. */
  onOverview?: () => void;
  /** Shown next to the title, usually a badge. */
  status?: unknown;
  subtitle?: unknown;
  /** Buttons or selectors for the whole page. */
  actions?: unknown;
}

export function renderPageHeader({ title, onOverview, status, subtitle, actions }: PageHeaderOptions) {
  return html`
    ${onOverview ? html`
      <nav class="breadcrumb">
        <button type="button" class="link-button" @click=${onOverview}>${panelText("Overview")}</button>
        ${renderIcon("chevron-right")}
        <span aria-current="page">${title}</span>
      </nav>` : nothing}
    <header class="page-header">
      <div class="page-heading">
        <div class="page-title-row"><h1>${title}</h1>${status ?? nothing}</div>
        ${subtitle ? html`<p class="page-subtitle">${subtitle}</p>` : nothing}
      </div>
      ${actions ? html`<div class="button-row">${actions}</div>` : nothing}
    </header>`;
}

/** The state of something, in one or two words. */
export function renderBadge(text: unknown, tone: Tone = "neutral", { icon, title, spin }: { icon?: string; title?: string; spin?: boolean } = {}) {
  return html`<span class="badge tone-${tone}" title=${title ?? nothing}>${icon ? renderIcon(icon, spin) : nothing}${text}</span>`;
}

/** Something to know about the page or the card that it is in. */
export function renderNotice(tone: Tone, body: unknown, { icon, spin, actions }: { icon?: string; spin?: boolean; actions?: unknown } = {}) {
  return html`
    <div class="notice tone-${tone}" role=${tone === "error" || tone === "warning" ? "alert" : nothing}>
      ${renderIcon(icon ?? TONE_ICONS[tone], spin)}
      <div class="notice-body">${body}</div>
      ${actions ? html`<div class="button-row">${actions}</div>` : nothing}
    </div>`;
}

/** Shown in place of content that does not exist yet. */
export function renderEmptyState(icon: string, title: unknown, { text, actions }: { text?: unknown; actions?: unknown } = {}) {
  return html`
    <div class="empty-state">
      ${renderIcon(icon)}
      <h3>${title}</h3>
      ${text ? html`<p>${text}</p>` : nothing}
      ${actions ? html`<div class="button-row">${actions}</div>` : nothing}
    </div>`;
}

export function renderLoading(text: string = panelText("Loading…")) {
  return html`<div class="loading-state" role="status">${renderIcon("loading", true)}<span>${text}</span></div>`;
}

export interface ActionCardOptions {
  icon: string;
  title: string;
  description: string;
  /** Usually a badge. */
  status?: unknown;
  /** A second, less important line. */
  note?: unknown;
  /** Shown before the icon, for example a step number. */
  before?: unknown;
  disabled?: boolean;
  onClick: () => void;
}

/** A card that is one big button. */
export function renderActionCard({ icon, title, description, status, note, before, disabled = false, onClick }: ActionCardOptions) {
  return html`
    <button type="button" class="card card-action" ?disabled=${disabled} @click=${onClick}>
      ${before ?? nothing}
      <span class="action-card-icon codicon codicon-${icon}" aria-hidden="true"></span>
      <span class="action-card-body">
        <span class="card-title">${title}${status ?? nothing}</span>
        <span class="hint">${description}</span>
        ${note ? html`<span class="hint">${note}</span>` : nothing}
      </span>
    </button>`;
}

/** Click on Enter and Space. For an element that contains buttons, so it cannot be a <button> itself. */
export function clickOnKey(e: KeyboardEvent) {
  // The buttons inside handle their own keys.
  if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) { return; }
  e.preventDefault();
  (e.currentTarget as HTMLElement).click();
}

export interface CollapsibleOptions {
  title: unknown;
  /** Summary at the end of the header. */
  detail?: unknown;
  expanded: boolean;
  onToggle: () => void;
  /** Only rendered while expanded. */
  body: () => unknown;
}

export function renderCollapsible({ title, detail, expanded, onToggle, body }: CollapsibleOptions) {
  return html`
    <div class="collapsible">
      <button type="button" class="collapsible-header" aria-expanded=${expanded ? "true" : "false"} @click=${onToggle}>
        ${renderIcon("chevron-right")}
        <span>${title}</span>
        ${detail ? html`<span class="collapsible-detail">${detail}</span>` : nothing}
      </button>
      ${expanded ? html`<div class="collapsible-body">${body()}</div>` : nothing}
    </div>`;
}

export interface SetupProgress {
  type: "start" | "step-update" | "complete" | "failed";
  operationLabel: string;
  steps: { id: string; label: string; status: string; detail?: string }[];
  message?: string;
}

const STEP_ICONS: Record<string, [icon: string, tone: Tone]> = {
  "completed": ["check", "success"],
  "in-progress": ["loading", "info"],
  "failed": ["error", "error"],
  "skipped": ["dash", "neutral"],
};

/** The progress of a setup or installation with several steps. */
export function renderSetupProgress(progress: SetupProgress, { onDismiss, onRetry }: { onDismiss: () => void; onRetry?: () => void }): TemplateResult {
  const { type, operationLabel, steps, message } = progress;
  const [icon, tone, status]: [string, Tone, string] = type === "complete" ? ["check", "success", panelText("Completed")]
    : type === "failed" ? ["error", "error", panelText("Failed")]
      : ["loading", "info", panelText("In Progress")];
  const finished = type === "complete" || type === "failed";
  return html`
    <div class="card tone-${tone}" role="status">
      <div class="progress-header">
        ${renderIcon(icon, !finished)}
        <strong>${operationLabel}</strong>
        ${renderBadge(status, tone)}
        <span class="progress-text hint">${message ?? nothing}</span>
        ${type === "failed" && onRetry ? html`
          <vscode-button secondary icon="refresh" @click=${onRetry}>${panelText("Retry")}</vscode-button>` : nothing}
        ${finished ? html`
          <vscode-button icon-only icon="close" title=${panelText("Dismiss")} @click=${onDismiss}></vscode-button>` : nothing}
      </div>
      ${steps.length ? html`
        <ol class="progress-steps">
          ${steps.map(step => {
            const [stepIcon, stepTone] = STEP_ICONS[step.status] ?? ["circle-large-outline", "neutral"];
            return html`
              <li class="is-${step.status} tone-${stepTone}">
                ${renderIcon(stepIcon, step.status === "in-progress")}
                <span><strong>${step.label}</strong>${step.detail ? html` <span class="hint">${step.detail}</span>` : nothing}</span>
              </li>`;
          })}
        </ol>` : nothing}
    </div>`;
}
