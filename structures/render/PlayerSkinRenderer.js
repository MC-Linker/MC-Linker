import Canvas from 'skia-canvas';
import path from 'node:path';
import fs from 'fs-extra';
import rootLogger from '../../utilities/logger/Logger.js';
import features from '../../utilities/logger/features.js';
import { MinecraftDataVersion } from '../../utilities/minecraft-utils.js';
import AssetsManager from './MinecraftAssetsManager.js';
import { getPublicURL } from '../../utilities/http-utils.js';
import { isFloodgateUUID } from '../../utilities/uuid-utils.js';
import { trackError } from '../analytics/AnalyticsCollector.js';

const logger = rootLogger.child({ feature: features.structures.render.playerSkinRenderer });

/**
 * Adds dashes to an undashed 32-character uuid.
 * @param {string} uuid
 * @returns {string}
 */
function addDashes(uuid) {
    if(uuid.length !== 32) return uuid;
    return `${uuid.slice(0, 8)}-${uuid.slice(8, 12)}-${uuid.slice(12, 16)}-${uuid.slice(16, 20)}-${uuid.slice(20)}`;
}

/**
 * Renders players from their skins (head avatars and the 3D body), built only from Mojang data. Static singleton.
 *
 * Lookup: {@link getAvatarURL} reads the skin texture hash from the player's `sessionserver.mojang.com` profile (by uuid
 * when known, otherwise username → uuid via `api.mojang.com`), or from the GeyserMC API for Bedrock players, and returns
 * `<PUBLIC_URL>/avatar/<hash>.png`, served by `api/routes/Avatar.js`. Lookups are cached per player and paused while
 * Mojang rate limits the bot.
 *
 * Rendering: {@link getHead} draws the face + hat overlay from the skin texture, {@link getBody} the angled 3D body.
 * Skins are fetched from `textures.minecraft.net` by texture hash (the last path segment of the skin url in a
 * player's session profile), so a hash fully identifies an image and rendered heads can be cached indefinitely.
 * The Steve fallback is cropped from the default skin inside the official client assets ({@link AssetsManager}).
 */
export default class PlayerSkinRenderer {

    /** Mojang's skin texture host. Only this host is ever fetched, so callers can't make the bot request arbitrary urls. */
    static TEXTURE_BASE_URL = 'https://textures.minecraft.net/texture/';
    /** Valid texture hash (Mojang uses lowercase hex sha256 hashes; older skins may be shorter). */
    static TEXTURE_HASH_REGEX = /^[0-9a-f]{32,64}$/;
    /** Player names Mojang accepts. Anything else (e.g. Floodgate-prefixed Bedrock names) can't have a Java skin. */
    static USERNAME_REGEX = /^[A-Za-z0-9_]{1,16}$/;
    /** Special id used for the default Steve head. */
    static STEVE_ID = 'steve';
    /** Path of the default Steve skin inside an extracted client asset pack (1.19.3+ layout). */
    static STEVE_SKIN_PATH = 'assets/minecraft/textures/entity/player/wide/steve.png';
    /** Output size (px) of a rendered head. 16× the 8 px face so Discord displays it crisply. */
    static SIZE = 128;
    /** Max number of rendered heads kept in memory (~1-3 KB each). */
    static CACHE_MAX_SIZE = 2000;
    /** Timeout (ms) for every Mojang request, so a slow Mojang API can't stall commands (falls back to Steve). */
    static FETCH_TIMEOUT_MS = 5000;
    /** How long a username → avatar url lookup is cached. */
    static AVATAR_CACHE_TTL_MS = 60 * 60_000;
    /** How long a failed lookup (rate limit, network error) is cached, so it's retried sooner. */
    static AVATAR_FAILURE_CACHE_TTL_MS = 5 * 60_000;
    /** Max number of cached username lookups. */
    static AVATAR_CACHE_MAX_SIZE = 5000;
    /** How long to stop querying Mojang after a 429 without a `Retry-After` header, or after repeated failures. */
    static MOJANG_BACKOFF_MS = 60_000;
    /** Consecutive failed lookups (timeouts, network/5xx errors) before backing off. */
    static MOJANG_MAX_CONSECUTIVE_FAILURES = 3;
    /** Size of the rendered body in pixels. */
    static BODY_WIDTH = 195;
    static BODY_HEIGHT = 393;
    /** Camera angles of the rendered body in degrees: turned slightly, the head a bit further, seen slightly from above. */
    static BODY_YAW = 5;
    static BODY_HEAD_YAW = 10;
    static BODY_PITCH = 10;

