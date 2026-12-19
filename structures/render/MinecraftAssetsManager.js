import fs from 'fs-extra';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import AdmZip from 'adm-zip';
import rootLogger from '../../utilities/logger/Logger.js';
import features from '../../utilities/logger/features.js';
import keys from '../../utilities/keys.js';
import { downloadFile, fetchJsonWithRetry } from '../../utilities/http-utils.js';

const logger = rootLogger.child({ feature: features.structures.render.assetsManager });

/**
 * Downloads, extracts and provides access to official Minecraft client assets per server version. Static
 * singleton — call methods on the class directly. On first use of a version it downloads the client jar,
 * extracts `assets/` to disk, and deletes the jar; thereafter {@link getAssets} returns the extracted
 * directory. Rendering lives in {@link import('./ItemRenderer.js').default}; future data access
 * (advancements, stats, etc.) will be added here.
 */
export default class MinecraftAssetsManager {

    /** @typedef {{ latest: { release: string, snapshot: string }, versions: Array<{ id: string, type: string, url: string }> }} VersionManifest - Mojang's `version_manifest_v2.json` shape. */

    /** Mojang version manifest endpoint listing every published version and its per-version metadata url. */
    static VERSION_MANIFEST_URL = 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json';
    /** Directory the extracted vanilla resource packs are cached in (gitignored, downloaded at runtime). */
    static ASSETS_ROOT = path.resolve('./resources/minecraft-assets');
    /** Marker file written once a version's assets are fully extracted. Records the extraction scope. */
    static COMPLETE_MARKER = '.complete';
    /**
     * Scope of files the extractor currently keeps. Extractions live in a folder per scope
     * (see {@link MinecraftAssetsManager.versionDir}), so bumping this re-extracts into a new folder instead
     * of replacing a published one (e.g. when a future phase additionally extracts `data/minecraft/advancement/`).
     * @type {string}
     */
    static EXTRACT_SCOPE = 'render-v1';
    /**
     * Prefixes (relative to the jar root) extracted from the client jar. Everything else is skipped.
     * @type {string[]}
     */
    static EXTRACT_PREFIXES = ['assets/', 'pack.mcmeta'];
    /** Time-to-live for the cached version manifest, in milliseconds. */
    static MANIFEST_TTL = 60 * 60 * 1000;
    /** Timeout for a version manifest request, in milliseconds. */
    static MANIFEST_TIMEOUT = 15 * 1000;
    /**
     * Overall deadline for a cache miss (lock wait, metadata request, jar download and extraction), in
     * milliseconds. A client jar is ~30-60 MB, so this leaves room for slow links while still letting
     * commands fail instead of hanging on a stalled stream.
     */
    static DOWNLOAD_TIMEOUT = 3 * 60 * 1000;
    /** How often a process waiting for another process's extraction rechecks the lock, in milliseconds. */
    static LOCK_POLL_INTERVAL = 1000;
    /** Age after which an extraction lock is considered abandoned by a crashed process, in milliseconds. */
    static LOCK_STALE_AFTER = this.DOWNLOAD_TIMEOUT + 60 * 1000;

    /**
     * In-flight cache checks/extractions per resolved version id. Deduplicates concurrent callers in this
     * process; {@link MinecraftAssetsManager.acquireLock} coordinates processes sharing the assets volume.
     * @private
     * @type {Map<string, Promise<string>>}
     */
    static downloadPromises = new Map();

    /**
     * Cached version manifest and the time it was fetched.
     * @private
     * @type {{ data: VersionManifest, fetchedAt: number }|null}
     */
    static manifest = null;

    /**
     * Resolves a (possibly partial) version and returns the path to its extracted assets, downloading +
     * extracting the client jar on first use. A missing asset set is an error (surfaced by the command
     * dispatcher), not a `null`.
     * @param {string} version - The server version, exact (`"1.21.4"`) or partial (`"1.21"`).
     * @param {(import('discord.js').BaseInteraction & import('../../types/TranslatedResponses.js').TranslatedResponses)} [interaction] - Optional deferred interaction; edited with a "downloading assets" step embed on a cache miss.
     * @returns {Promise<string>} Path to the extracted resource-pack directory for the resolved version.
     * @throws {Error} If the version can't be resolved, or the jar can't be downloaded/extracted in time.
     */
    static async getAssets(version, interaction = null) {
        const resolvedId = await this.resolveVersion(version);
        if(!resolvedId) throw new Error(`Could not resolve a Minecraft version for "${version}"`);

        // Register the in-flight promise synchronously, before any further await, so concurrent callers for
        // the same version always share one disk check + extraction instead of racing past each other.
        let promise = this.downloadPromises.get(resolvedId);
        if(!promise) {
            const dir = this.versionDir(resolvedId);
            promise = this.ensureExtracted(resolvedId, dir, interaction)
                .finally(() => this.downloadPromises.delete(resolvedId));
            this.downloadPromises.set(resolvedId, promise);
        }
        return await promise;
    }

