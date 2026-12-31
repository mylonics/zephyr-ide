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

import * as vscode from "vscode";
import * as path from "upath";

// ─── Output Channel ──────────────────────────────────────────────────────────

let outputChannel: vscode.OutputChannel | undefined;
// Keep the unwrapped channel for operations (like show()) that must run on
// the real VS Code object.  VS Code internally keys channels by object
// identity (WeakMap / internal ID), so calling show() through the Proxy
// would fail silently.
let _rawOutputChannel: vscode.OutputChannel | undefined;

// ─── Debug Output Buffer ─────────────────────────────────────────────────────
//
// A pseudo output channel that mirrors every line written to the real output
// channel into an in-memory buffer.  Tests can retrieve the buffer contents
// via the `zephyr-ide.get-debug-output` command so that extension output
// appears in the test console / CI log alongside test assertions.

let debugBuffer: string[] = [];

/**
 * Return all lines captured since the last clear and reset the buffer.
 * Intended to be called at the end of each test step so that output is
 * printed into the test stream.
 */
export function getDebugOutput(): string {
  const content = debugBuffer.join("");
  debugBuffer = [];
  return content;
}

/**
 * Discard any buffered output without returning it.
 */
export function clearDebugOutput(): void {
  debugBuffer = [];
}

/**
 * Wrap a real VS Code OutputChannel so that every `append` / `appendLine`
 * call is also captured in {@link debugBuffer}.
 */
function createMirroredChannel(real: vscode.OutputChannel): vscode.OutputChannel {
  // We return a Proxy so that any property access (show, hide, dispose, name …)
  // transparently forwards to the real channel.  Only `append` and `appendLine`
  // are intercepted to also push into the debug buffer.
  //
  // Important: for every property that is a function (including `show`, `hide`,
  // `clear`, `dispose`, `replace`) we must bind the returned function to `target`
  // (the real channel), NOT to the Proxy.  VS Code's extension-host implementation
  // identifies channels via internal WeakMaps / IDs keyed on the *real* object.
  // Calling methods with `this = Proxy` would fail those lookups silently.
  return new Proxy(real, {
    get(target, prop, _receiver) {
      if (prop === "appendLine") {
        return (value: string) => {
          debugBuffer.push(value + "\n");
          target.appendLine(value);
        };
      }
      if (prop === "append") {
        return (value: string) => {
          debugBuffer.push(value);
          target.append(value);
        };
      }
      // Use `target` as the receiver for getters so they run against the real
      // object.  Bind function values to `target` so that `this` inside VS Code
      // API methods always refers to the real channel.
      const value = Reflect.get(target, prop, target);
      if (typeof value === 'function') {
        return (value as (...args: unknown[]) => unknown).bind(target);
      }
      return value;
    },
  });
}

/**
 * Initialize the output channel. Must be called once during extension activation.
 *
 * The channel is wrapped so that every write is also captured in an in-memory
 * debug buffer that tests can retrieve via {@link getDebugOutput}.
 */
export function initOutputChannel(channel: vscode.OutputChannel): void {
  _rawOutputChannel = channel;
  outputChannel = createMirroredChannel(channel);
}

/**
 * Get the raw output channel (for legacy callers that use `.show()` / `.append()` directly).
 */
export function getOutputChannel(): vscode.OutputChannel | undefined {
  return outputChannel;
}

// ─── Task Categories ─────────────────────────────────────────────────────────
//
// Instead of generic "[SETUP]" prefixes, callers supply a task label that
// describes the *specific* operation, e.g. "West Init", "SDK Install",
// "Build: my_project/debug", "Flash: my_project/release", etc.

function timestamp(): string {
  return new Date().toISOString();
}

function formatLine(task: string, message: string): string {
  return `[${timestamp()}] [${task}] ${message}`;
}

// ─── Logging Helpers ─────────────────────────────────────────────────────────
//
// Each logging function accepts an optional `notify` boolean as its last
// parameter.  When `true` the function also shows a VS Code notification
// (info / warning / error) with a "Show Output" button so the user can jump
// straight to the output channel.  This eliminates the need for separate
// `outputX` + `notifyX` call‑pairs.

const SHOW_OUTPUT = vscode.l10n.t("Show Output");

