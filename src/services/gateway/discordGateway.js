// P5.2 persistent Discord Gateway (WebSocket), shared by the same GatewayCore
// used by HTTP Interactions and LINE. The socket implementation is injectable so
// protocol tests use MockWebSocket and never touch Discord.
//
// Discord gateway protocol:
//   HELLO(10) -> IDENTIFY(2) or RESUME(6) -> READY/RESUMED
//   heartbeat(1) / ACK(11), reconnect(7), invalid session(9), dispatch(0).
const DEFAULT_INTENTS = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15); // GUILDS, GUILD_MESSAGES, DIRECT_MESSAGES, MESSAGE_CONTENT

function gatewayError(status, code, message, extra = {}) {
    return Object.assign(new Error(message), { status, code, ...extra });
}

function bind(socket, event, handler) {
    if (typeof socket.addEventListener === 'function') socket.addEventListener(event, handler);
    else socket[`on${event}`] = handler;
}

function rawData(value) {
    if (typeof value === 'string') return value;
    if (Buffer.isBuffer(value)) return value.toString('utf8');
    if (value instanceof ArrayBuffer) return Buffer.from(value).toString('utf8');
    if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('utf8');
    return String(value);
}

class DiscordGateway {
    constructor({
        token,
        core,
        transport,
        WebSocketImpl = globalThis.WebSocket,
        intents = DEFAULT_INTENTS,
        gatewayUrl = 'wss://gateway.discord.gg/?v=10&encoding=json',
        applicationId = process.env.DISCORD_APPLICATION_ID || null,
        reconnectBaseMs = 1000,
        reconnectMaxMs = 30000,
        logger = console,
        now = () => Date.now(),
        random = Math.random,
        identifyProperties = { os: process.platform, browser: 'today-ai', device: 'today-ai' }
    } = {}) {
        if (!token) throw gatewayError(503, 'GATEWAY_NOT_CONFIGURED', 'DISCORD_BOT_TOKEN is required');
        if (!core) throw gatewayError(500, 'GATEWAY_CORE_REQUIRED', 'GatewayCore is required');
        if (typeof WebSocketImpl !== 'function') {
            throw gatewayError(503, 'GATEWAY_WEBSOCKET_UNAVAILABLE', 'This Node.js runtime has no WebSocket implementation');
        }
        this.token = token;
        this.core = core;
        this.transport = transport;
        this.WebSocketImpl = WebSocketImpl;
        this.intents = intents;
        this.gatewayUrl = gatewayUrl;
        this.applicationId = applicationId || null;
        this.reconnectBaseMs = reconnectBaseMs;
        this.reconnectMaxMs = reconnectMaxMs;
        this.logger = logger;
        this.now = now;
        this.random = random;
        this.identifyProperties = identifyProperties;

        this.socket = null;
        this.state = 'idle';
        this.sessionId = null;
        this.resumeGatewayUrl = null;
        this.seq = null;
        this.botUserId = null;
        this.acked = true;
        this.heartbeatTimer = null;
        this.reconnectTimer = null;
        this.reconnectAttempts = 0;
        this.lastHeartbeatAt = null;
        this.lastEventAt = null;
        this.lastError = null;
        this.connectedAt = null;
        this.stopped = true;
        this.blockedReason = null;
        this.stats = { events: 0, messages: 0, interactions: 0, heartbeats: 0, reconnects: 0, duplicates: 0 };
    }

    async start() {
        if (!this.stopped) return this.health();
        this.stopped = false;
        this.blockedReason = null;
        this._connect(true);
        return this.health();
    }

    async stop() {
        this.stopped = true;
        this._clearTimers();
        this.state = 'stopped';
        if (this.socket) {
            try {
                if (typeof this.socket.close === 'function') this.socket.close(1000, 'shutdown');
            } catch { /* already closed */ }
        }
        this.socket = null;
        return this.health();
    }

    health() {
        return {
            state: this.state,
            configured: !!this.token,
            session: this.sessionId,
            sequence: this.seq,
            botUserId: this.botUserId,
            lastHeartbeatAt: this.lastHeartbeatAt,
            reconnectCount: this.stats.reconnects,
            reconnectAttempts: this.reconnectAttempts,
            lastError: this.lastError,
            blockedReason: this.blockedReason,
            connectedAt: this.connectedAt,
            lastEventAt: this.lastEventAt,
            intents: this.intents,
            stats: { ...this.stats }
        };
    }