    /**
     * Rendered head PNGs keyed by texture hash (or {@link STEVE_ID}). Insertion-ordered for LRU-ish eviction.
     * @private
     * @type {Map<string, Buffer>}
     */
    static cache = new Map();

    /**
     * In-flight renders keyed by id, so concurrent requests for the same head only fetch the skin once.
     * @private
     * @type {Map<string, Promise<?Buffer>>}
     */
    static pending = new Map();

    /**
     * Cached skin lookups keyed by uuid (or `name:<lowercased username>` when unknown). Insertion-ordered for LRU-ish eviction.
     * @private
     * @type {Map<string, { skin: SkinInfo, expiresAt: number }>}
     */
    static avatarCache = new Map();

    /**
     * In-flight lookups keyed like {@link avatarCache}, so concurrent callers share one request.
     * @private
     * @type {Map<string, Promise<SkinInfo>>}
     */
    static pendingAvatars = new Map();

    /**
     * Timestamp until which no Mojang lookups are sent.
     * @private
     * @type {number}
     */
    static mojangBackoffUntil = 0;

    /**
     * Number of failed Mojang lookups in a row.
     * @private
     * @type {number}
     */
    static mojangConsecutiveFailures = 0;

    /**
     * Builds the url of a rendered player head served by this bot's API (see `api/routes/Avatar.js`).
     * @param {string} id - The skin texture hash or {@link STEVE_ID}.
     * @returns {string} The url.
     */
    static getHeadURL(id) {
        return `${getPublicURL()}/avatar/${id}.png`;
    }

    /**
     * Returns the url of the given player's head avatar, rendered from their skin. Falls back to Steve if the player
     * doesn't exist, has no custom skin, or the lookup fails (in which case a previously known head is kept).
     * @param {string} username - The player's username.
     * @param {?string} [uuid] - The player's uuid, if known. Saves a Mojang request and enables Bedrock skins.
     * @returns {Promise<string>} The avatar url.
     */
    static async getAvatarURL(username, uuid = null) {
        const { hash } = await this.getSkinInfo(username, uuid);
        return this.getHeadURL(hash ?? this.STEVE_ID);
    }

    /**
     * Resolves a player's skin texture hash and model, cached per player and only querying Mojang/GeyserMC when the
     * cache is expired or missing. On a failed lookup a previously known skin is kept.
     * @param {string} username - The player's username.
     * @param {?string} [uuid] - The player's uuid, if known.
     * @returns {Promise<SkinInfo>}
     */
    static async getSkinInfo(username, uuid = null) {
        uuid = uuid ? addDashes(String(uuid).toLowerCase()) : null;
        const key = uuid ?? `name:${String(username).toLowerCase()}`;
        const cached = this.avatarCache.get(key);
        if(cached && Date.now() < cached.expiresAt) return cached.skin;
        if(this.pendingAvatars.has(key)) return await this.pendingAvatars.get(key);

        const promise = this.fetchSkinInfo(username, uuid).then(({ definitive, ...skin }) => {
            // On a failed lookup (rate limit, service down), keep the player's last known skin instead of Steve.
            if(!definitive && cached?.skin) skin = cached.skin;

            this.avatarCache.delete(key); // Re-insert to keep insertion order ~ recency for eviction
            this.avatarCache.set(key, {
                skin,
                expiresAt: Date.now() + (definitive ? this.AVATAR_CACHE_TTL_MS : this.AVATAR_FAILURE_CACHE_TTL_MS),
            });
            if(this.avatarCache.size > this.AVATAR_CACHE_MAX_SIZE) this.avatarCache.delete(this.avatarCache.keys().next().value);
            return skin;
        });

        this.pendingAvatars.set(key, promise);
        try {
            return await promise;
        }
        finally {
            this.pendingAvatars.delete(key);
        }
    }

