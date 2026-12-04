import { h, button, empty } from '../dom.js';

function actionButton(action, send, setTab) {
    const label = action.label || action.type;
    return button(label, () => {
        switch (action.type) {
            case 'dispatch_task':
                send({ type: 'task/action', taskId: action.taskId, action: 'dispatch' });
                break;
            case 'open_task':
                send({ type: 'task/select', taskId: action.taskId });
                setTab('tasks');
                break;
            case 'open_diff':
                send({ type: 'diff/open', taskId: action.taskId, path: null });
                break;
            case 'confirm_proposal':
                send({ type: 'proposal/decide', proposalId: action.proposalId, decision: action.decision });
                break;
            case 'select_workspace':
                send({ type: 'workspace/switch', workspaceId: action.workspaceId });
                break;
            case 'open_tab':
                setTab(action.tab || 'chat');
                break;
            default:
                break;
        }
    }, { kind: 'secondary', small: true });
}

function workerPicker(chat, send) {
    const workers = chat.workers || [];
    const selected = chat.workerMode === 'manual' ? chat.workerId : '';
    const select = h('select', {
        className: 'worker-select',
        title: 'Worker 選擇（Core 仍會驗證並執行 Model Router）',
        onchange: (event) => {
            const value = event.target.value;
            if (!value) send({ type: 'chat/worker', mode: 'auto', workerId: null });
            else send({ type: 'chat/worker', mode: 'manual', workerId: value });
        }
    }, [
        h('option', { value: '', textContent: 'Auto · Stella Orchestrator 選擇', selected: !selected }),
        ...workers.map((worker) => h('option', {
            value: worker.workerId,
            selected: worker.workerId === selected,
            textContent: `${worker.status === 'enabled' ? '' : '（停用）'}${worker.name || worker.workerId}`
        }))
    ]);
    const current = workers.find((worker) => worker.workerId === selected);
    const hint = current
        ? `${current.status || ''} · ${current.runtime || 'runtime'} · ${(current.taskTypes || []).join(', ') || 'general'}${current.capabilities && current.capabilities.length ? ` · ${current.capabilities.join(', ')}` : ''}`
        : 'Auto：由 Orchestrator 依 Task、Worker 能力與 Model Router 自動選擇。';
    return h('div', { className: 'worker-bar' }, [
        h('span', { className: 'worker-label', textContent: 'Worker' }),
        select,
        h('div', { className: 'worker-hint', textContent: hint })
    ]);
}

let recorder = null;
let chunks = [];

function toBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    let binary = '';
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    }
    return btoa(binary);
}

function micButton(chat, send) {
    const btn = button(recorder ? '■ 停止' : '🎙 語音', async () => {
        if (recorder) {
            recorder.stop();
            return;
        }
        if (!navigator.mediaDevices || typeof MediaRecorder === 'undefined') {
            send({ type: 'voice/refresh' });
            return;
        }
        try {
            const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            chunks = [];
            recorder = new MediaRecorder(stream, { mimeType: 'audio/webm' });
            recorder.ondataavailable = (event) => { if (event.data && event.data.size) chunks.push(event.data); };
            recorder.onstop = async () => {
                const blob = new Blob(chunks, { type: 'audio/webm' });
                chunks = [];
                recorder = null;
                stream.getTracks().forEach((track) => track.stop());
                if (!blob.size || blob.size > 12 * 1024 * 1024) {
                    send({ type: 'voice/refresh' });
                    return;
                }
                const audioBase64 = toBase64(await blob.arrayBuffer());
                send({ type: 'voice/transcribe', audioBase64, mimeType: 'audio/webm', mode: 'dictate' });
            };
            recorder.start();
            send({ type: 'voice/refresh' });
        } catch {
            recorder = null;
            send({ type: 'voice/refresh' });
        }
    }, { kind: 'secondary', small: true, disabled: !!chat.pending, title: '錄音後由 Core 轉成文字（不會保存音訊）' });
    btn.id = 'comet-mic';
    return btn;
}

export function renderChat(root, state, { send, setTab, draft, setDraft }) {
    const chat = state.chat || {};
    const conversations = chat.conversations || [];
    const isDraft = chat.draft === true || !chat.conversationId;
    const select = h('select', {
        className: 'conversation-select',
        title: '對話紀錄',
        onchange: (event) => {
            if (!event.target.value) send({ type: 'chat/new' });
            else send({ type: 'chat/select', conversationId: event.target.value });
        }
    }, [
        h('option', { value: '', textContent: '新對話（尚未送出）', selected: isDraft }),
        ...conversations.map((c) => h('option', {
            value: c.conversationId,
            textContent: c.title || c.conversationId,
            selected: c.conversationId === chat.conversationId
        }))
    ]);
    const bar = h('div', { className: 'conversation-bar' }, [
        select,
        button('新對話', () => send({ type: 'chat/new' }), { kind: 'secondary', small: true })
    ]);
    root.append(bar);
    root.append(workerPicker(chat, send));

    const messages = h('div', { className: 'messages' });
    if (!chat.messages || !chat.messages.length) {
        messages.append(empty(isDraft
            ? '新對話。告訴 Stella 你想做什麼，訊息會建立在新的對話中。\n例如：「修正 README 的安裝說明」或「列出任務」。'
            : '告訴 Stella 你想做什麼。'));
    } else {
        for (const message of chat.messages) {
            const isUser = message.role === 'user';
            const bubble = h('div', { className: `bubble ${isUser ? 'user' : 'assistant'}` }, [
                h('div', { className: 'bubble-text', textContent: message.content || '' })
            ]);
            const actions = !isUser && Array.isArray(message.actions) ? message.actions : [];
            if (actions.length) {
                bubble.append(h('div', { className: 'actions' }, actions.map((a) => actionButton(a, send, setTab))));
            }
            messages.append(bubble);
        }
    }
    if (chat.pending) messages.append(h('div', { className: 'pending', textContent: 'Stella 正在處理…' }));
    root.append(messages);

    const textarea = h('textarea', {
        className: 'composer-input',
        placeholder: '用自然語言告訴 Stella…（Enter 送出、Shift+Enter 換行）',
        value: draft || '',
        oninput: (event) => setDraft(event.target.value),
        onkeydown: (event) => {
            if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault();
                submit();
            }
        }
    });
    const submit = () => {
        const text = textarea.value.trim();
        if (!text || chat.pending) return;
        setDraft('');
        send({ type: 'chat/send', text });
    };
    root.append(h('div', { className: 'composer' }, [
        textarea,
        h('div', { className: 'row composer-actions' }, [
            h('span', {
                className: 'muted composer-hint',
                textContent: chat.workerMode === 'manual'
                    ? '指定 Worker：Core 仍會驗證並執行 Model Router 與權限檢查'
                    : 'Auto：建立後由 Orchestrator 直接派遣'
            }),
            h('span', { className: 'spacer' }),
            micButton(chat, send),
            button(chat.pending ? '處理中…' : '送出', submit, { kind: 'primary', disabled: !!chat.pending })
        ])
    ]));
}
