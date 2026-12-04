/**
 * Voice provider registry. The voice layer depends only on this interface,
 * never on Orchestrator, Task or Agent code.
 */
const { TypelessProvider } = require('./typelessProvider');
const { FakeProvider } = require('./fakeProvider');

class VoiceProviderRegistry {
    constructor({ providers = null } = {}) {
        this.providers = new Map();
        for (const provider of providers || [new TypelessProvider(), new FakeProvider()]) this.register(provider);
    }

    register(provider) {
        if (!provider || typeof provider.name !== 'string' || typeof provider.transcribe !== 'function') {
            throw Object.assign(new Error('voice provider requires name and transcribe()'), { code: 'VOICE_PROVIDER_INVALID', status: 400 });
        }
        this.providers.set(provider.name, provider);
        return provider;
    }

    get(name) {
        const provider = this.providers.get(name);
        if (!provider) throw Object.assign(new Error(`unknown voice provider: ${name}`), { code: 'VOICE_PROVIDER_NOT_FOUND', status: 404 });
        return provider;
    }

    list() {
        return Array.from(this.providers.values()).map((provider) => ({
            name: provider.name,
            remote: provider.name === 'typeless',
            models: provider.name === 'typeless' ? TypelessProvider.models : ['fake-model']
        }));
    }
}

module.exports = { VoiceProviderRegistry };
