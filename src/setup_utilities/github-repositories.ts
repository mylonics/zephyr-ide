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
}

async function getJson<T>(route: string): Promise<T> {
  const token = process.env.GITHUB_TOKEN;
  const { statusCode, body } = await httpsGet(`https://api.github.com/${route}`, token ? { authorization: `Bearer ${token}` } : {});
  const data = JSON.parse(body);
  if (statusCode !== 200) { throw new Error(data.message ?? `HTTP ${statusCode}`); }
  return data;
}

/** GitHub sends about 6 KB for each repository. Keep only what is used. */
function pickFields({ full_name, description, default_branch, stargazers_count, archived }: GitHubRepository): GitHubRepository {
  return { full_name, description, default_branch, stargazers_count, archived };
}

let zephyrRepositories: Promise<GitHubRepository[]> | undefined;

/** Everything the Zephyr project publishes. Fetched once per session. */
export function listZephyrRepositories(): Promise<GitHubRepository[]> {
  zephyrRepositories ??= (async () => {
    const repositories: GitHubRepository[] = [];
    for (let page = 1; ; page++) {
      const batch = await getJson<GitHubRepository[]>(`orgs/zephyrproject-rtos/repos?per_page=100&page=${page}`);
      repositories.push(...batch.filter(repository => !repository.archived).map(pickFields));
      if (batch.length < 100) { return repositories; }
    }
  })().catch(error => {
    zephyrRepositories = undefined;
    throw error;
  });
  return zephyrRepositories;
}

/** Repositories of any owner with these words in their name, best match first. */
export async function searchRepositories(words: string): Promise<GitHubRepository[]> {
  const query = new URLSearchParams({ q: `${words.slice(0, 200)} in:name archived:false`, per_page: "30" });
  return (await getJson<{ items: GitHubRepository[] }>(`search/repositories?${query}`)).items.map(pickFields);
}
