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

import * as assert from "assert";
import * as http from "http";
import type { AddressInfo } from "net";
import * as vscode from "vscode";
import { gzipSync } from "zlib";
import * as download from "../utilities/download";
import { httpsGet } from "../utilities/download";
import { isZephyrModule, searchRepositories } from "../setup_utilities/github-repositories";
import { askForProjectChange, checkProjectPath, defaultProjectPath, parseRepositoryAddress, repositoryItems } from "../setup_utilities/west-project-source";

suite("Adding a west project", () => {
  test("understands git addresses and GitHub links", () => {
    const cases: [string, ReturnType<typeof parseRepositoryAddress>][] = [
      ["https://example.com/group/lib.git", { name: "lib", url: "https://example.com/group/lib.git", revision: undefined }],
      ["  owner/my.lib ", { name: "my.lib", url: "https://github.com/owner/my.lib", revision: undefined }],
      ["git@github.com:owner/hal_x.git", { name: "hal_x", url: "git@github.com:owner/hal_x.git", revision: undefined }],
      ["ssh://git@example.com:2222/lib", { name: "lib", url: "ssh://git@example.com:2222/lib", revision: undefined }],
      ["https://github.com/owner/lib/", { name: "lib", url: "https://github.com/owner/lib", revision: undefined }],
      ["https://github.com/owner/lib/commit/0123abc", { name: "lib", url: "https://github.com/owner/lib", revision: "0123abc" }],
      ["https://github.com/owner/lib/pull/7/commits/0123abc", { name: "lib", url: "https://github.com/owner/lib", revision: "0123abc" }],
      ["https://github.com/owner/lib/tree/feature/one", { name: "lib", url: "https://github.com/owner/lib", revision: "feature/one" }],
      ["https://github.com/owner/lib/releases/tag/v1.0", { name: "lib", url: "https://github.com/owner/lib", revision: "v1.0" }],
    ];
    for (const [input, expected] of cases) { assert.deepStrictEqual(parseRepositoryAddress(input), expected, input); }
    for (const input of ["", "lib", "a b/c", "ext::sh -c id", "/tmp/lib", "--upload-pack=x", "https://example.com/a b"]) {
      assert.strictEqual(parseRepositoryAddress(input), undefined, input);
    }
  });

  test("puts HALs and libraries where Zephyr does", () => {
    assert.strictEqual(defaultProjectPath("hal_acme"), "modules/hal/acme");
    assert.strictEqual(defaultProjectPath("mylib"), "modules/lib/mylib");
  });

  test("refuses folders that west can't use", () => {
    const used = ["zephyr", "modules/lib/a"];
    assert.strictEqual(checkProjectPath("modules/lib/b", used), undefined);
    assert.strictEqual(checkProjectPath("modules/lib/ab", used), undefined);
    for (const folder of ["", "/abs", "C:/x", "../up", "a/../b", "a//b", "a/.", "a b", "modules/lib/a", "Modules/lib/A", "modules/lib/a/sub", "modules"]) {
      assert.ok(checkProjectPath(folder, used), folder);
    }
  });

  test("asks for a revision only when the address changes, and returns what is different", async () => {
    const project = { name: "zephyr", url: "https://example.com/zephyr", revision: "v4.4.0", path: "external/zephyr", prefix: "external" };
    const original = vscode.window.showInputBox;
    /** Answers the questions in order. Undefined keeps the value that is there. */
    const ask = async (...answers: (string | undefined)[]) => {
      const steps: string[] = [];
      (vscode.window as any).showInputBox = async ({ value, validateInput }: vscode.InputBoxOptions) => {
        steps.push(value ?? "");
        const answer = answers.shift() ?? value ?? "";
        assert.strictEqual(await validateInput?.(answer), undefined, answer);
        return answer;
      };
      return { change: await askForProjectChange(project, ["app", "external/modules/lib/a"]), steps };
    };
    try {
      assert.deepStrictEqual(await ask(), { change: undefined, steps: ["https://example.com/zephyr", "external/zephyr"] });
      assert.deepStrictEqual((await ask(undefined, "external/rtos")).change, { path: "external/rtos" });
      assert.deepStrictEqual(await ask("me/zephyr"),
        { change: { url: "https://github.com/me/zephyr" }, steps: ["https://example.com/zephyr", "v4.4.0", "external/zephyr"] });
      assert.deepStrictEqual(await ask("https://github.com/me/zephyr/tree/fix"),
        { change: { url: "https://github.com/me/zephyr", revision: "fix" }, steps: ["https://example.com/zephyr", "fix", "external/zephyr"] });
      for (const folder of ["zephyr", "externals/zephyr", "external/modules", "external/../app"]) {
        await assert.rejects(ask(undefined, folder), folder);
      }
      await assert.rejects(ask("zephyr"));
    } finally {
      (vscode.window as any).showInputBox = original;
    }
  });

  test("lists an address, or what was found on GitHub", () => {
    const repository = (full_name: string, stargazers_count = 0, description: string | null = null, topics: string[] = []) =>
      ({ full_name, stargazers_count, description, default_branch: "main", archived: false, topics });
    const found = {
      zephyr: [
        repository("zephyrproject-rtos/zephyr"), repository("zephyrproject-rtos/zcbor", 8, null, ["cbor", "module"]),
        repository("zephyrproject-rtos/hal_nxp", 53), repository("zephyrproject-rtos/zcbor-unlabeled", 99),
      ],
      github: [repository("acme/zcbor-tools", 12, "CBOR"), repository("zephyrproject-rtos/zcbor")],
    };
    const labels = (typed: string, more = {}) => repositoryItems(typed, { ...found, ...more }, ["zephyr"]).map(item => item.label);

    assert.deepStrictEqual(labels(""), ["zephyrproject-rtos", "zephyrproject-rtos/hal_nxp", "zephyrproject-rtos/zcbor"], "without projects that are in west.yml");
    assert.deepStrictEqual(labels("ZCbor"),
      ["zephyrproject-rtos", "zephyrproject-rtos/zcbor", "zephyrproject-rtos/zcbor-unlabeled", "GitHub", "acme/zcbor-tools"], "nothing twice, and modules first");
    assert.deepStrictEqual(labels("none", { github: undefined }), [], "still searching");
    assert.deepStrictEqual(labels("none", { github: [] }), ["$(info) No Zephyr repository found for none. You can also enter owner/name or a Git address."]);
    assert.deepStrictEqual(labels("none", { github: undefined, error: "rate limit" }), ["$(warning) Could not search GitHub: rate limit"]);
    assert.deepStrictEqual(labels("acme/lib"), ["lib"]);
    assert.deepStrictEqual(repositoryItems("acme/zephyr", found, ["zephyr"]).map(item => item.address), [undefined], "can't be picked");
    assert.deepStrictEqual(repositoryItems("zcbor", found, []).at(-1), {
      label: "acme/zcbor-tools", description: "$(star-empty) 12  CBOR", alwaysShow: true,
      address: { name: "zcbor-tools", url: "https://github.com/acme/zcbor-tools", revision: "main" },
    });
  });

  test("asks GitHub for Zephyr repositories, and whether one is a module", async () => {
    const answers: Record<string, unknown> = {
      "repos/a/yml/contents/zephyr?ref=v1": [{ name: "module.yml" }],
      "repos/a/files/contents/zephyr?ref=v1": [{ name: "CMakeLists.txt" }, { name: "Kconfig" }],
      "repos/a/cmake/contents/zephyr?ref=v1": [{ name: "CMakeLists.txt" }],
      "repos/a/arduino/contents/?ref=v1": [{ name: "README.md" }],
      "repos/a/zephyr/contents/?ref=v1": [{ name: "Kconfig.zephyr" }],
      "search/repositories?q=bme280+zephyr+in%3Aname%2Cdescription%2Ctopics+archived%3Afalse&per_page=30": {
        items: [["acme/bme280", []], ["zephyrproject-rtos/docker-image", ["docker"]], ["zephyrproject-rtos/hal_x", ["hal"]]]
          .map(([full_name, topics]) => ({ full_name, topics, size: 1 })),
      },
    };
    const replaceable = download as { httpsGet: typeof httpsGet };
    const original = httpsGet;
    replaceable.httpsGet = async url => {
      const answer = answers[url.replace("https://api.github.com/", "")];
      return { statusCode: answer ? 200 : 404, body: JSON.stringify(answer ?? { message: "Not Found" }) };
    };
    try {
      const isModule = async (name: string) => isZephyrModule(`https://github.com/a/${name}`, "v1");
      assert.strictEqual(await isModule("yml"), true);
      assert.strictEqual(await isZephyrModule("git@github.com:a/yml.git", "v1"), true);
      assert.strictEqual(await isModule("files"), true);
      assert.strictEqual(await isModule("cmake"), false);
      assert.strictEqual(await isModule("arduino"), false);
      assert.strictEqual(await isModule("zephyr"), undefined, "Zephyr itself");
      assert.strictEqual(await isModule("private"), undefined);
      assert.strictEqual(await isZephyrModule("https://example.com/a/yml", "v1"), undefined);
      assert.deepStrictEqual((await searchRepositories("bme280")).map(repository => repository.full_name), ["acme/bme280", "zephyrproject-rtos/hal_x"], "without Zephyr's tools");
    } finally {
      replaceable.httpsGet = original;
    }
  });

  test("a token is not sent to the host of a redirect", async () => {
    const seen: (string | undefined)[] = [];
    const serve = async (answer: http.RequestListener) => {
      const server = http.createServer((req, res) => { seen.push(req.headers.authorization); answer(req, res); });
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
    };
    const other = await serve((_req, res) => {
      const text = Buffer.from("größe");
      res.write(text.subarray(0, 3)); // Splits a character.
      setTimeout(() => res.end(text.subarray(3)), 20);
    });
    const first = await serve((req, res) => {
      res.writeHead(302, { location: req.url === "/" ? "/again" : other.url }).end();
    });
    try {
      assert.deepStrictEqual(await httpsGet(`${first.url}/`, { authorization: "secret" }), { statusCode: 200, body: "größe" });
      assert.deepStrictEqual(seen, ["secret", "secret", undefined]);
    } finally {
      first.server.close();
      other.server.close();
    }
  });

  test("answers are compressed on the way", async () => {
    const compressed = gzipSync("größe".repeat(1000));
    const server = http.createServer((req, res) => {
      assert.strictEqual(req.headers["accept-encoding"], "gzip");
      res.writeHead(200, { "content-encoding": "gzip" }).end(req.url === "/" ? compressed : compressed.subarray(0, 20));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      assert.deepStrictEqual(await httpsGet(`${url}/`), { statusCode: 200, body: "größe".repeat(1000) });
      await assert.rejects(httpsGet(`${url}/incomplete`));
    } finally {
      server.close();
    }
  });
});
