/**
 * P11 provider base: read-only local JSON sources.
 *
 * Every real provider in this release reads one local file that the operator
 * exported from the app's own usage screen. That is deliberate:
 *
 * - no undocumented API is called;
 * - no cookie, token, password or browser profile is read;
 * - no App is driven (Computer Use read-only capture is a separate, explicitly
 *   approved path);
 * - when the file is missing the provider reports `unavailable` with a reason,
 *   and the UI shows "no data" instead of a made-up number.
 *
 * The file is bounded, parsed as JSON and shape-checked per provider. Nothing in
 * it is executed.
 */
const fs = require('fs');
const path = require('path');

const MAX_SOURCE_BYTES = 1024 * 1024;

function providerError(code, message) {
    return Object.assign(new Error(message), { status: 400, code });
}

function resolveSourcePath({ config = {}, defaultRelativePath, projectRoot }) {
    const configured = typeof config.sourcePath === 'string' ? config.sourcePath.trim() : '';
    if (!configured) return path.resolve(projectRoot, defaultRelativePath);
    if (configured.length > 500 || configured.includes('\0')) {
        throw providerError('USAGE_SOURCE_PATH_INVALID', 'sourcePath is invalid');
    }
    return path.isAbsolute(configured) ? configured : path.resolve(projectRoot, configured);
}

function readJsonSource(filePath) {
    let stat;
    try {
        stat = fs.statSync(filePath);
    } catch {
        return { ok: false, reason: 'no_source_file', filePath };
    }
    if (!stat.isFile()) return { ok: false, reason: 'source_not_a_file', filePath };
    if (stat.size > MAX_SOURCE_BYTES) return { ok: false, reason: 'source_too_large', filePath };
    try {
        return { ok: true, data: JSON.parse(fs.readFileSync(filePath, 'utf8')), filePath };
    } catch {
        return { ok: false, reason: 'source_invalid_json', filePath };
    }
}

/**
 * A provider is a pure read-only adapter:
 *   { id, label, readOnly:true, describe(), collect({config, projectRoot, now}) }
 * `collect` never throws for missing data and never returns a number it did not
 * read. A thrown error is reserved for a broken provider (collector records it).
 */
function createLocalFileProvider({
    id, label, description, defaultRelativePath, sourceType = 'manual_import',
    confidence = 'medium', quotaTypes = ['unknown'], catalog = { models: [] }, parse
}) {
    return {
        id,
        label,
        readOnly: true,
        description,
        sourceType,
        quotaTypes,
        describe() {
            return {
                providerId: id,
                label,
                description,
                readOnly: true,
                sourceType,
                quotaTypes,
                catalog,
                // Catalogue is product knowledge, not a confirmed live reading.
                catalogVerified: false,
                requires: { localFile: defaultRelativePath }
            };
        },
        async collect({ config = {}, projectRoot = process.cwd(), now = new Date().toISOString() } = {}) {
            const filePath = resolveSourcePath({ config, defaultRelativePath, projectRoot });
            const read = readJsonSource(filePath);
            if (!read.ok) {
                return {
                    status: 'unavailable',
                    code: read.reason === 'source_invalid_json' ? 'USAGE_SOURCE_INVALID' : 'USAGE_SOURCE_MISSING',
                    reason: read.reason,
                    sourceType,
                    observations: []
                };
            }
            const parsed = parse(read.data, { now, config });
            if (!parsed || !Array.isArray(parsed.observations)) {
                return {
                    status: 'unsupported',
                    code: 'USAGE_SOURCE_SHAPE',
                    reason: 'source_shape_unsupported',
                    sourceType,
                    observations: []
                };
            }
            return {
                status: parsed.observations.length ? 'ok' : 'unavailable',
                reason: parsed.observations.length ? null : 'no_observations',
                sourceType,
                confidence,
                observations: parsed.observations
            };
        }
    };
}

/** Shared shape check: every observation is an object with a known quota type. */
function assertQuotaEntries(entries, quotaTypes, providerId) {
    if (!Array.isArray(entries)) {
        throw providerError('USAGE_SOURCE_SHAPE', `${providerId} source requires a quotas array`);
    }
    for (const entry of entries) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            throw providerError('USAGE_SOURCE_SHAPE', `${providerId} quota entry must be an object`);
        }
        if (!quotaTypes.includes(entry.quotaType)) {
            throw providerError('USAGE_SOURCE_SHAPE', `${providerId} quotaType ${String(entry.quotaType)} is not supported`);
        }
    }
    return entries;
}

module.exports = {
    createLocalFileProvider,
    assertQuotaEntries,
    resolveSourcePath,
    readJsonSource,
    providerError,
    MAX_SOURCE_BYTES
};