/**
 * Write an informational line to the Zephyr IDE output channel.
 *
 * @param task     Short label for the operation, e.g. "West Update", "Build: app/debug"
 * @param message  Human‑readable description
 * @param notify   If `true`, also show an information notification to the user.
 */
export function outputInfo(task: string, message: string, notify = false): void {
  outputChannel?.appendLine(formatLine(task, message));
  if (notify) {
    void vscode.window.showInformationMessage(message);
  }
}

/**
 * Write a warning line to the output channel.
 *
 * @param notify  If `true`, also show a warning notification with a "Show Output" button.
 */
export function outputWarning(task: string, message: string, notify = false): void {
  outputChannel?.appendLine(formatLine(task, `⚠ WARNING: ${message}`));
  if (notify) {
    void vscode.window.showWarningMessage(message, SHOW_OUTPUT).then(selection => {
      if (selection === SHOW_OUTPUT) {
        showOutput();
      }
    });
  }
}

/**
 * Write an error block to the output channel.
 * Includes the error message and, optionally, the command that was run and the
 * raw stdout / stderr captured from it.
 *
 * @param notify  If `true`, also show an error notification with a "Show Output" button.
 *                The notification displays `message`; the extra detail from `options`
 *                is written only to the output channel.
 */
export function outputError(
  task: string,
  message: string,
  options?: { command?: string; stdout?: string; stderr?: string; detail?: string; notify?: boolean },
): void {
  const detailMsg = options?.detail ?? message;
  outputChannel?.appendLine(formatLine(task, `✖ ERROR: ${detailMsg}`));
  if (options?.command) {
    outputChannel?.appendLine(`  Command: ${options.command}`);
  }
  if (options?.stdout) {
    outputChannel?.appendLine(`  ── stdout (${options.stdout.length} chars) ──`);
    for (const line of options.stdout.split(/\r?\n/)) {
      outputChannel?.appendLine(`  ${line}`);
    }
  }
  if (options?.stderr) {
    outputChannel?.appendLine(`  ── stderr (${options.stderr.length} chars) ──`);
    for (const line of options.stderr.split(/\r?\n/)) {
      outputChannel?.appendLine(`  ${line}`);
    }
  }
  if (options?.notify) {
    void vscode.window.showErrorMessage(message, SHOW_OUTPUT).then(selection => {
      if (selection === SHOW_OUTPUT) {
        showOutput();
      }
    });
  }
}

/**
 * Log the raw command that is about to be executed.
 */
export function outputCommand(task: string, cmd: string): void {
  outputChannel?.appendLine(formatLine(task, `Running command: ${cmd}`));
}

/**
 * Log raw output from a process (stdout or stderr).
 * Includes the length of the output to help identify empty results.
 */
export function outputRaw(label: string, text?: string): void {
  outputChannel?.appendLine(`  ── ${label} (${text?.length ?? 0} chars) ──`);
  if (text) {
    outputChannel?.append(text);
    // Ensure a trailing newline so the next log line starts cleanly
    if (text.length > 0 && !text.endsWith("\n")) {
      outputChannel?.appendLine("");
    }
  }
}

/**
 * Bring the Zephyr IDE output panel into view.
 *
 * Use this to proactively open the output panel at the start of long‑running
 * operations (workspace setup, builds, etc.) so the user can follow progress.
 * For error/warning notifications the "Show Output" button (via the `notify`
 * parameter on `outputError` / `outputWarning`) is preferred instead.
 *
 * Always delegates to the unwrapped real channel so that VS Code's internal
 * channel-identity lookup succeeds (the Proxy wrapper must not be used here).
 *
 * The focus stays where it is: setup shows the log while it asks for input.
 */
export function showOutput(): void {
  _rawOutputChannel?.show(true);
}

// ─── Convenience Notification Wrappers ───────────────────────────────────────
//
// These thin wrappers exist so callers that only need a one‑line notification
// don't have to spell out `{ notify: true }` / `await` every time.

/**
 * Show an **error** notification *and* log the details to the output channel.
 * Convenience wrapper around `outputError(…, { notify: true })`.
 */
export function notifyError(
  task: string,
  message: string,
  options?: { command?: string; stdout?: string; stderr?: string; detail?: string },
): void {
  outputError(task, message, { ...options, notify: true });
}