    /**
     * @typedef {object} SkinInfo
     * @property {?string} hash - The skin texture hash on `textures.minecraft.net`, or `null` for the default skin.
     * @property {boolean} slim - Whether the skin uses the slim (3px arm) model.
     */

    /**
     * Looks up a player's skin without caching:
     * - Bedrock players (Floodgate uuid): the skin Geyser uploaded to Mojang, via the GeyserMC API by xuid.
     * - Online-mode Java uuid: the session profile from `sessionserver.mojang.com`.
     * - Otherwise (no uuid, or an offline-mode uuid): username → uuid via `api.mojang.com`, then the session profile.
     * @param {string} username - The player's username.
     * @param {?string} uuid - The player's dashed lowercase uuid, if known.
     * @returns {Promise<SkinInfo & { definitive: boolean }>} `definitive` is `false` when the lookup failed (network
     * error, rate limit, backoff), so callers can retry sooner.
     */
    static async fetchSkinInfo(username, uuid) {
        if(isFloodgateUUID(uuid)) return await this.fetchGeyserSkin(uuid);

        // Offline-mode uuids (v3, derived from the name) have no Mojang profile, so only real (v4) uuids skip the name lookup
        const onlineUUID = uuid?.[14] === '4' ? uuid.replaceAll('-', '') : null;
        if(!onlineUUID && !this.USERNAME_REGEX.test(username ?? '')) return { hash: null, slim: false, definitive: true };
        // While Mojang is rate limiting us (or down), don't send more requests: they'd only prolong the limit.
        if(Date.now() < this.mojangBackoffUntil) return { hash: null, slim: false, definitive: false };

        const signal = () => AbortSignal.timeout(this.FETCH_TIMEOUT_MS);
        const notFound = { hash: null, slim: false, definitive: true };
        try {
            let id = onlineUUID;
            if(!id) {
                const profileRes = await fetch(`https://api.mojang.com/users/profiles/minecraft/${encodeURIComponent(username)}`, { signal: signal() });
                if(profileRes.status === 404 || profileRes.status === 204) return this.lookupSucceeded(notFound);
                if(!profileRes.ok) return this.lookupFailed(profileRes);
                ({ id } = await profileRes.json());
                if(!id) return this.lookupSucceeded(notFound);
            }

            // Another lookup may have been rate limited while this one resolved the name
            if(Date.now() < this.mojangBackoffUntil) return { hash: null, slim: false, definitive: false };
            const sessionRes = await fetch(`https://sessionserver.mojang.com/session/minecraft/profile/${id}`, { signal: signal() });
            if(sessionRes.status === 404 || sessionRes.status === 204) return this.lookupSucceeded(notFound);
            if(!sessionRes.ok) return this.lookupFailed(sessionRes);
            const session = await sessionRes.json();

            const texturesProperty = session.properties?.find(p => p.name === 'textures')?.value;
            if(!texturesProperty) return this.lookupSucceeded(notFound);
            return this.lookupSucceeded({ ...this.parseTexturesProperty(texturesProperty), definitive: true });
        }
        catch(err) {
            logger.debug({ err, username, uuid }, 'Mojang skin lookup failed');
            return this.lookupFailed(null);
        }
    }

