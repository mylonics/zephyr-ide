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

import { httpsGet } from "../utilities/download";

export interface GitHubRepository {
  /** `owner/name` */
  full_name: string;
  description: string | null;
  default_branch: string;
  stargazers_count: number;
  archived: boolean;
  topics: string[];
}

async function getJson<T>(route: string): Promise<T> {
  const token = process.env.GITHUB_TOKEN;
  const { statusCode, body } = await httpsGet(`https://api.github.com/${route}`, token ? { authorization: `Bearer ${token}` } : {});
  const data = JSON.parse(body);
  if (statusCode !== 200) { throw new Error(data.message ?? `HTTP ${statusCode}`); }
  return data;
}

/** GitHub sends about 6 KB for each repository. Keep only what is used. */
function pickFields({ full_name, description, default_branch, stargazers_count, archived, topics }: GitHubRepository): GitHubRepository {
  return { full_name, description, default_branch, stargazers_count, archived, topics };
}

/** Whether this is Zephyr, or the Zephyr project labels it as a module. Some of its modules have no label. */
export function isLabeledModule({ full_name, topics }: GitHubRepository): boolean {
  return /^zephyrproject-rtos\/(zephyr$|hal_)/.test(full_name) || topics.some(topic => ["module", "modules", "hal"].includes(topic));
}

/** False for the SDK, CI and tools of the Zephyr project, which have other labels. */
function mayBeModule(repository: GitHubRepository): boolean {
  return !repository.full_name.startsWith("zephyrproject-rtos/") || !repository.topics.length || isLabeledModule(repository);
}

let zephyrRepositories: Promise<GitHubRepository[]> | undefined;

/** The modules of the Zephyr project, and what may be one. Fetched once per session. */
export function listZephyrRepositories(): Promise<GitHubRepository[]> {
  zephyrRepositories ??= (async () => {
    const repositories: GitHubRepository[] = [];
    for (let page = 1; ; page++) {
      const batch = await getJson<GitHubRepository[]>(`orgs/zephyrproject-rtos/repos?per_page=100&page=${page}`);
      repositories.push(...batch.filter(repository => !repository.archived && mayBeModule(repository)).map(pickFields));
      if (batch.length < 100) { return repositories; }
    }
  })().catch(error => {
    zephyrRepositories = undefined;
    throw error;
  });
  return zephyrRepositories;
}

/** Repositories of any owner that mention Zephyr and these words, best match first. */
export async function searchRepositories(words: string): Promise<GitHubRepository[]> {
  const query = new URLSearchParams({ q: `${words.slice(0, 200)} zephyr in:name,description,topics archived:false`, per_page: "30" });
  return (await getJson<{ items: GitHubRepository[] }>(`search/repositories?${query}`)).items.filter(mayBeModule).map(pickFields);
}

/**
 * Whether Zephyr's build uses this repository as a module, by the rules of its zephyr_module.py.
 * Undefined if that isn't known, for example for a private repository or another server.
 */
export async function isZephyrModule(url: string, revision: string): Promise<boolean | undefined> {
  const name = /^(?:https:\/\/github\.com\/|git@github\.com:)([\w-]+\/[\w.-]+?)(?:\.git)?$/i.exec(url)?.[1];
  if (!name) { return undefined; }
  const list = async (folder: string) =>
    (await getJson<{ name: string }[]>(`repos/${name}/contents/${folder}?${new URLSearchParams({ ref: revision })}`)).map(file => file.name);
  try {
    const files = await list("zephyr").catch(() => undefined);
    if (files) { return files.includes("module.yml") || files.includes("module.yaml") || (files.includes("CMakeLists.txt") && files.includes("Kconfig")); }
    // GitHub gives the same answer for a missing folder and a private repository, so see if there is anything at all.
    const root = await list("");
    return root.includes("zephyr") || root.includes("Kconfig.zephyr") ? undefined : false;
  } catch {
    return undefined;
  }
}