    /**
     * Directory a version's assets are extracted to. It includes {@link MinecraftAssetsManager.EXTRACT_SCOPE},
     * so a published directory is never replaced: it is either missing or complete, and a scope bump uses a
     * new directory. The last path segment stays the version id.
     * @param {string} versionId - The resolved version id.
     * @returns {string} The version directory.
     */
    static versionDir(versionId) {
        return path.join(this.ASSETS_ROOT, this.EXTRACT_SCOPE, versionId);
    }

    /**
     * Returns `dir` once it holds a complete extraction, downloading + extracting under the cross-process
     * lock on a cache miss. The whole cache miss (waiting for the lock, manifest/metadata requests, jar
     * download and extraction) is bounded by {@link MinecraftAssetsManager.DOWNLOAD_TIMEOUT}.
     * @private
     * @param {string} resolvedId - The resolved version id.
     * @param {string} dir - The destination version directory.
     * @param {(import('discord.js').BaseInteraction & import('../../types/TranslatedResponses.js').TranslatedResponses)} [interaction] - Optional deferred interaction for the loading step.
     * @returns {Promise<string>} `dir`.
     * @throws {Error} If the download or extraction fails or exceeds the timeout.
     */
    static async ensureExtracted(resolvedId, dir, interaction) {
        if(await this.isExtracted(dir)) return dir;

        await interaction?.editReplyTl(keys.common.step.loading_assets, { version: resolvedId });

        const signal = AbortSignal.timeout(this.DOWNLOAD_TIMEOUT);
        // Unique across processes and containers (pids are not), so it can safely name the lock owner and the
        // staging files on the shared assets volume.
        const token = randomUUID();
        try {
            const owned = await this.acquireLock(dir, token, signal);
            if(!owned) return dir; // Another process finished the extraction while we waited.

            try {
                // Recheck after acquiring ownership: a previous owner may have published it in the meantime.
                if(!await this.isExtracted(dir)) await this.downloadAndExtract(resolvedId, dir, token, signal);
            }
            finally {
                await this.releaseLock(dir, token);
            }
            return dir;
        }
        catch(err) {
            if(signal.aborted) {
                throw new Error(`Downloading Minecraft ${resolvedId} assets timed out after ${this.DOWNLOAD_TIMEOUT / 1000}s`, { cause: err });
            }
            throw err;
        }
    }

    /**
     * Path of the lock file guarding extraction of a version directory.
     * @private
     * @param {string} dir - The version directory.
     * @returns {string} The lock path.
     */
    static lockPath(dir) {
        return `${dir}.lock`;
    }

    /**
     * Reads a lock's owner token and age in one go, from a single open file handle, so both always belong
     * to the same lock even if the lock is replaced meanwhile.
     * @private
     * @param {string} lock - The lock path.
     * @returns {Promise<?{ token: string, mtimeMs: number }>} The lock, or `null` if there is none. A lock
     * directory left by an older version of this code gets a token derived from its inode.
     */
    static async readLock(lock) {
        let handle;
        try {
            handle = await fs.promises.open(lock, 'r');
            const stat = await handle.stat();
            if(stat.isDirectory()) return { token: `legacy-dir-${stat.ino}`, mtimeMs: stat.mtimeMs };
            return { token: (await handle.readFile('utf8')).trim(), mtimeMs: stat.mtimeMs };
        }
        catch {
            return null;
        }
        finally {
            await handle?.close().catch(() => {});
        }
    }

