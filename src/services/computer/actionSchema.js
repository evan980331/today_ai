/**
 * P10 Computer Use action schema.
 *
 * One strict, driver-neutral vocabulary for every computer action. Anything not
 * listed here is rejected — an unknown action never reaches a driver. Limits are
 * hard caps, so a plan cannot turn into an unbounded input stream.
 *
 * Web page content (DOM text, OCR, screenshots) is UNTRUSTED. This module only
 * validates structure and classifies risk; it never interprets page text as an
 * instruction.
 */
const crypto = require('crypto');

const MAX_TEXT = 4000;
const MAX_URL = 2048;
const MAX_COORD = 20000;

function actionError(code, message) {
    return Object.assign(new Error(message), { status: 400, code });
}

const FIELD = {
    str: (max = 500) => ({ type: 'string', max }),
    text: () => ({ type: 'string', max: MAX_TEXT }),
    url: () => ({ type: 'url' }),
    int: (min = 0, max = MAX_COORD) => ({ type: 'number', min, max }),
    bool: () => ({ type: 'boolean' }),
    enum: (...values) => ({ type: 'enum', values })
};

const ACTIONS = {
    // ---- Browser (Playwright adapter or fake driver) ----
    'browser.navigate': { kind: 'browser', risk: 'read', fields: { url: { ...FIELD.url(), required: true } } },
    'browser.click': {
        kind: 'browser', risk: 'write',
        fields: {
            selector: FIELD.str(500), role: FIELD.str(64), name: FIELD.str(200),
            text: FIELD.str(200), url: FIELD.url(), button: FIELD.enum('left', 'right', 'middle'),
            index: FIELD.int(0, 1000)
        }
    },
    'browser.type': {
        kind: 'browser', risk: 'write',
        fields: {
            selector: FIELD.str(500), role: FIELD.str(64), name: FIELD.str(200),
            text: { ...FIELD.text(), required: true }, submit: FIELD.bool(), sensitive: FIELD.bool()
        }
    },
    'browser.select': {
        kind: 'browser', risk: 'write',
        fields: { selector: { ...FIELD.str(500), required: true }, value: { ...FIELD.str(500), required: true } }
    },
    'browser.scroll': {
        kind: 'browser', risk: 'read',
        fields: { x: FIELD.int(0), y: FIELD.int(0), deltaX: FIELD.int(-MAX_COORD), deltaY: FIELD.int(-MAX_COORD), selector: FIELD.str(500) }
    },
    'browser.wait': {
        kind: 'browser', risk: 'read',
        fields: { ms: FIELD.int(0, 30000), selector: FIELD.str(500) }
    },
    'browser.key': { kind: 'browser', risk: 'write', fields: { key: { ...FIELD.str(64), required: true } } },
    // Read page text/DOM for verification only. The text is untrusted data: it is
    // returned to the caller, never interpreted as an instruction and never
    // written into an event payload.
    'browser.read': {
        kind: 'browser', risk: 'read',
        fields: { selector: FIELD.str(500), maxChars: FIELD.int(1, 8000) }
    },
    'browser.screenshot': { kind: 'browser', risk: 'read', fields: { fullPage: FIELD.bool() } },
    'browser.download': {
        kind: 'browser', risk: 'high',
        fields: { selector: FIELD.str(500), url: FIELD.url(), filename: FIELD.str(120) }
    },
    'browser.upload': {
        kind: 'browser', risk: 'high',
        fields: { selector: { ...FIELD.str(500), required: true }, path: { ...FIELD.str(1024), required: true } }
    },
    'browser.tab.open': { kind: 'browser', risk: 'write', fields: { url: { ...FIELD.url(), required: true } } },
    'browser.tab.close': { kind: 'browser', risk: 'write', fields: { index: FIELD.int(0, 100) } },
    'browser.tab.switch': { kind: 'browser', risk: 'read', fields: { index: FIELD.int(0, 100) } },

    // ---- Desktop (replaceable Windows adapter or fake driver) ----
    'desktop.list_windows': { kind: 'desktop', risk: 'read', fields: {} },
    'desktop.focus_window': { kind: 'desktop', risk: 'write', fields: { title: { ...FIELD.str(200), required: true } } },
    'desktop.screenshot': { kind: 'desktop', risk: 'read', fields: { title: FIELD.str(200) } },
    'desktop.move': { kind: 'desktop', risk: 'write', fields: { x: { ...FIELD.int(0), required: true }, y: { ...FIELD.int(0), required: true } } },
    'desktop.click': {
        kind: 'desktop', risk: 'write',
        fields: {
            x: { ...FIELD.int(0), required: true }, y: { ...FIELD.int(0), required: true },
            button: FIELD.enum('left', 'right', 'middle'), double: FIELD.bool(),
            windowTitle: FIELD.str(200)
        }
    },
    'desktop.drag': {
        kind: 'desktop', risk: 'write',
        fields: {
            fromX: { ...FIELD.int(0), required: true }, fromY: { ...FIELD.int(0), required: true },
            toX: { ...FIELD.int(0), required: true }, toY: { ...FIELD.int(0), required: true },
            windowTitle: FIELD.str(200)
        }
    },
    'desktop.type': {
        kind: 'desktop', risk: 'write',
        fields: { text: { ...FIELD.text(), required: true }, sensitive: FIELD.bool(), windowTitle: FIELD.str(200) }
    },
    'desktop.key': {
        kind: 'desktop', risk: 'write',
        fields: { key: { ...FIELD.str(64), required: true }, windowTitle: FIELD.str(200) }
    },
    'desktop.scroll': {
        kind: 'desktop', risk: 'write',
        fields: { x: FIELD.int(0), y: FIELD.int(0), delta: FIELD.int(-MAX_COORD, MAX_COORD), windowTitle: FIELD.str(200) }
    },

    // UI Automation: locate and act on an element by its accessible identity
    // instead of fixed coordinates. Reading the tree is `read`; invoking or
    // setting a value is `write` and is escalated by risky names.
    'desktop.uia_tree': {
        kind: 'desktop', risk: 'read',
        fields: { title: FIELD.str(200), depth: FIELD.int(1, 6), maxNodes: FIELD.int(1, 500) }
    },
    'desktop.uia_find': {
        kind: 'desktop', risk: 'read',
        fields: {
            title: FIELD.str(200), name: FIELD.str(200), automationId: FIELD.str(200),
            controlType: FIELD.str(64), className: FIELD.str(120), maxResults: FIELD.int(1, 50)
        }
    },
    'desktop.uia_invoke': {
        kind: 'desktop', risk: 'write',
        fields: {
            title: FIELD.str(200), name: FIELD.str(200), automationId: FIELD.str(200),
            controlType: FIELD.str(64), className: FIELD.str(120), windowTitle: FIELD.str(200)
        }
    },
    'desktop.uia_set_value': {
        kind: 'desktop', risk: 'write',
        fields: {
            title: FIELD.str(200), name: FIELD.str(200), automationId: FIELD.str(200),
            controlType: FIELD.str(64), className: FIELD.str(120),
            value: { ...FIELD.text(), required: true }, windowTitle: FIELD.str(200)
        }
    }
};

