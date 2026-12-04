// P5 status publisher: one Discord message per Task, edited with throttling.
// A transport failure is reported but never allowed to break Task execution.
class StatusPublisher {
    constructor({ transport, throttleMs = 3000, now = () => Date.now(), logger = console } = {}) {
        if (!transport) throw new Error('transport is required');
        this.transport = transport;
        this.throttleMs = Number.isInteger(throttleMs) && throttleMs >= 0 ? throttleMs : 3000;
        this.now = now;
        this.logger = logger;
        this.lastSentAt = new Map(); // taskId -> timestamp
    }

    /**
     * @returns {{skipped?:boolean, sent?:boolean, edited?:boolean, messageId?:string, error?:string}}
     */
    async publish({ channelId, taskId, content, mapping = null, force = false } = {}) {
        if (!channelId) return { skipped: true, error: 'channelId is required' };
        const last = this.lastSentAt.get(taskId) || 0;
        const current = this.now();
        if (!force && mapping && mapping.statusMessageId && current - last < this.throttleMs) {
            return { skipped: true, messageId: mapping.statusMessageId };
        }
        try {
            if (mapping && mapping.statusMessageId) {
                await this.transport.editMessage({
                    channelId,
                    messageId: mapping.statusMessageId,
                    content
                });
                this.lastSentAt.set(taskId, current);
                return { edited: true, messageId: mapping.statusMessageId };
            }
            const sent = await this.transport.sendMessage({ channelId, content });
            const messageId = sent && (sent.id || sent.messageId);
            this.lastSentAt.set(taskId, current);
            return { sent: true, messageId };
        } catch (err) {
            // Never surface transport failure to the Task path.
            if (this.logger && this.logger.warn) {
                this.logger.warn('[Gateway] status publish failed:', err && err.message);
            }
            return { error: (err && err.message) || 'transport failed' };
        }
    }
}

module.exports = { StatusPublisher };