    /**
     * Looks up a Bedrock player's skin from the GeyserMC global API. When a Bedrock player joins any Geyser server,
     * Geyser converts their skin to the Java format and uploads it to Mojang, so the texture still comes from
     * `textures.minecraft.net`. Players who haven't joined a Geyser server recently are unknown (default skin).
     * @param {string} uuid - The player's Floodgate uuid (`00000000-0000-0000-000x-xxxxxxxxxxxx`, the hex xuid).
     * @returns {Promise<SkinInfo & { definitive: boolean }>}
     */
    static async fetchGeyserSkin(uuid) {
        try {
            const xuid = BigInt(`0x${uuid.replaceAll('-', '')}`).toString();
            const res = await fetch(`https://api.geysermc.org/v2/skin/${xuid}`, { signal: AbortSignal.timeout(this.FETCH_TIMEOUT_MS) });
            if(res.status === 404) return { hash: null, slim: false, definitive: true };
            if(!res.ok) return { hash: null, slim: false, definitive: false };
            const skin = await res.json();
            // is_steve is the classic arm model, not a default skin, so only a missing value means no skin
            if(!skin?.value) return { hash: null, slim: false, definitive: true };
            return { ...this.parseTexturesProperty(skin.value), definitive: true };
        }
        catch(err) {
            // Network failures are expected while the API is down, so they aren't tracked as errors
            logger.debug({ err, uuid }, 'GeyserMC skin lookup failed');
            return { hash: null, slim: false, definitive: false };
        }
    }

    /**
     * Reads the skin texture hash and model from a base64 `textures` profile property.
     * @param {string} value - The base64 property value.
     * @returns {SkinInfo}
     */
    static parseTexturesProperty(value) {
        const skin = JSON.parse(Buffer.from(value, 'base64').toString('utf8')).textures?.SKIN;
        if(!skin?.url) return { hash: null, slim: false }; // Default skin
        const hash = new URL(skin.url).pathname.split('/').pop().toLowerCase();
        return { hash: this.TEXTURE_HASH_REGEX.test(hash) ? hash : null, slim: skin.metadata?.model === 'slim' };
    }

    /**
     * Records a lookup that reached Mojang successfully.
     * @private
     * @template T
     * @param {T} result
     * @returns {T}
     */
    static lookupSucceeded(result) {
        this.mojangConsecutiveFailures = 0;
        return result;
    }

    /**
     * Parses a `Retry-After` header, which is either a delay in seconds or an HTTP-date.
     * @private
     * @param {?string} value - The header value.
     * @returns {?number} The delay in milliseconds, or `null` if the header is missing, invalid or already past.
     */
    static parseRetryAfter(value) {
        if(!value) return null;
        const seconds = Number(value);
        if(Number.isFinite(seconds)) return seconds > 0 ? seconds * 1000 : null;
        const delay = Date.parse(value) - Date.now();
        return delay > 0 ? delay : null;
    }

    /**
     * Records a failed lookup and starts a backoff on a 429 (honouring `Retry-After`) or after repeated failures.
     * @private
     * @param {?Response} res - The failed response, or `null` on a network error / timeout.
     * @returns {{ hash: null, definitive: false }}
     */
    static lookupFailed(res) {
        this.mojangConsecutiveFailures++;
        let backoff = 0;
        if(res?.status === 429) {
            backoff = this.parseRetryAfter(res.headers.get('retry-after')) ?? this.MOJANG_BACKOFF_MS;
        }
        else if(this.mojangConsecutiveFailures >= this.MOJANG_MAX_CONSECUTIVE_FAILURES) {
            backoff = this.MOJANG_BACKOFF_MS;
        }

        if(backoff > 0) {
            this.mojangBackoffUntil = Math.max(this.mojangBackoffUntil, Date.now() + backoff);
            this.mojangConsecutiveFailures = 0;
        }
        return { hash: null, definitive: false };
    }

    /**
     * Returns whether the given id can be rendered (a texture hash or {@link STEVE_ID}).
     * @param {string} id
     * @returns {boolean}
     */
    static isValidId(id) {
        return id === this.STEVE_ID || this.TEXTURE_HASH_REGEX.test(id);
    }

    /**
     * Returns the rendered head PNG for the given texture hash or {@link STEVE_ID}.
     * @param {string} id - The skin texture hash or {@link STEVE_ID}.
     * @returns {Promise<?Buffer>} The PNG, or `null` if the id is invalid or the skin can't be fetched.
     */
    static async getHead(id) {
        if(!this.isValidId(id)) return null;
        if(this.cache.has(id)) return this.cache.get(id);
        if(this.pending.has(id)) return await this.pending.get(id);

        const promise = this.loadAndRender(id);
        this.pending.set(id, promise);
        try {
            return await promise;
        }
        finally {
            this.pending.delete(id);
        }
    }

