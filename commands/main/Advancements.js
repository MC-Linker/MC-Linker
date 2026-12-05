import Discord, { time } from 'discord.js';
import path from 'node:path';
import { getComponent, getEmbed, ph, setCachedFooter } from '../../utilities/messages.js';
import * as utils from '../../utilities/utils.js';
import { getMinecraftData } from '../../utilities/utils.js';
import keys from '../../utilities/keys.js';
import { ProtocolError } from '../../structures/protocol/Protocol.js';
import * as d3 from 'd3-hierarchy';
import Canvas from 'skia-canvas';
import allAdvancements from '../../resources/data/advancements.json' with { type: 'json' };
import Command from '../../structures/Command.js';
import Pagination from '../../structures/helpers/Pagination.js';
import PlayerHeadRenderer from '../../structures/render/PlayerHeadRenderer.js';
import ItemRenderer from '../../structures/render/ItemRenderer.js';
import MinecraftAssetsManager from '../../structures/render/MinecraftAssetsManager.js';

export default class Advancements extends Command {

    _renderingConstants = {
        iconSize: 40,
        get frameSize() { return this.iconSize + 18; },
        framePadding: 10,
        imagePadding: 20,
    };

    constructor() {
        super({
            name: 'advancements',
            requiresUserIndex: 1,
            category: 'main',
        });
    }

    /**
     * @inheritdoc
     * @param interaction
     * @param client
     * @param {[string, UserResponse, boolean]} args - [0] The advancement category, [1] The resolved user, [2] Whether to show details.
     * @param server
     * @param logger
     */
    async run(interaction, client, args, server, logger) {
        const { iconSize, frameSize, framePadding, imagePadding } = this._renderingConstants;
        const mcData = getMinecraftData(server.version);
        let category = args[0];
        if(category === 'minecraft') category = 'story';
        const user = args[1];
        const showDetails = args[2];

        const amFile = await server.files.advancements(user.uuid);
        if(!await utils.handleProtocolResponse(amFile, server.protocol, interaction, {
            [ProtocolError.NOT_FOUND]: keys.api.command.warnings.could_not_download_user_files,
        }, { category: 'advancements' }, ph.colors())) return;
        const completedAdvancements = JSON.parse(amFile.data.toString());

        const treeData = this.getTreeData(category, completedAdvancements);

        const root = d3.hierarchy(treeData);
        const tree = d3.tree().nodeSize([frameSize + framePadding, frameSize + framePadding]).separation(() => 1);
        const treeResult = tree(root);

        // Find the minimum x value to shift everything to the positive (d3 trees are centered around 0)
        const min = treeResult.descendants().sort((a, b) => a.x - b.x)[0].x;

        //Flip x and y to make it horizontal and find dimensions
        let width = 0;
        let height = 0;

        for(const node of treeResult.descendants()) {
            [node.x, node.y] = [node.y, node.x - min];
            width = Math.max(width, node.x);
            height = Math.max(height, node.y);
        }

        const advancementCanvas = new Canvas.Canvas(width + frameSize / 2 + imagePadding * 2, height + frameSize / 2 + imagePadding * 2);
        const ctx = advancementCanvas.getContext('2d');
        ctx.imageSmoothingEnabled = false;

        // Tile background
        const assets = await MinecraftAssetsManager.getAssets(server.version, interaction);
        const guiTextures = path.join(assets, 'assets', 'minecraft', 'textures', 'gui');
        const advancementTextures = path.join(guiTextures, 'advancements');
        const backgroundPath = path.join(advancementTextures, 'backgrounds', 'stone.png');
        const background = await Canvas.loadImage(backgroundPath);
        ctx.scale(2, 2);
        ctx.fillStyle = ctx.createPattern(background, 'repeat');
        ctx.fillRect(0, 0, advancementCanvas.width, advancementCanvas.height);
        ctx.scale(0.5, 0.5); // Reset scale

        //Center tree
        const translateX = (frameSize + framePadding) / 2 + 0.5;
        const translateY = (advancementCanvas.height - height) / 2;
        ctx.translate(translateX, translateY);

        /** @type {object[]} */
        const advancementDataList = [];
        /** @type {Array<{ id: string, key: string, x: number, y: number }>} */
        const iconPlacements = [];
        // Draw tree
        for(const node of treeResult.descendants()) {
            // Draw connection
            ctx.beginPath();
            ctx.moveTo(node.x, node.y);
            ctx.lineTo(node.x + 29 + 3, node.y); // Move halfway to the next node

            for(const child of node.children ?? []) {
                ctx.moveTo(node.x + 29 + 3, node.y);
                if(node.children.length === 1) ctx.lineTo(child.x, child.y);
                else {
                    ctx.lineTo(node.x + 29 + 3, child.y);
                    ctx.lineTo(child.x, child.y);
                }

                //Draw outline of line
                ctx.strokeStyle = 'black';
                ctx.lineWidth = 7;
                ctx.stroke();

                //Draw line
                ctx.strokeStyle = 'white';
                ctx.lineWidth = 3;
                ctx.stroke();
            }

            //Draw frame
            const frame = await Canvas.loadImage(`./resources/images/advancements/${node.data.type ?? 'task'}_frame_${node.data.obtained ?? true ? 'obtained' : 'unobtained'}.png`);
            ctx.drawImage(frame, node.x - frameSize / 2, node.y - frameSize / 2, frameSize, frameSize);

            //Collect the icon for the batched render; composited later in this same (translated) space.
            iconPlacements.push({
                id: node.data.icon,
                key: ItemRenderer.imageKey(server.version, node.data.icon),
                x: node.x - iconSize / 2,
                y: node.y - iconSize / 2,
            });

            //Push advancement data
            /** @type {string[]} */
            const advancementCriteria = [];
            /** @type {string[]} */
            const advancementTimestamps = [];
            for(const [criteria, date] of Object.entries(node.data.criteria)) {
                let formattedCriteria = criteria.split(':').pop();
                formattedCriteria = mcData.itemsByName[formattedCriteria]?.displayName ?? utils.toTitleCase(formattedCriteria, true);

                advancementCriteria.push(formattedCriteria);
                advancementTimestamps.push(time(new Date(date)));
            }

            advancementDataList.push({
                ...node.data,
                criteria: advancementCriteria.join('\n'),
                timestamps: advancementTimestamps.join('\n'),
            });
        }

        if(iconPlacements.length) {
            const icons = await ItemRenderer.getItemImages(iconPlacements, server.version, interaction);

            for(const p of iconPlacements) {
                if(await icons.draw(ctx, p.key, p.x, p.y, iconSize)) continue;
                logger.debug(`Could not render icon ${p.id}. Applying text...`);
                utils.drawFittedText(ctx, mcData.itemsByName[p.id]?.displayName ?? p.id, p.x, p.y, iconSize, iconSize, { maxFontSize: 10 });
            }
        }

        const advancementsAttach = new Discord.AttachmentBuilder(
            await advancementCanvas.toBuffer('png'),
            { name: 'Advancements_Player.png', description: keys.commands.advancements.advancements_description },
        );
        const advancementsEmbed = getEmbed(keys.commands.advancements.success.final, { username: user.username });
        if(amFile.cached) setCachedFooter(advancementsEmbed);

        if(!showDetails) return await interaction.editReply({
            embeds: [advancementsEmbed],
            files: [advancementsAttach],
        });

        const paginationPages = await this.getAdvancementPages(advancementDataList, user, advancementsEmbed, advancementsAttach, mcData);
        const pagination = new Pagination(client, interaction, paginationPages, {
            showStartPageOnce: true,
            timeout: 60000 * 5, // 5 minutes
            highlightSelectedButton: false,
        });
        await pagination.start();
    }

