import { h, button, card, empty, section } from '../dom.js';

// MCP integrations panel. All Core data is rendered with textContent; secrets
// are never part of webview state, and credential values are entered through
// VS Code's password prompt in the extension host.
export function renderIntegrations(root, state, { send }) {
    const mcp = state.mcp || {};
    const status = mcp.status || {};
    const counts = status.counts || {};
    const servers = Array.isArray(mcp.servers) ? mcp.servers : [];
    const plans = Array.isArray(mcp.plans) ? mcp.plans : (mcp.plan ? [mcp.plan] : []);
    const detail = mcp.detail || null;
    const pending = !!mcp.pending;

    root.append(section('MCP 整合', [
        h('div', { className: 'knowledge-stats' }, [
            stat('已安裝', counts.total || servers.length),
            stat('執行中', counts.running || 0),
            stat('工具', status.tools || 0),
            stat('健康', status.health || 0)
        ]),
        h('div', { className: 'row' }, [
            button(pending ? '掃描中…' : '掃描 Workspace', () => send({ type: 'mcp/analyze' }), {
                kind: 'primary', small: true, disabled: pending
            }),
            button('重新整理', () => send({ type: 'mcp/refresh' }), { small: true, disabled: pending })
        ]),
        h('div', { className: 'footer-hint', textContent: 'MCP 是 opt-in。安裝計畫會顯示啟動命令、網路與風險；外部程式以目前使用者權限執行，不是沙箱。' }),
        status.lastError ? h('div', { className: 'sub', textContent: `最近錯誤：${status.lastError}` }) : null
    ]));

    root.append(section('整合助理', [
        h('div', { className: 'row' }, [
            h('input', {
                id: 'comet-mcp-assistant',
                placeholder: '例如：幫我掃描並安裝目前的 MCP 設定',
                onkeydown: (event) => {
                    if (event.key !== 'Enter') return;
                    const value = event.target.value.trim();
                    if (value) send({ type: 'mcp/assistant', text: value });
                }
            }),
            button('詢問', () => {
                const input = root.querySelector('#comet-mcp-assistant');
                const value = input && input.value.trim();
                if (value) send({ type: 'mcp/assistant', text: value });
            }, { small: true, disabled: pending })
        ]),
        mcp.assistant
            ? card([
                h('div', { className: 'card-title', textContent: mcp.assistant.message || '' }),
                mcp.assistant.intent ? h('div', { className: 'sub', textContent: `意圖：${mcp.assistant.intent}` }) : null,
                mcp.assistant.suggestedAction && mcp.assistant.suggestedAction.type
                    ? h('div', { className: 'sub', textContent: `建議動作：${mcp.assistant.suggestedAction.type}${mcp.assistant.suggestedAction.requiresApproval ? '（需明確核准）' : ''}` })
                    : null
            ])
            : null
    ]));

    if (plans.length) {
        root.append(section('安裝計畫（需核准）', plans.map((plan) => planCard(plan, pending, send))));
    }

    root.append(section('已安裝伺服器', servers.length
        ? servers.map((server) => serverCard(server, detail, pending, send))
        : [empty('尚未安裝 MCP server。掃描 Workspace 的 comet.integrations.json 或 .mcp.json。')]));

    if (detail) {
        root.append(section(`工具與憑證 · ${detail.name}`, [
            h('div', { className: 'sub', textContent: `傳輸 ${detail.transport} · 範圍 ${detail.scopeType} · 版本 ${detail.version} · 狀態 ${detail.status}` }),
            h('div', { className: 'row' }, [
                button('設定憑證', () => send({ type: 'mcp/credential', serverId: detail.serverId }), { small: true, disabled: pending }),
                button('授權工具給 Worker', () => send({ type: 'mcp/permission', serverId: detail.serverId }), { small: true, disabled: pending })
            ]),
            ...(Array.isArray(detail.tools) && detail.tools.length
                ? detail.tools.map((tool) => card([
                    h('div', { className: 'card-title' }, [
                        h('span', { textContent: tool.name }),
                        h('span', { className: `pill risk-${tool.riskLevel || 'read'}`, textContent: tool.riskLevel || 'read' })
                    ]),
                    h('div', { className: 'sub', textContent: `${tool.exposedName || ''}${tool.enabled === false ? ' · 已停用' : ''}` }),
                    h('div', { className: 'citation', textContent: (tool.description || '').slice(0, 240) })
                ]))
                : [empty('尚未發現工具；請先啟動 server 並檢查健康。')]),
            h('div', { className: 'section-subtitle', textContent: '憑證（只顯示遮罩與指紋）' }),
            ...(Array.isArray(detail.credentials) && detail.credentials.length
                ? detail.credentials.map((cred) => card([
                    h('div', { className: 'card-title' }, [
                        h('span', { textContent: cred.key }),
                        h('span', { className: 'meta', textContent: cred.kind || '' })
                    ]),
                    h('div', { className: 'citation', textContent: `指紋 ${cred.fingerprint || ''} · ${cred.expiresAt ? `到期 ${cred.expiresAt}` : '無到期時間'}` }),
                    h('div', { className: 'actions' }, [
                        button('刪除', () => send({ type: 'mcp/credential-remove', serverId: detail.serverId, credentialId: cred.credentialId }), { small: true, disabled: pending })
                    ])
                ]))
                : [empty('尚未設定憑證。')]
            )
        ]));

        root.append(section('工具授權', (Array.isArray(mcp.permissions) ? mcp.permissions : [])
            .filter((p) => p.serverId === detail.serverId)
            .map((permission) => card([
                h('div', { className: 'card-title' }, [
                    h('span', { textContent: permission.toolName }),
                    h('span', { className: 'meta', textContent: permission.maxRisk || '' })
                ]),
                h('div', { className: 'citation', textContent: `Worker ${permission.workerId}` }),
                h('div', { className: 'actions' }, [
                    button('撤銷', () => send({ type: 'mcp/permission-revoke', permissionId: permission.permissionId }), { small: true, disabled: pending })
                ])
            ]))));

        if (Array.isArray(mcp.audit) && mcp.audit.length) {
            root.append(section('近期工具稽核', mcp.audit.slice(0, 12).map((entry) => h('div', { className: 'mcp-audit' }, [
                h('span', { className: `pill ${entry.decision === 'allowed' ? 'stage-completed' : 'stage-failed'}`, textContent: entry.decision }),
                h('span', { textContent: `${entry.toolName} · ${entry.reasonCode || entry.status || ''}` }),
                h('span', { className: 'meta', textContent: entry.createdAt || '' })
            ]))));
        }
    }
}

