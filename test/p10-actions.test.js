const test = require('node:test');
const assert = require('node:assert');
const {
    normalizeAction, riskOf, fingerprintOf, isDomainAllowed, domainOf, validateUrl
} = require('../src/services/computer/actionSchema');
const { compilePlan } = require('../src/services/computer/planner');

test.describe('P10.2 action schema and planner', () => {
    test('1. valid browser and desktop actions normalize with kind, risk and target', () => {
        const nav = normalizeAction({ type: 'browser.navigate', url: 'https://example.com/docs' });
        assert.strictEqual(nav.kind, 'browser');
        assert.strictEqual(nav.risk, 'read');
        assert.strictEqual(nav.target, 'https://example.com/docs');
        assert.strictEqual(nav.timeoutMs, 15000);

        const click = normalizeAction({ type: 'browser.click', selector: '#save' });
        assert.strictEqual(click.risk, 'write');
        assert.strictEqual(click.target, '#save');

        const shot = normalizeAction({ type: 'desktop.screenshot' });
        assert.strictEqual(shot.kind, 'desktop');
        assert.strictEqual(shot.risk, 'read');
    });

    test('2. unknown actions and unknown fields are rejected', () => {
        assert.throws(() => normalizeAction({ type: 'browser.evalJs', script: 'x' }), (err) => err.code === 'COMPUTER_ACTION_UNKNOWN');
        assert.throws(() => normalizeAction({ type: 'browser.click', selector: '#a', evil: 1 }), (err) => err.code === 'COMPUTER_ACTION_FIELD_UNKNOWN');
        assert.throws(() => normalizeAction('navigate'), (err) => err.code === 'COMPUTER_ACTION_INVALID');
        assert.throws(() => normalizeAction({ type: 'browser.type', selector: '#a' }), (err) => err.code === 'COMPUTER_ACTION_FIELD_REQUIRED');
    });

    test('3. field limits are enforced', () => {
        assert.throws(() => normalizeAction({ type: 'browser.type', selector: '#a', text: 'x'.repeat(4001) }),
            (err) => err.code === 'COMPUTER_ACTION_FIELD_INVALID');
        assert.throws(() => normalizeAction({ type: 'browser.click', selector: '#a', index: -1 }),
            (err) => err.code === 'COMPUTER_ACTION_FIELD_INVALID');
        assert.throws(() => normalizeAction({ type: 'browser.click', selector: '#a', button: 'nuke' }),
            (err) => err.code === 'COMPUTER_ACTION_FIELD_INVALID');
        assert.throws(() => normalizeAction({ type: 'browser.type', selector: '#a', text: 42 }),
            (err) => err.code === 'COMPUTER_ACTION_FIELD_INVALID');
    });

    test('4. non-http urls and embedded credentials are refused', () => {
        for (const url of ['javascript:alert(1)', 'file:///c:/Windows/win.ini', 'data:text/html,hi', 'ftp://x.test/']) {
            assert.throws(() => validateUrl(url), (err) => err.code === 'COMPUTER_URL_INVALID', url);
        }
        assert.throws(() => validateUrl('https://user:pass@example.test/'), (err) => err.code === 'COMPUTER_URL_INVALID');
        assert.strictEqual(validateUrl('https://example.test/a?b=1').hostname, 'example.test');
    });

    test('5. risky content escalates an otherwise write action to high risk', () => {
        assert.strictEqual(riskOf(normalizeAction({ type: 'browser.click', name: 'Pay now' })), 'high');
        assert.strictEqual(riskOf(normalizeAction({ type: 'browser.click', name: 'Publish release' })), 'high');
        assert.strictEqual(riskOf(normalizeAction({ type: 'desktop.type', text: 'my password is hunter2' })), 'high');
        assert.strictEqual(riskOf(normalizeAction({ type: 'browser.click', name: 'Next page' })), 'write');
        assert.strictEqual(riskOf(normalizeAction({ type: 'browser.download' })), 'high');
    });

    test('6. domain allow-list supports exact, wildcard and deny-by-default', () => {
        assert.strictEqual(domainOf('https://Docs.Example.com/x'), 'docs.example.com');
        assert.strictEqual(isDomainAllowed('https://example.com/', { domains: ['example.com'] }), true);
        assert.strictEqual(isDomainAllowed('https://sub.example.com/', { domains: ['*.example.com'] }), true);
        assert.strictEqual(isDomainAllowed('https://evilexample.com/', { domains: ['*.example.com'] }), false);
        assert.strictEqual(isDomainAllowed('https://example.com/', { domains: [] }), false);
        assert.strictEqual(isDomainAllowed('https://example.com/', { allowAllDomains: true }), true);
        assert.strictEqual(isDomainAllowed('not a url', { allowAllDomains: true }), false);
    });

    test('7. fingerprint binds driver, action, target, args and scope', () => {
        const action = normalizeAction({ type: 'browser.type', selector: '#q', text: 'hello' });
        const base = fingerprintOf({ driver: 'fake_browser', action, scope: { domains: ['example.com'] } });
        assert.match(base, /^[0-9a-f]{64}$/);
        const same = fingerprintOf({ driver: 'fake_browser', action: normalizeAction({ type: 'browser.type', selector: '#q', text: 'hello' }), scope: { domains: ['example.com'] } });
        assert.strictEqual(base, same);
        const otherText = fingerprintOf({ driver: 'fake_browser', action: normalizeAction({ type: 'browser.type', selector: '#q', text: 'bye' }), scope: { domains: ['example.com'] } });
        assert.notStrictEqual(base, otherText);
        const otherDriver = fingerprintOf({ driver: 'playwright_chromium', action, scope: { domains: ['example.com'] } });
        assert.notStrictEqual(base, otherDriver);
        const otherScope = fingerprintOf({ driver: 'fake_browser', action, scope: { domains: ['other.com'] } });
        assert.notStrictEqual(base, otherScope);
        const reordered = fingerprintOf({ driver: 'fake_browser', action, scope: { domains: ['b.com', 'a.com'] } });
        const reordered2 = fingerprintOf({ driver: 'fake_browser', action, scope: { domains: ['a.com', 'b.com'] } });
        assert.strictEqual(reordered, reordered2);
    });

    test('8. the planner compiles arrays and { steps } and enforces the step cap', () => {
        const compiled = compilePlan([
            { type: 'browser.navigate', url: 'https://example.com/' },
            { type: 'browser.screenshot' }
        ]);
        assert.strictEqual(compiled.actions.length, 2);
        assert.strictEqual(compiled.maxSteps, 40);
        assert.strictEqual(compilePlan({ steps: [{ type: 'browser.screenshot' }] }).actions.length, 1);
        assert.throws(() => compilePlan([]), (err) => err.code === 'COMPUTER_PLAN_EMPTY');
        assert.throws(() => compilePlan({ nope: true }), (err) => err.code === 'COMPUTER_PLAN_INVALID');
        assert.throws(() => compilePlan(Array.from({ length: 5 }, () => ({ type: 'browser.screenshot' })), { maxSteps: 3 }),
            (err) => err.code === 'COMPUTER_PLAN_TOO_LARGE');
    });

    test('9. an invalid step reports its index and never reaches a driver', () => {
        assert.throws(() => compilePlan([
            { type: 'browser.screenshot' },
            { type: 'browser.evalJs' }
        ]), (err) => err.code === 'COMPUTER_ACTION_UNKNOWN' && err.stepIndex === 1 && /step 1/.test(err.message));
    });
});