    _connect(resume = false) {
        if (this.stopped) return;
        this.state = resume && this.sessionId ? 'resuming' : 'connecting';
        const url = resume && this.sessionId && this.resumeGatewayUrl
            ? this.resumeGatewayUrl
            : this.gatewayUrl;
        let socket;
        try {
            socket = new this.WebSocketImpl(url);
        } catch (error) {
            this.lastError = error.message;
            this._scheduleReconnect(resume);
            return;
        }
        this.socket = socket;
        bind(socket, 'open', () => {
            if (this.socket !== socket) return;
            this.state = 'open';
            this.connectedAt = new Date(this.now()).toISOString();
        });
        bind(socket, 'message', (event) => {
            if (this.socket !== socket) return;
            this._onMessage(event && event.data !== undefined ? event.data : event);
        });
        bind(socket, 'error', (event) => {
            if (this.socket !== socket) return;
            this.lastError = (event && (event.message || event.error && event.error.message)) || 'gateway socket error';
        });
        bind(socket, 'close', (event) => {
            if (this.socket !== socket) return;
            this.socket = null;
            this._clearHeartbeat();
            if (this.stopped) { this.state = 'stopped'; return; }
            const code = event && event.code;
            this.state = 'disconnected';
            if (code === 4013 || code === 4014) {
                this.blockedReason = code === 4014 ? 'MESSAGE_CONTENT_INTENT_REQUIRED' : 'INVALID_GATEWAY_INTENTS';
                this.lastError = this.blockedReason;
                this.state = 'blocked';
                return;
            }
            if (code === 4004) {
                this.blockedReason = 'INVALID_BOT_TOKEN';
                this.lastError = this.blockedReason;
                this.state = 'blocked';
                return;
            }
            this._scheduleReconnect(!!this.sessionId);
        });
    }

    _onMessage(raw) {
        let payload;
        try { payload = JSON.parse(rawData(raw)); } catch {
            this.lastError = 'invalid gateway payload';
            return;
        }
        this.lastEventAt = new Date(this.now()).toISOString();
        if (typeof payload.s === 'number') this.seq = payload.s;

        switch (payload.op) {
            case 10: // HELLO
                this._startHeartbeat(payload.d && payload.d.heartbeat_interval);
                if (this.sessionId) this._resume();
                else this._identify();
                break;
            case 11: // HEARTBEAT_ACK
                this.acked = true;
                break;
            case 1: // HEARTBEAT request
                this._sendHeartbeat();
                break;
            case 7: // RECONNECT
                this._reconnect(true);
                break;
            case 9: { // INVALID_SESSION
                const resumable = !!(payload.d);
                if (!resumable) {
                    this.sessionId = null;
                    this.resumeGatewayUrl = null;
                    this.seq = null;
                }
                this._reconnect(resumable);
                break;
            }
            case 0:
                this._dispatch(payload.t, payload.d);
                break;
            default:
                break;
        }
    }

    _identify() {
        this.state = 'identifying';
        this._send(2, {
            token: this.token,
            intents: this.intents,
            properties: this.identifyProperties
        });
    }

    _resume() {
        this.state = 'resuming';
        this._send(6, {
            token: this.token,
            session_id: this.sessionId,
            seq: this.seq
        });
    }

    _startHeartbeat(interval) {
        this._clearHeartbeat();
        const ms = Number.isFinite(interval) && interval > 0 ? interval : 41250;
        this.acked = true;
        this.heartbeatTimer = setInterval(() => {
            if (!this.acked) {
                this.lastError = 'heartbeat ACK timeout';
                this._reconnect(true);
                return;
            }
            this.acked = false;
            this._sendHeartbeat();
        }, ms);
        if (this.heartbeatTimer.unref) this.heartbeatTimer.unref();
    }

    _sendHeartbeat() {
        this._send(1, this.seq);
        this.stats.heartbeats += 1;
        this.lastHeartbeatAt = new Date(this.now()).toISOString();
    }

    _send(op, d) {
        if (!this.socket) return false;
        try {
            this.socket.send(JSON.stringify({ op, d }));
            return true;
        } catch (error) {
            this.lastError = error.message;
            return false;
        }
    }

    _reconnect(resume) {
        if (this.stopped) return;
        this._clearHeartbeat();
        if (this.socket) {
            try { this.socket.close(4000, 'reconnect'); } catch { /* closed */ }
            this.socket = null;
        }
        this._scheduleReconnect(resume);
    }

