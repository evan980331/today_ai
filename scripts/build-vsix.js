#!/usr/bin/env node
// Build a VSIX for the Project Comet — Stella VS Code extension.
//
// A VSIX is an OPC zip: extension.vsixmanifest + [Content_Types].xml +
// extension/**. This script assembles that layout (no network, no vsce
// dependency) and zips it with PowerShell Compress-Archive, then verifies the
// archive by extracting it and checking the manifest and entry point.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const extDir = path.join(root, 'vscode-extension');
const pkg = JSON.parse(fs.readFileSync(path.join(extDir, 'package.json'), 'utf8'));
const distDir = path.join(extDir, 'dist');
const stage = path.join(distDir, 'stage');
const version = pkg.version;
const outName = `${pkg.name}-${version}.vsix`;
const outPath = path.join(distDir, outName);

function rm(dir) {
    fs.rmSync(dir, { recursive: true, force: true });
}

function copyRecursive(src, dest) {
    const stat = fs.statSync(src);
    if (stat.isDirectory()) {
        fs.mkdirSync(dest, { recursive: true });
        for (const entry of fs.readdirSync(src)) copyRecursive(path.join(src, entry), path.join(dest, entry));
        return;
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
}

rm(stage);
fs.mkdirSync(path.join(stage, 'extension'), { recursive: true });
copyRecursive(path.join(extDir, 'package.json'), path.join(stage, 'extension', 'package.json'));
copyRecursive(path.join(extDir, 'README.md'), path.join(stage, 'extension', 'README.md'));
const changelog = path.join(extDir, 'CHANGELOG.md');
if (fs.existsSync(changelog)) copyRecursive(changelog, path.join(stage, 'extension', 'CHANGELOG.md'));
copyRecursive(path.join(extDir, 'src'), path.join(stage, 'extension', 'src'));
copyRecursive(path.join(extDir, 'media'), path.join(stage, 'extension', 'media'));

const manifest = `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="${pkg.name}" Version="${version}" Publisher="${pkg.publisher}" />
    <DisplayName>${pkg.displayName}</DisplayName>
    <Description xml:space="preserve">${pkg.description}</Description>
    <Tags>stella,orchestrator,tasks,ai</Tags>
    <Categories>Other</Categories>
    <GalleryFlags>Public</GalleryFlags>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${pkg.engines.vscode}" />
    </Properties>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
  </Assets>
</PackageManifest>
`;
const contentTypes = `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="json" ContentType="application/json" />
  <Default Extension="js" ContentType="application/javascript" />
  <Default Extension="svg" ContentType="image/svg+xml" />
  <Default Extension="md" ContentType="text/markdown" />
  <Default Extension="vsixmanifest" ContentType="text/xml" />
</Types>
`;
fs.writeFileSync(path.join(stage, 'extension.vsixmanifest'), manifest, 'utf8');
fs.writeFileSync(path.join(stage, '[Content_Types].xml'), contentTypes, 'utf8');

const zipPath = path.join(distDir, 'payload.zip');
try { fs.unlinkSync(zipPath); } catch { /* fresh */ }
const scriptPath = path.join(distDir, 'pack.ps1');
fs.writeFileSync(scriptPath, [
    '$ErrorActionPreference = "Stop"',
    `Compress-Archive -Path (Join-Path '${stage.replace(/'/g, "''")}' '*') -DestinationPath '${zipPath.replace(/'/g, "''")}' -Force`,
    `Move-Item -Force '${zipPath.replace(/'/g, "''")}' '${outPath.replace(/'/g, "''")}'`
].join('\n'), 'utf8');
execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], { stdio: 'inherit' });
fs.unlinkSync(scriptPath);

if (!fs.existsSync(outPath)) throw new Error('VSIX was not created');
const size = fs.statSync(outPath).size;
if (size < 2000) throw new Error(`VSIX looks too small: ${size} bytes`);

// Verify by extracting into a temp folder.
const verifyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'comet-vsix-'));
execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
    `Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::ExtractToDirectory('${outPath.replace(/'/g, "''")}', '${verifyDir.replace(/'/g, "''")}')`
], { stdio: 'inherit' });
const required = [
    'extension.vsixmanifest', '[Content_Types].xml', 'extension/package.json',
    'extension/src/extension.js', 'extension/src/views/sidebar.js',
    'extension/media/js/app.js', 'extension/media/sidebar.css'
];
const missing = required.filter((rel) => !fs.existsSync(path.join(verifyDir, rel)));
if (missing.length) throw new Error(`VSIX missing entries: ${missing.join(', ')}`);
const installed = JSON.parse(fs.readFileSync(path.join(verifyDir, 'extension/package.json'), 'utf8'));
fs.rmSync(verifyDir, { recursive: true, force: true });

console.log(JSON.stringify({
    ok: true,
    vsix: outPath,
    sizeBytes: size,
    id: installed.name,
    displayName: installed.displayName,
    version: installed.version,
    publisher: installed.publisher,
    contributes: {
        commands: installed.contributes.commands.length,
        views: installed.contributes.views.comet.map((v) => `${v.id}:${v.type || 'tree'}`)
    }
}, null, 2));