    /**
     * Acquires the extraction lock for `dir`, shared by every process using the same assets volume.
     * The lock is a file holding the owner's token. It is created with `link()`, which atomically fails
     * if the lock exists, so exactly one process owns it and its token is in place from the first moment.
     * Others poll until the owner publishes the extraction (returns `false`), the lock goes away or turns
     * stale (retry), or `signal` aborts.
     * @private
     * @param {string} dir - The version directory.
     * @param {string} token - This attempt's unique owner token.
     * @param {AbortSignal} signal - Aborts the wait.
     * @returns {Promise<boolean>} `true` if this process now owns the lock, `false` if the version was
     * extracted by another process while waiting.
     * @throws {Error} If `signal` aborts first.
     */
    static async acquireLock(dir, token, signal) {
        const lock = this.lockPath(dir);
        const candidate = `${lock}.${token}`;
        await fs.ensureDir(path.dirname(lock));
        await fs.writeFile(candidate, token);

        try {
            for(;;) {
                signal.throwIfAborted();
                try {
                    await fs.link(candidate, lock);
                    return true;
                }
                catch(err) {
                    if(err.code !== 'EEXIST') throw err;
                }

                if(await this.isExtracted(dir)) return false;

                // An owner gives up after DOWNLOAD_TIMEOUT, so an older lock was left behind by a crashed process.
                const current = await this.readLock(lock);
                if(current && Date.now() - current.mtimeMs > this.LOCK_STALE_AFTER) {
                    // Retry right away only if the stale lock is gone. If another waiter is reaping it, wait like any other waiter.
                    if(await this.reapStaleLock(lock, current.token)) continue;
                }

                await sleep(this.LOCK_POLL_INTERVAL, undefined, { signal });
            }
        }
        finally {
            // The lock (if acquired) is a hard link to the same file, so it survives this.
            await fs.remove(candidate).catch(() => {});
        }
    }

    /**
     * Removes a stale lock without ever removing or displacing a lock created after it was judged stale.
     *
     * The lock path itself is never moved. Instead, waiters first claim the right to reap that one lock by
     * creating a marker named after its token with `link()`, so exactly one waiter wins per stale lock. The
     * winner checks that the lock still holds that token and deletes it. Nobody else can change the lock in
     * between: its owner is gone, other waiters lose the claim, and no new lock can be created while it exists.
     * A waiter that judged an older lock stale either loses the claim or finds a different token and leaves
     * the lock alone.
     *
     * The marker is itself a lock (holding its claimer's token), so a marker abandoned by a crashed reaper is
     * reaped the same way, by recursing on it. That gives it the same guarantee instead of a weaker
     * check-then-delete.
     * @private
     * @param {string} lock - The lock path.
     * @param {string} staleToken - The token of the lock that was judged stale.
     * @returns {Promise<boolean>} Whether this call settled the lock (removed it, or found it already replaced); false if another waiter is reaping it.
     */
    static async reapStaleLock(lock, staleToken) {
        const marker = `${lock}.reap-${staleToken}`;
        const id = randomUUID();
        const claim = `${marker}.${id}`;
        await fs.writeFile(claim, id);
        try {
            await fs.link(claim, marker);
        }
        catch(err) {
            if(err.code !== 'EEXIST') throw err;
            // Another waiter is reaping this lock. Only if that waiter crashed does its marker go stale.
            const current = await this.readLock(marker);
            if(current && Date.now() - current.mtimeMs > this.LOCK_STALE_AFTER) await this.reapStaleLock(marker, current.token);
            return false;
        }
        finally {
            await fs.remove(claim).catch(() => {});
        }

        try {
            if((await this.readLock(lock))?.token === staleToken) {
                await fs.remove(lock);
                logger.warn(`Removed stale Minecraft assets lock ${lock}`);
            }
            return true;
        }
        finally {
            // Safe to drop: a waiter that claims this token again later finds a different token (or no lock)
            // and leaves it alone.
            await fs.remove(marker).catch(() => {});
        }
    }

    /**
     * Releases the extraction lock if this attempt still owns it. An owner can't outlive
     * {@link MinecraftAssetsManager.LOCK_STALE_AFTER}, so its lock is never reaped while it runs.
     * @private
     * @param {string} dir - The version directory.
     * @param {string} token - This attempt's unique owner token.
     * @returns {Promise<void>}
     */
    static async releaseLock(dir, token) {
        const lock = this.lockPath(dir);
        if((await this.readLock(lock))?.token === token) await fs.remove(lock).catch(() => {});
    }

    /**
     * Resolves a server version to a concrete version id from the manifest, downloading the assets for
     * *that exact* version. Falls back to the manifest's latest release.
     * @private
     * @param {string} version - The version to resolve.
     * @returns {Promise<string|null>} The resolved version id, or `null` if the manifest is unavailable.
     */
    static async resolveVersion(version) {
        if(!version) return null;
        version = version.trim();
        const manifest = await this.getManifest();
        if(!manifest) return null;

        // Exact id match — releases, snapshots, and pre-releases/RCs are all matched here.
        if(manifest.versions.some(v => v.id === version)) return version;
        return manifest.latest.release;
    }

