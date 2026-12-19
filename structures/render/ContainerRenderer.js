import Canvas from 'skia-canvas';
import path from 'node:path';
import fs from 'fs-extra';
import { drawFittedText, drawMinecraftNumber } from '../../utilities/utils.js';
import rootLogger from '../../utilities/logger/Logger.js';
import features from '../../utilities/logger/features.js';
import { trackError } from '../analytics/AnalyticsCollector.js';
import AssetsManager from './MinecraftAssetsManager.js';
import ItemRenderer from './ItemRenderer.js';

const logger = rootLogger.child({ feature: features.structures.render.containerRenderer });

/**
 * Composites Minecraft container images (player inventory, shulker boxes) onto a canvas.
 * Item icons are 3D models from the server's version assets, obtained via {@link ItemRenderer.getItemImages}.
 */
export default class ContainerRenderer {

    /**
     * @typedef {object} ContainerRenderOptions
     * @property {(item: object, index: number) => void} [loopCode] - Runs per slotted item (e.g. to build a button per item).
     * @property {import('minecraft-data').IndexedData} mcData - Minecraft data for the server version.
     * @property {import('../../utilities/logger/Logger.js').default} [logger] - Per-execution child logger.
     */
    /** @typedef {{ canvas: Canvas.Canvas, ctx: Canvas.CanvasRenderingContext2D }} RenderedContainer - A rendered container canvas and its context. */

    static SLOT_ICON_SIZE = 32;
    /** Bundled backgrounds, used when the version's assets can't be loaded. */
    static INVENTORY_BACKGROUND = './resources/images/containers/inventory_blank.png';
    static SHULKER_BACKGROUND = './resources/images/containers/shulker_blank.png';
    /** The game's container textures are 256×256 sheets with the 176×166 GUI in the top left; we render them at 2×. */
    static GUI_SIZE = [176, 166];
    static GUI_SCALE = 2;
    /** Container titles, drawn by the game itself (the textures have none) at (8, 6) and (8, 72) in GUI pixels. */
    static TITLE_COLOR = '#404040';
    /** Placeholder sprite names for the armor and offhand slots, drawn only while the slot is empty. */
    static PLACEHOLDER_SLOTS = { 5: 'helmet', 6: 'chestplate', 7: 'leggings', 8: 'boots', 45: 'shield' };
    /**
     * Where a version keeps its placeholder sprites, newest layout first: gui sprites (1.20.2+), then the item
     * textures of 1.13–1.20.1, then the pre-flattening `items` folder.
     */
    static PLACEHOLDER_PATHS = [
        name => `textures/gui/sprites/container/slot/${name}.png`,
        name => `textures/item/empty_armor_slot_${name}.png`,
        name => `textures/items/empty_armor_slot_${name}.png`,
    ];

    /**
     * Loaded container backgrounds and placeholder sprites per assets directory, keyed `<dir>:<name>`. `null` marks a
     * texture the version doesn't have.
     * @private
     * @type {Map<string, ?Canvas.Image>}
     */
    static textureCache = new Map();

    mainInvSlotCoords = {
        9: [16, 168],
        10: [52, 168],
        11: [88, 168],
        12: [124, 168],
        13: [160, 168],
        14: [196, 168],
        15: [232, 168],
        16: [268, 168],
        17: [304, 168],
        18: [16, 204],
        19: [52, 204],
        20: [88, 204],
        21: [124, 204],
        22: [160, 204],
        23: [196, 204],
        24: [232, 204],
        25: [268, 204],
        26: [304, 204],
        27: [16, 240],
        28: [52, 240],
        29: [88, 240],
        30: [124, 240],
        31: [160, 240],
        32: [196, 240],
        33: [232, 240],
        34: [268, 240],
        35: [304, 240],
    };

    hotbarSlotCoords = {
        36: [16, 284],
        37: [52, 284],
        38: [88, 284],
        39: [124, 284],
        40: [160, 284],
        41: [196, 284],
        42: [232, 284],
        43: [268, 284],
        44: [304, 284],
    };

    armorSlotCoords = {
        5: [16, 16],
        6: [16, 52],
        7: [16, 88],
        8: [16, 124],
        45: [154, 124],
    };

