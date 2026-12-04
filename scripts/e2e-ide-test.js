const http = require('http');
const cookie = 'todayai_session=369bc332e1acbb397a1a279660548f089112050a370d3585199ee29c0696739b';
const wsId = 'ws_06c676a1aba13267';

function post(path, body) {
  return new Promise((resolve, reject) => {
    const b = JSON.stringify(body);
    const req = http.request('http://127.0.0.1:3001' + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Cookie': cookie, 'Content-Length': Buffer.byteLength(b) }
    }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => resolve({ status: res.statusCode, body: d }));
    });
    req.on('error', reject);
    req.write(b); req.end();
  });
}

function get(path) {
  return new Promise((resolve, reject) => {
    http.get('http://127.0.0.1:3001' + path, { headers: { 'Cookie': cookie } }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => resolve({ status: res.statusCode, body: d }));
    }).on('error', reject);
  });
}

async function main() {
  // 1. Create package.json
  await post('/api/filesystem/write', { workspaceId: wsId, sessionId: 'ide-session-1', path: 'package.json', content: JSON.stringify({ name: 'demo', version: '1.0.0', scripts: { test: 'node test.js' } }, null, 2) });
  console.log('1. package.json written');

  // 2. Create test.js
  await post('/api/filesystem/write', { workspaceId: wsId, sessionId: 'ide-session-1', path: 'test.js', content: 'const assert = require("assert");\nassert.strictEqual(1 + 1, 2);\nconsole.log("all tests passed");\n' });
  console.log('2. test.js written');

  // 3. Create src/hello.js
  await post('/api/filesystem/write', { workspaceId: wsId, sessionId: 'ide-session-1', path: 'src/hello.js', content: 'export function greet(name) { return "Hello, " + name + "!"; }\n' });
  console.log('3. src/hello.js written');

  // 4. List files
  const list = await get('/api/filesystem/list?workspaceId=' + wsId);
  console.log('4. list:', list.body);

  // 5. Read hello.js
  const read = await get('/api/filesystem/read?workspaceId=' + wsId + '&path=src/hello.js');
  console.log('5. read hello.js:', read.body);

  // 6. Git status
  const git = await get('/api/git/status?workspaceId=' + wsId);
  const gj = JSON.parse(git.body);
  console.log('6. git status exit:', gj.exitCode, 'branch:', gj.branch, 'entries:', gj.entries ? gj.entries.length : 0);

  // 7. Git diff
  const diff = await get('/api/git/diff?workspaceId=' + wsId);
  const dj = JSON.parse(diff.body);
  console.log('7. git diff has content:', !!(dj.diff && dj.diff.length > 0));

  // 8. Run tests
  const tests = await post('/api/test/run', { workspaceId: wsId, sessionId: 'ide-session-1', timeoutMs: 60000 });
  console.log('8. tests:', tests.body);
}
main().catch(e => { console.error('ERROR:', e); process.exit(1); });
