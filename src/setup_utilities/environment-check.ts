import * as vscode from "vscode";
import { outputInfo, outputWarning, showOutput } from "../utilities/output";
import { analyzeWindowsEnvironment, readWindowsEnvironment } from "./environment-diagnostics";

let automaticCheckStarted = false;

/**
 * Run the Windows environment check without being asked: at startup while host tools are
 * unconfirmed, or after host-tool detection reports something missing. Runs at most once per
 * session and respects `zephyr-ide.checkEnvironmentOnStartup`.
 */
export function checkWindowsEnvironmentAutomatically(): void {
  if (automaticCheckStarted || process.platform !== "win32"
    || !vscode.workspace.getConfiguration("zephyr-ide").get<boolean>("checkEnvironmentOnStartup", true)) {
    return;
  }
  automaticCheckStarted = true;
  void checkWindowsEnvironment(false);
}

export async function checkWindowsEnvironment(manual: boolean): Promise<void> {
  if (process.platform !== "win32") {
    if (manual) {
      void vscode.window.showInformationMessage(vscode.l10n.t("Zephyr IDE: This environment check is only available on Windows."));
    }
    return;
  }
  let issues;
  try {
    issues = analyzeWindowsEnvironment(await readWindowsEnvironment());
  } catch (error) {
    // Log only the failure kind: subprocess output and parse errors may contain environment values.
    const { code, killed } = error as { code?: string | number; killed?: boolean };
    const reason = killed ? "timed out" : code !== undefined ? `code ${code}` : "invalid output";
    outputWarning("Environment Check", `Could not read the Windows environment using PowerShell (${reason}).`);
    if (manual) {
      void vscode.window.showWarningMessage(vscode.l10n.t("Zephyr IDE: Could not check the Windows environment. Verify that Windows PowerShell is available."));
    }
    return;
  }
  if (!issues.length) {
    if (manual) {
      void vscode.window.showInformationMessage(vscode.l10n.t("Zephyr IDE: No Windows environment problems detected."));
    }
    return;
  }
  for (const issue of issues) {
    if (issue.severity === "warning") {
      outputWarning("Environment Check", issue.message);
    } else {
      outputInfo("Environment Check", issue.message);
    }
  }
  outputInfo("Environment Check", "Open Windows Environment Variables and review the user PATH and TEMP. Remove repeated PATH entries and entries already in the system PATH. A long PATH or a stale VS Code environment can prevent host-tool detection. After correcting settings, sign out and back in, then restart VS Code. This check does not change environment variables.");
  // PATH hygiene advisories alone do not break detection, so automatic checks only log them.
  if (!manual && !issues.some(issue => issue.severity === "warning")) {
    return;
  }
  const showDetails = vscode.l10n.t("Show Details");
  const openSettings = vscode.l10n.t("Zephyr IDE Settings");
  const dontShowAgain = vscode.l10n.t("Don't Show Again");
  const action = await vscode.window.showWarningMessage(
    vscode.l10n.t("Zephyr IDE: Windows environment problems may prevent host-tool detection. Review PATH and TEMP in Windows Environment Variables, then sign out and back in after correcting them."),
    ...(manual ? [showDetails, openSettings] : [showDetails, openSettings, dontShowAgain])
  );
  if (action === showDetails) {
    showOutput();
  } else if (action === openSettings) {
    await vscode.commands.executeCommand("zephyr-ide.open-settings-panel");
  } else if (action === dontShowAgain) {
    await vscode.workspace.getConfiguration("zephyr-ide").update("checkEnvironmentOnStartup", false, vscode.ConfigurationTarget.Global);
  }
}