    //Construct shulkerSlotCoords from player inventory
    shulkerSlotCoords = Object.assign(
        //Move mainInvSlotCoords up by 132 and decrease slot number by 9
        Object.fromEntries(Object.entries(this.mainInvSlotCoords)
            .map(([slot, [x, y]]) => [slot - 9, [x, y - 132]])),
        //Increase slot numbers by 18
        Object.fromEntries(Object.entries(Object.assign({}, this.mainInvSlotCoords, this.hotbarSlotCoords))
            .map(([slot, [x, y]]) => [+slot + 18, [x, y]])),
    );

    /**
     * @param {string} version - The server's Minecraft version; the renderer downloads/prepares its assets itself.
     * @param {(import('discord.js').BaseInteraction & import('../../types/TranslatedResponses.js').TranslatedResponses)} [interaction] - Deferred interaction, edited with a "downloading assets" step embed on the first render of an uncached version.
     */
    constructor(version, interaction = null) {
        /** @type {string} */
        this.version = version;
        /** @type {?(import('discord.js').BaseInteraction & import('../../types/TranslatedResponses.js').TranslatedResponses)} */
        this.interaction = interaction;
    }

    /**
     * Renders the full player inventory (main inventory + armor + hotbar).
     * @param {object[]} items - Inventory items (network-slot normalized).
     * @param {ContainerRenderOptions} options - Render options.
     * @returns {Promise<RenderedContainer>} The rendered canvas and its context.
     * @throws {Error} If the version's assets can't be downloaded/prepared.
     */
    async renderInventory(items, options) {
        const slotCoords = Object.assign({}, this.mainInvSlotCoords, this.armorSlotCoords, this.hotbarSlotCoords);
        const { canvas, ctx } = await this._renderContainer('inventory', items, slotCoords, options);
        await this._drawPlaceholders(ctx, items);
        return { canvas, ctx };
    }

    /**
     * Renders a shulker box's contents (shulker inventory + surrounding player inventory preview).
     * @param {object[]} items - Shulker + inventory items (shulker-slot normalized).
     * @param {ContainerRenderOptions} options - Render options.
     * @returns {Promise<RenderedContainer>} The rendered canvas and its context.
     * @throws {Error} If the version's assets can't be downloaded/prepared.
     */
    async renderShulker(items, options) {
        return this._renderContainer('shulker_box', items, this.shulkerSlotCoords, options);
    }

    /**
     * Draws a container background and its items onto a canvas. All renderable items are drawn in a single
     * batched GPU pass; items that fail render as fitted text in their slot. Item counts, durability bars
     * and the per-item `loopCode` are then drawn on top.
     * @private
     * @param {'inventory'|'shulker_box'} container - The container, named like its texture in the game's assets.
     * @param {object[]} items - The items to draw, each with `slot`, `id`, `count`, optional `tag`/`components`.
     * @param {{ [slot: number]: [number, number] }} slotCoords - Slot → top-left coordinate map.
     * @param {ContainerRenderOptions} options - Render options.
     * @returns {Promise<RenderedContainer>} The rendered canvas and its context.
     * @throws {Error} If the version's assets can't be downloaded/prepared.
     */
    async _renderContainer(container, items, slotCoords, { loopCode = () => {}, mcData, logger = null } = {}) {
        const canvas = await this._drawBackground(container);
        const ctx = canvas.getContext('2d');

        // Collect slotted items, and a spec per renderable item (getItemImages dedupes).
        /** @type {Array<{ item: object, index: number, x: number, y: number, itemId: string, key: ?string }>} */
        const slotted = [];
        /** @type {Array<{ id: string, components?: Object }>} */
        const specs = [];
        for(let i = 0; i < items.length; i++) {
            const [x, y] = slotCoords[items[i].slot] ?? [];
            if(!x || !y) continue; //Skip modded/unknown slots

            const itemId = items[i].id.split(':').pop();
            const components = itemId === 'air' ? undefined : this._appearanceComponents(items[i]);
            const key = itemId === 'air' ? null : ItemRenderer.imageKey(this.version, items[i].id, components);
            slotted.push({ item: items[i], index: i, x, y, itemId, key });

            if(key) specs.push({ id: items[i].id, components });
        }

        const itemImages = await ItemRenderer.getItemImages(specs, this.version, this.interaction);

        for(const { item, index, x, y, itemId, key } of slotted) {
            if(itemId !== 'air' && !await itemImages.draw(ctx, key, x, y, ContainerRenderer.SLOT_ICON_SIZE)) {
                logger?.debug(`Could not render item ${itemId}. Applying text...`);
                drawFittedText(ctx, mcData.itemsByName[itemId]?.displayName ?? itemId, x, y, ContainerRenderer.SLOT_ICON_SIZE, ContainerRenderer.SLOT_ICON_SIZE, { maxFontSize: 9 });
            }

            const count = item.count;
            if(count > 1) this._drawCount(ctx, count, x, y);

            // Before 1.13 the damage is stored on the item itself
            const damage = item.components?.['minecraft:damage'] ?? item.tag?.Damage ?? item.Damage;
            const maxDurability = mcData.itemsByName[itemId]?.maxDurability;
            if(damage > 0 && maxDurability) this._drawDurabilityBar(ctx, damage, maxDurability, x, y);

            loopCode(item, index);
        }

        return { canvas, ctx };
    }