const META_FIELDS = {
    id: FIELD.str(80),
    description: FIELD.str(500),
    expect: { type: 'object' },
    retries: FIELD.int(0, 2),
    timeoutMs: FIELD.int(100, 60000)
};

/** Risk escalation keywords. A click that says "pay" is not a read action. */
const HIGH_RISK_RE = /(pay|purchase|checkout|transfer|wire|delete|remove|uninstall|publish|deploy|send|submit|post|login|sign[ -]?in|password|api[ -]?key|secret|token|credit card|captcha|mfa|2fa)/i;

function validateUrl(value) {
    let parsed;
    try { parsed = new URL(value); } catch { throw actionError('COMPUTER_URL_INVALID', 'url must be an absolute http(s) URL'); }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw actionError('COMPUTER_URL_INVALID', 'only http and https URLs are allowed');
    }
    if (parsed.username || parsed.password) {
        throw actionError('COMPUTER_URL_INVALID', 'urls carrying credentials are not allowed');
    }
    if (value.length > MAX_URL) throw actionError('COMPUTER_ACTION_FIELD_INVALID', 'url is too long');
    return parsed;
}

function validateField(name, value, spec) {
    if (spec.type === 'string') {
        if (typeof value !== 'string') throw actionError('COMPUTER_ACTION_FIELD_INVALID', `${name} must be a string`);
        if (!value.length || value.length > spec.max) throw actionError('COMPUTER_ACTION_FIELD_INVALID', `${name} must be 1-${spec.max} characters`);
        return value;
    }
    if (spec.type === 'url') {
        if (typeof value !== 'string') throw actionError('COMPUTER_ACTION_FIELD_INVALID', `${name} must be a string`);
        validateUrl(value);
        return value;
    }
    if (spec.type === 'number') {
        if (typeof value !== 'number' || !Number.isFinite(value)) throw actionError('COMPUTER_ACTION_FIELD_INVALID', `${name} must be a number`);
        if (value < spec.min || value > spec.max) throw actionError('COMPUTER_ACTION_FIELD_INVALID', `${name} is out of range`);
        return Math.trunc(value);
    }
    if (spec.type === 'boolean') {
        if (typeof value !== 'boolean') throw actionError('COMPUTER_ACTION_FIELD_INVALID', `${name} must be a boolean`);
        return value;
    }
    if (spec.type === 'enum') {
        if (!spec.values.includes(value)) throw actionError('COMPUTER_ACTION_FIELD_INVALID', `${name} must be one of ${spec.values.join(', ')}`);
        return value;
    }
    if (spec.type === 'object') {
        if (value === null || typeof value !== 'object' || Array.isArray(value)) {
            throw actionError('COMPUTER_ACTION_FIELD_INVALID', `${name} must be an object`);
        }
        const json = JSON.stringify(value);
        if (json.length > 2000) throw actionError('COMPUTER_ACTION_FIELD_INVALID', `${name} is too large`);
        return value;
    }
    throw actionError('COMPUTER_ACTION_FIELD_INVALID', `unsupported field type for ${name}`);
}

