import { execFile } from "child_process";
import * as path from "path";
import { promisify } from "util";

type Environment = Record<string, string | undefined>;

export interface WindowsEnvironmentSnapshot {
  user: Environment;
  machine: Environment;
  process: Environment;
}

export interface EnvironmentIssue {
  code: "missingVariables" | "missingPathEntries" | "tempMismatch" | "duplicatePathEntries" | "systemPathEntries" | "pathTooLong";
  // Advisories are harmless on their own; warnings mean the session differs from the registered environment.
  severity: "warning" | "advisory";
  message: string;
}

// Windows sets these per session; the machine key holds placeholders such as USERNAME=SYSTEM.
const SESSION_VARIABLES = ["username", "userprofile", "userdomain", "appdata", "localappdata", "homedrive", "homepath"];
// Longer PATH values are known to be truncated or dropped by Windows and by some tools.
const PATH_LENGTH_ADVISORY = 2047;

function caseInsensitiveEnvironment(env: Environment): Environment {
  return Object.fromEntries(Object.entries(env).map(([key, value]) => [key.toLowerCase(), value]));
}

function expand(value: string, env: Environment): string {
  const seen = new Set<string>();
  for (let i = 0; i < 10 && !seen.has(value); i++) {
    seen.add(value);
    value = value.replace(/%([^%]+)%/g, (match, name: string) => env[name.toLowerCase()] ?? match);
  }
  return value;
}

function normalizePath(value: string): string {
  const unquoted = value.trim().replace(/^"(.*)"$/, "$1");
  if (!unquoted) {
    return "";
  }
  const normalized = path.win32.normalize(unquoted);
  return (normalized === path.win32.parse(normalized).root ? normalized : normalized.replace(/\\$/, "")).toLowerCase();
}

function pathEntries(value: string, env: Environment): string[] {
  return expand(value, env).split(";").filter(entry => entry.trim() !== "").map(normalizePath);
}

export function analyzeWindowsEnvironment(snapshot: WindowsEnvironmentSnapshot): EnvironmentIssue[] {
  const user = caseInsensitiveEnvironment(snapshot.user);
  const machine = caseInsensitiveEnvironment(snapshot.machine);
  const session = caseInsensitiveEnvironment(snapshot.process);
  const system = { ...session, ...machine };
  for (const name of SESSION_VARIABLES) {
    if (session[name] !== undefined) {
      system[name] = session[name];
    }
  }
  // A %PATH% reference in the user PATH refers to the system PATH, not to itself.
  const systemPath = machine.path === undefined ? undefined : expand(machine.path, system);
  const registered = { ...system, ...user, path: systemPath };
  const userEntries = pathEntries(user.path ?? "", registered);
  const systemEntries = new Set(pathEntries(systemPath ?? "", system));
  const sessionEntries = new Set(pathEntries(session.path ?? "", session));
  const issues: EnvironmentIssue[] = [];

  const missingVariables = Object.keys(user).filter(name => name !== "" && user[name] !== "" && session[name] === undefined);
  if (missingVariables.length) {
    issues.push({ code: "missingVariables", severity: "warning", message: `User environment variables missing from PowerShell: ${missingVariables.join(", ")}.` });
  }
  const missingEntries = new Set(userEntries.filter(entry => !sessionEntries.has(entry)));
  if (missingEntries.size) {
    issues.push({ code: "missingPathEntries", severity: "warning", message: `${missingEntries.size} user PATH entry/entries are missing from PowerShell PATH.` });
  }
  // Only the fallback to the system value is a problem: Windows may report the user TEMP in 8.3 short form.
  const sessionTemp = normalizePath(session.temp ?? "");
  if (user.temp !== undefined && sessionTemp !== normalizePath(expand(user.temp, registered))
    && (sessionTemp === "" || sessionTemp === normalizePath(expand(machine.temp ?? "", system)))) {
    issues.push({ code: "tempMismatch", severity: "warning", message: "PowerShell TEMP is the system value instead of the registered user TEMP value." });
  }
  const duplicates = userEntries.length - new Set(userEntries).size;
  if (duplicates) {
    issues.push({ code: "duplicatePathEntries", severity: "advisory", message: `User PATH contains ${duplicates} repeated entry/entries.` });
  }
  const systemDuplicates = new Set(userEntries.filter(entry => systemEntries.has(entry)));
  if (systemDuplicates.size) {
    issues.push({ code: "systemPathEntries", severity: "advisory", message: `User PATH repeats ${systemDuplicates.size} system PATH entry/entries; Windows already combines these paths.` });
  }
  const pathLength = [systemPath, expand(user.path ?? "", registered)].filter(Boolean).join(";").length;
  if (pathLength > PATH_LENGTH_ADVISORY) {
    issues.push({ code: "pathTooLong", severity: "advisory", message: `The combined system and user PATH is ${pathLength} characters; Windows and some tools truncate or drop PATH values longer than ${PATH_LENGTH_ADVISORY} characters (hard limit 32,767).` });
  }
  return issues;
}

export async function readWindowsEnvironment(): Promise<WindowsEnvironmentSnapshot> {
  // Bypass PATH lookup and shell profiles so broken inherited settings cannot hide the problem.
  const powershell = path.win32.join(
    process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"
  );
  const script = `
    $ErrorActionPreference = 'Stop'
    [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding
    function Read-RegisteredEnvironment($key) {
      $values = @{}
      if ($null -ne $key) {
        try {
          foreach ($name in $key.GetValueNames()) {
            $value = $key.GetValue($name, '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
            if ($name -ne '' -and $value -is [string]) { $values[$name] = $value }
          }
        } finally { $key.Dispose() }
      }
      return $values
    }
    @{
      user = Read-RegisteredEnvironment ([Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment'))
      machine = Read-RegisteredEnvironment ([Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'))
      process = [Environment]::GetEnvironmentVariables('Process')
    } | ConvertTo-Json -Depth 3 -Compress
  `;
  const { stdout } = await promisify(execFile)(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 10000,
    maxBuffer: 4 * 1024 * 1024,
  });
  const snapshot: WindowsEnvironmentSnapshot = JSON.parse(stdout.trim().replace(/^\uFEFF/, ""));
  for (const env of [snapshot.user, snapshot.machine, snapshot.process]) {
    if (!env || typeof env !== "object" || Array.isArray(env) || Object.values(env).some(value => typeof value !== "string")) {
      throw new Error("Invalid Windows environment snapshot");
    }
  }
  return snapshot;
}