    /**
     * Fetches the skin for the given id and renders + caches its head.
     * @private
     * @param {string} id - The skin texture hash or {@link STEVE_ID}.
     * @returns {Promise<?Buffer>} The PNG, or `null` on failure.
     */
    static async loadAndRender(id) {
        try {
            const skin = id === this.STEVE_ID ? await this.loadSteveSkin() : await this.fetchSkin(id);
            const head = await this.renderHead(skin);
            this.cache.set(id, head);
            if(this.cache.size > this.CACHE_MAX_SIZE) this.cache.delete(this.cache.keys().next().value);
            return head;
        }
        catch(err) {
            trackError('unhandled', 'playerSkinRenderer', null, null, err, `Could not render player head ${id}`, logger);
            return null;
        }
    }

    /**
     * Downloads a skin texture from Mojang.
     * @private
     * @param {string} hash - The texture hash.
     * @returns {Promise<Buffer>}
     */
    static async fetchSkin(hash) {
        const res = await fetch(this.TEXTURE_BASE_URL + hash, { signal: AbortSignal.timeout(this.FETCH_TIMEOUT_MS) });
        if(!res.ok) throw new Error(`GET ${this.TEXTURE_BASE_URL}${hash} → ${res.status}`);
        return Buffer.from(await res.arrayBuffer());
    }

    /**
     * Reads the default Steve skin from the official client assets.
     * @private
     * @param {boolean} [wait=true] - Whether to wait for the assets to download if they aren't on disk yet. If
     * `false`, the download is started in the background and `null` is returned.
     * @returns {Promise<?Buffer>}
     */
    static async loadSteveSkin(wait = true) {
        // Read an already extracted skin directly, so Steve doesn't depend on reaching the version manifest
        const extracted = path.join(AssetsManager.versionDir(MinecraftDataVersion), this.STEVE_SKIN_PATH);
        if(await fs.pathExists(extracted)) return await fs.readFile(extracted);
        if(!wait) {
            AssetsManager.getAssets(MinecraftDataVersion)
                .catch(err => logger.debug({ err: err?.message }, 'Could not download the Steve skin assets'));
            return null;
        }
        const assetsDir = await AssetsManager.getAssets(MinecraftDataVersion);
        return await fs.readFile(path.join(assetsDir, this.STEVE_SKIN_PATH));
    }

    /**
     * Renders the front of a player's head (face + hat overlay) from a skin texture, the way the game draws it.
     * Supports modern 64×64 skins and legacy 64×32 skins (including the vanilla "Notch transparency hack":
     * a legacy hat layer without any transparent pixel is ignored, as the game does).
     * @param {Buffer} skinBuffer - The skin PNG.
     * @returns {Promise<Buffer>} A {@link SIZE}×{@link SIZE} PNG of the head.
     */
    static async renderHead(skinBuffer) {
        const skin = await Canvas.loadImage(skinBuffer);
        if(skin.width !== 64 || (skin.height !== 64 && skin.height !== 32)) {
            throw new Error(`Unsupported skin size ${skin.width}x${skin.height}`);
        }

        // Read the skin's pixels to check the hat layer
        const source = new Canvas.Canvas(skin.width, skin.height);
        const sourceCtx = source.getContext('2d');
        sourceCtx.drawImage(skin, 0, 0);
        const hat = sourceCtx.getImageData(40, 8, 8, 8).data;
        let hasHat = false;
        for(let i = 3; i < hat.length; i += 4) {
            if(hat[i] > 0) hasHat = true;
        }
        const drawHat = hasHat && this.shouldDrawHat(sourceCtx, skin.height === 32);

        // Compose the 8×8 face. The game renders the base head layer fully opaque, so force alpha to 255.
        const face = sourceCtx.getImageData(8, 8, 8, 8);
        for(let i = 3; i < face.data.length; i += 4) face.data[i] = 255;
        const head = new Canvas.Canvas(8, 8);
        const headCtx = head.getContext('2d');
        headCtx.putImageData(face, 0, 0);
        if(drawHat) headCtx.drawImage(source, 40, 8, 8, 8, 0, 0, 8, 8);

        const canvas = new Canvas.Canvas(this.SIZE, this.SIZE);
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(head, 0, 0, this.SIZE, this.SIZE);

        return await canvas.toBuffer('png');
    }

