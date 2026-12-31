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

/** Whether a manifest revision names one commit. Anything else is a tag or a branch. */
export function isCommitHash(revision: string): boolean {
  return /^([0-9a-f]{40}|[0-9a-f]{64})$/i.test(revision);
}

/** Commit hashes are too long to show in full. Tags and branches are kept. */
export function shortRevision(revision: string): string {
  return isCommitHash(revision) ? revision.slice(0, 10) : revision;
}
