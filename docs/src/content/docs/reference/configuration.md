---
title: Configuration Settings
description: All IDE for Zephyr VS Code settings — toolchain directory, Kconfig button behavior, west update options, virtual environment path, clangd support, runner profiles, and full `.vscode/zephyr-ide.json` schema reference.
---

The following settings are available in VS Code settings (File > Preferences > Settings):

| Setting | Type | Default | Description |
|---|---|---|---|
| `zephyr-ide.toolchainDirectory` | string \| null | null | Directory containing Zephyr SDK installations (e.g. subdirectories named `zephyr-sdk-0.17.0`). Defaults to `~/.zephyr_ide/toolchains`. |
| `zephyr-ide.globalDirectory` | string \| null | null | **Deprecated.** Use `zephyr-ide.toolchainDirectory` instead. Migrated automatically on startup. |
| `zephyr-ide.tools_directory` | string \| null | null | **Deprecated.** Use `zephyr-ide.toolchainDirectory` instead. Migrated automatically on startup. |
| `zephyr-ide.activeViewKconfigButton` | enum | `dashboard` | Controls what the Kconfig button in the Active Project view opens: `dashboard` (main summary page), `kconfig-dashboard` (Kconfig page of the dashboard), `gui-config` (`west build -t guiconfig`), or `menu-config` (`west build -t menuconfig`). |
| `zephyr-ide.projectViewKconfigButton` | enum | `kconfig-dashboard` | Controls what the Config button in the Projects view opens for a build: `kconfig-dashboard` (Kconfig page of the dashboard), `gui-config` (`west build -t guiconfig`), or `menu-config` (`west build -t menuconfig`). |
| `zephyr-ide.westNarrowUpdate` | boolean | false | Pass `--narrow` to `west update` to fetch only required Git history, reducing disk usage and download time. |
| `zephyr-ide.westKeepDescendants` | boolean | false | Pass `--keep-descendants` to `west update`. When enabled, west will not reset a project if its current HEAD is a descendant of the manifest revision. |
| `zephyr-ide.westZephyrExport` | boolean | false | Run `west zephyr-export` after a successful `west update`. This registers the Zephyr CMake package so that out-of-tree applications can find Zephyr with `find_package(Zephyr)`. |
| `zephyr-ide.missingModules` | enum | `ask` | What to do when a build fails because west modules are missing: `ask` offers to download them and build again, `download` does it without asking, `off` doesn't look for them. Modules that a `name-allowlist` in west.yml leaves out are added to it. See [Missing Modules](../user-guide/building-debugging.md#missing-modules). |
| `zephyr-ide.suppressWorkspaceWarning` | boolean | false | Suppress the notification about missing `ZEPHYR_BASE` / `ZEPHYR_SDK_INSTALL_DIR` environment variables. |
| `zephyr-ide.disableZephyrBaseInjection` | boolean | false | Disable Zephyr IDE's automatic injection of `ZEPHYR_BASE` into terminals, tasks, and build/debug processes. Enable this if you manage `ZEPHYR_BASE` yourself. |
| `zephyr-ide.zephyrBaseOverride` | string \| null | null | Absolute or workspace-root-relative path to a Zephyr base directory. When set, overrides the `ZEPHYR_BASE` value Zephyr IDE would otherwise inject into terminals, tasks, and build/debug processes. It does not change which Zephyr tree Zephyr IDE itself scans for boards, samples, DTS bindings, or Python requirements — those still follow the detected installation. Ignored when `zephyr-ide.disableZephyrBaseInjection` is true. |
| `zephyr-ide.autoSetup` | enum | `off` | Set up the workspace without prompts when a folder that is not yet a Zephyr IDE workspace is opened. `existing` uses the west workspace found in the open folder or a parent folder and configures Zephyr IDE from the Python environment, Zephyr and SDK found there; nothing is downloaded or installed. `mark-as-setup` registers the workspace without checking it. See [Devcontainers and CI](../getting-started/external-environments.md#devcontainers-and-ci). |
| `zephyr-ide.autoSetupPath` | string \| null | null | West workspace directory (the folder that contains `.west`) used by `zephyr-ide.autoSetup`. Absolute, relative to the open folder, or using `${workspaceFolder}`. When unset, the open folder and its parent folders are searched. |
| `zephyr-ide.pythonBackend` | enum | `uv` | How the workspace Python environment is created. `uv` uses a pinned copy of uv with a managed Python 3.12, both stored in `~/.zephyr_ide`, so no system Python is needed. `system` uses the host Python 3.12+ with `python -m venv`. If uv cannot be used, setup falls back to the system Python. See [Host Tools](../getting-started/host-tools.md#python-and-helper-tools-managed-by-zephyr-ide). |
| `zephyr-ide.venvFolder` | string \| null | null | Custom Python virtual environment path. Defaults to `.venv` in the workspace setup path. |
| `zephyr-ide.automaticProjectSelection` | boolean | true | Automatically switch the active project when editor focus changes to a file belonging to a different project. |
| `zephyr-ide.useClangd` | boolean | false | Use clangd for IntelliSense instead of the C/C++ extension. When enabled, sets `C_Cpp.intelliSenseEngine` to `disabled` and configures `clangd.arguments` with the Zephyr SDK query-driver. Requires the [clangd VS Code extension](https://marketplace.visualstudio.com/items?itemName=llvm-vs-code-extensions.vscode-clangd). When the setting is not set in any scope, clangd is used if the clangd extension is installed and the C/C++ extension is not; Zephyr IDE no longer writes this setting itself. |
| `zephyr-ide.kconfig.languageServer` | enum | `auto` | Kconfig language support (completion, hover, go to definition, references and diagnostics) for `Kconfig` files and fragments such as `prj.conf`. Before the first build it uses the tree of every board, SoC and module; it also hosts the Build Dashboard's Kconfig page (one shared tree per build). `auto` enables it unless Nordic's nRF Kconfig extension is installed; `enabled` and `disabled` override this (when disabled, the dashboard uses its own Python process). |
| `zephyr-ide.compileCommandsMode` | enum | `all` | Controls how Zephyr IDE aggregates build `compile_commands.json` files into `.vscode/compile_commands.json`: `active` includes only the active build, `project` includes all builds in the active project, and `all` includes all projects and builds. Invalid values fall back to `all`. |
| `zephyr-ide.scaVariant` | string (enum) | `"none"` | Static Code Analysis tool enabled on pristine builds via `-DZEPHYR_SCA_VARIANT`. See [Static Code Analysis](#static-code-analysis-sca) below. |
| `zephyr-ide.scaCustomVariant` | string \| null | null | Custom SCA variant name used when `zephyr-ide.scaVariant` is `"custom"`. Must match a `cmake/sca/<name>/sca.cmake` entry in your Zephyr tree (e.g. `sparse`, `codechecker`). |
| `zephyr-ide.buildBeforeFlash` | boolean | false | Automatically build before flashing when using the **Zephyr IDE: Flash** command. The dedicated **Build and Flash** command always builds first regardless of this setting. |
| `zephyr-ide.separateBuildDebugProfile` | boolean | false | Expose a separate **Build and Debug** bind slot (`buildDebug`) in Runner Profiles. When enabled, **Build and Debug** and **Debug** can each have an independent runner or launch configuration binding. When disabled (default), the single **Debug** slot drives both actions. See [Build-and-Debug slot](#the-builddebug-slot) below. |
| `zephyr-ide.projectVariableDefaults` | string[] | `[]` | Default project variable names pre-populated in the Project Details panel. Variables not yet defined on a project are shown as empty. |
| `zephyr-ide.buildVariableDefaults` | string[] | `[]` | Default build variable names pre-populated in the Project Details panel. Variables not yet defined on a build are shown as empty. |
| `zephyr-ide.runnerProfiles` | array | `[]` | User-scope Runner Profiles (`{ "name", "flash", "debug", "attach" }`) available across all your workspaces. Workspace `.vscode/zephyr-ide.json#runnerProfiles` overrides this on name collision. Edit interactively from the **Zephyr IDE: Open Runner Profiles** command. See [Runner Profiles](#runner-profiles) below. |

### Status Bar Controls

These settings control which action buttons appear in the IDE for Zephyr status bar group:

| Setting | Type | Default | Description |
|---|---|---|---|
| `zephyr-ide.statusBar.showBuildPristine` | boolean | true | Show the **Build Pristine** status bar button. Restart VS Code to apply. |
| `zephyr-ide.statusBar.showBuild` | boolean | true | Show the **Build** status bar button. Restart VS Code to apply. |
| `zephyr-ide.statusBar.showFlash` | boolean | false | Show the **Flash** status bar button. Restart VS Code to apply. |
| `zephyr-ide.statusBar.showBuildFlash` | boolean | true | Show the **Build and Flash** status bar button. Restart VS Code to apply. |
| `zephyr-ide.statusBar.showDebug` | boolean | false | Show the **Debug** status bar button. Restart VS Code to apply. |
| `zephyr-ide.statusBar.showBuildDebug` | boolean | true | Show the **Build and Debug** status bar button. Restart VS Code to apply. |

### Sidebar Layout

| Setting | Type | Default | Description |
|---|---|---|---|
| `zephyr-ide.sidebarLayout` | enum | `classic` | Which views the IDE for Zephyr sidebar has. `classic`: Extension Setup, West Workspaces, Projects, Project Details and Active Project. `build-files` (preview): Setup, Projects, Build Files and Active Project. Applies at once. See [Build Files](../user-guide/other-features.md#build-files-preview). |

### Active Project Panel Controls

These settings control which action buttons appear in the Active Project panel:

| Setting | Type | Default | Description |
|---|---|---|---|
| `zephyr-ide.activeProjectPanel.showBuild` | boolean | true | Show the **Build** button in the Active Project panel. |
| `zephyr-ide.activeProjectPanel.showBuildPristine` | boolean | false | Show the **Build Pristine** button in the Active Project panel. When hidden, a Build Pristine inline action is added to the Build row. |
| `zephyr-ide.activeProjectPanel.showFlash` | boolean | true | Show the **Flash** button in the Active Project panel. |
| `zephyr-ide.activeProjectPanel.showBuildFlash` | boolean | false | Show the **Build and Flash** button in the Active Project panel. When hidden, a Build and Flash inline action is added to the Flash row. |
| `zephyr-ide.activeProjectPanel.showBuildDebug` | boolean | false | Show the **Build and Debug** button in the Active Project panel. When hidden, a Build and Debug inline action is added to the Debug row. |
| `zephyr-ide.activeProjectPanel.showDebug` | boolean | true | Show the **Debug** button in the Active Project panel. |
| `zephyr-ide.activeProjectPanel.showAttach` | boolean | true | Show the **Attach** button in the Active Project panel. |
| `zephyr-ide.activeProjectPanel.showBuildDashboard` | boolean | true | Show the **Build Dashboard** button at the bottom of the Active Project panel. When shown, the Kconfig inline button is hidden from Build and Build Pristine rows (accessible via the dashboard instead). An **Open Project Details** inline action is also available on this row. |

## `.vscode/zephyr-ide.json` Reference

This is the workspace file used for projects/builds/tests, runner profiles, and SDK/blob requirements. The extension preserves unknown top-level keys, so you can also keep your own custom top-level metadata in the file.

### Full Example

```json
{
  "projects": {
    "blinky": {
      "name": "blinky",
      "relPath": "apps/blinky",
      "customVars": {
        "jlink_device": "STM32F401RE"
      },
      "confFiles": {
        "config": [
          { "path": "apps/blinky/prj.conf" },
          { "path": "apps/blinky/debug.conf", "extra": true }
        ],
        "overlay": [
          { "path": "apps/blinky/boards/nucleo_f401re.overlay" }
        ]
      },
      "buildConfigs": {
        "build/nucleo_f401re": {
          "name": "build/nucleo_f401re",
          "relPath": "out/blinky/nucleo_f401re",
          "board": "nucleo_f401re",
          "relBoardDir": "zephyr/boards/st",
          "relBoardSubDir": "nucleo_f401re",
          "revision": "",
          "compilerOptimization": "debug",
          "westBuildArgs": ["--pristine"],
          "westBuildCMakeArgs": ["-DCONFIG_DEBUG_OPTIMIZATIONS=y"],
          "activeProfile": "jlink-stm32f4",
          "bindOverrides": {
            "flash": { "extraArgs": ["--erase"] }
          },
          "customVars": {
            "bmp_port": "/dev/ttyACM0"
          },
          "confFiles": {
            "config": [],
            "overlay": []
          }
        }
      },
      "twisterConfigs": {
        "smoke_hardware": {
          "name": "smoke_hardware",
          "platform": "hardware",
          "tests": ["sample.basic.blinky"],
          "args": "--inline-logs",
          "serialPort": "COM3",
          "serialBaud": "115200",
          "boardConfig": {
            "board": "nucleo_f401re",
            "relBoardDir": "zephyr/boards/st",
            "relBoardSubDir": "nucleo_f401re"
          }
        }
      }
    }
  },
  "runnerProfiles": [
    {
      "name": "jlink-stm32f4",
      "flash": {
        "kind": "west-flash",
        "runner": "jlink",
        "extraArgs": ["--device", "STM32F401RE", "--speed", "4000"]
      },
      "debug": {
        "kind": "launch",
        "name": "STM32F4 Debug"
      },
      "attach": {
        "kind": "auto"
      }
    }
  ],
  "toolchains": ["arm-zephyr-eabi"],
  "sdkVersion": "0.17.0",
  "blobs": ["hal_nordic"],
  "pipPackages": ["dtsh", "pyocd"],
  "pipRequirements": [
    "external/nrf/scripts/requirements.txt",
    "external/bootloader/mcuboot/boot/zephyr/scripts/requirements.txt"
  ],
  "sampleProjects": [
    {
      "name": "hello_world",
      "relPath": "zephyr/samples/hello_world",
      "buildConfigs": {},
      "confFiles": { "config": [], "overlay": [] },
      "twisterConfigs": {}
    }
  ],
  "commands": {
    "linux": [
      "echo linux setup complete"
    ],
    "windows": [
      "echo windows setup complete"
    ]
  }
}
```

### Top-level Fields

| Field | Type | Required | Notes |
|---|---|---|---|
| `projects` | `Record<string, ProjectConfig>` | Yes | Primary workspace project/build/test data. |
| `runnerProfiles` | `RunnerProfile[]` | No | Workspace-scope profiles. Edited from Runner Profile panel. |
| `toolchains` | `string[]` | No | Required Zephyr SDK toolchain names (e.g. `arm-zephyr-eabi`). |
| `sdkVersion` | `string` | No | Preferred SDK version used when SDK auto-install is needed. |
| `blobs` | `string[]` | No | West modules requiring `west blobs fetch <module>`. |
| `pipPackages` | `string[]` | No | Additional Python packages installed into the workspace virtual environment during setup (e.g. `dtsh`, `pyocd`). The extension always installs `dtsh` and `pyocd`; packages listed here are added on top. |
| `pipRequirements` | `string[]` | No | Workspace-relative or absolute paths to `requirements.txt` files installed into the workspace virtual environment alongside `pipPackages`. Both are installed in a single step with no extra prompts. |
| `sampleProjects` | `ProjectConfig[] \| string[]` | No | Optional project snapshots used by **Zephyr IDE: Add Sample Projects from File**. String paths are accepted for backward compatibility. |
| `commands` | `{ linux?: string[], windows?: string[], mac?: string[] }` | No | Optional platform-specific post-setup commands. Users are prompted to choose which commands to run during setup or when invoking **Zephyr IDE: Run Commands (zephyr-ide.json)**. |
| any other key | any JSON | No | Preserved by the extension; can be read with `Zephyr IDE: Get Zephyr IDE JSON Variable`. |

### `ProjectConfig`

> `relPath` was previously named `rel_path`. Files using the old name are automatically migrated to `relPath` the next time the workspace loads.

| Field | Type | Required | Notes |
|---|---|---|---|
| `name` | `string` | Yes | Project display name/key. |
| `relPath` | `string` | Yes | Project path relative to workspace root. |
| `buildConfigs` | `Record<string, BuildConfig>` | Yes | Build configurations keyed by build name. |
| `confFiles` | `ConfigFiles` | Yes | Project-level Kconfig/devicetree file entries. |
| `twisterConfigs` | `Record<string, TwisterConfig>` | Yes | Twister test configurations. |
| `customVars` | `Record<string, string>` | No | Per-project custom variables. |

### `BuildConfig`

| Field | Type | Required | Notes |
|---|---|---|---|
| `name` | `string` | Yes | Build config name. |
| `board` | `string` | Yes | Zephyr board identifier. |
| `relBoardDir` | `string` | No | Relative path to a `boards` directory (e.g. `boards` or `custom/boards`). Its parent directory is passed as `BOARD_ROOT` to CMake — e.g. `boards` → workspace root becomes `BOARD_ROOT`; `custom/boards` → `<workspace>/custom` becomes `BOARD_ROOT`. Must point at a `boards` directory, not at a vendor subfolder inside it. Leave unset to use Zephyr's built-in boards. |
| `relBoardSubDir` | `string` | No | Board subdirectory name/path. Used to construct the full board path for IDE navigation. |
| `compilerOptimization` | `string` | No | Compiler optimization preset. One of `debug`, `speed`, `size`, `none`. When omitted, no optimization flag is passed (configured via KConfig). |
| `westBuildArgs` | `string[]` | Yes | Additional non-CMake `west build` args. |
| `westBuildCMakeArgs` | `string[]` | Yes | Additional CMake args passed to `west build`. |
| `saveBuildLog` | `boolean` | No | Save each build's complete stdout/stderr to a timestamped file while retaining terminal output. Defaults to `false`. |
| `buildLogDir` | `string` | No | Log directory, relative to the workspace root or absolute. Defaults to `logs`; only used when `saveBuildLog` is `true`. Prefer a directory outside the build directory. |
| `confFiles` | `ConfigFiles` | Yes | Build-level Kconfig/devicetree file entries. |
| `revision` | `string` | No | Board revision (if used). |
| `activeProfile` | `string` | No | Active runner profile name for this build. |
| `bindOverrides` | `BuildBindOverrides` | No | Per-slot extra-arg overrides appended after profile args. |
| `customVars` | `Record<string, string>` | No | Per-build custom variables. |
| `relPath` | `string` | No | **Manual field (no GUI)**: build output path relative to workspace root. Absolute paths are ignored; paths escaping workspace root are rejected; empty/invalid values fall back to the path composed as `project.relPath/build.name`. |

### `ConfigFiles`

| Field | Type | Required | Notes |
|---|---|---|---|
| `config` | `ConfigFileEntry[]` | Yes | Kconfig file entries. |
| `overlay` | `ConfigFileEntry[]` | Yes | Devicetree overlay entries. |

`ConfigFileEntry` shape:

| Field | Type | Required | Notes |
|---|---|---|---|
| `path` | `string` | Yes | Relative file path. |
| `extra` | `boolean` | No | `true` = `EXTRA_CONF_FILE` or `EXTRA_DTC_OVERLAY_FILE`; omitted/`false` = primary override file (`CONF_FILE` or `DTC_OVERLAY_FILE`). |

### `TwisterConfig`

| Field | Type | Required | Notes |
|---|---|---|---|
| `name` | `string` | Yes | Twister config name. |
| `platform` | `string` | Yes | `native_sim`, `qemu`, or `hardware`. |
| `tests` | `string[]` | Yes | Test IDs or `"All"`. |
| `args` | `string` | Yes | Extra Twister arguments. |
| `serialPort` | `string` | No | Hardware serial port for `platform: "hardware"`. |
| `serialBaud` | `string` | No | Hardware serial baud for `platform: "hardware"`. |
| `boardConfig` | `BoardConfig` | No | Required for hardware platform flows. |

`BoardConfig` shape:

| Field | Type | Required | Notes |
|---|---|---|---|
| `board` | `string` | Yes | Board identifier. |
| `relBoardDir` | `string` | No | Additional board dir, relative to workspace root. |
| `relBoardSubDir` | `string` | No | Board subdirectory path. |
| `revision` | `string` | No | Board revision. |

### `RunnerProfile`

| Field | Type | Required | Notes |
|---|---|---|---|
| `name` | `string` | Yes | Profile name. |
| `flash` | `RunnerBind` | Yes | Used by Flash/Build-and-Flash. |
| `debug` | `RunnerBind` | Yes | Used by Debug and (default) Build-and-Debug. |
| `attach` | `RunnerBind` | Yes | Used by Debug Attach. |
| `buildDebug` | `RunnerBind` | No | Optional dedicated Build-and-Debug bind when `zephyr-ide.separateBuildDebugProfile` is enabled. |

`RunnerBind` variants:

- `{ "kind": "auto" }`
- `{ "kind": "west-flash", "runner": "openocd", "extraArgs": ["--foo", "bar"] }` (flash slot only)
- `{ "kind": "cortex-debug", "runner": "openocd", "enableRtt": true, "probe": "interface/stlink.cfg" }` (debug/attach slots only)
- `{ "kind": "west-debug", "runner": "nrfjprog", "extraArgs": ["--foo", "bar"] }` (debug/attach slots only)
- `{ "kind": "launch", "name": "My Launch Config" }` (debug/attach slots only)

In the debug and attach slots, `auto`, `cortex-debug` and `west-debug` also accept [`cortexDebugOptions`](../user-guide/building-debugging.md#cortex-debug-options). Files from older versions can still have `"kind": "runner"`, which is read as `west-flash` or `cortex-debug`.

`BuildBindOverrides` shape:

| Field | Type | Required | Notes |
|---|---|---|---|
| `flash` | `{ extraArgs?: string[] }` | No | Appended if the slot's kind is `west-flash` or `west-debug`. |
| `buildDebug` | `{ extraArgs?: string[] }` | No | Same rule. |
| `debug` | `{ extraArgs?: string[] }` | No | Same rule. |
| `attach` | `{ extraArgs?: string[] }` | No | Same rule. |

## Runner Profiles

A **Runner Profile** is a named bundle of three bind slots — **flash**, **debug**, and **attach** — that a build can attach to.

### Profile Scope

Profiles are stored in two places, merged on load (workspace overrides user on name collision):

**User settings (`settings.json`)** — shared across all your workspaces:

```json
{
  "zephyr-ide.runnerProfiles": [
    {
      "name": "BMP via ttyACM0",
      "flash": {
        "kind": "west-flash",
        "runner": "blackmagicprobe",
        "extraArgs": ["--gdb-serial", "/dev/ttyACM0"]
      },
      "debug": {
        "kind": "cortex-debug",
        "runner": "blackmagicprobe",
        "cortexDebugOptions": { "BMPGDBSerialPort": "/dev/ttyACM0" }
      },
      "attach": {
        "kind": "cortex-debug",
        "runner": "blackmagicprobe",
        "cortexDebugOptions": { "BMPGDBSerialPort": "/dev/ttyACM0" }
      }
    }
  ]
}
```

**Workspace (`.vscode/zephyr-ide.json`)** — committed alongside the project:

```json
{
  "runnerProfiles": [
    {
      "name": "jlink-stm32f4",
      "flash": {
        "kind": "west-flash",
        "runner": "jlink",
        "extraArgs": ["--device", "STM32F401RE", "--speed", "4000"]
      },
      "debug": { "kind": "launch", "name": "STM32F4 Debug" },
      "attach": { "kind": "auto" }
    }
  ]
}
```

### Editing Profiles

Run **`Zephyr IDE: Open Runner Profiles`** (or click **Runner Profiles** in the Runner Profile section of the Project Details panel) for a full CRUD UI.

The **Select Profile…** button in the Project Details panel opens a QuickPick that sets a **local override** for the active build — stored in VS Code workspace state only, never in `.vscode/zephyr-ide.json`.

### Active Profile Scope (Local Override)

The active profile for a build is resolved from these layers (highest priority first):

| Priority | Layer | Storage | Committed? |
|---|---|---|---|
| 1 | **Local slot bind** — `localBinds[slot]` in `BuildState` (per-slot runner) | VS Code `workspaceState` | No |
| 2 | **Local profile override** — `localActiveProfile` in `BuildState` | VS Code `workspaceState` | No |
| 3 | **Workspace JSON** — `buildConfigs[build].activeProfile` | `.vscode/zephyr-ide.json` | Yes |
| 4 | **None** — all bind slots fall back to `runners.yaml` defaults | — | — |

When a local override is active, the status bar chip shows a `*` suffix (e.g. `$(chip) openocd *`) and tree views label the profile as `(local)`. Slot-level local binds show a **Local** badge in the Project Details panel.

The typical per-developer workflow:

1. Click **Select Profile…** in the Project Details panel to choose a named profile locally (no JSON changes).
2. Click **Local Bind…** next to any slot to override just that slot's runner locally.
3. When ready to share, reopen **Select Profile…** (also on the Runner Profiles page) and choose **Save to Workspace** to commit the local selection into `.vscode/zephyr-ide.json` (clearing the local override), or **Reset to Workspace Default** to discard the local override instead. Standalone commands `Zephyr IDE: Save Runner Profile to Workspace` and `Zephyr IDE: Reset Runner Profile to Workspace Default` do the same.

### Per-build Overrides

If you need slightly different arguments on a single build without forking a whole profile, edit the build's entry in `.vscode/zephyr-ide.json` directly:

```json
{
  "bindOverrides": {
    "flash": { "extraArgs": ["--erase"] }
  }
}
```

### The `buildDebug` Slot

By default a Runner Profile has three slots — `flash`, `debug`, `attach` — and **Build and Debug** reuses `debug`.

```json
{
  "name": "jlink-stm32f4",
  "flash": { "kind": "west-flash", "runner": "jlink", "extraArgs": ["--device", "STM32F401RE", "--speed", "4000"] },
  "buildDebug": { "kind": "cortex-debug", "runner": "jlink", "cortexDebugOptions": { "runToEntryPoint": "main" } },
  "debug": { "kind": "launch", "name": "STM32F4 Debug (attach)" },
  "attach": { "kind": "auto" }
}
```

When `buildDebug` is omitted (or the setting is left disabled), **Build and Debug** falls back to `debug`.

## Custom Variables

Both `BuildConfig` and `ProjectConfig` support a `customVars` map for user-defined key-value data that needs to flow into runner profile args, `tasks.json`, or `launch.json`.

```json
{
  "projects": {
    "myproject": {
      "name": "myproject",
      "relPath": "apps/myproject",
      "buildConfigs": {
        "debug": {
          "name": "debug",
          "board": "nucleo_f401re",
          "relBoardDir": "zephyr/boards/st",
          "relBoardSubDir": "nucleo_f401re",
          "compilerOptimization": "debug",
          "westBuildArgs": [],
          "westBuildCMakeArgs": [],
          "confFiles": { "config": [], "overlay": [] },
          "customVars": {
            "bmp_port": "/dev/ttyACM0"
          }
        }
      },
      "confFiles": { "config": [], "overlay": [] },
      "twisterConfigs": {},
      "customVars": {
        "jlink_device": "STM32F401RE"
      }
    }
  }
}
```

Variables are edited interactively with the **`Zephyr IDE: Manage Build Variables`** and **`Zephyr IDE: Manage Project Variables`** commands.

## Sample Project Library

`sampleProjects` is an optional library of project snapshots stored in `.vscode/zephyr-ide.json`. Unlike the top-level `projects` map, entries under `sampleProjects` are **not** loaded automatically when the workspace opens.

Use this when you want a repository to publish a curated set of starter projects without enabling all of them by default.

- **`Zephyr IDE: Modify Sample Projects (zephyr-ide.json)`** edits the stored library.
- **`Zephyr IDE: Add Sample Projects from File`** lets a user import one or more stored entries into the active workspace.

Each entry can be a full `ProjectConfig` snapshot, or a plain string path for backward compatibility.

## Post-setup Commands

The optional top-level `commands` key lets a workspace publish platform-specific bootstrap commands that should run **after** west setup completes.

```json
{
  "commands": {
    "linux": [
      "echo linux setup complete"
    ],
    "mac": [
      "echo mac setup complete"
    ],
    "windows": [
      "echo windows setup complete"
    ]
  }
}
```

Use this for repository-specific follow-up steps such as running vendor tooling bootstrap, triggering post-setup scripts, or performing project-local initialization.

- During workspace setup, the extension prompts the user to choose which commands to run.
- The same commands can be edited later with **`Zephyr IDE: Modify Commands (zephyr-ide.json)`**.
- Users can re-run them later with **`Zephyr IDE: Run Commands (zephyr-ide.json)`**.

For safety, the extension does not silently run these commands without user selection.

## Static Code Analysis (SCA)

Zephyr's SCA framework lets a static analysis tool wrap every C compiler invocation during a build. The tool is selected per-build via `-DZEPHYR_SCA_VARIANT=<name>` at CMake configure time.

Zephyr IDE passes this flag automatically on every **pristine** build based on the `zephyr-ide.scaVariant` setting. Incremental (non-pristine) builds reuse the `build.ninja` that was generated during the last pristine configure, so the selected variant stays active without needing to be re-passed.

If the SCA variant setting changes between builds, the extension detects the difference in the cached pristine command and automatically triggers a pristine rebuild.

### Available Variants

| Variant | Setting value | Install required |
|---|---|---|
| **dtdoctor** | `"dtdoctor"` | None — bundled in the Zephyr repo at `scripts/dts/dtdoctor_sca_wrapper.py`. Requires Zephyr 3.7+. |
| **GCC `-fanalyzer`** | `"gcc"` | None — GCC 12+ is already in the Zephyr SDK. |
| **Clang static analyzer** | `"clang"` | Clang must be installed separately. |
| **Sparse** | `"sparse"` | [Sparse](https://sparse.docs.kernel.org/) must be installed separately. |
| **CodeChecker** | `"codechecker"` | [CodeChecker](https://github.com/Ericsson/codechecker) must be installed separately. |
| **Coverity** | `"coverity"` | Commercial — requires a Coverity installation and license. |
| **Parasoft C/C++test** | `"cpptest"` | Commercial — requires a cpptest installation and license. |
| **ECLAIR** | `"eclair"` | Commercial — requires an ECLAIR installation and license. |
| **IAR C-STAT** | `"iar_c_stat"` | Requires the IAR toolchain and license. |
| **Polyspace** | `"polyspace"` | Commercial — requires a MathWorks Polyspace installation and license. |
| **Custom** | `"custom"` | Whatever the variant needs. Set the name in `zephyr-ide.scaCustomVariant`. |
| **None (disabled)** | `"none"` | — |

The default is `"none"` (disabled). `dtdoctor` and `gcc` work out of the box since both ship with the Zephyr SDK; `clang`, `sparse`, and `codechecker` are open-source tools you install yourself; the remaining named variants are commercial tools requiring their own license and installation.

### dtdoctor

dtdoctor is Zephyr's built-in Devicetree diagnostic tool. It wraps the C compiler as `CMAKE_C_COMPILER_LAUNCHER` and, when a build fails with `__device_dts_ord_*` or `DT_N_NODELABEL_*` undeclared symbol errors, runs `dtdoctor_analyzer.py` and appends human-readable devicetree diagnostics to the build output.

### GCC `-fanalyzer`

Enables GCC's built-in inter-procedural static analyzer. Output is standard GCC diagnostic format and appears inline in build output.

### Custom Variant

Set `zephyr-ide.scaVariant` to `"custom"` and `zephyr-ide.scaCustomVariant` to the variant name (e.g. `"sparse"`, `"codechecker"`).

## clangd Configuration

When `zephyr-ide.useClangd` is enabled, the workspace `.vscode/settings.json` is automatically configured with the appropriate settings.

```json
{
  "C_Cpp.intelliSenseEngine": "disabled",
  "clangd.arguments": [
    "--compile-commands-dir=${workspaceFolder}/.vscode",
    "--background-index",
    "--completion-style=detailed",
    "--header-insertion=never",
    "--query-driver=/path/to/toolchains/**/*"
  ]
}
```

The `--query-driver` glob is derived from your configured toolchain directory (`zephyr-ide.toolchainDirectory`).

## Next Steps

- [See all available commands](commands.md)
- [Learn about launch configuration helpers](launch-configuration.md)
