# Zephyr IDE VS Code Extension

**ALWAYS follow these instructions first and only fallback to search or bash commands when encountering unexpected information that does not match the info here.**

Zephyr IDE is a VS Code extension that provides comprehensive tools for Zephyr RTOS development. It includes workspace setup, SDK installation, project creation, building, debugging, and testing capabilities.

## Working Effectively

### Bootstrap and Dependencies

**CRITICAL: All build and test commands take significant time. NEVER CANCEL operations.**

```bash
# Install Node.js dependencies (40 seconds)
npm install

# Install Python west tool for Zephyr development
pip3 install west

# Verify required tools are available
which python3 && python3 --version
which cmake && cmake --version
which west && west --version
which ninja && ninja --version
```

### Build Commands

**Set timeouts to 10+ minutes for all build commands. NEVER CANCEL.**

```bash
# Compile TypeScript (1 second)
npm run test-compile

# Compile for development (1 second)
npm run compile

# Bundle extension with esbuild (1 second)
npm run esbuild

# Production build with minification (1 second)
npm run vscode:prepublish

# Run ESLint (2 seconds)
npm run lint

# Full pretest pipeline: compile + esbuild + lint (6 seconds)
npm run pretest
```

### Testing Commands

**CRITICAL: Integration tests take 10-15 minutes each. Set timeouts to 20+ minutes. NEVER CANCEL.**

```bash
# Run all tests (requires VS Code download, network-dependent)
# TIMEOUT: 20+ minutes
npm test

# Run specific integration test suites (requires Zephyr SDK)
# TIMEOUT: 15+ minutes each - NEVER CANCEL
xvfb-run -a node scripts/run-integration-tests.js standard
xvfb-run -a node scripts/run-integration-tests.js west-git
xvfb-run -a node scripts/run-integration-tests.js zephyr-ide-git
xvfb-run -a node scripts/run-integration-tests.js local-west
xvfb-run -a node scripts/run-integration-tests.js external-zephyr

# Skip actual Zephyr builds in tests (faster testing)
SKIP_BUILD_TESTS=true npm test
```

### VS Code Extension Development

```bash
# Open extension for development
# 1. Open VS Code in the repository directory
# 2. Press F5 or Run → Start Debugging
# 3. Select "Run Extension" configuration
# This launches a new VS Code window with the extension loaded for testing
```

## Validation Scenarios

**ALWAYS test these scenarios after making changes to ensure functionality:**

### Manual Extension Validation

1. **Extension Loading**: Press F5 to launch extension host, verify Zephyr IDE appears in activity bar
2. **Workspace Setup**: Test workspace initialization commands work
3. **Project Creation**: Verify project creation from templates functions
4. **Build Configuration**: Test build configuration setup
5. **Command Palette**: Verify all "Zephyr IDE:" commands are available

### Integration Test Coverage

The integration tests validate complete workflows:

- **Standard** (`workspace-standard.test.ts`): Dependencies → west setup → SDK install → project creation → build (15 min)
- **West Git** (`workspace-west-git.test.ts`): West manifest git clone → SDK → project → custom board build (15 min)
- **Zephyr IDE Git** (`workspace-zephyr-ide-git.test.ts`): Zephyr IDE sample project git workflow (15 min)
- **Local West** (`workspace-local-west.test.ts`): Git clone with detected west.yml → local west workspace → build (15 min)
- **External Zephyr** (`workspace-external-zephyr.test.ts`): Git clone without west → external Zephyr installation → build (15 min)
- **Combined** (`combined-installation.test.ts`): Host tool install + standard workspace in single process (25 min)

## Repository Structure

### Core Source Files

