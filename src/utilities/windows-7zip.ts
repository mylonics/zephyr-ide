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

import { spawnSync } from "child_process";
import * as fs from "fs";
import { win32 as path } from "path";

let recordedFolders: string[] | undefined;

/** The folders 7-Zip's installer wrote to the registry. */
function installerFolders(): string[] {
  recordedFolders ??= ["HKLM", "HKCU"].flatMap(root => {
    const query = spawnSync("reg", ["query", `${root}\\SOFTWARE\\7-Zip`, "/v", "Path"], {
      encoding: "utf8", timeout: 2000, windowsHide: true,
    });
    return /REG_SZ\s+(.+)/.exec(query.stdout ?? "")?.[1].trim() ?? [];
  });
  return recordedFolders;
}

/**
 * The folder that contains 7z.exe, or undefined if 7-Zip is not installed.
 * Its installer doesn't add it to PATH, so the usual folders are searched too.
 */
export function windows7ZipDirectory(
  env: NodeJS.ProcessEnv = process.env,
  recorded: () => string[] = installerFolders,
  exists: (file: string) => boolean = fs.existsSync,
): string | undefined {
  const has7z = (folder: string) => path.isAbsolute(folder) && exists(path.join(folder, "7z.exe"));
  const onPath = Object.keys(env).filter(key => key.toLowerCase() === "path")
    .flatMap(key => (env[key] ?? "").split(";"))
    .map(entry => entry.trim().replace(/^"(.*)"$/, "$1"));
  const programFiles = [env.ProgramW6432, env.ProgramFiles, env["ProgramFiles(x86)"]]
    .flatMap(folder => folder ? path.join(folder, "7-Zip") : []);
  return [...onPath, ...programFiles].find(has7z) ?? recorded().find(has7z);
}
