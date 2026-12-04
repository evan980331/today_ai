/**
 * Independent writing-analysis Worker runtime.
 * It reads only the Task prompt/goal and returns a bounded JSON result.
 */
const { analyzeWriting } = require('./writingAnalysisService');

class AnalysisRuntime {
    constructor({ name = 'analysis_runtime', version = '1.0.0' } = {}) {
        this.name = name;
        this.version = version;
        this.capabilities = { streaming: false, structuredEvents: true, cancellation: true, checkpointing: false };
    }

    async probe() { return { available: true, version: this.version, reason: null }; }

    async run(ctx = {}) {
        const prompt = ctx.prompt || (ctx.task && (ctx.task.goal || ctx.task.title)) || '';
        if (ctx.signal && ctx.signal.aborted) {
            return { outcome: 'aborted', result: null, events: [], error: { code: 'ABORTED', retryable: false } };
        }
        if (typeof ctx.onEvent === 'function') ctx.onEvent({ type: 'message.started' });
        const result = analyzeWriting(prompt);
        return {
            outcome: 'completed',
            result: JSON.stringify(result),
            events: [{ type: 'message.completed', analysis: result.band }],
            error: null,
            usage: null
        };
    }
}

function createAnalysisRuntime(options = {}) { return new AnalysisRuntime(options); }

module.exports = { AnalysisRuntime, createAnalysisRuntime };
