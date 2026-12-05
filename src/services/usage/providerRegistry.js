/**
 * P11 usage provider registry.
 *
 * Providers are pluggable read-only adapters behind one interface:
 *   { id, label, readOnly:true, describe(), collect({config, projectRoot, now}) }
 *
 * The registry owns registration and health only. It never stores usage and
 * never grants a provider any host capability: a provider cannot send a message,
 * purchase anything or modify an account because it is only ever handed a local
 * file path and returns plain observations.
 */
const { claudeCodeProvider } = require('./providers/claudeCodeProvider');
const { antigravityProvider } = require('./providers/antigravityProvider');
const { freebuffProvider } = require('./providers/freebuffProvider');
const { createFakeUsageProvider } = require('./providers/fakeUsageProvider');

const PROVIDER_ID_RE = /^[a-z][a-z0-9_]{1,63}$/;

function registryError(code, message, status = 400) {
    return Object.assign(new Error(message), { status, code });
}

class UsageProviderRegistry {
    constructor({ providers = [] } = {}) {
        this.providers = new Map();
        for (const provider of providers) this.register(provider);
    }

    register(provider) {
        if (!provider || typeof provider.id !== 'string' || !PROVIDER_ID_RE.test(provider.id)) {
            throw registryError('USAGE_PROVIDER_INVALID', 'provider requires a valid id');
        }
        if (typeof provider.collect !== 'function') {
            throw registryError('USAGE_PROVIDER_INVALID', `${provider.id} requires collect()`);
        }
        if (provider.readOnly !== true) {
            throw registryError('USAGE_PROVIDER_INVALID', `${provider.id} must be read-only`);
        }
        if (this.providers.has(provider.id)) {
            throw registryError('USAGE_PROVIDER_DUPLICATE', `provider ${provider.id} is already registered`, 409);
        }
        this.providers.set(provider.id, provider);
        return provider;
    }

    get(id) {
        const provider = this.providers.get(id);
        if (!provider) throw registryError('USAGE_PROVIDER_NOT_FOUND', `provider ${id} is not registered`, 404);
        return provider;
    }

    has(id) { return this.providers.has(id); }

    list() {
        return Array.from(this.providers.values()).map((provider) => (
            typeof provider.describe === 'function' ? provider.describe() : { providerId: provider.id, label: provider.label }
        ));
    }

    ids() { return Array.from(this.providers.keys()); }
}

/**
 * Default registry: the three real App providers plus the fake one, which is
 * only used when explicitly configured (tests / demo).
 */
function createDefaultUsageProviderRegistry({ includeFake = false, fakeOptions = {} } = {}) {
    const providers = [claudeCodeProvider, antigravityProvider, freebuffProvider];
    if (includeFake) providers.push(createFakeUsageProvider(fakeOptions));
    return new UsageProviderRegistry({ providers });
}

module.exports = {
    UsageProviderRegistry,
    createDefaultUsageProviderRegistry,
    registryError,
    PROVIDER_ID_RE
};