    getTreeData(category, completedAdvancements) {
        function toNestedObject(advancement) {
            if(!advancement) return null;

            const completedAdvancement = completedAdvancements[`minecraft:${category}/${advancement.value}`];
            return {
                ...advancement,
                obtained: completedAdvancement?.done ?? false,
                children: advancement.children.map(c => toNestedObject(allAdvancements[category].find(a => a.value === c))),
                criteria: completedAdvancement?.criteria ?? [],
            };
        }

        return toNestedObject(allAdvancements[category].find(a => a.value === 'root'));
    }

    /**
     * Builds the detail pages shown behind the rendered advancement tree.
     * @param {Object[]} advancementDataList - The advancements drawn in the tree.
     * @param {{ username: string, uuid: ?string }} user - The player.
     * @param {Discord.EmbedBuilder} advancementsEmbed - The summary embed shown on every page.
     * @param {Discord.AttachmentBuilder} advancementsAttach - The rendered advancement tree image.
     * @param {import('minecraft-data').IndexedData} mcData - Minecraft data for the server version.
     * @returns {Promise<Object>} Pagination pages keyed by button custom id.
     * @throws {Error} If a page component or player avatar cannot be built.
     */
    async getAdvancementPages(advancementDataList, user, advancementsEmbed, advancementsAttach, mcData) {
        const { username } = user;
        const paginationPages = {};

        for(const advancement of advancementDataList) {
            const allPlaceholders = {
                advancement_name: advancement.name,
                advancement_description: advancement.description,
                advancement_criteria: advancement.criteria,
                advancement_timestamps: advancement.timestamps,
                advancement_value: advancement.value,
                advancement_type: utils.toTitleCase(advancement.type),
                advancement_icon: mcData.itemsByName[advancement.icon]?.displayName ?? utils.toTitleCase(advancement.icon, true),
                advancement_obtained: advancement.obtained ? keys.commands.advancements.acquired : keys.commands.advancements.not_acquired,
                username,
                user_icon: await PlayerHeadRenderer.getAvatarURL(username, user.uuid),
            };

            const advancementEmbed = getEmbed(keys.commands.advancements.success.details, allPlaceholders);
            const advancementButton = getComponent(keys.commands.advancements.success.details_button, allPlaceholders, { style: advancement.obtained ? 'Primary' : 'Secondary' });

            paginationPages[advancementButton.data.custom_id] = {
                button: advancementButton,
                options: {
                    embeds: [advancementsEmbed, advancementEmbed],
                },
            };
        }

        paginationPages['advancement_start'] = {
            startPage: true,
            options: {
                embeds: [advancementsEmbed],
                files: [advancementsAttach],
            },
        };

        return paginationPages;
    }
}