    _scheduleReconnect(resume) {
        if (this.stopped) return;
        this._clearReconnect();
        const attempt = Math.min(this.reconnectAttempts, 6);
        const base = Math.min(this.reconnectBaseMs * (2 ** attempt), this.reconnectMaxMs);
        const delay = base + Math.floor(this.random() * Math.max(1, Math.floor(base / 3)));
        this.reconnectAttempts += 1;
        this.stats.reconnects += 1;
        this.state = 'reconnecting';
        this.reconnectTimer = setTimeout(() => this._connect(resume), delay);
        if (this.reconnectTimer.unref) this.reconnectTimer.unref();
    }

    async _dispatch(type, data) {
        this.stats.events += 1;
        if (type === 'READY') {
            this.sessionId = data && data.session_id || null;
            this.resumeGatewayUrl = data && data.resume_gateway_url || null;
            this.botUserId = data && data.user && data.user.id || null;
            this.state = 'ready';
            this.reconnectAttempts = 0;
            this.lastError = null;
            return;
        }
        if (type === 'RESUMED') {
            this.state = 'ready';
            this.reconnectAttempts = 0;
            return;
        }
        if (type === 'MESSAGE_CREATE') return this._onMessageCreate(data);
        if (type === 'INTERACTION_CREATE') return this._onInteraction(data);
    }

    async _onMessageCreate(message) {
        if (!message || !message.author || !message.channel_id) return;
        if (message.author.bot || (this.botUserId && message.author.id === this.botUserId)) return;
        let content = typeof message.content === 'string' ? message.content.trim() : '';
        if (!content) return;
        if (this.botUserId) {
            content = content.replace(new RegExp(`<@!?${this.botUserId}>`, 'g'), '').trim();
            if (!content) return;
        }
        this.stats.messages += 1;
        let out;
        try {
            out = await this.core.handleEvent({
                platform: 'discord',
                guildId: message.guild_id || '',
                channelId: message.channel_id,
                userId: message.author.id,
                messageId: message.id,
                content,
                options: {},
                dispatchWait: false
            });
        } catch (error) {
            this.lastError = error.message;
            return;
        }
        if (out && out.duplicate) this.stats.duplicates += 1;
        if (out && out.content) await this._reply(message.channel_id, out.content, {
            ...out,
            channelId: message.channel_id,
            guildId: message.guild_id || ''
        });
    }

    async _onInteraction(interaction) {
        if (!interaction || !interaction.channel_id || !interaction.data) return;
        this.stats.interactions += 1;
        const { parseDiscordInteraction, toDiscordResponse } = require('./discordAdapter');
        const event = parseDiscordInteraction(interaction);
        if (!event.command || !event.userId) return;

        const isComponent = interaction.type === 3;
        const applicationId = this.applicationId || event.applicationId || null;
        const canDefer = this.transport && typeof this.transport.deferInteraction === 'function'
            && typeof this.transport.editOriginalInteractionResponse === 'function' && !!applicationId;

        // Discord requires an ACK within 3 seconds. Authorize first (a single
        // SQLite read) so an unauthorized user can receive an ephemeral reply,
        // then defer and run the command without racing the deadline.
        let authorized = true;
        if (canDefer && this.core && typeof this.core.authorize === 'function') {
            try {
                this.core.authorize({
                    platform: 'discord', guildId: event.guildId,
                    channelId: event.channelId, userId: event.userId
                });
            } catch {
                authorized = false;
            }
        }
        let deferred = false;
        if (canDefer) {
            try {
                await this.transport.deferInteraction({
                    interactionId: interaction.id,
                    token: interaction.token,
                    ephemeral: !authorized,
                    component: isComponent
                });
                deferred = true;
            } catch (error) {
                this.lastError = error.message;
            }
        }

        let out;
        try {
            out = await this.core.handleEvent({
                platform: 'discord', guildId: event.guildId, channelId: event.channelId,
                userId: event.userId, interactionId: event.interactionId,
                command: event.command, options: event.options,
                dispatchWait: false
            });
        } catch (error) {
            this.lastError = error.message;
            out = { ok: false, content: `無法完成：${error.message}`, code: 'GATEWAY_ERROR' };
        }
        const text = out.content || (out.ok ? '完成' : out.error || '無法完成');

        try {
            if (deferred) {
                await this.transport.editOriginalInteractionResponse({
                    applicationId,
                    token: interaction.token,
                    content: text,
                    embeds: out.embeds,
                    components: out.components
                });
            } else if (this.transport && typeof this.transport.sendInteractionCallback === 'function') {
                await this.transport.sendInteractionCallback({
                    interactionId: interaction.id, token: interaction.token,
                    response: toDiscordResponse(text, {
                        ephemeral: out.code === 'GATEWAY_UNAUTHORIZED',
                        embeds: out.embeds, components: out.components
                    })
                });
            } else {
                return;
            }
            await this._trackDelivery(out, {
                messageKind: 'interaction', chunkIndex: 0, status: 'sent',
                discordMessageId: null, guildId: event.guildId, channelId: event.channelId, failureReason: null
            });
        } catch (error) {
            this.lastError = error.message;
            // A deferred ACK still allows a follow-up even if the original edit failed.
            if (deferred && applicationId && this.transport && typeof this.transport.followupMessage === 'function') {
                try {
                    await this.transport.followupMessage({ applicationId, token: interaction.token, content: text });
                    await this._trackDelivery(out, {
                        messageKind: 'interaction_followup', chunkIndex: 0, status: 'sent',
                        discordMessageId: null, guildId: event.guildId, channelId: event.channelId, failureReason: null
                    });
                    return;
                } catch (followupError) {
                    this.lastError = followupError.message;
                }
            }
            await this._trackDelivery(out, {
                messageKind: 'interaction', chunkIndex: 0, status: 'failed',
                discordMessageId: null, guildId: event.guildId, channelId: event.channelId, failureReason: error.message
            });
        }
    }

