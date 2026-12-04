/**
 * Extension ↔ Core compatibility matrix. Incompatibility is explicit; a new
 * extension is never silently treated as compatible.
 */
const CORE_API_VERSION = '1.0';
const SCHEMA_VERSION = 14;

const MATRIX = [
    { range: '>=0.7.0 <0.8.0', coreApi: '1.0', schema: 14, status: 'current', capabilities: ['voice', 'workers', 'permissions', 'events', 'repo'] },
    { range: '>=0.6.0 <0.7.0', coreApi: '1.0', schema: 13, status: 'deprecated', capabilities: ['mcp'] },
    { range: '>=0.5.0 <0.6.0', coreApi: '1.0', schema: 12, status: 'unsupported', capabilities: [] }
];

function parseVersion(version) {
    const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(String(version || ''));
    if (!match) return null;
    return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

function compare(a, b) {
    return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

function inRange(version, range) {
    const match = /^>=(\d+\.\d+\.\d+) <(\d+\.\d+\.\d+)$/.exec(range);
    if (!match) return false;
    const lower = parseVersion(match[1]);
    const upper = parseVersion(match[2]);
    return compare(version, lower) >= 0 && compare(version, upper) < 0;
}

function checkCompatibility({ version, coreApi = CORE_API_VERSION } = {}) {
    const parsed = parseVersion(version);
    if (!parsed) {
        return { compatible: false, status: 'invalid', reason: 'EXTENSION_VERSION_INVALID', minimum: '0.7.0', coreApi: CORE_API_VERSION };
    }
    const entry = MATRIX.find((item) => inRange(parsed, item.range));
    if (!entry) {
        return { compatible: false, status: 'unsupported', reason: 'EXTENSION_VERSION_UNSUPPORTED', minimum: '0.7.0', coreApi: CORE_API_VERSION };
    }
    if (entry.status === 'unsupported') {
        return { compatible: false, status: entry.status, reason: 'EXTENSION_UNSUPPORTED', minimum: '0.7.0', coreApi: CORE_API_VERSION };
    }
    if (String(coreApi) !== entry.coreApi) {
        return { compatible: false, status: 'incompatible', reason: 'CORE_API_MISMATCH', expectedCoreApi: entry.coreApi, coreApi, minimum: '0.7.0' };
    }
    return {
        compatible: true,
        status: entry.status,
        reason: null,
        extensionVersion: version,
        coreApi: entry.coreApi,
        schema: entry.schema,
        capabilities: entry.capabilities.slice(),
        minimum: '0.6.0'
    };
}

module.exports = { checkCompatibility, CORE_API_VERSION, SCHEMA_VERSION, MATRIX, parseVersion };
