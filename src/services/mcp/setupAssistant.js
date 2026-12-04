/**
 * Deterministic natural-language setup assistant.
 *
 * It maps common Chinese/English setup intents to safe next actions. It never
 * installs, starts, authorizes or executes anything; the caller still requires
 * explicit approval and credentials. No model is invoked.
 */
function interpret(text, { servers = [] } = {}) {
    const raw = String(text || '').trim();
    if (!raw) throw Object.assign(new Error('text is required'), { status: 400, code: 'MCP_ASSISTANT_INVALID' });
    if (raw.length > 1000) throw Object.assign(new Error('text is too long'), { status: 400, code: 'MCP_ASSISTANT_INVALID' });
    const lower = raw.toLowerCase();
    const found = servers.find((s) => {
        const name = String(s.name || '').toLowerCase();
        const slug = String(s.slug || '').toLowerCase();
        return (name && lower.includes(name)) || (slug && lower.includes(slug));
    }) || null;
    const has = (...words) => words.some((w) => lower.includes(w));

    if (has('安裝', '新增', '加入', '設定整合', 'install', 'add ', 'setup ')) {
        return {
            intent: 'install',
            server: found ? { serverId: found.serverId, name: found.name } : null,
            message: found
                ? `已找到 ${found.name}。請先分析 manifest，確認 command、網路目的地與權限後再安裝。`
                : '請先掃描 Workspace 的 comet.integrations.json 或 .mcp.json；我不會直接執行 README 指令。',
            suggestedAction: { type: 'analyze', requiresApproval: true }
        };
    }
    if (has('憑證', 'token', 'api key', 'oauth', '授權', 'credential')) {
        return {
            intent: 'credential',
            server: found ? { serverId: found.serverId, name: found.name } : null,
            message: '憑證只會加密存到本機 Core；請在整合分頁輸入，我不會在聊天中要求你貼出 secret。',
            suggestedAction: { type: 'credential', requiresApproval: false }
        };
    }
    if (has('健康', '檢查', '連線', 'health', 'check', 'ping')) {
        return {
            intent: 'health',
            server: found ? { serverId: found.serverId, name: found.name } : null,
            message: found ? `可以檢查 ${found.name} 的連線健康狀態。` : '請先選擇要檢查的 MCP server。',
            suggestedAction: found ? { type: 'health', serverId: found.serverId } : null
        };
    }
    if (has('啟動', 'start', '啟用', 'enable')) {
        return {
            intent: has('啟用', 'enable') ? 'enable' : 'start',
            server: found ? { serverId: found.serverId, name: found.name } : null,
            message: found ? `可以啟動 ${found.name}；這會執行它設定的外部程式。` : '請先選擇要啟動的 MCP server。',
            suggestedAction: found ? { type: found ? (has('啟用', 'enable') ? 'enable' : 'start') : 'start', serverId: found.serverId } : null
        };
    }
    if (has('停止', 'stop', '停用', 'disable')) {
        return {
            intent: has('停用', 'disable') ? 'disable' : 'stop',
            server: found ? { serverId: found.serverId, name: found.name } : null,
            message: found ? `可以停止 ${found.name}。` : '請先選擇要停止的 MCP server。',
            suggestedAction: found ? { type: has('停用', 'disable') ? 'disable' : 'stop', serverId: found.serverId } : null
        };
    }
    if (has('移除', '刪除', 'uninstall', 'remove')) {
        return {
            intent: 'uninstall',
            server: found ? { serverId: found.serverId, name: found.name } : null,
            message: '移除會停止 server、刪除憑證與工具授權，但保留稽核紀錄；需要再次確認。',
            suggestedAction: found ? { type: 'uninstall', serverId: found.serverId, requiresApproval: true } : null
        };
    }
    if (has('工具', 'tools', '列表', 'list', '狀態', 'status')) {
        return {
            intent: 'list',
            server: found ? { serverId: found.serverId, name: found.name } : null,
            message: found ? `${found.name} 的工具與風險分類可在整合分頁查看。` : '目前沒有指定 server；可在整合分頁查看已安裝清單。',
            suggestedAction: { type: 'list' }
        };
    }
    return {
        intent: 'help',
        server: found ? { serverId: found.serverId, name: found.name } : null,
        message: '我可以協助：掃描／安裝整合、設定憑證、啟動或停止 server、檢查健康、管理工具授權與移除。',
        suggestedAction: null
    };
}

module.exports = { interpret };
