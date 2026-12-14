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

import * as assert from "assert";
import * as vscode from "vscode";
import * as fs from "fs-extra";
import * as os from "os";
import * as path from "path";

import {
  UV_VERSION,
  UV_PYTHON_VERSION,
  getUvTargetTriple,
  getUvAsset,
  buildUvVenvArgs,
  getUvEnv,
  getUvBinaryPath,
  get7zrBinaryPath,
  getManagedToolsDir,
  getPythonBackend,
  findMissingVenvHome,
} from "../setup_utilities/managed_tools";
import manifest from "../setup_utilities/host-tools-manifest.json";
import {
  buildWingetInstallCommand,
  substitutePythonPlaceholder,
  getPlatformPackages,
  HostToolsManifest,
} from "../setup_utilities/host_tools";

suite("Managed Tools Test Suite", () => {
  test("maps every supported platform/arch to a uv target triple", () => {
    assert.strictEqual(getUvTargetTriple("win32", "x64"), "x86_64-pc-windows-msvc");
    assert.strictEqual(getUvTargetTriple("win32", "arm64"), "aarch64-pc-windows-msvc");
    assert.strictEqual(getUvTargetTriple("linux", "x64"), "x86_64-unknown-linux-gnu");
    assert.strictEqual(getUvTargetTriple("linux", "arm64"), "aarch64-unknown-linux-gnu");
    assert.strictEqual(getUvTargetTriple("darwin", "x64"), "x86_64-apple-darwin");
    assert.strictEqual(getUvTargetTriple("darwin", "arm64"), "aarch64-apple-darwin");
    assert.strictEqual(getUvTargetTriple("linux", "ia32"), undefined);
    assert.strictEqual(getUvTargetTriple("freebsd", "x64"), undefined);
  });

  test("every supported host has a pinned, checksummed uv asset", () => {
    for (const platform of ["win32", "linux", "darwin"] as NodeJS.Platform[]) {
      for (const arch of ["x64", "arm64"]) {
        const asset = getUvAsset(platform, arch);
        assert.ok(asset, `${platform}/${arch}`);
        assert.match(asset.sha256, /^[0-9a-f]{64}$/);
        assert.ok(asset.url.startsWith(`https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/`), asset.url);
        assert.ok(asset.url.endsWith(platform === "win32" ? ".zip" : ".tar.gz"), asset.url);
      }
    }
  });

  test("uv venv uses a managed Python by default and seeds pip", () => {
    const args = buildUvVenvArgs("/ws/.venv");
    assert.deepStrictEqual(args.slice(0, 2), ["venv", "/ws/.venv"]);
    assert.ok(args.includes("--seed"), "pip must be seeded for `west packages pip` and pip installs");
    assert.ok(args.includes("--managed-python"));
    assert.strictEqual(args[args.indexOf("--python") + 1], UV_PYTHON_VERSION);
  });

  test("uv venv uses an explicit interpreter without forcing managed Python", () => {
    const args = buildUvVenvArgs("/ws/.venv", "/usr/bin/python3.13");
    assert.strictEqual(args[args.indexOf("--python") + 1], "/usr/bin/python3.13");
    assert.ok(!args.includes("--managed-python"));
  });

  test("uv state stays under ~/.zephyr_ide", () => {
    const root = path.join(os.homedir(), ".zephyr_ide");
    const env = getUvEnv({});
    assert.ok(env.UV_PYTHON_INSTALL_DIR?.startsWith(root));
    assert.ok(env.UV_CACHE_DIR?.startsWith(root));
    assert.ok(getManagedToolsDir().startsWith(root));
    assert.ok(getUvBinaryPath().includes(UV_VERSION));
    assert.ok(get7zrBinaryPath().endsWith("7zr.exe"));
  });
});