    async _reply(channelId, content, out = {}) {
        if (!this.transport) return;
        const text = String(content || '');
        const chunks = [];
        for (let i = 0; i < text.length && chunks.length < 5; i += 1900) chunks.push(text.slice(i, i + 1900));
        const payloads = chunks.length ? chunks : [''];
        for (let index = 0; index < payloads.length; index += 1) {
            try {
                const sent = await this.transport.sendMessage({ channelId, content: payloads[index] });
                await this._trackDelivery(out, {
                    messageKind: 'reply', chunkIndex: index, status: 'sent',
                    discordMessageId: sent && (sent.id || sent.messageId) || null,
                    guildId: out.guildId || '', failureReason: null
                });
            } catch (error) {
                this.lastError = error.message;
                await this._trackDelivery(out, {
                    messageKind: 'reply', chunkIndex: index, status: 'failed',
                    discordMessageId: null, guildId: out.guildId || '',
                    failureReason: error.message
                });
                return;
            }
        }
    }

    async _trackDelivery(out = {}, {
        messageKind, chunkIndex, status, discordMessageId, guildId = '', channelId = null, failureReason = null
    } = {}) {
        if (!out || !this.core || typeof this.core.recordDelivery !== 'function') return null;
        const targetChannel = channelId || out.channelId || out.channel_id;
        if (!targetChannel) return null;
        try {
            return await this.core.recordDelivery({
                deliveryKey: `${out.eventKey || `channel:${targetChannel}`}:${messageKind}:${chunkIndex}`,
                gatewaySessionKey: out.gatewaySessionKey || null,
                eventKey: out.eventKey || null,
                taskId: out.taskId || null,
                platform: 'discord',
                guildId,
                channelId: targetChannel,
                messageKind,
                discordMessageId,
                chunkIndex,
                status,
                failureReason
            });
        } catch {
            return null;
        }
    }

    _clearHeartbeat() {
        if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
    }

    _clearReconnect() {
        if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
    }

    _clearTimers() {
        this._clearHeartbeat();
        this._clearReconnect();
    }
}

class DiscordGatewayManager {
    constructor({ token = process.env.DISCORD_BOT_TOKEN || '', core = null, transport = null, ...rest } = {}) {
        this.token = token;
        this.core = core;
        this.transport = transport;
        this.options = rest;
        this.gateway = null;
        this.startResult = null;
    }

    async start() {
        if (!this.token) {
            this.startResult = { started: false, reason: 'DISCORD_BOT_TOKEN not configured' };
            return this.startResult;
        }
        if (this.gateway && !['stopped', 'blocked'].includes(this.gateway.state)) return this.health();
        this.gateway = new DiscordGateway({
            token: this.token, core: this.core, transport: this.transport, ...this.options
        });
        this.startResult = await this.gateway.start();
        return this.startResult;
    }

    async stop() {
        if (this.gateway) await this.gateway.stop();
        this.startResult = { stopped: true };
        return this.startResult;
    }

    health() {
        return this.gateway
            ? this.gateway.health()
            : { state: 'disabled', configured: false, lastError: null, blockedReason: this.token ? null : 'DISCORD_BOT_TOKEN not configured' };
    }
}

module.exports = { DiscordGateway, DiscordGatewayManager, DEFAULT_INTENTS };
