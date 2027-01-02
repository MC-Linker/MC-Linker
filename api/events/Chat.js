import { RateLimiterMemory } from 'rate-limiter-flexible';
import WSEvent from '../WSEvent.js';
import keys from '../../utilities/keys.js';
import { parseMentions, searchAdvancements } from '../../utilities/utils.js';
import PlayerSkinRenderer from '../../structures/render/PlayerSkinRenderer.js';
import { addPh, getEmbed } from '../../utilities/messages.js';
import ChatDispatchHandler from './chat-handlers/ChatDispatchHandler.js';
import WebhookPoolManager from './chat-handlers/WebhookPoolManager.js';
import WebhookResolver from './chat-handlers/WebhookResolver.js';
import ChatQueueProcessor from './chat-handlers/ChatQueueProcessor.js';
import ChatMonitor from './chat-handlers/ChatMonitor.js';
import {
    DISPATCH_HIGH_LOAD_ENTER_THRESHOLD,
    DISPATCH_HIGH_LOAD_EXIT_THRESHOLD,
    DISPATCH_HIGH_LOAD_SUMMARY_INTERVAL_MS,
} from './chat-handlers/ChatConstants.js';

const COMMAND_TYPES = ['player_command', 'console_command', 'block_command'];
// Machine-generated command events, which can arrive far faster than Discord can show them
const RATE_LIMITED_TYPES = ['console_command', 'block_command'];

/**
 * @typedef {Object} ChatRequest
 * @property {'chat'|'console'|'join'|'quit'|'death'|'advancement'|'player_command'|'console_command'|'block_command'|'start'|'close'} type
 * @property {string} message
 * @property {string} [player] - Required for type 'chat', 'join', 'quit', 'death', 'advancement', 'player_command'
 */

export default class Chat extends WSEvent {

    /** @type {ChatDispatchHandler} */
    dispatchHandler;

    /** @type {WebhookPoolManager} */
    poolManager;

    /** @type {WebhookResolver} */
    resolver;

    /** @type {ChatQueueProcessor} */
    queueProcessor;

    /** @type {ChatMonitor} */
    monitor;

    constructor() {
        super({
            event: 'chat',
            ackEarly: true, // Busiest event: the plugin doesn't need the result, so don't wait for the guild shard
        });

        this.monitor = new ChatMonitor();
        this.poolManager = new WebhookPoolManager();

        this.resolver = new WebhookResolver({
            poolManager: this.poolManager,
            monitor: this.monitor,
        });

        this.queueProcessor = new ChatQueueProcessor({
            resolver: this.resolver,
            poolManager: this.poolManager,
            monitor: this.monitor,
        });

        this.dispatchHandler = new ChatDispatchHandler({
            batchThreshold: 5,
            highLoadEnterThreshold: DISPATCH_HIGH_LOAD_ENTER_THRESHOLD,
            highLoadExitThreshold: DISPATCH_HIGH_LOAD_EXIT_THRESHOLD,
            highLoadSummaryIntervalMs: DISPATCH_HIGH_LOAD_SUMMARY_INTERVAL_MS,
            onProcess: this.queueProcessor.processDispatchQueue.bind(this.queueProcessor),
            onHighLoadSkipped: this.queueProcessor.handleHighLoadSkipped.bind(this.queueProcessor),
        });

        // Back-patch references that require circular wiring
        this.poolManager.dispatchHandler = this.dispatchHandler;
        this.poolManager.lastConsoleMessages = this.queueProcessor.lastConsoleMessages;
        this.poolManager.monitor = this.monitor;
        this.monitor.dispatchHandler = this.dispatchHandler;
    }

    /**
     * Per-server limit for console and command block events. Repeating command blocks can fire 20 times per second each.
     * @type {RateLimiterMemory}
     */
    commandRateLimiter = new RateLimiterMemory({ points: 5, duration: 1 });

    /**
     * @inheritdoc
     * @param {ChatRequest} data - The request data.
     * @param {ServerConnection} server
     */
    async shouldDispatch(data, server) {
        const { type } = data;
        if(!server.chatChannels.some(c => c.types.includes(type))) return false;

        if(COMMAND_TYPES.includes(type)) {
            if(server.settings.isFilteredCommand(data.message ?? '')) return false;
        }

        if(RATE_LIMITED_TYPES.includes(type)) {
            try {
                await this.commandRateLimiter.consume(server.id);
            }
            catch {
                return false;
            }
        }
        return true;
    }

    /**
     * @inheritdoc
     * @param {ChatRequest} data - The request data.
     * @param server
     * @param client
     * @param logger
     */
    async run(data, server, client, logger) {
        this.queueProcessor.client ??= client;
        this.monitor.recordIncoming();

        const { type, player, uuid } = data;
        const message = data.message ?? '';

        const channels = server.chatChannels.filter(c => c.types.includes(type));
        if(channels.length === 0) return; //No channels to send to

        //Check whether command is blocked
        if(COMMAND_TYPES.includes(type) && server.settings.isFilteredCommand(message)) return;

        const guildId = server.id;
        const authorURL = player ? await this.monitor.track('avatarURL', () => PlayerSkinRenderer.getAvatarURL(player, uuid)) : null;

        const placeholders = { username: player, author_url: authorURL, message };

        //Add special placeholders for advancements
        if(type === 'advancement') {
            if(message.startsWith('minecraft:recipes')) return; //Dont process recipes

            const [category, id] = message.replace('minecraft:', '').split('/');
            const advancement = searchAdvancements(id, category, false, true, 1)[0];

            if(!advancement) return; // Advancement not found

            const advancementTitle = advancement?.name ?? message;
            const advancementDesc = advancement?.description ?? keys.common.no_description_available;

            // Add placeholder to argPlaceholder so it can be used later
            placeholders.advancement_title = advancementTitle;
            placeholders.advancement_description = advancementDesc;
        }
        else if(type === 'death' && (!message || message === '')) placeholders.message = addPh(keys.api.plugin.success.default_death_message, placeholders);

        const guild = await this.monitor.track('guilds.fetch', () => client.guilds.fetch(guildId).catch(() => null));
        if(!guild) return;

        const isChat = type === 'chat';
        const isConsole = type === 'console';

        if((isChat || isConsole) && !message) return;
        if(isChat && !this.poolManager.isUnderHighLoad(channels)) placeholders.message = await this.monitor.track('parseMentions', () => parseMentions(placeholders.message, guild));

        const mode = isChat ? 'chat' : isConsole ? 'console' : 'embed';
        const chatEmbed = !isChat && !isConsole ? getEmbed(keys.api.plugin.success.messages[type], placeholders, { 'timestamp_now': Date.now() }) : null;

        for(const channel of channels) {
            if(!channel.webhooks) {
                // Channel has no webhooks array at all (outdated plugin data) — skip entirely
                continue;
            }

            logger.debug({ guildId: server.id }, `Enqueue ${mode} payload for channel ${channel.id}`);
            this.monitor.recordEnqueue();

            const base = { serverId: server.id, guildId, channelId: channel.id };

            if(isChat) {
                this.dispatchHandler.enqueue(channel.id, {
                    ...base,
                    kind: 'chat',
                    player,
                    authorURL,
                    message: placeholders.message,
                });
            }
            else if(isConsole) {this.dispatchHandler.enqueue(channel.id, { ...base, kind: 'console', raw: message });}
            else {this.dispatchHandler.enqueue(channel.id, { ...base, kind: 'embed', embed: chatEmbed });}
        }
    }
}