```
src/
├── extension.ts         - Main extension entry point, registers commands and webview panels
├── defines.ts          - Zephyr toolchain targets, HALs, and UI dropdown definitions
├── tree_views/         - The views of the Zephyr IDE sidebar. `zephyr-ide.sidebarLayout` selects which ones are shown
│   ├── sidebar.ts             - Creates the views and registers the commands of their rows and buttons
│   ├── SidebarView.ts         - Base of the views: rows, refresh, and which rows are closed
│   ├── ExtensionSetupView.ts  - Setup pages with their state
│   ├── WestWorkspaceView.ts   - Registered west workspaces
│   ├── ProjectTreeView.ts     - Projects with their builds, runner profiles and tests
│   ├── ProjectConfigView.ts   - Project Details: files, arguments and runners of the active project
│   ├── BuildFilesView.ts      - Build Files: every file of the active build, instead of Project Details in the `build-files` layout
│   ├── SetupView.ts           - Setup pages and west workspaces in one view, in the `build-files` layout
│   └── ActiveProjectView.ts   - Build, flash, debug and test actions of the active project
├── panels/             - Webview panels, one folder each
│   ├── setup_panel/            - Overview
│   ├── host_tool_install_view/ - Host tool installation
│   ├── sdk_panel/              - Zephyr SDK installation
│   ├── workspace_panel/        - Workspace setup
│   ├── project_build_view/     - Project Details panel
│   ├── runner_profile_view/    - Runner profiles
│   ├── dashboard_view/         - Build dashboard
│   ├── settings_view/          - Extension settings
│   ├── zephyr_ide_manager/     - Editor for zephyr-ide.json
│   └── webview_shared/         - Styles and components shared by the panels
├── project_utilities/  - Project-level operations and configuration
│   ├── build_selector.ts      - Board and target selection logic
│   ├── config_selector.ts     - Kconfig and devicetree configuration
│   ├── project.ts             - Core project management and build operations
│   ├── runner_selector.ts     - Flash/debug runner configuration
│   └── twister_selector.ts    - Test runner configuration
├── setup_utilities/    - Workspace setup and dependency management
│   ├── dts_interface.ts       - Devicetree parsing and intellisense
│   ├── host_tools.ts          - Host tool detection and validation
│   ├── host-tools-manifest.json - Host tool version/package definitions
│   ├── modules.ts             - Zephyr module management
│   ├── state-management.ts   - Extension state persistence
│   ├── tools-validation.ts   - Tool version checking and compatibility
│   ├── types.ts               - TypeScript type definitions
│   ├── west-config-parser.ts  - West configuration file parsing
│   ├── west-operations.ts     - West workspace operations
│   ├── west_sdk.ts            - Zephyr SDK installation and management
│   ├── west_selector.ts       - West manifest selection and configuration
│   ├── workspace-config.ts    - Workspace configuration management
│   └── workspace-setup.ts     - Initial workspace setup orchestration
├── zephyr_utilities/   - Core Zephyr build system integration
│   ├── build.ts               - CMake/Ninja build execution
│   ├── flash.ts               - Device flashing and debugging
│   └── twister.ts             - Test execution and reporting
├── test/               - Unit and integration test suites
│   ├── combined-installation.test.ts      - Combined host tools + workspace test (25 min)
│   ├── workspace-standard.test.ts         - Standard workspace setup → build (15 min)
│   ├── workspace-west-git.test.ts         - West manifest git workspace (15 min)
│   ├── workspace-zephyr-ide-git.test.ts   - Zephyr IDE git workspace (15 min)
│   ├── workspace-local-west.test.ts       - Local west.yml detection workspace (15 min)
│   ├── workspace-external-zephyr.test.ts  - External Zephyr installation workspace (15 min)
│   ├── env-detection.test.ts              - Environment variable detection tests
│   ├── git-url-validation.test.ts         - Git URL parsing/validation tests
│   ├── launch-config.test.ts              - Launch configuration tests
│   ├── platform-detection.test.ts         - Platform detection tests
│   ├── python-command.test.ts             - Python command resolution tests
│   ├── toolchain-config.test.ts           - Toolchain directory configuration tests
│   ├── venv-config.test.ts                - Venv path configuration tests
│   ├── test-runner.ts                     - Test execution framework and shared utilities
│   └── ui-mock-interface.ts               - Mock UI for headless testing
└── utilities/          - Shared helper functions
    ├── getNonce.ts            - Security nonce generation for webviews
    ├── multistepQuickPick.ts  - Multi-step UI selection workflows
    └── utils.ts               - General utility functions
```

### Build and Distribution

```
dist/                   - Production bundled extension (esbuild output)
out/                    - Development compiled TypeScript (tsc output)
scripts/                - Build automation and test runners
  ├── run-integration-tests.js  - Integration test runner with --grep support
  ├── run-tests.js              - Simple test runner wrapper
  └── detect-unused-code.js     - Unused code detection script
resources/              - Build resources, west templates, SDK helpers
```

### Configuration Files

```
package.json           - Extension manifest, commands, activation events, npm scripts
tsconfig.json         - TypeScript compilation settings, path mappings
.eslintrc.json        - Code style rules, import organization
.vscode-test.mjs      - VS Code test runner configuration, download settings
.vscode/launch.json   - F5 debug launch configurations for extension development
.vscodeignore         - Files excluded from extension package
```

### Dependencies

- **TypeScript**: `tsc` is TypeScript 7, installed as `@typescript/native`. The `typescript` package is an alias for TypeScript 6, because typescript-eslint and `localization.test.ts` need its compiler API. TypeScript 7 has a different one.
- **mocha**: stays on 11, because `mocha-junit-reporter` doesn't work with mocha 12. This also keeps `@vscode/test-cli` on 0.0.15.
- **Overrides**: `glob`, `minimatch`, `diff` and `serialize-javascript` are overridden for the test tools, which still ask for versions with security alerts. Remove an override once the tools ask for a fixed version.