    /**
     * Returns an angled 3D render of the given player's whole body ({@link BODY_WIDTH}×{@link BODY_HEIGHT} px)
     * rendered from their skin, the way `/inventory` shows the player. Falls back to Steve like {@link getAvatarURL}.
     * @param {string} username - The player's username.
     * @param {?string} [uuid] - The player's uuid, if known.
     * @returns {Promise<?Canvas.Canvas>} The body, or `null` if not even the Steve skin could be loaded. Doesn't wait
     * for the Steve assets to download, so a reply never waits on that: the first request gets `null` instead.
     */
    static async getBody(username, uuid = null) {
        const { hash, slim } = await this.getSkinInfo(username, uuid);
        try {
            if(hash) return await this.renderBody(await this.fetchSkin(hash), slim);
        }
        catch(err) {
            trackError('unhandled', 'playerSkinRenderer', null, null, err, `Could not render player body ${hash}, falling back to Steve`, logger);
        }
        try {
            const steve = await this.loadSteveSkin(false);
            return steve ? await this.renderBody(steve, false) : null;
        }
        catch(err) {
            trackError('unhandled', 'playerSkinRenderer', null, null, err, 'Could not render Steve body', logger);
            return null;
        }
    }

    /**
     * Whether a skin's hat layer should be drawn. Like the game, a legacy 64×32 skin's hat layer (x 32-63, y 0-31) is
     * only drawn if it has a transparent pixel (the vanilla "Notch transparency hack").
     * @private
     * @param {Canvas.CanvasRenderingContext2D} ctx - A context holding the skin at (0, 0).
     * @param {boolean} legacy - Whether the skin is a legacy 64×32 skin.
     * @returns {boolean}
     */
    static shouldDrawHat(ctx, legacy) {
        if(!legacy) return true;
        const hatLayer = ctx.getImageData(32, 0, 32, 32).data;
        for(let i = 3; i < hatLayer.length; i += 4) {
            if(hatLayer[i] < 128) return true;
        }
        return false;
    }

    /**
     * The player model's cuboids in skin pixels, with the feet's center at the origin, x to the player's left
     * (screen right), y up and z forward. `uv` and `overlay` are the box uv origins of the base and second layer,
     * `legacy` is the uv used (mirrored) by 64×32 skins, which have no separate left limbs.
     * @private
     * @param {number} armWidth - 3 for slim skins, 4 otherwise.
     * @returns {{ name: string, from: [number, number, number], to: [number, number, number], uv: [number, number], overlay: [number, number], inflate: number, legacy?: [number, number] }[]}
     */
    static bodyParts(armWidth) {
        return [
            { name: 'rightLeg', from: [-4, 0, -2], to: [0, 12, 2], uv: [0, 16], overlay: [0, 32], inflate: 0.25 },
            { name: 'leftLeg', from: [0, 0, -2], to: [4, 12, 2], uv: [16, 48], overlay: [0, 48], inflate: 0.25, legacy: [0, 16] },
            { name: 'body', from: [-4, 12, -2], to: [4, 24, 2], uv: [16, 16], overlay: [16, 32], inflate: 0.25 },
            { name: 'rightArm', from: [-4 - armWidth, 12, -2], to: [-4, 24, 2], uv: [40, 16], overlay: [40, 32], inflate: 0.25 },
            { name: 'leftArm', from: [4, 12, -2], to: [4 + armWidth, 24, 2], uv: [32, 48], overlay: [48, 48], inflate: 0.25, legacy: [40, 16] },
            { name: 'head', from: [-4, 24, -4], to: [4, 32, 4], uv: [0, 0], overlay: [32, 0], inflate: 0.5 },
        ];
    }

