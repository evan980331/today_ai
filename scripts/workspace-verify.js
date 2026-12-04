// Workspace isolation verification for Today AI Local-First IDE
const http = require('http');

const BASE = 'http://127.0.0.1:3001';
let cookie = null;

function req(method, path, body) {
    return new Promise((resolve, reject) => {
        const b = body ? JSON.stringify(body) : null;
        const headers = { 'Content-Type': 'application/json' };
        if (b) headers['Content-Length'] = Buffer.byteLength(b);
        if (cookie) headers.Cookie = cookie;
        const r = http.request(BASE + path, { method, headers }, res => {
            let d = '';
            res.on('data', c => d += c);
            res.on('end', () => {
                if (res.headers['set-cookie']) cookie = Array.isArray(res.headers['set-cookie']) ? res.headers['set-cookie'][0] : res.headers['set-cookie'];
                console.log('DEBUG:', method, path, '->', res.statusCode, cookie ? 'cookie set' : 'no cookie');
                resolve({ status: res.statusCode, body: d });
            });
        });
        r.on('error', reject);
        if (b) r.write(b);
        r.end();
    });
}

function get(path) {
    return new Promise((resolve, reject) => {
        const headers = {};
        if (cookie) headers.Cookie = cookie;
        http.get(BASE + path, { headers }, res => {
            let d = '';
            res.on('data', c => d += c);
            res.on('end', () => resolve({ status: res.statusCode, body: d }));
        }).on('error', reject);
    });
}

async function login() {
    const r = await req('POST', '/api/auth/login', { username: 'sui', password: 'evan0331' });
    return r.status === 200;
}

async function createWorkspace(sessionId) {
    const r = await req('POST', '/api/workspaces', { sessionId, repository: null });
    return r.status === 201 ? JSON.parse(r.body) : null;
}

let passed = 0, failed = 0;
function check(name, cond, detail = '') {
    if (cond) { passed++; console.log(`  PASS: ${name}`); }
    else { failed++; console.log(`  FAIL: ${name} ${detail}`); }
}

async function main() {
    console.log('=== Today AI Workspace Isolation Verification ===\n');

    const ok = await login();
    check('Login succeeds', ok);
    if (!ok) return;

    const ws1 = await createWorkspace('ws-session-1');
    const ws2 = await createWorkspace('ws-session-2');
    check('Workspace 1 created', !!ws1, ws1 ? ws1.workspaceId : '');
    check('Workspace 2 created', !!ws2, ws2 ? ws2.workspaceId : '');
    if (!ws1 || !ws2) return;
    check('Workspaces have different IDs', ws1.workspaceId !== ws2.workspaceId);

    console.log('\n--- Independent File Trees ---');

    await req('POST', '/api/filesystem/write', {
        workspaceId: ws1.workspaceId, sessionId: 'ws-session-1',
        path: 'project-a.js', content: 'console.log("project A");\n'
    });
    await req('POST', '/api/filesystem/write', {
        workspaceId: ws2.workspaceId, sessionId: 'ws-session-2',
        path: 'project-b.js', content: 'console.log("project B");\n'
    });

    const l1 = await get(`/api/filesystem/list?workspaceId=${ws1.workspaceId}`);
    const l1j = JSON.parse(l1.body);
    const l2 = await get(`/api/filesystem/list?workspaceId=${ws2.workspaceId}`);
    const l2j = JSON.parse(l2.body);
    check('WS1 contains project-a.js', l1j.entries.some(e => e.name === 'project-a.js'));
    check('WS1 does NOT contain project-b.js', !l1j.entries.some(e => e.name === 'project-b.js'));
    check('WS2 contains project-b.js', l2j.entries.some(e => e.name === 'project-b.js'));
    check('WS2 does NOT contain project-a.js', !l2j.entries.some(e => e.name === 'project-a.js'));

    const r1 = await get(`/api/filesystem/read?workspaceId=${ws1.workspaceId}&path=project-a.js`);
    const r1j = JSON.parse(r1.body);
    check('WS1 reads project-a.js correctly', r1.status === 200 && r1j.content.includes('project A'));

    const r2 = await get(`/api/filesystem/read?workspaceId=${ws2.workspaceId}&path=project-a.js`);
    check('WS2 cannot read WS1 project-a.js (404)', r2.status === 404, `got ${r2.status}`);

    console.log('\n--- Git Status & Diff ---');

    const g1 = await get(`/api/git/status?workspaceId=${ws1.workspaceId}`);
    const g1j = JSON.parse(g1.body);
    const g2 = await get(`/api/git/status?workspaceId=${ws2.workspaceId}`);
    const g2j = JSON.parse(g2.body);
    check('WS1 Git status works', g1.status === 200, `got ${g1.status}`);
    check('WS2 Git status works', g2.status === 200, `got ${g2.status}`);
    check('WS1 has branch info', typeof g1j.branch === 'string');
    check('WS2 has branch info', typeof g2j.branch === 'string');

    const d1 = await get(`/api/git/diff?workspaceId=${ws1.workspaceId}`);
    const d1j = JSON.parse(d1.body);
    const d2 = await get(`/api/git/diff?workspaceId=${ws2.workspaceId}`);
    const d2j = JSON.parse(d2.body);
    check('WS1 Git diff works', d1.status === 200, `got ${d1.status}`);
    check('WS2 Git diff works', d2.status === 200, `got ${d2.status}`);
    check('WS1 diff contains project-a.js', d1j.diff.includes('project-a.js'));
    check('WS2 diff contains project-b.js', d2j.diff.includes('project-b.js'));
    check('WS1 diff does NOT contain project-b.js', !d1j.diff.includes('project-b.js'));
    check('WS2 diff does NOT contain project-a.js', !d2j.diff.includes('project-a.js'));

    console.log('\n--- Workspace Switching ---');

    const wl = await get('/api/workspaces');
    const wlj = JSON.parse(wl.body);
    check('Workspace list endpoint works', wl.status === 200);
    check('Both workspaces in list', wlj.workspaces.length >= 2);

    const sw = await req('POST', '/api/workspaces/switch', { sessionId: 'ws-session-2', workspaceId: ws2.workspaceId });
    check('Workspace switch works', sw.status === 200, `got ${sw.status}`);
    if (sw.status === 200) {
        const swj = JSON.parse(sw.body);
        check('Switch returns correct workspaceId', swj.workspaceId === ws2.workspaceId);
        check('Switch returns correct sessionId', swj.sessionId === 'ws-session-2');
    }

    console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);
    process.exit(failed > 0 ? 1 : 0);
}

main().catch(e => { console.error('Fatal:', e.message); process.exit(1); });
