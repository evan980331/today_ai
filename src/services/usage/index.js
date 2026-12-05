/**
 * P11 usage monitoring composition root.
 *
 * Kept separate from the P10 computer-use composition so usage monitoring never
 * becomes a second path into computer control. The only optional link is an
 * injected read-only screen reader.
 */
const { UsageProviderRegistry, createDefaultUsageProviderRegistry } = require('./providerRegistry');
const { UsageCollector } = require('./collector');
const { UsageSnapshotService } = require('./snapshotService');
const { normalizeObservation, normalizeObservations } = require('./normalizer');
const { computeResetAt, remainingMs, describeQuota } = require('./resetSchedule');
const { createComputerUseReadOnlyProvider } = require('./providers/computerUseReadOnlyProvider');
const { createFakeUsageProvider } = require('./providers/fakeUsageProvider');

function createUsageServices({
    db = null, providers = null, projectRoot = process.cwd(), includeFake = false,
    readScreen = null, allowComputerRead = false, retentionDays = 7, intervalMs = undefined, logger = console
} = {}) {
    let registry = providers;
    if (!registry) {
        registry = createDefaultUsageProviderRegistry({ includeFake });
        if (readScreen && allowComputerRead) {
            registry.register(createComputerUseReadOnlyProvider({ readScreen, allowRead: true }));
        }
    }
    if (!(registry instanceof UsageProviderRegistry)
        && !(registry && typeof registry.ids === 'function' && typeof registry.register === 'function')) {
        throw new Error('providers must be a UsageProviderRegistry');
    }
    const collector = new UsageCollector({ db, providers: registry, projectRoot, retentionDays, logger, ...(intervalMs ? { intervalMs } : {}) });
    const snapshots = new UsageSnapshotService({ db, collector, providers: registry, retentionDays });
    return { providers: registry, collector, snapshots };
}

module.exports = {
    ...require('./normalizer'),
    ...require('./resetSchedule'),
    ...require('./providerRegistry'),
    ...require('./collector'),
    ...require('./snapshotService'),
    createComputerUseReadOnlyProvider,
    createFakeUsageProvider,
    createUsageServices,
    normalizeObservation,
    normalizeObservations
};