suite("Host Tools Manifest Test Suite", () => {
  const m = manifest as HostToolsManifest;

  test("winget packages are exact ids, never bare names", () => {
    for (const pkg of m.platform_packages.winget) {
      assert.ok(pkg.package.includes("."), `${pkg.name} uses bare winget name '${pkg.package}'`);
    }
    const python = m.platform_packages.winget.find(p => p.version_check);
    assert.strictEqual(python?.package, "Python.Python.3.12");
  });

  test("winget install command matches by exact id and honours scope", () => {
    assert.strictEqual(
      buildWingetInstallCommand({ package: "Kitware.CMake" }),
      "winget install --id Kitware.CMake --exact --accept-package-agreements --accept-source-agreements"
    );
    assert.ok(buildWingetInstallCommand({ package: "Python.Python.3.12", install_scope: "user" }).includes(" --scope user "));
  });

  test("apt and dnf check Python headers separately from the interpreter", () => {
    for (const manager of ["apt", "dnf"]) {
      const packages = m.platform_packages[manager];
      const interpreter = packages.find(p => p.version_check);
      assert.ok(interpreter, manager);
      assert.ok(!/-dev(el)?$/.test(interpreter.package), `${manager}: interpreter entry must not be the headers package`);
      const headers = packages.find(p => /^python3-dev(el)?$/.test(p.package));
      assert.ok(headers, `${manager}: missing headers entry`);
      assert.ok(headers.check_command.includes("{python}"), `${manager}: headers check must use the selected interpreter`);
      assert.ok(headers.check_command.includes("Python.h"), `${manager}: headers check must look for Python.h`);
    }
  });

  test("{python} placeholder substitution", () => {
    assert.strictEqual(substitutePythonPlaceholder("{python} -c 1", "python3.12"), "python3.12 -c 1");
    assert.strictEqual(substitutePythonPlaceholder("{python} -c 1", "py -3.12"), "py -3.12 -c 1");
    const spaced = substitutePythonPlaceholder("{python} -c 1", "/opt/my python/bin/python3");
    assert.ok(spaced.includes("\"/opt/my python/bin/python3\""), spaced);
  });
});

suite("Python Backend Test Suite", () => {
  const m = manifest as HostToolsManifest;
  const config = () => vscode.workspace.getConfiguration();
  let original: unknown;

  suiteSetup(() => {
    original = config().inspect("zephyr-ide.pythonBackend")?.globalValue;
  });

  suiteTeardown(async () => {
    await config().update("zephyr-ide.pythonBackend", original, vscode.ConfigurationTarget.Global);
  });

  test("defaults to the uv backend", async () => {
    await config().update("zephyr-ide.pythonBackend", undefined, vscode.ConfigurationTarget.Global);
    assert.strictEqual(getPythonBackend(), "uv");
  });

  test("every system Python entry is flagged system_python_only, and nothing else", () => {
    const pythonish = /^(python|tk)/i;
    for (const [manager, packages] of Object.entries(m.platform_packages)) {
      for (const pkg of packages) {
        if (manager === "swupd") {
          // os-clr-on-clr is Clear Linux's core developer bundle, not just Python.
          assert.ok(!pkg.system_python_only, `${manager}: ${pkg.name}`);
          continue;
        }
        const isPython = pkg.version_check !== undefined || pythonish.test(pkg.name) || /tkinter/i.test(pkg.name);
        assert.strictEqual(!!pkg.system_python_only, isPython, `${manager}: ${pkg.name}`);
      }
    }
  });

  test("system Python host tools are only required with the system backend", async () => {
    await config().update("zephyr-ide.pythonBackend", "uv", vscode.ConfigurationTarget.Global);
    const uvPackages = await getPlatformPackages();
    assert.ok(uvPackages.length > 0);
    assert.ok(uvPackages.every(p => !p.system_python_only), "uv backend must not require system Python entries");

    await config().update("zephyr-ide.pythonBackend", "system", vscode.ConfigurationTarget.Global);
    assert.strictEqual(getPythonBackend(), "system");
    const systemPackages = await getPlatformPackages();
    assert.ok(systemPackages.some(p => p.version_check), "system backend must require the Python interpreter entry");
    assert.ok(systemPackages.length > uvPackages.length);
  });

  test("findMissingVenvHome reports a venv whose base Python is gone", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "zide-venv-home-"));
    try {
      const venv = path.join(root, ".venv");
      await fs.ensureDir(venv);
      const missing = path.join(root, "gone", "bin");
      await fs.writeFile(path.join(venv, "pyvenv.cfg"), `home = ${missing}\nversion_info = 3.12\n`);
      assert.strictEqual(await findMissingVenvHome(venv), missing);

      const present = path.join(root, "python", "bin");
      await fs.ensureDir(present);
      await fs.writeFile(path.join(venv, "pyvenv.cfg"), `home = ${present}\nversion_info = 3.12\n`);
      assert.strictEqual(await findMissingVenvHome(venv), undefined);

      assert.strictEqual(await findMissingVenvHome(path.join(root, "no-venv")), undefined);
    } finally {
      await fs.remove(root);
    }
  });
});