/**
 * Show a **warning** notification *and* log the details to the output channel.
 * Convenience wrapper around `outputWarning(…, notify=true)`.
 */
export function notifyWarning(
  task: string,
  message: string,
): void {
  outputWarning(task, message, true);
}

/**
 * Ask before an action that is hard to undo. The button names the action;
 * VS Code adds Cancel itself.
 */
export async function confirmAction(message: string, action: string, detail?: string): Promise<boolean> {
  return await vscode.window.showWarningMessage(message, { modal: true, detail }, action) === action;
}

/** Ask before the open folder leaves its workspace. */
export function confirmDeactivateWorkspace(): Promise<boolean> {
  return confirmAction(vscode.l10n.t("Deactivate this workspace?"), vscode.l10n.t("Deactivate"),
    vscode.l10n.t("The folder will no longer be bound to a Zephyr workspace. The workspace itself (including .west/) is kept."));
}

/** Ask before a workspace leaves the registry of Zephyr IDE. */
export function confirmRemoveFromRegistry(installPath: string): Promise<boolean> {
  return confirmAction(
    vscode.l10n.t("Remove \"{0}\" from the registry?", path.basename(installPath)),
    vscode.l10n.t("Remove from Registry"),
    vscode.l10n.t("{0}\nIts files stay on disk.", installPath),
  );
}

/**
 * Show a **warning** notification with custom action buttons, *and* log the
 * details to the output channel.
 *
 * @returns The label of the button the user clicked, or `undefined`.
 */
const warningActions = {
  Reinitialize: () => vscode.l10n.t("Reinitialize"),
  "Use Existing": () => vscode.l10n.t("Use Existing"),
} as const;

export function notifyWarningWithActions(
  task: string,
  message: string,
  actions: (keyof typeof warningActions)[],
): Promise<string | undefined> {
  outputChannel?.appendLine(formatLine(task, `⚠ WARNING: ${message}`));
  const items = actions.map(action => ({ title: warningActions[action](), action }));
  return Promise.resolve(vscode.window.showWarningMessage(message, ...items)).then(item => item?.action);
}

/**
 * Show a plain **information** notification *and* log to the output channel.
 * Convenience wrapper around `outputInfo(…, notify=true)`.
 */
export function notifyInfo(task: string, message: string): void {
  outputInfo(task, message, true);
}

// ─── Timestamped Line Helper ─────────────────────────────────────────────────
//
// For callers that just want a timestamped line in the output channel without
// a task prefix.  This is a drop‑in replacement for the legacy
// `output.appendLine(…)` calls scattered across the codebase.

/**
 * Write a timestamped line to the output channel **without** a task prefix.
 */
export function outputLine(message: string): void {
  outputChannel?.appendLine(`[${timestamp()}] ${message}`);
}

// ─── File / Path "Not Found" Helper ──────────────────────────────────────────

export interface FileNotFoundOptions {
  /** The path that was looked for. */
  expectedPath: string;
  /** Working directory at the time the lookup was performed, if applicable. */
  cwd?: string;
  /** A short description of *what* was expected at that path (e.g. "west.yml manifest"). */
  what?: string;
  /** A suggestion for the user on how to fix the issue. */
  suggestion?: string;
  /** Also show a VS Code error notification. */
  notify?: boolean;
}

/**
 * Log detailed context about a file or directory that could not be found.
 *
 * This should be preferred over bare `console.log("not found …")` calls so
 * that the user (and developers) get enough information to diagnose the issue.
 */
export function outputFileNotFound(
  task: string,
  options: FileNotFoundOptions,
): void {
  const what = options.what ?? "File";
  const lines: string[] = [
    `${what} not found: ${options.expectedPath}`,
  ];
  if (options.cwd) {
    lines.push(`  Working directory : ${options.cwd}`);
  }
  if (options.suggestion) {
    lines.push(`  Suggestion        : ${options.suggestion}`);
  }

  // Write every line with timestamp + task prefix
  for (const line of lines) {
    outputChannel?.appendLine(formatLine(task, line));
  }

  if (options.notify) {
    void vscode.window.showErrorMessage(
      vscode.l10n.t("{0} not found: {1}", what, options.expectedPath),
      SHOW_OUTPUT,
    ).then(sel => {
      if (sel === SHOW_OUTPUT) {
        showOutput();
      }
    });
  }
}

