/**
 * P6 embedding provider abstraction.
 *
 * Knowledge retrieval never depends on one model or API:
 *   - `none`  (default) lexical FTS only; no model, no download, no network.
 *   - `fake`  deterministic offline hashing provider used by tests/dev.
 *   - a future `ollama`/cloud provider registers the same interface; the
 *     pipeline only needs `embed(texts) -> number[][]`.
 *
 * Honesty: the fake provider is lexical feature hashing, NOT a semantic model.
 * Its vectors must never be presented as real semantic embeddings.
 */

const { tokenize } = require('../memoryRetrievalService');

class EmbeddingProvider {
    get name() { return 'none'; }
    get model() { return 'none'; }
    get dimensions() { return 0; }
    get semantic() { return false; }
    isAvailable() { return false; }
    async embed() {
        throw Object.assign(new Error('embedding provider is not available'), {
            status: 503, code: 'KNOWLEDGE_EMBEDDING_UNAVAILABLE'
        });
    }
}

class NullEmbeddingProvider extends EmbeddingProvider {
    constructor() {
        super();
        this._name = 'none';
    }
    get name() { return this._name; }
    get model() { return 'none'; }
    get dimensions() { return 0; }
    get semantic() { return false; }
    isAvailable() { return false; }
}

/**
 * Deterministic bag-of-token hashing. Same text => same vector, stable across
 * processes (FNV-1a style hash), unit-normalised so cosine == dot product.
 */
class FakeEmbeddingProvider extends EmbeddingProvider {
    constructor({ dimensions = 64, name = 'fake', model = 'fake-hash-embedding' } = {}) {
        super();
        this._dimensions = Math.min(Math.max(Number(dimensions) || 64, 8), 1024);
        this._name = name;
        this._model = model;
    }
    get name() { return this._name; }
    get model() { return this._model; }
    get dimensions() { return this._dimensions; }
    get semantic() { return false; }
    isAvailable() { return true; }

    _hash(token) {
        let hash = 2166136261;
        for (let i = 0; i < token.length; i += 1) {
            hash ^= token.charCodeAt(i);
            hash = Math.imul(hash, 16777619) >>> 0;
        }
        return hash % this._dimensions;
    }

    embedOne(text) {
        const vector = new Array(this._dimensions).fill(0);
        const tokens = tokenize(String(text || ''));
        if (!tokens.length) return vector;
        for (const token of tokens) {
            vector[this._hash(token)] += 1;
        }
        let norm = 0;
        for (const value of vector) norm += value * value;
        norm = Math.sqrt(norm) || 1;
        return vector.map((value) => Math.round((value / norm) * 1e6) / 1e6);
    }

    async embed(texts) {
        const list = Array.isArray(texts) ? texts : [texts];
        return list.map((text) => this.embedOne(text));
    }
}

class EmbeddingProviderRegistry {
    constructor(providers = []) {
        this.providers = new Map();
        for (const provider of providers) this.register(provider);
    }

    register(provider) {
        if (!provider || !provider.name) throw new Error('embedding provider requires a name');
        this.providers.set(provider.name, provider);
        return this;
    }

    get(name) {
        return this.providers.get(name) || null;
    }

    list() {
        return Array.from(this.providers.values()).map((provider) => ({
            name: provider.name,
            model: provider.model,
            dimensions: provider.dimensions,
            semantic: !!provider.semantic,
            available: !!provider.isAvailable()
        }));
    }

    /** Resolve from env without ever reaching the network. */
    static fromEnv(env = process.env) {
        const registry = new EmbeddingProviderRegistry([
            new NullEmbeddingProvider(),
            new FakeEmbeddingProvider({ dimensions: Number(env.KNOWLEDGE_EMBEDDING_DIM || 64) })
        ]);
        const requested = String(env.KNOWLEDGE_EMBEDDING_PROVIDER || 'none').trim().toLowerCase();
        const provider = registry.get(requested) || registry.get('none');
        return { registry, provider };
    }
}

function cosineSimilarity(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length === 0) return 0;
    let dot = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < a.length; i += 1) {
        const x = Number(a[i]) || 0;
        const y = Number(b[i]) || 0;
        dot += x * y;
        normA += x * x;
        normB += y * y;
    }
    if (normA === 0 || normB === 0) return 0;
    return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

module.exports = {
    EmbeddingProvider,
    NullEmbeddingProvider,
    FakeEmbeddingProvider,
    EmbeddingProviderRegistry,
    cosineSimilarity
};
