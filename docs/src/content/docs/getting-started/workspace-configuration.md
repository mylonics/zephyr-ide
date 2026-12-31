---
title: Workspace Configuration
description: Set up a Zephyr west workspace in VS Code — clone from Git, create a standard workspace, use west.yml templates, or connect to an existing Zephyr installation with IDE for Zephyr.
---

Click the Workspace card to configure your west workspace. Choose to set up a workspace in the current VS Code folder or an external directory.

![Workspace Setup](https://raw.githubusercontent.com/mylonics/zephyr-ide/develop/docs/media/workspace_setup.png)

## Workspace Setup Methods

### 1. IDE for Zephyr Workspace from Git

Clone a repository that contains a pre-configured IDE for Zephyr workspace setup. This is useful when working with a team project that already has IDE for Zephyr configured.

### 2. West Workspace from Git

Clone a west-based Zephyr repository from Git. This allows you to start with an existing west project.

### 3. Standard Workspace

Create a fresh workspace in the current folder with:

- Python virtual environment setup
- West installation
- Zephyr repository initialization
- Optional: Choose between minimal or full Zephyr installation (minimal is recommended for faster setup)

### 4. Open Current Directory

Use the current folder as a west workspace. When selected, you can choose how to configure it:

- **Use .west folder** - Use an existing `.west` configuration in the directory (recommended if already initialized)
- **Use west.yml file** - Use an existing `west.yml` manifest file
- **Create new west.yml…** - Create a new manifest file for a fresh workspace
- **Use external Zephyr installation…** - Link to an externally managed Zephyr installation

### 5. External Directory

Use **`Zephyr IDE: Set Up Workspace from External Directory`** when the workspace you want to register is not the folder currently open in VS Code.

This is useful when:

- You keep west workspaces outside your editor checkout folder
- You use one `.code-workspace` file to point at multiple repositories
- You want IDE for Zephyr to manage a shared workspace without reopening VS Code in that directory

### Vendor Configurations

When you choose **Create new west.yml**, the west selector also includes **Vendor Configurations**. Vendor entries are registered by ID and metadata, and each vendor template provides:

- `west.yml` (required) — copied into your workspace as the manifest
- `host-tools.json` (optional) — additional host tools prompted during setup

This vendor data is provided by the extension (`resources/vendors/vendors.json` and `resources/vendors/<vendor-id>/`) and is not stored in `.vscode/zephyr-ide.json`.

## Workspace Setup Process

When setting up a new workspace, the extension will:

1. **Set Up West Environment** - Create a Python virtual environment and install west
2. **West Init** - Initialize the workspace with a west.yml manifest file
3. **West Update** - Clone Zephyr and its dependencies into the workspace
4. **Install Python Packages** - Install Zephyr's `requirements.txt` and any additional packages or requirements files declared in `zephyr-ide.json` `pipPackages`/`pipRequirements` into the virtual environment

The folder structure after setup will typically look like:

```
workspace/
+-- .west/              # West configuration
+-- .venv/              # Python virtual environment
+-- zephyr/             # Zephyr RTOS source
+-- modules/            # Zephyr modules and dependencies
+-- your-app/           # Your application folder (with west.yml)
```

## Configured Workspace

Once configured, the workspace panel will display your workspace information and allow you to directly update the west.yml file:

- The **Projects** tab shows each project in the file. Change its revision, or use **Choose Modules…** to pick the HALs and libraries `west update` fetches. Only the affected lines of the file change, so comments are kept.
- The pencil next to a project changes its address and its folder, for example to use your own fork. You can also paste a link to a branch, tag or commit on GitHub. The project keeps its name. In a new folder, `west update` downloads the project again. The old folder stays on disk, so delete it yourself if you don't need it.
- **Add Project…** asks for a repository, a revision and a folder. Type a Git address, or a name to search for on GitHub. The search finds repositories that mention Zephyr in their name, description or topics. Modules of the Zephyr project are listed first, the most starred ones at the top. To search the repositories of one owner, start with `org:` or `user:`, for example `org:golioth` or `user:nobodyguy driver`. For any other repository, enter `owner/name` or its address. You are told if a repository on GitHub has no `zephyr/module.yml`, because Zephyr's build doesn't use it by itself then. The search goes to `api.github.com`, and uses `GITHUB_TOKEN` if it is set. A link to a branch, tag or commit on GitHub fills in the revision. A project with the same name as a module that Zephyr imports, such as your own fork of `hal_nordic`, replaces that module.
- The **Text** tab is the file itself. Mistakes are listed below it as you type, and the file can't be saved until they are fixed.
- **Save** writes the file. **Save and West Update** also fetches the changes.

**Modules** lists what the manifest asks for, compared with what is on disk:

- A check mark means that the module is at the revision in the manifest. Other modules are listed first. They are not downloaded yet, or have another commit checked out.
- For a branch, only the server knows the latest commit. **Check for Updates** asks for it, and then the module gets a check mark or shows the latest commit. The same goes for a tag that west fetched without its name, for example with `clone-depth`.
- **Update Selected** fetches only the modules you check, which is faster when you added one module or when one download failed. It also accepts modules that Zephyr imports, which `west update <module>` refuses in a terminal.
- **West Update** fetches everything in the manifest.
- The filter looks at names and folders. Type `hal/` to see all HALs.

The command `Zephyr IDE: West Update Selected Modules` offers the same choice without the panel. The button next to **West Update** in the sidebar runs it too.

Only one west update runs at a time in a workspace. If you start another one, you are told that one is already running.

![Configured Workspace Panel](https://raw.githubusercontent.com/mylonics/zephyr-ide/develop/docs/media/configured_workspace_panel.png)

## Workspace Lifecycle and Recovery

Once a workspace has been registered, these commands help you manage it over time:

- **`Zephyr IDE: Deactivate Workspace`** - Stop using the current workspace for this window, but keep it in the registry so it can be selected again later.
- **`Zephyr IDE: Remove Workspace from Registry`** - Remove a workspace from the extension's registry entirely.
- **`Zephyr IDE: Re-run West Setup`** - Re-run the west setup/update flow for the active workspace after changing manifests or recovering a partial setup.
- **`Zephyr IDE: Reset Workspace`** - Clear workspace configuration and start the setup flow again from scratch.
- **`Zephyr IDE: Reset Active Installation`** - Clear the current Zephyr installation selection when switching between managed and external environments.

If you are intentionally managing west outside the extension, **`Zephyr IDE: Skip West Setup`** marks the workspace as ready without re-running initialization.

## Next Steps

- [Install the Zephyr SDK](sdk-installation.md)
- [Learn about externally managed environments](external-environments.md)
- [Set up your first project](../user-guide/project-setup.md)