    /**
     * Draws an item's stack size like the game: right-aligned so the last digit ends at the item's right edge, 9 GUI
     * pixels down, white with a 1px shadow (`GuiGraphics#renderItemDecorations`).
     * @private
     * @param {Canvas.CanvasRenderingContext2D} ctx - The container's context.
     * @param {number} count - The stack size.
     * @param {number} x - The item's left edge.
     * @param {number} y - The item's top edge.
     */
    _drawCount(ctx, count, x, y) {
        const scale = ContainerRenderer.GUI_SCALE;
        const text = String(count);
        // Font digits are 5×7 px with a 6 px advance; the game draws the text at x + 19 - 2 - width
        const textWidth = text.length * 6;
        drawMinecraftNumber(ctx, text, x + (17 - textWidth) * scale, y + 9 * scale, 5 * scale, 7 * scale);
    }

    /**
     * Draws an item's durability bar like the game: a 13×2 black bar 2 GUI pixels in and 13 down, with the remaining
     * durability as a 1px line on top, its hue going from green (full) to red (`ItemStack#getBarWidth/getBarColor`).
     * @private
     * @param {Canvas.CanvasRenderingContext2D} ctx - The container's context.
     * @param {number} damage - The item's damage.
     * @param {number} maxDurability - The item's max durability.
     * @param {number} x - The item's left edge.
     * @param {number} y - The item's top edge.
     */
    _drawDurabilityBar(ctx, damage, maxDurability, x, y) {
        const scale = ContainerRenderer.GUI_SCALE;
        const barWidth = Math.min(Math.max(Math.round(13 - damage * 13 / maxDurability), 0), 13);
        const hue = Math.max(0, (maxDurability - damage) / maxDurability) / 3;

        ctx.fillStyle = '#000000';
        ctx.fillRect(x + 2 * scale, y + 13 * scale, 13 * scale, 2 * scale);
        ctx.fillStyle = `hsl(${hue * 360}, 100%, 50%)`;
        ctx.fillRect(x + 2 * scale, y + 13 * scale, barWidth * scale, scale);
    }

    /**
     * Draws the container's background from the version's own GUI texture, so it matches the server's version. Falls
     * back to the bundled image when the assets can't be loaded.
     * @private
     * @param {'inventory'|'shulker_box'} container - The container.
     * @returns {Promise<Canvas.Canvas>} A canvas with the background drawn.
     * @throws {Error} If the background texture (or, without assets, the bundled background) can't be decoded.
     */
    async _drawBackground(container) {
        const [width, height] = ContainerRenderer.GUI_SIZE.map(size => size * ContainerRenderer.GUI_SCALE);
        const canvas = new Canvas.Canvas(width, height);
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingEnabled = false;

        const texture = await this._loadTexture(`container:${container}`, [`textures/gui/container/${container}.png`]);
        if(!texture) {
            const fallback = container === 'inventory' ? ContainerRenderer.INVENTORY_BACKGROUND : ContainerRenderer.SHULKER_BACKGROUND;
            ctx.drawImage(await Canvas.loadImage(fallback), 0, 0, width, height);
            return canvas;
        }

        // Resource packs can ship the sheet at a higher resolution
        const sheetScale = texture.width / 256;
        const [guiWidth, guiHeight] = ContainerRenderer.GUI_SIZE;
        ctx.drawImage(texture, 0, 0, guiWidth * sheetScale, guiHeight * sheetScale, 0, 0, width, height);

        if(container === 'shulker_box') {
            ctx.font = `${8 * ContainerRenderer.GUI_SCALE}px Minecraft`;
            ctx.fillStyle = ContainerRenderer.TITLE_COLOR;
            ctx.textBaseline = 'top';
            ctx.fillText('Shulker Box', 8 * ContainerRenderer.GUI_SCALE, 6 * ContainerRenderer.GUI_SCALE);
            ctx.fillText('Inventory', 8 * ContainerRenderer.GUI_SCALE, 72 * ContainerRenderer.GUI_SCALE);
        }
        return canvas;
    }

