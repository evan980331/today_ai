#!/usr/bin/env node
// Local static server for the webview interaction harness. Loopback only.
const http = require('http');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..', 'vscode-extension');
const port = Number(process.env.HARNESS_PORT || 4173);
const types = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.json': 'application/json'
};

http.createServer((req, res) => {
    const urlPath = decodeURIComponent(String(req.url || '/').split('?')[0]);
    const file = path.resolve(root, `.${urlPath === '/' ? '/test/ui/harness.html' : urlPath}`);
    if (!file.startsWith(root)) {
        res.writeHead(403).end('forbidden');
        return;
    }
    fs.readFile(file, (error, data) => {
        if (error) {
            res.writeHead(404).end('not found');
            return;
        }
        res.writeHead(200, { 'content-type': types[path.extname(file)] || 'application/octet-stream' });
        res.end(data);
    });
}).listen(port, '127.0.0.1', () => console.log(`[webview-harness] http://127.0.0.1:${port}/test/ui/harness.html`));