    /**
     * The visible faces of a cuboid: each face's texture rect on the skin (box uv layout) and the model-space corners
     * where the texture's top-left, top-right and bottom-left end up. The bottom face is left out, as the camera
     * always looks down on the player.
     * @private
     * @param {[number, number, number]} from - The minimum corner.
     * @param {[number, number, number]} to - The maximum corner.
     * @param {[number, number]} uv - The box uv origin on the skin.
     * @param {[number, number, number]} size - The cuboid's size on the skin (width, height, depth), before inflation.
     * @returns {{ rect: [number, number, number, number], corners: [number, number, number][], normal: [number, number, number] }[]}
     */
    static cuboidFaces([x0, y0, z0], [x1, y1, z1], [u, v], [w, h, d]) {
        return [
            { rect: [u + d, v, w, d], corners: [[x0, y1, z0], [x1, y1, z0], [x0, y1, z1]], normal: [0, 1, 0] },
            { rect: [u, v + d, d, h], corners: [[x0, y1, z0], [x0, y1, z1], [x0, y0, z0]], normal: [-1, 0, 0] },
            { rect: [u + d, v + d, w, h], corners: [[x0, y1, z1], [x1, y1, z1], [x0, y0, z1]], normal: [0, 0, 1] },
            { rect: [u + d + w, v + d, d, h], corners: [[x1, y1, z1], [x1, y1, z0], [x1, y0, z1]], normal: [1, 0, 0] },
            { rect: [u + 2 * d + w, v + d, w, h], corners: [[x1, y1, z0], [x0, y1, z0], [x1, y0, z0]], normal: [0, 0, -1] },
        ];
    }

    /**
     * Rotates a model-space point by a yaw around the y axis, then a pitch around the x axis (the camera looking
     * down), and returns it in screen space (x right, y down) with its depth (higher is closer to the camera).
     * @private
     * @param {[number, number, number]} point - The point.
     * @param {number} yaw - The yaw in radians.
     * @param {number} pitch - The pitch in radians.
     * @returns {[number, number, number]} `[x, y, depth]`
     */
    static project([x, y, z], yaw, pitch) {
        const rx = x * Math.cos(yaw) + z * Math.sin(yaw);
        const rz = -x * Math.sin(yaw) + z * Math.cos(yaw);
        return [rx, -(y * Math.cos(pitch) - rz * Math.sin(pitch)), y * Math.sin(pitch) + rz * Math.cos(pitch)];
    }

