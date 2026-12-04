// P5.5 Discord Application Command definitions and one-shot registration.
//
// The definitions are the single source of truth for what Discord shows. They
// only describe options; every command is executed by GatewayCore through the
// existing EntryDispatch/Service layer, never here.
const API_BASE = 'https://discord.com/api/v10';

const STRING = 3;
const SUB_COMMAND = 1;

function option(name, description, { required = false } = {}) {
    return { type: STRING, name, description, required };
}

const TASK_ID = () => option('task_id', 'Task ID（task_...）', { required: true });
const WORKER_ID = () => option('worker_id', 'Worker ID（或不填以列出全部）', { required: false });

const COMMANDS = [
    {
        name: 'help',
        description: '顯示 Stella 可用指令與權限說明',
        options: []
    },
    {
        name: 'status',
        description: '顯示 Gateway、Task、Queue 與 Worker 摘要',
        options: []
    },
    {
        name: 'task',
        description: '建立與管理 Task',
        options: [
            { type: SUB_COMMAND, name: 'create', description: '建立新 Task', options: [
                { type: STRING, name: 'text', description: '任務內容（1–8000 字）', required: true }
            ] },
            { type: SUB_COMMAND, name: 'list', description: '列出最近 Tasks', options: [] },
            { type: SUB_COMMAND, name: 'show', description: '顯示 Task 詳細狀態', options: [TASK_ID()] },
            { type: SUB_COMMAND, name: 'cancel', description: '取消 Task（owner）', options: [TASK_ID()] },
            { type: SUB_COMMAND, name: 'pause', description: '暫停 Task（owner）', options: [TASK_ID()] },
            { type: SUB_COMMAND, name: 'resume', description: '恢復 Task（owner）', options: [TASK_ID()] },
            { type: SUB_COMMAND, name: 'redispatch', description: '以相同內容建立新的派遣 Task（owner）', options: [TASK_ID()] }
        ]
    },
    {
        name: 'worker',
        description: 'Worker registry 與派遣狀態',
        options: [
            { type: SUB_COMMAND, name: 'list', description: '列出 Workers', options: [] },
            { type: SUB_COMMAND, name: 'status', description: '顯示單一 Worker 狀態', options: [WORKER_ID()] }
        ]
    }
];

function buildBulkOverwritePayload() {
    // Deep copy so callers cannot mutate the module-level definitions.
    return JSON.parse(JSON.stringify(COMMANDS));
}

/**
 * PUT the command set to Discord. Idempotent: bulk overwrite replaces the
 * application's command list instead of duplicating commands on every start.
 * @returns {Promise<{ok:boolean, status:number, commands?:Array, error?:string}>}
 */
async function registerCommands({
    applicationId,
    token,
    guildId = null,
    fetchImpl = fetch,
    baseUrl = API_BASE,
    commands = null
} = {}) {
    if (!applicationId) return { ok: false, status: 0, error: 'DISCORD_APPLICATION_ID is required' };
    if (!token) return { ok: false, status: 0, error: 'DISCORD_BOT_TOKEN is required' };
    const url = guildId
        ? `${baseUrl}/applications/${encodeURIComponent(applicationId)}/guilds/${encodeURIComponent(guildId)}/commands`
        : `${baseUrl}/applications/${encodeURIComponent(applicationId)}/commands`;
    try {
        const res = await fetchImpl(url, {
            method: 'PUT',
            headers: {
                authorization: `Bot ${token}`,
                'content-type': 'application/json'
            },
            body: JSON.stringify(commands || buildBulkOverwritePayload())
        });
        if (!res.ok) {
            let detail = '';
            try { detail = (await res.text()).slice(0, 300); } catch { /* ignore */ }
            return { ok: false, status: res.status, error: `Discord command registration failed (${res.status}) ${detail}` };
        }
        const body = await res.json();
        return { ok: true, status: res.status, commands: body };
    } catch (error) {
        return { ok: false, status: 0, error: (error && error.message) || 'registration request failed' };
    }
}

module.exports = {
    COMMANDS,
    buildBulkOverwritePayload,
    registerCommands
};