### Key Architecture Patterns

- **Command Registration**: All VS Code commands defined in `package.json` and registered in `extension.ts`
- **Webview Communication**: Panels use message passing between TypeScript and HTML/JS
- **State Management**: Extension state persisted via VS Code APIs in `state-management.ts`
- **Async Operations**: Long-running builds use VS Code Progress API with cancellation support
- **Error Handling**: Consistent error reporting through VS Code notification APIs

## Common Development Tasks

### Code Changes Workflow

```bash
# 1. Make code changes to src/
# 2. Compile and lint
npm run test-compile
npm run lint

# 3. Test extension
# Press F5 in VS Code to launch extension host

# 4. Run integration tests if needed (NEVER CANCEL - 15+ min each)
SKIP_BUILD_TESTS=true npm test  # Quick test
xvfb-run -a node scripts/run-integration-tests.js standard  # Full test
```

### Before Committing

**ALWAYS run these commands before committing changes:**

```bash
# Required for CI to pass
npm run lint
npm run test-compile
npm run esbuild

# Recommended full validation
npm run pretest
```

### Extension Packaging

```bash
# Build for production
npm run vscode:prepublish

# Package extension (requires vsce tool)
vsce package
```

## Troubleshooting

### Build Issues

- **TypeScript errors**: Run `npm run compile` to see detailed errors
- **Bundling issues**: Check `npm run esbuild` output
- **Lint failures**: Run `npm run lint` and fix ESLint warnings

### Test Issues

- **VS Code download failures**: Network connectivity issue, retry tests
- **Integration test timeouts**: NEVER CANCEL - tests take 15+ minutes
- **Zephyr build failures**: Install Zephyr SDK and build dependencies
- **Mock UI failures**: Check UI mock interface in test files

### Development Issues

- **Extension not loading**: Check console for errors in extension host
- **Commands not working**: Verify command registration in package.json
- **Webview issues**: Check panel implementations in src/panels/

## CI/CD Integration

The CI workflows are:

### Test Workflows
- `.github/workflows/unit-tests.yml` — Lightweight unit tests (no SDK needed), runs on every PR to develop
- `.github/workflows/basic-tests.yml` — Ubuntu + Windows + macOS combined integration test, runs on every PR to develop
- `.github/workflows/workspace-setup-tests.yml` — All 5 workspace setup types on Ubuntu + Windows + macOS, runs on bump-version PRs or PRs with `full_test` label
- `.github/workflows/_shared-platform-test.yml` — Reusable workflow called by basic-tests.yml (builds VSIX, runs combined test)

### Release Workflows
- `.github/workflows/bump-version.yml` — Manual version bump, creates PR to develop
- `.github/workflows/auto-create-release-pr.yml` — Rebases develop onto main/pre-release after bump PR merges
- `.github/workflows/release.yml` — Publishes extension on push to main/pre-release
- `.github/workflows/package-artifact.yml` — Builds and uploads VSIX artifact on push to develop
- `.github/workflows/build-vsix.yml` — Manual VSIX build from the branch chosen in "Use workflow from"
- `.github/workflows/deploy-docs.yml` — Deploys documentation on push to main

**CI Requirements:**

- Ubuntu with Zephyr build tools
- 20+ minute timeouts for integration tests
- xvfb for headless VS Code testing
- NEVER CANCEL long-running operations

## Environment Variables

- `SKIP_BUILD_TESTS=true` - Skip actual Zephyr builds in tests
- `NODE_ENV=test` - Test environment configuration
- `ZEPHYR_BASE=/tmp/zephyr` - Zephyr installation base path
- `CI=true` - Automatically detected in CI environments

## Dependencies

### Required for Development

- Node.js 18+ (for npm and extension bundling)
- VS Code (for extension development and testing)
- Git (for version control)

### Required for Full Testing

- Python 3.8+ with pip
- west (`pip3 install west`)
- cmake, ninja-build
- Zephyr SDK (for integration tests)
- xvfb (for headless testing on Linux)

### System Packages (Ubuntu)

```bash
sudo apt-get install python3-pip python3-venv cmake ninja-build gperf \
  ccache dfu-util device-tree-compiler wget file make gcc gcc-multilib \
  g++-multilib libsdl2-dev libmagic1
```

**TIMING EXPECTATIONS:**

- npm install: ~40 seconds
- TypeScript compilation: ~1 second
- ESLint: ~2 seconds
- esbuild bundling: ~1 second
- Integration tests: 15+ minutes each - NEVER CANCEL
- Full CI pipeline: 60+ minutes - NEVER CANCEL