// ─── Shell Command Result Type & Failure Helper ──────────────────────────────

/**
 * Extended result returned by `executeShellCommand` / `executeShellCommandInPythonEnv`.
 *
 * Besides stdout/stderr it carries the command, cwd, and environment that were
 * used so that any caller can produce a rich diagnostic on failure without
 * having to re-assemble that information.
 */
export interface ShellCommandResult {
  /** Undefined when the command failed. See `failedStdout`. */
  stdout: string | undefined;
  stderr: string | undefined;
  /** What a command wrote to stdout before it failed. */
  failedStdout?: string;
  /** The command that was executed. */
  cmd: string;
  /** The working directory the command ran in. */
  cwd: string;
  /** The environment variables the command ran with (may be large). */
  env: NodeJS.ProcessEnv;
  /** The exit code of the command (undefined on success or when not available). */
  exitCode?: number;
}

/**
 * Dump everything we know about a failed shell command to the output channel.
 *
 * Call this whenever `executeShellCommand*` returns a result whose `stdout` is
 * undefined / empty and you want the user to be able to diagnose the failure.
 *
 * @param task   Short label for the operation (e.g. "West List", "Board Selection").
 * @param result The full {@link ShellCommandResult} returned by the command.
 * @param notify If `true`, also pop an error notification with a "Show Output" button.
 */
export function outputCommandFailure(
  task: string,
  result: ShellCommandResult,
  notify = false,
): void {
  outputChannel?.appendLine(formatLine(task, `✖ Command failed`));
  outputChannel?.appendLine(`  Command : ${result.cmd}`);
  outputChannel?.appendLine(`  Cwd     : ${result.cwd || '(not set)'}`);
  outputChannel?.appendLine(`  Exit code: ${result.exitCode ?? 'unknown'}`);

  // Print the env vars that are most likely relevant to Zephyr/west/Python.
  // Dumping the full env would be hundreds of lines, so we filter.
  const interestingKeys = [
    'PATH', 'Path', 'path', 'VIRTUAL_ENV', 'ZEPHYR_BASE', 'ZEPHYR_SDK_INSTALL_DIR',
    'ZEPHYR_TOOLCHAIN_VARIANT', 'PYTHONPATH', 'PYTHONHOME',
    'WEST_CONFIG_FILE', 'CMAKE_PREFIX_PATH',
  ];
  const envLines: string[] = [];
  for (const key of interestingKeys) {
    if (result.env[key]) {
      envLines.push(`    ${key}=${result.env[key]}`);
    }
  }
  if (envLines.length > 0) {
    outputChannel?.appendLine(`  Env (relevant):`);
    for (const line of envLines) {
      outputChannel?.appendLine(line);
    }
  }

  if (result.stdout) {
    outputChannel?.appendLine(`  ── stdout (${result.stdout.length} chars) ──`);
    for (const line of result.stdout.split(/\r?\n/)) {
      outputChannel?.appendLine(`  ${line}`);
    }
  } else {
    outputChannel?.appendLine(`  ── stdout: (empty) ──`);
  }
  if (result.stderr) {
    outputChannel?.appendLine(`  ── stderr (${result.stderr.length} chars) ──`);
    for (const line of result.stderr.split(/\r?\n/)) {
      outputChannel?.appendLine(`  ${line}`);
    }
  } else {
    outputChannel?.appendLine(`  ── stderr: (empty) ──`);
  }

  if (!result.stdout && !result.stderr) {
    outputChannel?.appendLine(`  ⚠ The command produced no output at all. Possible causes:`);
    outputChannel?.appendLine(`    - The command timed out or was killed by the OS`);
    outputChannel?.appendLine(`    - A required tool (west, python, cmake) is not installed or not on PATH`);
    outputChannel?.appendLine(`    - The working directory does not contain a valid west workspace`);
  }

  if (notify) {
    void vscode.window.showErrorMessage(
      vscode.l10n.t("{0}: command failed — {1}", task, result.cmd),
      SHOW_OUTPUT,
    ).then(sel => {
      if (sel === SHOW_OUTPUT) {
        showOutput();
      }
    });
  }
}
