---
title: Building & Debugging Zephyr Projects
description: Build, flash, and debug Zephyr RTOS firmware with Cortex-Debug, ST-Link, J-Link, Black Magic Probe, and OpenOCD integration in VS Code. One-click build and debug workflow.
---

Build, flash, and debug commands are available from the Active Project Panel, the status bar, and the command palette.

## Building

![Taskbar Buttons](https://raw.githubusercontent.com/mylonics/zephyr-ide/develop/docs/media/taskbar_buttons.gif)

### Sysbuild Targets

If your build uses sysbuild, Flash, Debug, and Debug Attach may need to target a specific image/domain rather than the workspace default.

Use **`Zephyr IDE: Set Active Sysbuild Image`** to choose which sub-image the active build should use. IDE for Zephyr forwards that selection to `west flash --domain <image>` and uses it when resolving `runners.yaml` for debug.

### Saving Build Output

In **Zephyr IDE Settings**, select **Configure Build Logging** to open the Project Build panel. Select a build and expand **Build Output Logging** to enable log saving and edit the log directory. Changes are saved automatically to that build's configuration.

Add these optional fields to a build configuration under `projects.<project>.buildConfigs.<build>` in `.vscode/zephyr-ide.json`:

```json
"saveBuildLog": true,
"buildLogDir": "logs"
```

Each **Build** or **Build Pristine** invocation then streams stdout and stderr, including CMake configuration and compiler warnings, to both the task terminal and a new log file. Failed and cancelled builds retain their output too. The terminal and Zephyr IDE output channel show the log path.

Logging is disabled by default. `buildLogDir` defaults to `logs`, relative to the workspace root; absolute paths are also supported. Filenames include the project, build configuration, timestamp, and a unique suffix, for example `app-debug-2026-11-02T23-38-48-264Z-<unique-id>.log`. Use a directory outside the build directory so pristine builds do not delete logs. Logs are not automatically rotated; remove old files as needed and add your log directory to `.gitignore` if appropriate.

Unlike `CMakeCache.txt`, CMake diagnostic logs, or `.ninja_log`, these files preserve the full build console output rather than just configuration values, configure diagnostics, or build timing data.

### Missing Modules

A workspace doesn't need every module Zephyr can use. Many west.yml files only list a few under `name-allowlist`. If a build needs another one, it fails with an error that rarely names the module, such as a devicetree file that can't be found or a list of Kconfig warnings.

After a failed build, IDE for Zephyr checks whether modules from the west manifest are missing. For this it repeats the CMake configuration in a temporary folder. If it finds missing modules, it names them and offers to download them and build again. Modules that a `name-allowlist` in your west.yml leaves out are added to that list first.

The setting `zephyr-ide.missingModules` controls this: `ask` (the default), `download` to download without asking, or `off`.

It recognizes:

- the HAL of the selected SoC
- modules whose options are enabled, such as `CONFIG_LVGL` or `CONFIG_FAT_FILESYSTEM_ELM`
- modules that drivers for chips in your devicetree need, such as `hal_st` for ST sensors
- `mcuboot`, when sysbuild adds the bootloader

## Setting Up Debug Configuration

The IDE for Zephyr ships with two built-in debugger types:

- `zephyr-ide-cortex` reads `runners.yaml` from the active build and translates it into a `cortex-debug` / `bmp-debug` session automatically.
- `zephyr-ide-west` starts `west debugserver` and attaches cortex-debug as an external GDB client.

With these providers in place, the **Debug**, **Build and Debug**, and **Debug Attach** buttons work out of the box on a freshly-created build — no `launch.json` entries are required.

To see what a debug button starts, right-click **Debug** in the **Active Project** view and choose **Show Debug Configuration**, or use the button of the same name in the Runner Profiles panel. A read-only document shows the full cortex-debug configuration, which setting it comes from, and the `west debugserver` command if one is needed. Nothing is started. You can copy the configuration to `launch.json` as a starting point.

If you do create a `launch.json`, the simplest possible configuration is:

```json
{
  "name": "Zephyr IDE Cortex: Debug",
  "type": "zephyr-ide-cortex",
  "request": "launch"
}
```

The provider picks the runner from `runners.yaml` (preferring `debug-runner`), looks up the ELF and GDB paths recorded there, sets `"rtos": "Zephyr"`, and passes the result to cortex-debug. To pin a specific cortex-debug server explicitly, add a `"servertype"` field (`"jlink"`, `"openocd"`, `"pyocd"`, `"stlink"`, `"bmp"`, `"qemu"`); Zephyr IDE maps it back to the matching runner. A `"runner"` field is still accepted (mainly for bridged targets).

The `zephyr-ide-cortex` debugger ships snippets for the most common servers: **J-Link**, **pyOCD**, **ST-Link**, **Black Magic Probe** (launch and attach), a sysbuild-image variant, and an explicit-probe OpenOCD override — each using `servertype`. A **"Debug (ask build at launch)"** snippet uses the `ask` field to prompt for a build configuration each time F5 is pressed — set `ask: "askBoth"` to prompt for project as well. One **"Cortex Debug (Legacy): Manual debug configuration"** snippet is also provided for advanced cases where you need full control over GDB server arguments; its label begins with `Cortex Debug (Legacy)` so it is easy to distinguish. Bridge-based snippets (nrfjprog, LinkServer, STM32CubeProgrammer, OpenOCD-over-west, external GDB server) live under the **Zephyr IDE West** debugger.

### Runners via West Debugserver Bridge

Some Zephyr runners have no native cortex-debug servertype. For these runners Zephyr IDE automatically spawns, with either debugger type, `west debugserver --runner <runner>` in the background, reads the GDB port it announces on stdout, and connects cortex-debug as `servertype: "external"` pointing at that port. If the port announcement is not detected within 10 seconds, Zephyr IDE falls back to the runner's known default port and emits a warning.

Bridged runners:

| Runner | Default port | Notes |
|---|---|---|
| `nrfjprog` | 2331 | Uses JLinkGDBServerCL under the hood |
| `linkserver` | 3333 | NXP LinkServer GDB |
| `esp32` | 3333 | ESP32 OpenOCD |
| `stm32cubeprogrammer` | 61234 | STM32_Programmer_CLI gdbserver |

To connect to an **already-running** GDB server instead of having Zephyr IDE spawn one, add `"gdbTarget": "host:port"` to your `zephyr-ide-west` launch configuration. This suppresses the bridge auto-spawn and passes the address directly to cortex-debug. See the **"Zephyr IDE West: Attach to external GDB server"** snippet in the *Add Configuration* picker for an example.

`zephyr-ide-west` also exposes curated west debugserver flags. Each field name mirrors its `west debugserver` flag (e.g. `port` → `--port`, `gdbPort` → `--gdb-port`, plus `device`, `speed`, `config`), and its description is tagged with the runner(s) it applies to (`[Common]`, `[openocd]`, `[probe-rs, jlink]`, `[jlink]`).

Use `westArgs` to pass through any additional runner-specific flags that are not modeled explicitly.

![Setting Up Launch Configuration](https://raw.githubusercontent.com/mylonics/zephyr-ide/develop/docs/media/setting_up_debug.gif)

## Runner Profiles (Flash + Debug)

Each build can optionally reference one **active Runner Profile** that bundles bind slots: **Flash** (drives both `Flash` and `Build and Flash`), **Debug** (drives both `Debug` and `Build and Debug`, unless a dedicated `Build & Debug` slot is enabled via `zephyr-ide.separateBuildDebugProfile`), and **Debug Attach**. Each slot is one of:

| Kind | Slots | Meaning |
|---|---|---|
| `auto` | all | Use `runners.yaml` defaults — `flash-runner` for Flash, `debug-runner` for Debug and Attach. This does the same as having no profile. |
| `west-flash` | Flash | A Zephyr runner directly (`openocd`, `jlink`, `pyocd`, `blackmagicprobe`, …) with optional `extraArgs`, invoked as `west flash -r <runner>`. |
| `cortex-debug` | Debug, Attach | A Zephyr runner auto-configured for cortex-debug (elf/gdb/target read from `runners.yaml`), with optional RTT (OpenOCD, J-Link, and Black Magic Probe with BMP-Debug) and probe selection. |
| `west-debug` | Debug, Attach | A Zephyr runner run via `west debugserver`, bridged to cortex-debug as an external GDB server, with optional `extraArgs`. |
| `launch` | Debug, Attach | A `launch.json` configuration by name. Not available for Flash because flash actions never start a debug session. |

When **no** profile is active on a build, all slots fall back to `auto`. This is the default for newly-created builds — `Flash` / `Debug` / `Build and Debug` / `Debug Attach` just work using whatever Zephyr recorded in `runners.yaml`.

Profiles can be defined once (e.g. a Black Magic Probe wired to `/dev/ttyACM0`, or an OpenOCD ST-Link configuration) and shared across builds. The dedicated **`Zephyr IDE: Open Runner Profile Panel`** command gives you a full CRUD UI for both workspace-scope (`.vscode/zephyr-ide.json#runnerProfiles`) and user-scope (`zephyr-ide.runnerProfiles` setting) profiles.

![Runner Profiles Panel](https://raw.githubusercontent.com/mylonics/zephyr-ide/develop/docs/media/runner_profiles.png)

The **Profile…** button in the Project Build panel opens a QuickPick to select the active profile for the build. Per-build extra-argument overrides can be added with the pencil icon next to any `runner`-kind slot in the Project Build panel.

### Local Overrides (Per-developer)

When a project is shared with a team, the committed `activeProfile` in `.vscode/zephyr-ide.json` acts as the workspace default. Individual developers often need a different probe or runner without touching the committed file — for example, one developer uses J-Link while another uses OpenOCD.

Zephyr IDE supports this with a two-level **local override** system stored entirely in VS Code workspace state (never written to any file on disk):

**1. Select a profile locally** — Click **Profile…** in the Project Build panel (or run `Zephyr IDE: Select Active Runner Profile`) to choose a named profile as a local override. The committed `.vscode/zephyr-ide.json` is never modified. The status bar shows a `*` suffix (e.g. `$(chip) openocd *`) and tree views show `(local)` next to the profile name.

**2. Override individual slots** — Click **Local Bind…** next to a slot in the Project Build panel (or run `Zephyr IDE: Set Local Slot Runner Bind`) to pick a runner for that slot directly, without switching profiles. An amber `(local)` badge and a clear button (✕) appear on the slot row. Slot-level local binds take priority over the active profile's slot bind.

**3. Share your configuration** — When you're happy with your local profile selection, open the same **Profile…** picker (or the **Change active profile** button on the Runner Profiles page banner) and choose:
- **Save active profile to workspace…** — commits the effective profile name into `.vscode/zephyr-ide.json` (`BuildConfig.activeProfile`) and clears the local override, so the JSON becomes the source of truth again.
- **Reset to workspace default…** — discards the local override and reverts to whichever profile is committed in `.vscode/zephyr-ide.json`.

Both actions are also available as standalone commands: `Zephyr IDE: Save Active Runner Profile to Workspace` and `Zephyr IDE: Reset Active Runner Profile to Workspace Default`. To edit the committed workspace default directly (bypassing the local override entirely), use `Zephyr IDE: Select Active Runner Profile (Workspace)`.

The local overrides are preserved across VS Code restarts but never written to any file on disk — they live in VS Code's per-workspace `workspaceState`.

See [Runner Profiles in the Configuration reference](../reference/configuration.md#runner-profiles) for the full data model, scope and merge behaviour, per-build overrides, and legacy migration notes.

## Runner Args Variable Substitution

The `extraArgs` of any `runner`-kind bind slot (and per-build overrides) and [Cortex-Debug options](#cortex-debug-options) support VS Code–style `${...}` expressions resolved at flash/debug time. Unknown expressions are left intact for VS Code's own resolver.

| Expression | Resolves to |
|---|---|
| `${workspaceFolder}` | Workspace root path |
| `${buildFolder}` | Build output directory |
| `${board}` | Board name (e.g. `nucleo_f401re`) |
| `${boardRevision}` | Board revision, or `""` when not set |
| `${project}` | Project name |
| `${build}` | Build configuration name |
| `${buildvar:key}` | Per-build custom variable (`BuildConfig.customVars`) |
| `${projectvar:key}` | Per-project custom variable (`ProjectConfig.customVars`) |
| `${cmake:VAR}` | Value from `CMakeCache.txt` (case-insensitive; e.g. `${cmake:CMAKE_GDB}`) |
| `${kconfig:VAR}` | Kconfig value from `zephyr/.config` (with or without `CONFIG_` prefix; strings unquoted; unset symbols → `"n"`) |
| `${env:VAR}` | Environment variable, or `""` when unset |
| `${config:some.key}` | VS Code workspace/user configuration value |
| anything else | Left unchanged (VS Code resolves later) |

Custom build and project variables are managed with **`Zephyr IDE: Manage Build Variables`** and **`Zephyr IDE: Manage Project Variables`**, and can also be used in `tasks.json`/`launch.json` via the `zephyr-ide.get-active-build-variable` and `zephyr-ide.get-active-project-variable` input commands. See [Custom Variables](../reference/launch-configuration.md#custom-variables).

**Example** — Black Magic Probe serial port from a per-build variable:
```
--gdb-serial=${buildvar:bmp_port}
```

**Example** — J-Link device name from `CMakeCache.txt`:
```
--device=${cmake:JLINK_DEVICE} --speed=${cmake:JLINK_SPEED}
```

**Example** — board USB serial from Kconfig:
```
--gdb-serial=${kconfig:BOARD_BMP_GDB_PORT}
```

## Cortex-Debug Options

A profile's Debug, Debug Attach and Build & Debug slots can carry `cortexDebugOptions`: [Cortex-Debug settings](https://github.com/Marus/cortex-debug/blob/master/debug_attributes.md) that are added to the configuration Zephyr IDE generates. Use them for SWO output, your own RTT channels, an SVD file and so on, without writing a `launch.json`. All kinds but `launch` accept them.

In the Runner Profiles panel, choose **Options** in a slot to add **SWO output**, an **SVD file** or **Run to main**, or **Other** to type any setting as JSON. You can also paste fields from a `launch.json`. The panel points out mistakes and only saves valid options.

In `zephyr-ide.json`, a profile with options looks like this:

```json
{
  "runnerProfiles": [
    {
      "name": "J-Link with SWO",
      "debug": {
        "kind": "cortex-debug",
        "runner": "jlink",
        "cortexDebugOptions": {
          "runToEntryPoint": "main",
          "swoConfig": {
            "enabled": true,
            "source": "probe",
            "cpuFrequency": "${kconfig:LOG_BACKEND_SWO_REF_FREQ_HZ}",
            "swoFrequency": "${kconfig:LOG_BACKEND_SWO_FREQ_HZ}",
            "decoders": [{ "type": "console", "port": 0, "label": "SWO" }]
          }
        }
      }
    }
  ]
}
```

- An option replaces a generated setting of the same name as a whole. For example, `rttConfig` replaces what `enableRtt` sets up, and `serverArgs` replaces the arguments from the board. Run **`Zephyr IDE: Show Debug Configuration`** to see the result.
- A setting in `launch.json` wins over the profile. If the `launch.json` entry names another `runner`, the profile's options are not used.
- `type`, `request`, `name`, `runner`, `servertype` and `rtos` are set by Zephyr IDE and ignored here.
- Strings can use the [variables](#runner-args-variable-substitution) above. A string that is just one numeric `${kconfig:…}` value becomes a number.
- For the SWO example above, build with `CONFIG_LOG_BACKEND_SWO=y` and set `CONFIG_LOG_BACKEND_SWO_FREQ_HZ` to a speed that your probe supports, for example `2000000`. The debugger then uses the same frequencies as the firmware. You can also enter numbers: `cpuFrequency` is the clock of the CPU core.
- For the `external` runner, set `gdbTarget` to the address of the GDB server that you started.

## Debug Prerequisites: Cortex-Debug

The `zephyr-ide-cortex` and `zephyr-ide-west` debugger types delegate the actual debug session to [`marus25.cortex-debug`](https://marketplace.visualstudio.com/items?itemName=marus25.cortex-debug). The first time you try to Debug:

- If **cortex-debug is not installed**, the session is aborted and a notification appears with **Open VS Code Marketplace** and **Open Open VSX** buttons that link directly to its install page on each registry.
- If the resolved runner is **Black Magic Probe** (`bmp`), the IDE also shows a one-time recommendation to install [`mylonics.bmp-debug`](https://marketplace.visualstudio.com/items?itemName=mylonics.bmp-debug) for Zephyr RTOS thread awareness. The recommendation only fires once and is silently skipped if `bmp-debug` is already installed.

## Launch Configuration Helper Commands

The IDE provides commands that help a user develop launch configurations. These include the following:

- `zephyr-ide.get-active-project-name`
- `zephyr-ide.get-active-project-path`
- `zephyr-ide.get-active-build-path`
- `zephyr-ide.get-active-build-board-path`
- `zephyr-ide.select-active-build-path`
- `zephyr-ide.get-gdb-path`
- `zephyr-ide.get-arm-gdb-path`
- `zephyr-ide.get-toolchain-path`
- `zephyr-ide.get-zephyr-dir`
- `zephyr-ide.get-zephyr-elf`
- `zephyr-ide.get-zephyr-elf-dir`
- `zephyr-ide.get-zephyr-ide-json-variable`
- `zephyr-ide.get-active-project-variable`
- `zephyr-ide.get-active-build-variable`
- `zephyr-ide.get-active-board-name`

The `ask` field on `zephyr-ide-cortex` / `zephyr-ide-west` configurations controls build selection at launch. Set `ask: "askBuild"` to prompt for a build configuration each time the session starts, or `ask: "askBoth"` to prompt for project and build. The default (`ask: "auto"`) silently uses the active project and build shown in the taskbar and Active Project panel. Alternatively, the `zephyr-ide.select-active-build-path` input command can be used in a `cortex-debug` configuration's `executable` field to get the same build-picker behaviour.

![IDE for Zephyr Debug Commands](https://raw.githubusercontent.com/mylonics/zephyr-ide/develop/docs/media/setting_up_debug2.gif)

## Next Steps

- [Test your project with Twister](testing.md)
- [Learn about other features](other-features.md)
- [See all available commands](../reference/commands.md)
