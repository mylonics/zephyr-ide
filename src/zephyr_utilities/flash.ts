/*
Copyright 2024-2026 mylonics 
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

import { executeTaskHelperInPythonEnv } from "../utilities/utils";
import { notifyError, outputInfo, outputWarning } from "../utilities/output";

import { ProjectConfig, resolveActiveProjectBuild, getBuildFolder, getEffectiveActiveProfileName } from "../project_utilities/project";

import { WorkspaceConfig } from '../setup_utilities/types';
import { BuildConfig } from "../project_utilities/build_selector";
import { isValidWestRunnerName } from "../project_utilities/runner_selector";
import { resolveRunnerArgs, RunnerVarContext, FlashBind, BindOverride } from "../project_utilities/runner_profiles";
import { resolveEffectiveFlashBind } from "../project_utilities/debug-bind-resolution";
import { getSetupStateOrNotify } from "../setup_utilities/workspace-config";

/**
 * The west runner name and args for a flash bind. Variables are replaced per
 * token, so that ones expanding to paths with spaces stay single tokens.
 */
function resolveFlashRunnerAndArgs(bind: FlashBind, override: BindOverride | undefined, ctx: RunnerVarContext): { runner: string; args: string } {
  if (bind.kind !== "west-flash") {
    return { runner: "default", args: "" };
  }
  const args = [...(bind.extraArgs ?? []), ...(override?.extraArgs ?? [])]
    .map(token => resolveRunnerArgs(token, ctx))
    .filter(token => token.trim().length > 0);
  return { runner: bind.runner, args: args.join(" ") };
}

export async function flashActive(context: vscode.ExtensionContext, wsConfig: WorkspaceConfig) {
  const resolved = resolveActiveProjectBuild(wsConfig, { caller: "Flash" });
  if (!resolved) { return; }
  const { project, build } = resolved;

  const { bind, override, source } = resolveEffectiveFlashBind(wsConfig, resolved);
  const profileName = getEffectiveActiveProfileName(wsConfig, resolved).name;
  if (source === "default" && profileName) {
    notifyError("Flash", vscode.l10n.t("Runner profile not found: \"{0}\"", profileName));
  }

  const { runner, args } = resolveFlashRunnerAndArgs(bind, override, {
    workspaceFolder: wsConfig.rootPath,
    buildFolder: getBuildFolder(wsConfig, project, build),
    board: build.board,
    boardRevision: build.revision ?? "",
    project: project.name,
    build: build.name,
    buildVars: build.customVars,
    projectVars: project.customVars,
  });
  await flash(context, wsConfig, project, build, runner, args);
}

/** Input parameters for pure flash-command assembly. */
export interface FlashCommandParams {
  buildFolder: string;
  /** User-selected sysbuild image (via "Zephyr IDE: Set Sysbuild Image"), or undefined to let west choose the default domain. */
  sysbuildImage?: string;
  runner: string;
  /** Already-substituted (per-token) extra args string, from resolveFlashRunnerAndArgs. */
  args: string;
}

/**
 * Pure function: assemble a `west flash` command string from resolved parameters.
 * Extracted from flash() to enable unit testing without VS Code or filesystem dependencies.
 */
export function assembleFlashCommand(params: FlashCommandParams): string {
  let cmd = `west flash --build-dir "${params.buildFolder}"`;

  // Forward the user-selected sysbuild image (set via "Zephyr IDE: Set
  // Sysbuild Image") to `west flash --domain` so Flash targets the same image
  // the Debug provider would (parity with debug-provider.ts:resolveRunnersYamlPath).
  // When no sysbuild domain is selected, west chooses the default domain itself.
  if (params.sysbuildImage) {
    cmd += ` --domain ${params.sysbuildImage}`;
  }

  if (params.runner !== "default") {
    if (!isValidWestRunnerName(params.runner)) {
      throw new Error(`Invalid west runner name: ${params.runner}`);
    }
    cmd += ` -r ${params.runner}`;
  }
  // args are already substituted by resolveFlashRunnerAndArgs (per-token).
  const trimmedArgs = params.args.trim();
  if (trimmedArgs) { cmd += ` ${trimmedArgs}`; }

  return cmd;
}

export async function flash(context: vscode.ExtensionContext, wsConfig: WorkspaceConfig, project: ProjectConfig, build: BuildConfig, runner: string, args: string) {
  // Tasks
  const buildFolder = getBuildFolder(wsConfig, project, build);
  const sysbuildImage = wsConfig.projectStates?.[project.name]?.buildStates?.[build.name]?.sysbuildImage;
  const cmd = assembleFlashCommand({ buildFolder, sysbuildImage, runner, args });

  const taskName = "Zephyr IDE Flash: " + project.name + " " + build.name;

  outputInfo(`Flash: ${project.name}/${build.name}`, `Flashing ${build.name} from project: ${project.name} (cmd: ${cmd})`, true);
  const setupState = await getSetupStateOrNotify(context, wsConfig, "Flash");
  if (!setupState) {
    return;
  }
  await executeTaskHelperInPythonEnv(setupState, taskName, cmd, setupState.setupPath);
}