    /**
     * Returns the version manifest, cached for {@link MinecraftAssetsManager.MANIFEST_TTL}.
     * @private
     * @param {AbortSignal} [signal] - The caller's overall deadline, combined with {@link MinecraftAssetsManager.MANIFEST_TIMEOUT}.
     * @returns {Promise<VersionManifest|null>} The manifest data, or `null` on failure.
     */
    static async getManifest(signal) {
        if(this.manifest && Date.now() - this.manifest.fetchedAt < this.MANIFEST_TTL) return this.manifest.data;

        const timeout = AbortSignal.timeout(this.MANIFEST_TIMEOUT);
        const data = await fetchJsonWithRetry(this.VERSION_MANIFEST_URL, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
        if(!data?.versions) return null;
        this.manifest = { data, fetchedAt: Date.now() };
        return data;
    }

    /**
     * Whether a version directory holds a complete extraction matching the current
     * {@link MinecraftAssetsManager.EXTRACT_SCOPE}.
     * @private
     * @param {string} dir - The version directory.
     * @returns {Promise<boolean>} `true` if the directory is up-to-date.
     */
    static async isExtracted(dir) {
        try {
            const marker = await fs.readJson(path.join(dir, this.COMPLETE_MARKER));
            return marker.scope === this.EXTRACT_SCOPE;
        }
        catch {
            return false;
        }
    }

    /**
     * Downloads the client jar for a resolved version and extracts the rendering assets to `dir`, then
     * deletes the jar and writes the `.complete` marker. Extracts into a temp dir first so a partially
     * written directory is never mistaken for a complete one.
     * @private
     * @param {string} resolvedId - The resolved version id.
     * @param {string} dir - The destination version directory.
     * @param {string} token - Unique token naming this attempt's staging files.
     * @param {AbortSignal} signal - Cancels the requests, the download and the extraction.
     * @returns {Promise<void>}
     * @throws {Error} If the version isn't in the manifest or has no client download, or `signal` aborts.
     */
    static async downloadAndExtract(resolvedId, dir, token, signal) {
        const manifest = await this.getManifest(signal);
        const entry = manifest?.versions.find(v => v.id === resolvedId);
        if(!entry) throw new Error(`Version ${resolvedId} not found in manifest`);

        // manifest → per-version metadata → client jar download url.
        const meta = await fetchJsonWithRetry(entry.url, { signal });
        const clientUrl = meta?.downloads?.client?.url;
        if(!clientUrl) throw new Error(`No client download for version ${resolvedId}`);

        const jarPath = path.join(os.tmpdir(), `mclinker-${resolvedId}-${token}.jar`);
        // Unique per attempt (pids can repeat across containers), so no two processes share a staging dir.
        const tmpDir = `${dir}.tmp-${token}`;

        try {
            logger.debug(`Downloading Minecraft ${resolvedId} assets from ${clientUrl}`);
            await downloadFile(clientUrl, jarPath, { signal });

            //remove to clear previous contents
            await fs.remove(tmpDir);
            await fs.ensureDir(tmpDir);

            const zip = new AdmZip(jarPath);
            for(const zipEntry of zip.getEntries()) {
                signal.throwIfAborted();
                const name = zipEntry.entryName;
                // Directory entries are empty markers (e.g. `assets/`) with no data; the files inside are
                // their own entries (`assets/minecraft/...`) and are still matched + written below, with
                // `fs.ensureDir` recreating the folders. So skipping directory entries drops nothing.
                if(zipEntry.isDirectory || !this.EXTRACT_PREFIXES.some(p => name.startsWith(p))) continue;

                const dest = path.join(tmpDir, name);
                await fs.ensureDir(path.dirname(dest));
                await fs.writeFile(dest, zipEntry.getData());
            }

            await fs.writeFile(
                path.join(tmpDir, this.COMPLETE_MARKER),
                JSON.stringify({
                    scope: this.EXTRACT_SCOPE,
                    version: resolvedId,
                    extractedAt: new Date().toISOString(),
                }),
            );

            signal.throwIfAborted();
            // Publish by renaming the complete staging dir into place. The target is either missing or a
            // complete extraction (nothing else is ever renamed there), so a duplicate extraction (if a lock is
            // ever lost, e.g. to a process paused past LOCK_STALE_AFTER) only costs a download: its rename
            // fails and the copy already published is kept, never moved or deleted.
            try {
                await fs.rename(tmpDir, dir);
            }
            catch(err) {
                if(!await this.isExtracted(dir)) throw new Error(`Could not publish Minecraft ${resolvedId} assets to ${dir}`, { cause: err });
                logger.debug(`Minecraft ${resolvedId} assets were published by another process meanwhile`);
                return;
            }
            logger.debug(`Extracted Minecraft ${resolvedId} assets to ${dir}`);
        }
        finally {
            await fs.remove(jarPath).catch(() => {});
            await fs.remove(tmpDir).catch(() => {});
        }
    }

}