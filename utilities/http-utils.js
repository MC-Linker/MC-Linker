import fs from 'fs-extra';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * Fetches and parses a JSON document.
 * @param {string} url - The url to fetch.
 * @param {{ signal?: AbortSignal }} [options] - Optional abort signal that cancels the request and body read.
 * @returns {Promise<any>} The parsed JSON.
 * @throws {Error} If the request fails or is aborted, the response is not successful or empty, or it contains invalid JSON.
 */
export async function fetchJson(url, { signal } = {}) {
    const res = await fetch(url, { signal });
    if(!res.ok) throw Object.assign(new Error(`GET ${url} → ${res.status}`), { status: res.status });

    const body = await res.text();
    if(!body.trim()) throw new Error(`GET ${url} → ${res.status}: empty JSON response`);

    try {
        return JSON.parse(body);
    }
    catch(err) {
        throw new Error(`GET ${url} → ${res.status}: invalid JSON response`, { cause: err });
    }
}

/**
 * Like {@link fetchJson}, but retries network errors, 5xx and 429 responses with a growing delay, so a single blip
 * doesn't fail the caller. Other 4xx responses, invalid JSON and an aborted `signal` fail right away.
 * @param {string} url - The url to fetch.
 * @param {{ signal?: AbortSignal, retries?: number, delayMs?: number }} [options] - Abort signal covering every
 * attempt and the waits between them, the number of retries (default 2), and the first delay (default 500 ms, then doubled).
 * @returns {Promise<any>} The parsed JSON.
 * @throws {Error} The last attempt's error, or the abort reason.
 */
export async function fetchJsonWithRetry(url, { signal, retries = 2, delayMs = 500 } = {}) {
    for(let attempt = 0; ; attempt++) {
        try {
            return await fetchJson(url, { signal });
        }
        catch(err) {
            const retryable = err.status === undefined ? !err.message?.includes('invalid JSON') : err.status === 429 || err.status >= 500;
            if(signal?.aborted || !retryable || attempt >= retries) throw err;
            await sleep(delayMs * 2 ** attempt, undefined, { signal });
        }
    }
}

/**
 * Streams a url to a file on disk (`fetch` follows redirects automatically).
 * @param {string} url - The url to download.
 * @param {string} dest - The destination file path.
 * @param {{ signal?: AbortSignal }} [options] - Optional abort signal; aborting cancels the request and destroys both streams.
 * @returns {Promise<void>}
 * @throws {Error} If the response status is not ok or has no body, or the download is aborted.
 */
export async function downloadFile(url, dest, { signal } = {}) {
    const res = await fetch(url, { signal });
    if(!res.ok || !res.body) throw new Error(`GET ${url} → ${res.status}`);
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(dest), { signal });
}

/**
 * Returns the public base url of this bot's API (`PUBLIC_URL`, required at startup), e.g. `https://api.example.com`.
 * Player avatar images (`/avatar/:id`) and the linked roles OAuth callback are served under it.
 * @returns {string} The base url without a trailing slash.
 */
export function getPublicURL() {
    return process.env.PUBLIC_URL.replace(/\/+$/, '');
}

/**
 * Returns the redirect uri for the linked roles OAuth flow: `<PUBLIC_URL>/linked-role/callback`.
 * @returns {string} The redirect uri.
 */
export function getLinkedRolesRedirectURI() {
    return `${getPublicURL()}/linked-role/callback`;
}
