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
import { windows7ZipDirectory } from "../utilities/windows-7zip";

suite("7-Zip on Windows", () => {
  const find = (env: NodeJS.ProcessEnv, installed: string, recorded: string[] = []) =>
    windows7ZipDirectory(env, () => recorded, file => file === `${installed}\\7z.exe`);

  test("finds 7-Zip on PATH, also in a quoted entry", () => {
    assert.strictEqual(find({ Path: "C:\\Windows;D:\\Tools\\7z" }, "D:\\Tools\\7z"), "D:\\Tools\\7z");
    assert.strictEqual(find({ PATH: "\"D:\\My Tools\\7z\";C:\\Windows" }, "D:\\My Tools\\7z"), "D:\\My Tools\\7z");
  });

  test("ignores relative PATH entries", () => {
    assert.strictEqual(find({ PATH: ".;tools" }, "tools"), undefined);
  });

  test("finds 7-Zip in every Program Files folder", () => {
    assert.strictEqual(find({ ProgramFiles: "D:\\Program Files" }, "D:\\Program Files\\7-Zip"), "D:\\Program Files\\7-Zip");
    assert.strictEqual(
      find({ ProgramFiles: "C:\\Program Files", "ProgramFiles(x86)": "C:\\Program Files (x86)" }, "C:\\Program Files (x86)\\7-Zip"),
      "C:\\Program Files (x86)\\7-Zip");
  });

  test("finds 7-Zip in the folder its installer recorded", () => {
    assert.strictEqual(find({ ProgramFiles: "C:\\Program Files" }, "E:\\Apps\\7-Zip", ["E:\\Apps\\7-Zip"]), "E:\\Apps\\7-Zip");
  });

  test("ignores folders without 7z.exe", () => {
    assert.strictEqual(
      find({ Path: "C:\\Windows", ProgramFiles: "C:\\Program Files" }, "D:\\nowhere", ["C:\\Program Files\\7-Zip"]), undefined);
  });
});