function stat(label, value) {
    return h('div', { className: 'knowledge-stat' }, [
        h('div', { className: 'knowledge-stat-value', textContent: value }),
        h('div', { className: 'knowledge-stat-label', textContent: label })
    ]);
}

function planCard(plan, pending, send) {
    const server = plan.server || {};
    const config = server.config || {};
    const command = config.command || server.command || '';
    const args = Array.isArray(config.args) ? config.args : (Array.isArray(server.args) ? server.args : []);
    const warnings = Array.isArray(plan.warnings) ? plan.warnings : [];
    const isUpdate = plan.kind === 'update';
    return card([
        h('div', { className: 'card-title' }, [
            h('span', { textContent: server.name || plan.planId }),
            h('span', { className: 'pill stage-approval', textContent: isUpdate ? '更新計畫' : '安裝計畫' })
        ]),
        h('div', { className: 'sub', textContent: `${server.transport || 'stdio'} · ${plan.scope ? plan.scope.scopeType : 'owner'} · ${plan.sourcePath || ''}` }),
        command ? h('div', { className: 'citation', textContent: `命令：${[command, ...args].join(' ')}` }) : null,
        server.url ? h('div', { className: 'citation', textContent: `URL：${server.url}` }) : null,
        ...warnings.slice(0, 10).map((warning) => h('div', { className: 'task-line warn', textContent: `⚠ ${warning.message || warning.code}` })),
        ...(Array.isArray(plan.readmeSuggestions) ? plan.readmeSuggestions.slice(0, 5).map((s) => (
            h('div', { className: 'citation', textContent: `README 建議（不會自動執行）：${s.command || s.text || ''}` })
        )) : []),
        h('div', { className: 'actions' }, [
            button(isUpdate ? '核准並更新' : '核准並安裝', () => send({
                type: isUpdate ? 'mcp/updateInstall' : 'mcp/install',
                planId: plan.planId, approvalHash: plan.approvalHash
            }), { kind: 'primary', small: true, disabled: pending })
        ])
    ]);
}

function serverCard(server, detail, pending, send) {
    const selected = detail && detail.serverId === server.serverId;
    const health = server.lastHealth || 'unknown';
    return card([
        h('div', { className: 'card-title' }, [
            h('span', { textContent: server.name }),
            h('span', { className: `pill stage-${server.status === 'running' ? 'completed' : server.status === 'error' ? 'failed' : 'queued'}`, textContent: server.status })
        ]),
        h('div', { className: 'sub', textContent: `${server.transport} · ${server.scopeType} · v${server.version} · ${server.toolCount || 0} 工具` }),
        h('div', { className: 'sub', textContent: `健康 ${health}${server.lastHealthAt ? ` · ${server.lastHealthAt}` : ''}` }),
        server.lastError ? h('div', { className: 'sub', textContent: `錯誤：${String(server.lastError).slice(0, 240)}` }) : null,
        h('div', { className: 'actions' }, [
            button(selected ? '已選取' : '詳細', () => send({ type: 'mcp/select', serverId: server.serverId }), { small: true, disabled: pending || selected }),
            button('啟動', () => send({ type: 'mcp/action', serverId: server.serverId, action: 'start' }), { small: true, disabled: pending }),
            button('停止', () => send({ type: 'mcp/action', serverId: server.serverId, action: 'stop' }), { small: true, disabled: pending }),
            button('健康', () => send({ type: 'mcp/action', serverId: server.serverId, action: 'health' }), { small: true, disabled: pending }),
            button('檢查更新', () => send({ type: 'mcp/update', serverId: server.serverId }), { small: true, disabled: pending }),
            button('停用', () => send({ type: 'mcp/action', serverId: server.serverId, action: 'disable' }), { small: true, disabled: pending }),
            button('啟用', () => send({ type: 'mcp/action', serverId: server.serverId, action: 'enable' }), { small: true, disabled: pending }),
            button('回復上一版', () => send({ type: 'mcp/action', serverId: server.serverId, action: 'rollback', version: Math.max(1, (server.version || 1) - 1) }), { small: true, disabled: pending }),
            button('移除', () => send({ type: 'mcp/action', serverId: server.serverId, action: 'uninstall' }), { small: true, disabled: pending })
        ])
    ], { selected });
}
