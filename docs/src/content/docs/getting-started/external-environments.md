---
title: External Environments
description: Use IDE for Zephyr with Docker, DevContainers, CI/CD pipelines, nRF Connect SDK, or any pre-installed Zephyr setup. Automatic ZEPHYR_BASE detection lets the extension work with any externally managed embedded development environment.
---

IDE for Zephyr automatically detects and works with externally managed Zephyr environments.

If you already have Zephyr installed outside of IDE for Zephyr (e.g., through Docker, a DevContainer, manual installation, or another workspace manager), the extension will automatically detect and use your existing installation through environment variables.

## How It Works

When IDE for Zephyr starts and no workspace is actively configured:

1. **Automatic Detection**: The extension checks for the `ZEPHYR_BASE` environment variable
2. **Environment Warning**: If neither `ZEPHYR_BASE` nor `ZEPHYR_SDK_INSTALL_DIR` is set, a warning appears with three options:
   - **Continue**: Proceed using system environment variables (commands may still work if tools are in PATH)
   - **Don't Show Again**: Suppress this warning for the current workspace
   - **Set Up Workspace**: Open the Overview panel to configure a workspace

When `ZEPHYR_BASE` is set, the extension:

- Assumes west and required packages are already installed in the environment
- Uses the detected Zephyr installation for all build operations
- Allows all commands (build, flash, debug) to run without workspace-specific configuration
- Shows a warning if environment variables are missing (unless suppressed with the setting above)

## Setting Up Environment Variables

To use an externally managed environment:

1. Set the environment variable in your shell profile (`.bashrc`, `.zshrc`, etc.):
   ```bash
   export ZEPHYR_BASE=/path/to/zephyrproject/zephyr
   export ZEPHYR_SDK_INSTALL_DIR=/path/to/zephyr-sdk  # optional
   ```

2. Start VS Code from a terminal that has these variables set:
   ```bash
   code /path/to/your/project
   ```

3. Verify: All IDE for Zephyr commands will use your environment-based setup

## Suppressing the Environment Warning

If you prefer to work without setting `ZEPHYR_BASE` (e.g., using west commands directly), you can suppress the warning:

**Option 1**: Click "Don't Show Again" when the warning appears

**Option 2**: Manually add to `.vscode/settings.json`:
```json
{
  "zephyr-ide.suppressWorkspaceWarning": true
}
```

This setting prevents the warning from appearing, allowing you to work with system tools without additional prompts.

## Devcontainers and CI

When the container or CI image already holds a complete west workspace (a `.west` folder, Zephyr, a Python virtual environment with west, and the Zephyr SDK), IDE for Zephyr can register it without any clicks. Add the setting to `.devcontainer/devcontainer.json`:

```json
{
  "customizations": {
    "vscode": {
      "extensions": ["mylonics.zephyr-ide"],
      "settings": {
        "zephyr-ide.autoSetup": "existing",
        "zephyr-ide.toolchainDirectory": "/opt/toolchains"
      }
    }
  }
}
```

On startup, when the open folder is not yet a Zephyr IDE workspace, the extension:

1. Looks for `.west/config` in the open folder and then in its parent folders, as `west` does. Set `zephyr-ide.autoSetupPath` to use a specific directory instead.
2. Registers that directory as the workspace and reads the Zephyr location from `[zephyr] base` in `.west/config`.
3. Uses the Python virtual environment at `<workspace>/.venv`, or at `zephyr-ide.venvFolder` when set.
4. Picks up the Zephyr SDK from `zephyr-ide.toolchainDirectory` or `ZEPHYR_SDK_INSTALL_DIR`.

Nothing is downloaded, installed or updated. If a part is missing, the workspace is still registered and a single notification lists what was not found. The details are written to the **Zephyr IDE** output channel.

The open folder does not have to be the west workspace. A common layout opens only the manifest (application) repository:

```
/workspaces/            <- west workspace (.west/config), found automatically
├── .west/
├── app/                <- folder opened in VS Code; holds west.yml and .vscode/
├── zephyr/
└── modules/
```

Projects and `.vscode/zephyr-ide.json` stay in the open folder. The `.venv` is looked up in the west workspace (`/workspaces/.venv` here) unless `zephyr-ide.venvFolder` says otherwise.

Use `"zephyr-ide.autoSetup": "mark-as-setup"` to register the workspace (from `zephyr-ide.autoSetupPath`, the west workspace found above the open folder, or the open folder itself) without checking anything.

### Running setup commands with arguments

Scripts, tasks and other extensions can run the setup commands without prompts by passing an options object:

```js
// Use the west workspace found in the open folder or a parent folder, as it is
vscode.commands.executeCommand("zephyr-ide.workspace-setup-from-current-directory", { option: "detect" });

// Register a directory without checking it
vscode.commands.executeCommand("zephyr-ide.workspace-setup-from-current-directory", { option: "mark-as-setup", path: ".." });

// Set up an existing .west folder (creates the venv and runs west update as usual)
vscode.commands.executeCommand("zephyr-ide.workspace-setup-from-external-directory", { option: "use-west-folder", path: "/workspaces" });
```

| Field | Values |
|---|---|
| `option` | `detect`, `use-west-folder`, `use-parent-west-folder`, `use-west-yml`, `mark-as-setup` |
| `path` | Workspace directory, absolute or relative to the open folder |
| `westYml` | With `use-west-yml`: the `west.yml` file, or the folder holding it |

When an `option` is given, the sample-project offer at the end of setup is skipped. **Zephyr IDE: Configure Existing Environment** also accepts `{ "path": "..." }`. When no workspace is registered yet, it finds and registers the west workspace first.

### Detected workspaces during manual setup

When you start **Open Current Directory** (or the external-directory setup) and a complete workspace is already present, IDE for Zephyr shows what it found: the west workspace, manifest, Zephyr version, Python environment and SDK. It then asks whether to use that workspace as it is, or to continue with the normal setup.

## Use Cases

Externally managed environments are suitable for:

- **Docker/DevContainer workflows**: Environment variables are pre-configured in your container
- **CI/CD pipelines**: Build with pre-installed Zephyr in automated environments
- **Shared development environments**: Teams using a common Zephyr installation
- **Manual installations**: You have installed Zephyr following the official Zephyr Getting Started guide
- **Multiple projects**: Share one Zephyr installation across multiple project workspaces

## Next Steps

- [Set up your first project](../user-guide/project-setup.md)
- [Learn about configuration settings](../reference/configuration.md)