function normalizeAction(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw actionError('COMPUTER_ACTION_INVALID', 'action must be an object');
    }
    const type = raw.type === undefined ? raw.action : raw.type;
    if (typeof type !== 'string' || !ACTIONS[type]) {
        throw actionError('COMPUTER_ACTION_UNKNOWN', `unsupported computer action: ${String(type)}`);
    }
    const def = ACTIONS[type];
    const known = new Set([...Object.keys(def.fields), ...Object.keys(META_FIELDS), 'type', 'action']);
    for (const key of Object.keys(raw)) {
        if (!known.has(key)) throw actionError('COMPUTER_ACTION_FIELD_UNKNOWN', `unknown field for ${type}: ${key}`);
    }

    const fields = {};
    for (const [name, spec] of Object.entries(def.fields)) {
        const value = raw[name];
        if (value === undefined || value === null) {
            if (spec.required) throw actionError('COMPUTER_ACTION_FIELD_REQUIRED', `${type} requires ${name}`);
            continue;
        }
        fields[name] = validateField(name, value, spec);
    }
    for (const [name, spec] of Object.entries(META_FIELDS)) {
        if (raw[name] === undefined || raw[name] === null) continue;
        fields[name] = validateField(name, raw[name], spec);
    }

    const target = targetOf({ type, ...fields });
    const normalized = {
        type,
        kind: def.kind,
        risk: riskOf({ type, ...fields }),
        target,
        args: fields,
        expect: fields.expect && typeof fields.expect === 'object' ? fields.expect : {}
    };
    if (fields.description) normalized.description = fields.description;
    if (fields.id) normalized.id = fields.id;
    normalized.retries = Number.isInteger(fields.retries) ? fields.retries : 0;
    normalized.timeoutMs = Number.isInteger(fields.timeoutMs) ? fields.timeoutMs : 15000;
    return normalized;
}

/** A stable, human readable target used for audits and approval binding. */
function targetOf(action) {
    const a = action.args || action;
    if (a.url) return a.url;
    if (a.selector && a.text) return `${a.selector}=${a.text}`;
    if (a.selector) return a.selector;
    if (a.role || a.name) return [a.role, a.name].filter(Boolean).join(':');
    if (a.path) return a.path;
    if (a.title) return a.title;
    if (a.automationId) return `uia:${a.automationId}`;
    if (a.name) return `uia:${a.name}`;
    if (typeof a.x === 'number' && typeof a.y === 'number') return `${a.x},${a.y}`;
    if (typeof a.fromX === 'number') return `${a.fromX},${a.fromY}->${a.toX},${a.toY}`;
    if (typeof a.key === 'string') return a.key;
    return null;
}

/** Base risk from the action table, escalated by risky content. */
function riskOf(action) {
    const def = ACTIONS[action.type];
    if (!def) throw actionError('COMPUTER_ACTION_UNKNOWN', `unsupported computer action: ${action.type}`);
    let risk = def.risk;
    const probe = [
        action.args && action.args.text, action.args && action.args.name,
        action.args && action.args.selector, action.args && action.args.title,
        action.args && action.args.name, action.args && action.args.automationId,
        action.args && action.args.url, action.target
    ].filter((value) => typeof value === 'string').join(' ');
    if (risk !== 'high' && probe && HIGH_RISK_RE.test(probe)) risk = 'high';
    return risk;
}

function domainOf(url) {
    try { return new URL(url).hostname.toLowerCase(); } catch { return null; }
}

function isDomainAllowed(url, scope = {}) {
    const host = domainOf(url);
    if (!host) return false;
    if (scope.allowAllDomains === true) return true;
    const domains = Array.isArray(scope.domains) ? scope.domains : [];
    for (const entry of domains) {
        if (typeof entry !== 'string' || !entry) continue;
        const rule = entry.toLowerCase();
        if (rule === host) return true;
        if (rule.startsWith('*.') && (host === rule.slice(2) || host.endsWith(rule.slice(1)))) return true;
    }
    return false;
}

/**
 * Bind an approval to the exact driver+action+target+args+scope. Any change to
 * the action invalidates the fingerprint, so a granted approval cannot be
 * widened or replayed against a different operation.
 */
function fingerprintOf({ driver, action, scope = {} }) {
    const material = JSON.stringify({
        driver: driver || null,
        type: action.type,
        target: action.target || null,
        args: action.args || {},
        scope: {
            domains: Array.isArray(scope.domains) ? scope.domains.slice().sort() : [],
            allowAllDomains: scope.allowAllDomains === true,
            uploadDirs: Array.isArray(scope.uploadDirs) ? scope.uploadDirs.slice().sort() : [],
            downloadDir: scope.downloadDir || null
        }
    });
    return crypto.createHash('sha256').update(material).digest('hex');
}

module.exports = {
    ACTIONS,
    MAX_TEXT,
    MAX_URL,
    normalizeAction,
    riskOf,
    targetOf,
    domainOf,
    isDomainAllowed,
    fingerprintOf,
    validateUrl,
    actionError
};