    /**
     * Renders a whole player in 3D from a skin texture, slightly turned and seen from slightly above
     * ({@link BODY_YAW}, {@link BODY_HEAD_YAW}, {@link BODY_PITCH}). Base layers are drawn opaque with the second layer
     * on top, like the game. Legacy 64×32 skins mirror the right limbs and only draw the hat layer (see
     * {@link shouldDrawHat}).
     * @param {Buffer} skinBuffer - The skin PNG.
     * @param {boolean} slim - Whether the skin uses the slim (3px arm) model.
     * @returns {Promise<Canvas.Canvas>} A {@link BODY_WIDTH}×{@link BODY_HEIGHT} canvas with a transparent background.
     * @throws {Error} If the skin isn't 64×64 or 64×32.
     */
    static async renderBody(skinBuffer, slim) {
        const skin = await Canvas.loadImage(skinBuffer);
        if(skin.width !== 64 || (skin.height !== 64 && skin.height !== 32)) {
            throw new Error(`Unsupported skin size ${skin.width}x${skin.height}`);
        }
        const legacy = skin.height === 32;

        const source = new Canvas.Canvas(skin.width, skin.height);
        const sourceCtx = source.getContext('2d');
        sourceCtx.drawImage(skin, 0, 0);
        const drawHat = this.shouldDrawHat(sourceCtx, legacy);

        // The game renders base layers fully opaque
        const opaque = new Canvas.Canvas(skin.width, skin.height);
        const pixels = sourceCtx.getImageData(0, 0, skin.width, skin.height);
        for(let i = 3; i < pixels.data.length; i += 4) pixels.data[i] = 255;
        opaque.getContext('2d').putImageData(pixels, 0, 0);

        const pitch = this.BODY_PITCH * Math.PI / 180;
        const parts = [];
        for(const part of this.bodyParts(slim ? 3 : 4)) {
            const mirrored = legacy && !!part.legacy;
            const yaw = (this.BODY_YAW + (part.name === 'head' ? this.BODY_HEAD_YAW : 0)) * Math.PI / 180;
            const size = part.from.map((from, i) => part.to[i] - from);
            const layers = [{ image: opaque, uv: mirrored ? part.legacy : part.uv, inflate: 0 }];
            if(!legacy || (part.name === 'head' && drawHat)) layers.push({ image: source, uv: part.overlay, inflate: part.inflate });

            const faces = [];
            for(const layer of layers) {
                const from = part.from.map(c => c - layer.inflate);
                const to = part.to.map(c => c + layer.inflate);
                const centerX = (part.from[0] + part.to[0]) / 2;
                for(const face of this.cuboidFaces(from, to, layer.uv, size)) {
                    // Mirroring a legacy limb flips it around its own center, which also swaps its left and right faces
                    const corners = mirrored ? face.corners.map(([x, y, z]) => [2 * centerX - x, y, z]) : face.corners;
                    const normal = mirrored ? [-face.normal[0], face.normal[1], face.normal[2]] : face.normal;
                    if(this.project(normal, yaw, pitch)[2] <= 1e-6) continue;
                    faces.push({ image: layer.image, rect: face.rect, points: corners.map(c => this.project(c, yaw, pitch)) });
                }
            }
            const center = this.project(part.from.map((from, i) => (from + part.to[i]) / 2), yaw, pitch);
            parts.push({ depth: center[2], faces });
        }

        // Fit the model into the canvas
        const points = parts.flatMap(part => part.faces.flatMap(face => face.points));
        const minX = Math.min(...points.map(p => p[0])), maxX = Math.max(...points.map(p => p[0]));
        const minY = Math.min(...points.map(p => p[1])), maxY = Math.max(...points.map(p => p[1]));
        const scale = Math.min(this.BODY_WIDTH / (maxX - minX), this.BODY_HEIGHT / (maxY - minY));
        const offsetX = (this.BODY_WIDTH - (maxX - minX) * scale) / 2 - minX * scale;
        const offsetY = (this.BODY_HEIGHT - (maxY - minY) * scale) / 2 - minY * scale;

        const canvas = new Canvas.Canvas(this.BODY_WIDTH, this.BODY_HEIGHT);
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingEnabled = false;

        // Parts don't intersect, so drawing them back to front (and each part's base before its overlay) is enough
        parts.sort((a, b) => a.depth - b.depth);
        for(const { faces } of parts) {
            for(const { image, rect: [u, v, w, h], points: [p0, pu, pv] } of faces) {
                const [ax, ay] = [(pu[0] - p0[0]) * scale / w, (pu[1] - p0[1]) * scale / w];
                const [cx, cy] = [(pv[0] - p0[0]) * scale / h, (pv[1] - p0[1]) * scale / h];
                // Grow each face by half a screen pixel so neighbouring faces overlap instead of leaving seams
                const growU = Math.min(0.5 / (Math.hypot(ax, ay) || 1), 0.5);
                const growV = Math.min(0.5 / (Math.hypot(cx, cy) || 1), 0.5);
                ctx.setTransform(ax, ay, cx, cy, p0[0] * scale + offsetX - ax * u - cx * v, p0[1] * scale + offsetY - ay * u - cy * v);
                ctx.drawImage(image, u, v, w, h, u - growU, v - growV, w + 2 * growU, h + 2 * growV);
            }
        }
        ctx.resetTransform();

        return canvas;
    }
}
