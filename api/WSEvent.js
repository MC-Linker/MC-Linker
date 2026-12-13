import rootLogger from '../utilities/logger/Logger.js';
import features from '../utilities/logger/features.js';

/**
 * @template T Request Data Type
 */
export default class WSEvent {

    /**
     * @typedef {object} WSEventOptions
     * @property {string} event - The websocket event of this route.
     * @property {import('rate-limiter-flexible').RateLimiterMemory|((data: Object) => ?RateLimiterMemory)} rateLimiter - The rate limiter for this event or a function that returns a rate limiter based on the request data.
     * @property {boolean} [dispatchToGuildShard=true] - Whether this event should be dispatched to the shard owning the guild. Set to false for events that must run on shard 0 (e.g. VerifyUser).
     * @property {boolean} [ackEarly=false] - Whether to ack `{ status: 'success' }` right away instead of waiting for the event to finish and acking its response.
     */

    /**
     * @param {WSEventOptions} options - The options for this event.
     */
    constructor(options) {
        /**
         * The websocket event of this route.
         * @type {string}
         */
        this.event = options.event ?? null;

        /**
         * The rate limiter for this route or a function that returns a rate limiter based on the request data.
         * @type {import('rate-limiter-flexible').RateLimiterMemory|((data: Object) => ?RateLimiterMemory)}
         */
        this.rateLimiter = options.rateLimiter ?? null;

        /**
         * Whether this event should be dispatched to the shard owning the guild.
         * @type {boolean}
         */
        this.dispatchToGuildShard = options.dispatchToGuildShard ?? true;

        /**
         * Whether to ack right away instead of after the event finished.
         * @type {boolean}
         */
        this.ackEarly = options.ackEarly ?? false;
    }

    /**
     * Handles a WS event. Creates a child logger and delegates to {@link run}.
     * @param {Object} data - The data sent with the request.
     * @param {ServerConnection} server - The server the event is sent to.
     * @param {MCLinker} client - The MCLinker client.
     * @returns {?object|void|Promise<object|void>}
     */
    execute(data, server, client) {
        const logger = rootLogger.child({
            feature: features.api.events[this.event],
            guildId: server?.id,
        }, { track: false });

        return this.run(data, server, client, logger);
    }

    /**
     * Cheap check that runs on shard 0 before the event is dispatched to the guild shard.
     * Return false to drop the event without dispatching it.
     * @param {T} data - The data sent with the request.
     * @param {ServerConnection} server - The server the event is sent to.
     * @returns {boolean|Promise<boolean>}
     */
    shouldDispatch(data, server) {
        return true;
    }

    /**
     * Implements the WS event's specific logic.
     * @param {T} data - The data sent with the request.
     * @param {?ServerConnection} server - The server the event is sent to.
     * @param {MCLinker} client - The MCLinker client.
     * @param {import('pino').Logger} logger - A child logger bound to this execution.
     * @returns {?ProtocolResponse|void|Promise<ProtocolResponse|void>}
     * @abstract
     */
    run(data, server, client, logger) {
        throw new Error(`The run method has not been implemented for the ${this.event} event.`);
    }
}
