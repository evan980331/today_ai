// P5.9 Stella Chat: deterministic intents, durable owner-scoped transcripts,
// task creation through the existing TaskService, and approval that is never
// executed by the chat itself.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { makeTempDb } = require('./helpers/p15TestDb');
const { parseIntent, makeTitle } = require('../src/services/stella/intentParser');
const { StellaChatService } = require('../src/services/stella/stellaChatService');
const { WorkspaceRepoService } = require('../src/services/workspaceRepoService');
const { WorkspaceService } = require('../src/services/workspaceService');
const { SqliteWorkspaceStore } = require('../src/services/sqliteStorageAdapters');
const { withUnitOfWork } = require('../src/db/sqliteUnitOfWork');
const proposalService = require('../src/services/changeProposalService');

const OWNER = 'owner_p59_chat';
const OTHER = 'owner_p59_other';

test.describe('P5.9 intent parser', () => {
    test('1. explicit task creation keeps the goal and derives a bounded title', () => {
        const intent = parseIntent('建立任務：修正登入頁的錯誤驗證');
        assert.strictEqual(intent.intent, 'create_task');
        assert.strictEqual(intent.goal, '修正登入頁的錯誤驗證');
        assert.ok(intent.title.length > 0);
        assert.ok(makeTitle('x'.repeat(200)).length <= 80);
    });

    test('2. natural imperative text becomes a task, greetings/help do not', () => {
        assert.strictEqual(parseIntent('幫我修正 README 的安裝說明').intent, 'create_task');
        assert.strictEqual(parseIntent('你好').intent, 'greeting');
        assert.strictEqual(parseIntent('help').intent, 'help');
        assert.strictEqual(parseIntent('今天天氣如何').intent, 'help');
    });

    test('3. task ids and proposal ids are extracted; controls map to intents', () => {
        const taskId = `task_${'a'.repeat(24)}`;
        const proposalId = `prop_${'b'.repeat(32)}`;
        assert.strictEqual(parseIntent(`暫停 ${taskId}`).intent, 'pause_task');
        assert.strictEqual(parseIntent(`暫停 ${taskId}`).taskId, taskId);
        assert.strictEqual(parseIntent(`繼續 ${taskId}`).intent, 'resume_task');
        assert.strictEqual(parseIntent(`取消 ${taskId}`).intent, 'cancel_task');
        assert.strictEqual(parseIntent(`核准 ${proposalId}`).intent, 'approve_proposal');
        assert.strictEqual(parseIntent(`拒絕 ${proposalId}`).proposalId, proposalId);
        assert.strictEqual(parseIntent(`dispatch ${taskId}`).intent, 'dispatch_task');
        assert.strictEqual(parseIntent('查看 diff').intent, 'show_diff');
        assert.strictEqual(parseIntent('切換 workspace').intent, 'switch_workspace');
    });
});

