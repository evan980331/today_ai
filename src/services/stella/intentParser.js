// P5.9 deterministic intent parser for Stella Chat.
//
// No model, no network, no hidden state: the same input always maps to the
// same intent. The parser only *classifies*; every mutation still goes through
// the existing services (TaskService, TaskControlService, Proposal Service),
// and proposal approval is never performed here.
const TASK_ID_RE = /task_[0-9a-f]{24}/;
const PROPOSAL_ID_RE = /prop_[0-9a-f]{32}/;
const WORKSPACE_ID_RE = /ws_[0-9a-f]{16}/;

const ACTION_VERBS = /(修正|修復|fix|新增|建立|實作|implement|重構|refactor|改善|調整|更新|update|升級|upgrade|移除|remove|撰寫|write|測試|test|檢查|inspect|分析|analyze|優化|optimize|部署|deploy|遷移|migrate|補上|加上|改成|讓|幫我|please)/i;

function stripPrefix(text) {
    return String(text || '')
        .replace(/^\s*(請|麻煩|幫我|請幫我|please)?\s*(建立|新增|創建|開一個|create|add)\s*(一個|a|an)?\s*(新)?\s*(任務|task)\s*(來|to)?\s*[:：,，-]?\s*/i, '')
        .trim();
}

function makeTitle(goal) {
    const firstLine = String(goal || '').split(/\r?\n/)[0].trim();
    const title = firstLine.replace(/^[-*#\d.\s]+/, '').replace(/[。.!！?？]+$/, '').trim();
    if (!title) return 'Stella 任務';
    return title.length > 80 ? `${title.slice(0, 79)}…` : title;
}

/**
 * @returns {{intent:string, taskId:string|null, proposalId:string|null,
 *            workspaceId:string|null, query:string|null, goal:string|null,
 *            title:string|null, explicit:boolean}}
 */
function parseIntent(text) {
    const raw = String(text === null || text === undefined ? '' : text).trim();
    const lower = raw.toLowerCase();
    const taskId = (raw.match(TASK_ID_RE) || [null])[0];
    const proposalId = (raw.match(PROPOSAL_ID_RE) || [null])[0];
    const workspaceId = (raw.match(WORKSPACE_ID_RE) || [null])[0];
    const base = {
        intent: 'help', taskId, proposalId, workspaceId: null,
        query: null, goal: null, title: null, explicit: false
    };

    if (!raw) return base;

    if (/^(\/help|help|幫助|說明|你是誰|who are you|功能)/i.test(raw)) {
        return { ...base, intent: 'help' };
    }
    if (/^(hi|hello|hey|你好|嗨|哈囉|安安)[!！。.\s]*$/i.test(raw)) {
        return { ...base, intent: 'greeting' };
    }
    if (/(列出|顯示|有哪些|list|show).*(任務|tasks?)|^(tasks?|任務列表|任務清單)[?？]?$/i.test(raw)) {
        return { ...base, intent: 'list_tasks' };
    }
    if (/(暫停|pause)/i.test(raw) && !/(不要|別|don't|do not)/i.test(raw)) {
        return { ...base, intent: 'pause_task', taskId };
    }
    if (/(恢復|繼續|resume|continue)/i.test(raw)) {
        return { ...base, intent: 'resume_task', taskId };
    }
    if (/(取消|cancel|中止|abort)/i.test(raw)) {
        return { ...base, intent: 'cancel_task', taskId };
    }
    if (proposalId && /(核准|批准|同意|approve|apply|套用)/i.test(raw)) {
        return { ...base, intent: 'approve_proposal' };
    }
    if (proposalId && /(拒絕|reject|不要套用)/i.test(raw)) {
        return { ...base, intent: 'reject_proposal' };
    }
    if (/(派遣|執行|跑起來|dispatch|run|start)\s*(任務|task)?/i.test(raw) && !/(建立|新增|create)/i.test(raw)) {
        return { ...base, intent: 'dispatch_task', taskId };
    }
    if (/(diff|差異|改了什麼|修改內容|變更內容)/i.test(raw)) {
        return { ...base, intent: 'show_diff', taskId };
    }
    if (/(記憶|memory|記住|還記得)/i.test(raw)) {
        return { ...base, intent: 'open_memory', query: raw.slice(0, 200) };
    }
    if (/(worker|工作節點|工人).*(狀態|列表|list|status)|^(workers?|工作節點)$/i.test(lower)) {
        return { ...base, intent: 'list_workers' };
    }
    if (/(切換|switch|選擇|use|改用).*(workspace|工作區|工作空間)/i.test(raw)) {
        return { ...base, intent: 'switch_workspace', workspaceId };
    }
    if (/(workspace|工作區|工作空間).*(列表|list|有哪些|顯示)/i.test(raw)) {
        return { ...base, intent: 'list_workspaces' };
    }
    if (taskId && /(狀態|status|進度|progress|怎麼了|如何)/i.test(raw)) {
        return { ...base, intent: 'task_status' };
    }
    if (/^(status|狀態|進度)[?？]?$/i.test(raw)) {
        return { ...base, intent: 'task_status' };
    }
    if (/(建立|新增|創建|開一個|create|add).*(任務|task)/i.test(raw)) {
        const goal = stripPrefix(raw) || raw;
        return { ...base, intent: 'create_task', goal, title: makeTitle(goal), explicit: true };
    }
    if (ACTION_VERBS.test(raw)) {
        return { ...base, intent: 'create_task', goal: raw, title: makeTitle(raw), explicit: false };
    }
    return { ...base, intent: 'help' };
}

module.exports = { parseIntent, makeTitle, stripPrefix, ACTION_VERBS };
