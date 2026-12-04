/**
 * Built-in repository bootstrap templates.
 *
 * A template is data, not a script: it renders small text files only. It never
 * clones, installs dependencies, runs commands or overwrites an existing file.
 */
const crypto = require('crypto');

const TEMPLATE_VERSION = '1.0.0';

function render(content, variables) {
    return String(content).replace(/\{\{([A-Za-z][A-Za-z0-9_]{0,40})\}\}/g, (match, key) => {
        return Object.prototype.hasOwnProperty.call(variables, key) ? String(variables[key]) : match;
    });
}

const TEMPLATES = [
    {
        id: 'agent-ready',
        name: 'Comet agent-ready repository',
        description: 'AGENTS.md entry point, .comet/config.json and a read-only CI check.',
        variables: ['projectName'],
        files: [
            {
                path: 'AGENTS.md',
                content: `# {{projectName}} — Agent guide\n\nThis repository is prepared for Project Comet.\n\n- Read \`.comet/config.json\` before changing behavior.\n- Project Comet remains the only orchestrator; external agents are Workers.\n- Never commit secrets. Use the Core credential store.\n- Record important decisions in the project plan or decision log.\n`
            },
            {
                path: '.comet/config.json',
                content: `{\n  "version": 1,\n  "project": { "name": "{{projectName}}" },\n  "workers": { "defaultTaskType": "general" },\n  "voice": { "enabled": true, "mode": "dictate" },\n  "permissions": { "requireApprovalForWrite": true }\n}\n`
            },
            {
                path: '.github/workflows/comet-check.yml',
                content: `name: Comet check\non: [push, pull_request]\npermissions:\n  contents: read\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - name: Verify template files\n        run: test -f AGENTS.md && test -f .comet/config.json\n`
            }
        ]
    },
    {
        id: 'node-service',
        name: 'Node service skeleton',
        description: 'A dependency-free HTTP handler with a node:test file.',
        variables: ['projectName'],
        files: [
            {
                path: 'src/service.js',
                content: `'use strict';\n\n// {{projectName}} service entry. No framework or network call is added here.\nfunction health() {\n    return { status: 'ok', service: '{{projectName}}' };\n}\n\nmodule.exports = { health };\n`
            },
            {
                path: 'test/service.test.js',
                content: `'use strict';\nconst test = require('node:test');\nconst assert = require('node:assert');\nconst { health } = require('../src/service');\n\ntest('health is deterministic', () => {\n    assert.deepStrictEqual(health(), { status: 'ok', service: '{{projectName}}' });\n});\n`
            },
            {
                path: '.comet/config.json',
                content: `{\n  "version": 1,\n  "project": { "name": "{{projectName}}" },\n  "workers": { "defaultTaskType": "coding" },\n  "permissions": { "requireApprovalForWrite": true }\n}\n`
            }
        ]
    },
    {
        id: 'vscode-extension',
        name: 'VS Code extension skeleton',
        description: 'A minimal extension manifest and activation entry.',
        variables: ['publisher', 'extensionName'],
        files: [
            {
                path: 'package.json',
                content: `{\n  "name": "{{extensionName}}",\n  "displayName": "{{extensionName}}",\n  "publisher": "{{publisher}}",\n  "version": "0.0.1",\n  "engines": { "vscode": "^1.85.0" },\n  "main": "./src/extension.js",\n  "activationEvents": ["onStartupFinished"],\n  "contributes": { "commands": [] }\n}\n`
            },
            {
                path: 'src/extension.js',
                content: `'use strict';\nconst vscode = require('vscode');\n\nfunction activate(context) {\n    context.subscriptions.push(vscode.commands.registerCommand('{{extensionName}}.hello', () => {\n        vscode.window.showInformationMessage('{{extensionName}} is active');\n    }));\n}\n\nfunction deactivate() {}\n\nmodule.exports = { activate, deactivate };\n`
            },
            {
                path: '.vscodeignore',
                content: `.git/**\nnode_modules/**\n*.vsix\n`
            }
        ]
    }
];

class RepoTemplateRegistry {
    list() {
        return TEMPLATES.map((template) => ({
            id: template.id, name: template.name, description: template.description,
            version: TEMPLATE_VERSION, variables: template.variables.slice(),
            files: template.files.map((file) => file.path)
        }));
    }

    get(id) {
        const template = TEMPLATES.find((item) => item.id === id);
        if (!template) throw Object.assign(new Error(`unknown repo template: ${id}`), { code: 'REPO_TEMPLATE_NOT_FOUND', status: 404 });
        return template;
    }

    render(id, variables = {}) {
        const template = this.get(id);
        const safeVars = {};
        for (const [key, value] of Object.entries(variables || {})) {
            if (typeof value !== 'string' || value.length > 120) {
                throw Object.assign(new Error(`invalid template variable: ${key}`), { code: 'REPO_TEMPLATE_VARIABLE_INVALID', status: 400 });
            }
            safeVars[key] = value.replace(/[<>{}]/g, '').trim();
        }
        const files = template.files.map((file) => {
            const content = render(file.content, safeVars);
            return {
                path: file.path,
                content,
                sha256: crypto.createHash('sha256').update(content).digest('hex'),
                bytes: Buffer.byteLength(content, 'utf8')
            };
        });
        return { id: template.id, version: TEMPLATE_VERSION, files };
    }
}

module.exports = { RepoTemplateRegistry, TEMPLATES, TEMPLATE_VERSION };
