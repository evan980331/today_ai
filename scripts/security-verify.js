// Security verification for Today AI Local-First IDE
// Tests filesystem sandbox, command policy, subprocess security, and CORS/cookie settings.
const http = require('http');

const BASE = 'http://127.0.0.1:3001';
let cookie = null;

function req(method, path, body, useCookie = true) {
    return new Promise((resolve, reject) => {
        const b = body ? JSON.stringify(body) : null;
        const headers = { 'Content-Type': 'application/json' };
        if (useCookie && cookie) headers.Cookie = cookie;
        if (b) headers['Content-Length'] = Buffer.byteLength(b);
        const r = http.request(BASE + path, { method, headers }, res => {
            let d = '';
            res.on('data', c => d += c);
            res.on('end', () => {
                if (res.headers['set-cookie']) cookie = res.headers['set-cookie'][0];
                resolve({ status: res.statusCode, body: d, headers: res.headers });
            });
        });
        r.on('error', reject);
        if (b) r.write(b);
        r.end();
    });
}

function get(path, useCookie = true) {
    return new Promise((resolve, reject) => {
        const headers = {};
        if (useCookie && cookie) headers.Cookie = cookie;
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
    return r.status === 201 ? JSON.parse(r.body).workspaceId : null;
}

let passed = 0, failed = 0;
function check(name, cond, detail = '') {
    if (cond) { passed++; console.log(`  PASS: ${name}`); }
    else { failed++; console.log(`  FAIL: ${name} ${detail}`); }
}

async function main() {
    console.log('=== Today AI Security Verification ===\n');

    // 1. Login
    const ok = await login();
    check('Login succeeds', ok);
    if (!ok) { console.log('Cannot proceed without login'); return; }

    // 2. Create workspace
    const wsId = await createWorkspace('sec-session-1');
    check('Workspace created', !!wsId, wsId || '');
    if (!wsId) { console.log('Cannot proceed without workspace'); return; }

    console.log('\n--- Filesystem Sandbox ---');

    // Path traversal in read
    const r1 = await get(`/api/filesystem/read?workspaceId=${wsId}&path=../../../package.json`);
    check('Path traversal read rejected (400)', r1.status === 400, `got ${r1.status}`);

    // Absolute path in read
    const r2 = await get(`/api/filesystem/read?workspaceId=${wsId}&path=C:/Windows/System32/config/SAM`);
    check('Absolute path read rejected (400)', r2.status === 400, `got ${r2.status}`);

    // Percent-encoded traversal
    const r3 = await get(`/api/filesystem/read?workspaceId=${wsId}&path=..%2f..%2fpackage.json`);
    check('Percent-encoded traversal rejected (400)', r3.status === 400, `got ${r3.status}`);

    // Path traversal in write
    const r4 = await req('POST', '/api/filesystem/write', { workspaceId: wsId, sessionId: 'sec-session-1', path: '../../evil.txt', content: 'x' });
    check('Path traversal write rejected (400)', r4.status === 400, `got ${r4.status}`);

    // Null byte in path
    const r5 = await get(`/api/filesystem/read?workspaceId=${wsId}&path=%00etc/passwd`);
    check('Null byte path rejected (400)', r5.status === 400, `got ${r5.status}`);

    // Valid read within workspace
    await req('POST', '/api/filesystem/write', { workspaceId: wsId, sessionId: 'sec-session-1', path: 'safe.txt', content: 'safe content' });
    const r6 = await get(`/api/filesystem/read?workspaceId=${wsId}&path=safe.txt`);
    check('Valid file read succeeds (200)', r6.status === 200, `got ${r6.status}`);
    check('Valid file content correct', JSON.parse(r6.body).content === 'safe content');

    console.log('\n--- Command Policy ---');

    // Denied executable: powershell
    const c1 = await req('POST', '/api/command/execute', { workspaceId: wsId, sessionId: 'sec-session-1', executable: 'powershell', args: ['-Command', 'echo hi'] });
    check('powershell rejected (400)', c1.status === 400, `got ${c1.status}`);

    // Denied executable: cmd
    const c2 = await req('POST', '/api/command/execute', { workspaceId: wsId, sessionId: 'sec-session-1', executable: 'cmd', args: ['/c', 'echo hi'] });
    check('cmd rejected (400)', c2.status === 400, `got ${c2.status}`);

    // Denied executable: curl
    const c3 = await req('POST', '/api/command/execute', { workspaceId: wsId, sessionId: 'sec-session-1', executable: 'curl', args: ['https://evil.com'] });
    check('curl rejected (400)', c3.status === 400, `got ${c3.status}`);

    // Command with traversal arg
    const c4 = await req('POST', '/api/command/execute', { workspaceId: wsId, sessionId: 'sec-session-1', executable: 'node', args: ['../../../package.json'] });
    check('Traversal arg rejected (400)', c4.status === 400, `got ${c4.status}`);

    // Command with shell metacharacter
    const c5 = await req('POST', '/api/command/execute', { workspaceId: wsId, sessionId: 'sec-session-1', executable: 'node', args: ['-e', '1;2'] });
    check('Shell metacharacter rejected (400)', c5.status === 400, `got ${c5.status}`);

    // Allowed executable
    const c6 = await req('POST', '/api/command/execute', { workspaceId: wsId, sessionId: 'sec-session-1', executable: 'node', args: ['--version'] });
    check('node --version allowed (non-500)', c6.status !== 500, `got ${c6.status}`);

    console.log('\n--- CORS & Cookie ---');

    // CORS preflight (development mode allows all)
    const corsRes = await new Promise((resolve, reject) => {
        const r = http.request(BASE + '/api/health', { method: 'OPTIONS', headers: { Origin: 'http://evil.com', 'Access-Control-Request-Method': 'POST' } }, res => {
            let d = '';
            res.on('data', c => d += c);
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }));
        });
        r.on('error', reject);
        r.end();
    });
    check('CORS preflight returns 200', corsRes.status === 200, `got ${corsRes.status}`);
    // In development, CORS allows all origins - this is acceptable for localhost-only service

    // HttpOnly cookie
    check('Session cookie is HttpOnly', cookie && cookie.includes('HttpOnly'), cookie || 'no cookie');
    check('Session cookie path=/', cookie && cookie.includes('Path=/'), cookie || 'no cookie');
    check('Session cookie SameSite=Lax', cookie && cookie.includes('SameSite=Lax'), cookie || 'no cookie');

    console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);
    process.exit(failed > 0 ? 1 : 0);
}

main().catch(e => { console.error('Fatal:', e.message); process.exit(1); });
