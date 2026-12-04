const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const http = require('node:http');

const tasksRouter = require('../src/routes/tasks');
const { WorkspaceService, resetSharedMemoryForTests: resetWorkspaces } = require('../src/services/workspaceService');
const { resetSharedMemoryForTests: resetTasks } = require('../src/services/taskService');

let server;
let baseUrl;
let root;
let oldRoot;
let oldDbUrl;
let serial = 0;

const nextSession = () => `task-api-${Date.now()}-${++serial}`;

async function workspace(owner = 'alice') {
    return WorkspaceService.default().create({ sessionId: nextSession(), owner });
}

async function createTask(ws, user = 'alice', overrides = {}) {
    const body = {
        conversationId: `conversation-${user}-${serial}`,
        workspaceId: ws.workspaceId,
        title: 'API task',
        goal: 'Exercise the task API.',
        ...overrides
    };
    const response = await call('/api/tasks', { method: 'POST', user, body });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    return response.body;
}

async function call(url, { method = 'GET', user = 'alice', body } = {}) {
    const headers = {};
    if (user !== null) headers['x-test-user'] = user;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(`${baseUrl}${url}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: response.status, body: await response.json().catch(() => ({})) };
}

before(async () => {
    oldRoot = process.env.WORKSPACE_ROOT;
    oldDbUrl = process.env.DATABASE_URL;
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'todayai-task-api-'));
    process.env.WORKSPACE_ROOT = root;
    delete process.env.DATABASE_URL;
    resetWorkspaces();
    resetTasks();

    const app = express();
    app.use(express.json({ limit: '100kb' }));
    app.use('/api', (req, res, next) => {
        const username = req.headers['x-test-user'];
        if (username) req.user = { username: String(username) };
        next();
    });
    app.use('/api', tasksRouter);
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
    if (server) {
        if (server.closeAllConnections) server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    }
    resetWorkspaces();
    resetTasks();
    if (oldRoot === undefined) delete process.env.WORKSPACE_ROOT;
    else process.env.WORKSPACE_ROOT = oldRoot;
    if (oldDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = oldDbUrl;
    if (root) await fs.rm(root, { recursive: true, force: true });
});

beforeEach(() => {
    resetTasks();
});

describe('Task API', () => {
    it('creates tasks using authenticated owner and default values', async () => {
        const ws = await workspace('alice');
        const task = await createTask(ws, 'alice', { conversationId: 'conversation-client-local' });
        assert.match(task.taskId, /^task_[0-9a-f]{24}$/);
        assert.equal(task.ownerId, 'alice');
        assert.equal(task.conversationId, 'conversation-client-local');
        assert.equal(task.workspaceId, ws.workspaceId);
        assert.equal(task.status, 'pending');
        assert.equal(task.priority, 'normal');
        assert.equal(task.planId, null);
    });

    it('rejects malformed create bodies and client-supplied identity fields', async () => {
        const ws = await workspace('alice');
        for (const body of [undefined, [], {}, { conversationId: 'invalid', workspaceId: ws.workspaceId, title: 'x', goal: 'y' },
            { conversationId: 'conversation-x', workspaceId: ws.workspaceId, title: '', goal: 'y' },
            { conversationId: 'conversation-x', workspaceId: ws.workspaceId, title: 'x', goal: '' },
            { conversationId: 'conversation-x', workspaceId: ws.workspaceId, title: 'x', goal: 'y', status: 'running' },
            { conversationId: 'conversation-x', workspaceId: ws.workspaceId, title: 'x', goal: 'y', ownerId: 'bob' },
            { conversationId: 'conversation-x', workspaceId: ws.workspaceId, title: 'x', goal: 'y', taskId: 'task_000000000000000000000000' },
            { conversationId: 'conversation-x', workspaceId: ws.workspaceId, title: 'x', goal: 'y', planId: 'plan_000000000000000000000000' }]) {
            assert.equal((await call('/api/tasks', { method: 'POST', body })).status, 400);
        }
    });

    it('rejects a workspace missing or owned by another user', async () => {
        const own = await workspace('alice');
        const foreign = await workspace('bob');
        const missing = await call('/api/tasks', { method: 'POST', body: {
            conversationId: 'conversation-missing', workspaceId: 'ws_missing', title: 'x', goal: 'y'
        } });
        const crossOwner = await call('/api/tasks', { method: 'POST', body: {
            conversationId: 'conversation-foreign', workspaceId: foreign.workspaceId, title: 'x', goal: 'y'
        } });
        assert.equal(missing.status, 404);
        assert.equal(crossOwner.status, 404);
        assert.ok(own.workspaceId);
    });

    it('gets and lists only tasks owned by the authenticated user', async () => {
        const aliceWs = await workspace('alice');
        const bobWs = await workspace('bob');
        const aliceTask = await createTask(aliceWs, 'alice', { conversationId: 'conversation-alice' });
        const bobTask = await createTask(bobWs, 'bob', { conversationId: 'conversation-bob' });

        assert.equal((await call(`/api/tasks/${aliceTask.taskId}`, { user: 'alice' })).status, 200);
        assert.equal((await call(`/api/tasks/${aliceTask.taskId}`, { user: 'bob' })).status, 404);
        assert.equal((await call(`/api/tasks/${bobTask.taskId}`, { user: 'alice' })).status, 404);
        const aliceList = await call('/api/tasks', { user: 'alice' });
        assert.deepEqual(aliceList.body.tasks.map((task) => task.taskId), [aliceTask.taskId]);
    });

    it('applies owner-scoped conversation, workspace, and status filters', async () => {
        const ws = await workspace('alice');
        const first = await createTask(ws, 'alice', { conversationId: 'conversation-one' });
        const second = await createTask(ws, 'alice', { conversationId: 'conversation-two' });
        await call(`/api/tasks/${second.taskId}`, { method: 'PATCH', body: { status: 'running' } });

        const byConversation = await call('/api/tasks?conversationId=conversation-one');
        assert.deepEqual(byConversation.body.tasks.map((task) => task.taskId), [first.taskId]);
        const byWorkspace = await call(`/api/tasks?workspaceId=${encodeURIComponent(ws.workspaceId)}`);
        assert.equal(byWorkspace.body.tasks.length, 2);
        const byStatus = await call('/api/tasks?status=running');
        assert.deepEqual(byStatus.body.tasks.map((task) => task.taskId), [second.taskId]);
        const foreignWorkspace = await workspace('bob');
        assert.equal((await call(`/api/tasks?workspaceId=${encodeURIComponent(foreignWorkspace.workspaceId)}`)).status, 404);
        assert.equal((await call('/api/tasks?ownerId=bob')).status, 400);
    });

    it('patches allowed fields and rejects immutable fields', async () => {
        const ws = await workspace('alice');
        const task = await createTask(ws);
        const response = await call(`/api/tasks/${task.taskId}`, {
            method: 'PATCH', body: { title: 'Renamed', goal: 'Updated goal', priority: 'high' }
        });
        assert.equal(response.status, 200);
        assert.equal(response.body.title, 'Renamed');
        assert.equal(response.body.goal, 'Updated goal');
        assert.equal(response.body.priority, 'high');
        for (const field of ['ownerId', 'taskId', 'conversationId', 'workspaceId', 'createdAt', 'executionId', 'checkpointId', 'proposalId', 'planId']) {
            assert.equal((await call(`/api/tasks/${task.taskId}`, { method: 'PATCH', body: { [field]: 'spoofed' } })).status, 400);
        }
        assert.equal((await call(`/api/tasks/${task.taskId}`, { method: 'PATCH' })).status, 400);
    });

    it('enforces legal transitions and terminal protection over HTTP', async () => {
        const ws = await workspace('alice');
        const task = await createTask(ws);
        assert.equal((await call(`/api/tasks/${task.taskId}`, { method: 'PATCH', body: { status: 'paused' } })).status, 400);
        assert.equal((await call(`/api/tasks/${task.taskId}`, { method: 'PATCH', body: { status: 'running' } })).status, 200);
        assert.equal((await call(`/api/tasks/${task.taskId}`, { method: 'PATCH', body: { status: 'completed' } })).status, 200);
        assert.equal((await call(`/api/tasks/${task.taskId}`, { method: 'PATCH', body: { status: 'running' } })).status, 400);
    });

    it('requires authenticated owner context for every endpoint', async () => {
        const ws = await workspace('alice');
        const task = await createTask(ws);
        assert.equal((await call('/api/tasks', { user: null })).status, 401);
        assert.equal((await call(`/api/tasks/${task.taskId}`, { user: null })).status, 401);
        assert.equal((await call(`/api/tasks/${task.taskId}`, { method: 'PATCH', user: null, body: { title: 'x' } })).status, 401);
    });

    it('is mounted in the real app behind its auth middleware', async () => {
        const handler = require('../api/index.js');
        const realServer = http.createServer((req, res) => handler(req, res));
        await new Promise((resolve) => realServer.listen(0, '127.0.0.1', resolve));
        try {
            const response = await fetch(`http://127.0.0.1:${realServer.address().port}/api/tasks`);
            assert.equal(response.status, 401);
        } finally {
            if (realServer.closeAllConnections) realServer.closeAllConnections();
            await new Promise((resolve) => realServer.close(resolve));
        }
    });
});
