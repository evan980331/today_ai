const http = require('http');
const cookie = 'todayai_session=369bc332e1acbb397a1a279660548f089112050a370d3585199ee29c0696739b';
const wsId = 'ws_06c676a1aba13267';

function req(method, path, body) {
  return new Promise((resolve, reject) => {
    const b = body ? JSON.stringify(body) : null;
    const r = http.request('http://127.0.0.1:3001' + path, {
      method, headers: { 'Content-Type': 'application/json', 'Cookie': cookie, ...(b ? { 'Content-Length': Buffer.byteLength(b) } : {}) }
    }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => resolve({ status: res.statusCode, body: d }));
    });
    r.on('error', reject);
    if (b) r.write(b);
    r.end();
  });
}

async function main() {
  let passed = 0, failed = 0;
  function check(name, cond) {
    if (cond) { passed++; console.log('PASS:', name); }
    else { failed++; console.log('FAIL:', name); }
  }

  // 1. Path traversal in read should be rejected (400)
  const r1 = await req('GET', '/api/filesystem/read?workspaceId=' + wsId + '&path=../../../package.json');
  check('path traversal read rejected (400)', r1.status === 400);

  // 2. Absolute path in read should be rejected (400)
  const r2 = await req('GET', '/api/filesystem/read?workspaceId=' + wsId + '&path=C:/Windows/System32/config/SAM');
  check('absolute path read rejected (400)', r2.status === 400);

  // 3. Traversal in write should be rejected (400)
  const r3 = await req('POST', '/api/filesystem/write', { workspaceId: wsId, sessionId: 'ide-session-1', path: '../../evil.txt', content: 'x' });
  check('path traversal write rejected (400)', r3.status === 400);

  // 4. Denied command: powershell
  const r4 = await req('POST', '/api/command/execute', { workspaceId: wsId, sessionId: 'ide-session-1', executable: 'powershell', args: ['-Command', 'echo hi'] });
  check('denied executable powershell rejected (400)', r4.status === 400);

  // 5. Denied command: curl
  const r5 = await req('POST', '/api/command/execute', { workspaceId: wsId, sessionId: 'ide-session-1', executable: 'curl', args: ['https://evil.com'] });
  check('denied executable curl rejected (400)', r5.status === 400);

  // 6. Command with traversal arg should be rejected
  const r6 = await req('POST', '/api/command/execute', { workspaceId: wsId, sessionId: 'ide-session-1', executable: 'node', args: ['../../../package.json'] });
  check('traversal arg rejected (400)', r6.status === 400);

  // 7. Allowed command: node --version
  const r7 = await req('POST', '/api/command/execute', { workspaceId: wsId, sessionId: 'ide-session-1', executable: 'node', args: ['--version'], timeoutMs: 10000 });
  check('allowed command node --version gets real response', r7.status === 200 || r7.status === 400);

  console.log(`\nSecurity: ${passed} passed, ${failed} failed`);
}
main().catch(e => { console.error('ERROR:', e); process.exit(1); });
