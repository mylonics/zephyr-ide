/*
Copyright 2025-2026 mylonics 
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

import * as fs from "fs-extra";
import * as https from "https";
import * as http from "http";
import * as crypto from "crypto";
import { pipeline } from "stream";
import { createGunzip } from "zlib";

/**
 * Download `url` to `destPath`, following redirects. Auth headers are only
 * sent to the origin host so tokens never leak to a redirected CDN.
 */
export function downloadFile(
    url: string,
    destPath: string,
    headers: Record<string, string> = {},
    onProgress?: (downloaded: number, total: number) => void
): Promise<void> {
    return new Promise((resolve, reject) => {
        // originHost is used to strip auth headers on cross-origin redirects
        // (GitHub asset URLs redirect to S3/CloudFront CDN).
        const originHost = new URL(url).hostname;

        const follow = (currentUrl: string) => {
            const parsed = new URL(currentUrl);
            const mod: typeof https | typeof http = parsed.protocol === "https:" ? https : http;
            // Strip auth headers when redirected to a different hostname to
            // avoid leaking the GitHub token to third-party CDNs.
            const safeHeaders = parsed.hostname === originHost
                ? { "User-Agent": "zephyr-ide-vscode", ...headers }
                : { "User-Agent": "zephyr-ide-vscode" };
            const options = {
                hostname: parsed.hostname,
                path: parsed.pathname + parsed.search,
                headers: safeHeaders,
            };
            const req = mod.get(options, (res) => {
                if (res.statusCode === 301 || res.statusCode === 302 || res.statusCode === 307 || res.statusCode === 308) {
                    const location = res.headers.location;
                    if (location) { follow(location); return; }
                }
                if (res.statusCode !== 200) {
                    reject(new Error(`HTTP ${res.statusCode} downloading ${currentUrl}`));
                    return;
                }
                const total = parseInt(res.headers["content-length"] ?? "0", 10);
                let downloaded = 0;
                const out = fs.createWriteStream(destPath);
                res.on("data", (chunk: Buffer) => {
                    downloaded += chunk.length;
                    if (onProgress) { onProgress(downloaded, total); }
                });
                res.pipe(out);
                out.on("finish", () => resolve());
                out.on("error", reject);
                res.on("error", reject);
            });
            req.on("error", reject);
        };
        follow(url);
    });
}

/** Fetch text, following redirects. As in `downloadFile`, auth headers stay with the first host. */
export function httpsGet(url: string, headers: Record<string, string> = {}): Promise<{ statusCode: number; body: string }> {
    return new Promise((resolve, reject) => {
        const parsed = new URL(url);
        const get = parsed.protocol === "https:" ? https.get : http.get;
        const req = get(parsed, { headers: { "User-Agent": "zephyr-ide-vscode", "Accept-Encoding": "gzip", ...headers }, timeout: 20000 }, (res) => {
            const { location } = res.headers;
            if (location && [301, 302, 307, 308].includes(res.statusCode ?? 0)) {
                res.resume();
                const target = new URL(location, parsed);
                httpsGet(target.href, target.origin === parsed.origin ? headers : {}).then(resolve, reject);
                return;
            }
            const text = res.headers["content-encoding"] === "gzip"
                ? pipeline(res, createGunzip(), error => { if (error) { reject(error); } })
                : res;
            let body = "";
            text.setEncoding("utf8");
            text.on("data", (chunk: string) => body += chunk);
            text.on("end", () => resolve({ statusCode: res.statusCode ?? 0, body }));
            text.on("error", reject);
        });
        req.on("timeout", () => req.destroy(new Error(`No answer from ${parsed.host}`)));
        req.on("error", reject);
    });
}

/** Compute the lowercase hex SHA-256 digest of a file. */
export async function computeSha256(filePath: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash("sha256");
        const stream = fs.createReadStream(filePath);
        stream.on("data", (chunk: Buffer) => hash.update(chunk));
        stream.on("end", () => resolve(hash.digest("hex")));
        stream.on("error", reject);
    });
}