test.describe('P5.9 Stella Chat service', () => {
    let ctx;
    let root;
    let previousRoot;
    let repoService;
    let workspaceId;
    let projectId;
    let chat;
    let dispatches;

    test.beforeEach(async () => {
        ctx = makeTempDb('p59chat');
        root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'comet-p59-chat-')));
        previousRoot = process.env.WORKSPACE_ROOT;
        process.env.WORKSPACE_ROOT = root;
        repoService = new WorkspaceRepoService({ db: ctx.db, logger: { warn() {} } });
        const provisioned = await repoService.provisionProject({ ownerId: OWNER, name: 'Chat Project' });
        workspaceId = provisioned.workspaceId;
        projectId = provisioned.projectId;
        fs.writeFileSync(path.join(provisioned.rootPath, 'README.md'), 'original\n');
        const wsService = new WorkspaceService(new SqliteWorkspaceStore(ctx.db));
        dispatches = [];
        chat = new StellaChatService({
            db: ctx.db,
            workspaces: wsService,
            dispatch: {
                dispatchTask: async (input) => {
                    dispatches.push(input);
                    return { status: 'queued', workerId: input.workerId || 'worker_auto' };
                }
            },
            logger: { warn() {} }
        });
    });

    test.afterEach(() => {
        if (previousRoot === undefined) delete process.env.WORKSPACE_ROOT;
        else process.env.WORKSPACE_ROOT = previousRoot;
        proposalService._clearForTests();
        ctx.cleanup();
        try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows lock */ }
    });

    test('4. a conversation is created, persisted and owner scoped', async () => {
        const out = await chat.chat({ ownerId: OWNER, message: '你好', workspaceId });
        assert.ok(out.conversation.conversationId.startsWith('stella_'));
        assert.strictEqual(out.reply.intent, 'greeting');
        assert.strictEqual(out.conversation.workspaceId, workspaceId);
        const history = await chat.history({ ownerId: OWNER, conversationId: out.conversation.conversationId });
        assert.strictEqual(history.messages.length, 2);
        assert.strictEqual(history.messages[0].role, 'user');
        assert.strictEqual(history.messages[1].role, 'assistant');
        await assert.rejects(
            () => chat.history({ ownerId: OTHER, conversationId: out.conversation.conversationId }),
            (error) => error.status === 404 && error.code === 'STELLA_CONVERSATION_NOT_FOUND'
        );
        assert.deepStrictEqual(await chat.listConversations(OTHER), []);
        assert.strictEqual((await chat.listConversations(OWNER)).length, 1);
    });

    test('5. natural language creates a Task through TaskService and Auto-dispatches it', async () => {
        const out = await chat.chat({ ownerId: OWNER, message: '建立任務：修正 README 的安裝說明', workspaceId });
        assert.strictEqual(out.reply.intent, 'create_task');
        assert.match(out.reply.text, /派遣模式：Auto/);
        const open = out.reply.actions.find((a) => a.type === 'open_task');
        assert.ok(open, 'the created task is always linked');
        const taskId = open.taskId;
        const task = withUnitOfWork((repos) => repos.tasks.getByOwner(taskId, OWNER), { db: ctx.db });
        assert.strictEqual(task.status, 'pending');
        assert.strictEqual(task.workspaceId, workspaceId);
        assert.match(task.goal, /README/);
        assert.strictEqual(task.ownerId, OWNER);
        assert.deepStrictEqual(task.metadata.workerSelection, { mode: 'auto', workerId: null, workerName: null });
        assert.strictEqual(dispatches.length, 1);
        assert.strictEqual(dispatches[0].taskId, taskId);
        assert.strictEqual(dispatches[0].workerId, null);
        assert.strictEqual(dispatches[0].wait, false);
    });

    test('6. follow-up "派遣" uses the last task id and the injected dispatcher', async () => {
        const first = await chat.chat({ ownerId: OWNER, message: '建立任務：修正登入', workspaceId });
        const taskId = first.reply.actions[0].taskId;
        const second = await chat.chat({
            ownerId: OWNER,
            message: '派遣',
            conversationId: first.conversation.conversationId
        });
        assert.strictEqual(second.reply.intent, 'dispatch_task');
        assert.match(second.reply.text, /已送出派遣/);
        assert.ok(second.reply.text.includes(taskId));
    });

    test('7. proposal approval is a confirmation action, never auto-applied', async () => {
        const proposal = await proposalService.propose({
            workspaceId,
            owner: OWNER,
            workspaceService: new WorkspaceService(new SqliteWorkspaceStore(ctx.db)),
            changes: [{ path: 'README.md', content: 'changed\n' }]
        });
        const out = await chat.chat({ ownerId: OWNER, message: `核准 ${proposal.proposalId}` });
        assert.strictEqual(out.reply.intent, 'approve_proposal');
        const action = out.reply.actions.find((a) => a.type === 'confirm_proposal');
        assert.ok(action, 'confirmation action is required');
        assert.strictEqual(action.decision, 'approve');
        const readBack = await proposalService.get({ proposalId: proposal.proposalId, owner: OWNER });
        assert.strictEqual(readBack.status, 'pending');
        assert.strictEqual(fs.readFileSync(path.join(root, workspaceId, 'README.md'), 'utf8'), 'original\n');
    });

    test('8. switching workspace is persisted and validated against the owner', async () => {
        const second = await repoService.provisionProject({ ownerId: OWNER, name: 'Second' });
        const first = await chat.chat({ ownerId: OWNER, message: '你好', workspaceId });
        const switched = await chat.chat({
            ownerId: OWNER,
            message: `切換 workspace ${second.workspaceId}`,
            conversationId: first.conversation.conversationId
        });
        assert.strictEqual(switched.conversation.workspaceId, second.workspaceId);
        await assert.rejects(
            () => chat.chat({ ownerId: OWNER, message: '你好', workspaceId: 'ws_ffffffffffffffff' }),
            (error) => error.status === 404
        );
    });

    test('9. a message cannot be empty and conversation ids are validated', async () => {
        await assert.rejects(() => chat.chat({ ownerId: OWNER, message: '   ' }), (error) => error.status === 400);
        await assert.rejects(
            () => chat.chat({ ownerId: OWNER, message: 'hi', conversationId: 'stella_missing' }),
            (error) => error.status === 404
        );
    });
});