    /**
     * Draws the armor and offhand placeholder icons into the slots that hold no item, like the game does.
     * @private
     * @param {Canvas.CanvasRenderingContext2D} ctx - The inventory's context.
     * @param {object[]} items - The inventory items.
     * @returns {Promise<void>}
     * @throws {Error} If a placeholder texture can't be decoded.
     */
    async _drawPlaceholders(ctx, items) {
        const filled = new Set(items.filter(item => item.id.split(':').pop() !== 'air').map(item => item.slot));
        for(const [slot, name] of Object.entries(ContainerRenderer.PLACEHOLDER_SLOTS)) {
            if(filled.has(+slot)) continue;
            const sprite = await this._loadTexture(`placeholder:${name}`, ContainerRenderer.PLACEHOLDER_PATHS.map(toPath => toPath(name)));
            const [x, y] = this.armorSlotCoords[slot];
            if(sprite) ctx.drawImage(sprite, x, y, ContainerRenderer.SLOT_ICON_SIZE, ContainerRenderer.SLOT_ICON_SIZE);
        }
    }

    /**
     * Loads the first existing texture of the given candidates from the version's assets, cached per version.
     * @private
     * @param {string} name - The cache name of the texture.
     * @param {string[]} candidates - Texture paths relative to `assets/minecraft/`, in order of preference.
     * @returns {Promise<?Canvas.Image>} The texture, or `null` if none exists or the assets can't be loaded.
     * @throws {Error} If a texture file exists but can't be decoded.
     */
    async _loadTexture(name, candidates) {
        let dir;
        try {
            dir = await AssetsManager.getAssets(this.version, this.interaction);
        }
        catch(err) {
            trackError('unhandled', 'containerRenderer', null, null, err, `Could not load assets for version ${this.version}, using bundled textures`, logger);
            return null;
        }

        const key = `${dir}:${name}`;
        if(ContainerRenderer.textureCache.has(key)) return ContainerRenderer.textureCache.get(key);

        let texture = null;
        for(const candidate of candidates) {
            const file = path.join(dir, 'assets/minecraft', candidate);
            if(!await fs.pathExists(file)) continue;
            texture = await Canvas.loadImage(file);
            break;
        }
        ContainerRenderer.textureCache.set(key, texture);
        return texture;
    }

    /**
     * Builds the item components that change how an item looks (potion tint, dye color, enchantment glint, armor
     * trim) from either modern components (1.20.5+) or legacy item NBT, so the renderer draws the item like the game.
     * Only these are passed on, since every distinct component set is rendered and cached separately.
     * @private
     * @param {object} item - The inventory item (`components`/`tag`).
     * @returns {Object|undefined} The components, or `undefined` if none affect the look.
     */
    _appearanceComponents(item) {
        const components = item.components ?? {};
        const tag = item.tag ?? {};
        const result = {};

        const potion = components['minecraft:potion_contents']?.potion ?? tag.Potion;
        if(potion) result['minecraft:potion_contents'] = { potion: potion.includes(':') ? potion : `minecraft:${potion}` };

        const dye = components['minecraft:dyed_color'] ?? tag.display?.color;
        const rgb = typeof dye === 'object' ? dye?.rgb : dye;
        if(typeof rgb === 'number') result['minecraft:dyed_color'] = rgb;

        const hasEnchantments = enchantments => {
            const levels = enchantments?.levels ?? enchantments;
            return Array.isArray(levels) ? levels.length > 0 : !!levels && Object.keys(levels).length > 0;
        };
        const glintOverride = components['minecraft:enchantment_glint_override'];
        if(glintOverride !== undefined) result['minecraft:enchantment_glint_override'] = glintOverride;
        // Pre-1.13 NBT names the list `ench`
        else if([components['minecraft:enchantments'], components['minecraft:stored_enchantments'], tag.Enchantments, tag.StoredEnchantments, tag.ench].some(hasEnchantments))
            result['minecraft:enchantment_glint_override'] = true;

        const trim = components['minecraft:trim'] ?? tag.Trim;
        if(trim?.material && trim?.pattern) result['minecraft:trim'] = { material: trim.material, pattern: trim.pattern };

        return Object.keys(result).length ? result : undefined;
    }
}
