require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');

const cookieParser = require('cookie-parser');
const { validateEnv } = require('./middleware/validateEnv');
const { initDb } = require('./db/db');
const healthRouter = require('./routes/health');
const debugEnvRouter = require('./routes/debugEnv'); // TEMPORARY diagnostic, to be deleted
const chatRouter = require('./routes/chat');
const streamRouter = require('./routes/stream');
const sessionsRouter = require('./routes/sessions');
const workspacesRouter = require('./routes/workspaces');
const filesystemRouter = require('./routes/filesystem');
const gitRouter = require('./routes/git');
const commandRouter = require('./routes/command');
const testRouter = require('./routes/test');
const changeProposalsRouter = require('./routes/changeProposals');
const checkpointsRouter = require('./routes/checkpoints');
const tasksRouter = require('./routes/tasks');
const codingRouter = require('./routes/coding');
const taskControlRouter = require('./routes/taskControl'); // P5.9 pause/resume/cancel
const stellaRouter = require('./routes/stella'); // P5.9 Stella Chat
const plansRouter = require('./routes/plans');
const memoriesRouter = require('./routes/memories');
const projectMemoryRouter = require('./routes/memory'); // P3 SQLite project memory
const workerRegistryRouter = require('./routes/workerRegistry'); // P4 registry + orchestrator (separate from worker-host API)
const memoryRetrievalRouter = require('./routes/memoryRetrieval');
const memoryConsolidationRouter = require('./routes/memoryConsolidation');
const preferencesRouter = require('./routes/preferences');
const habitsRouter = require('./routes/habits');
const profilesRouter = require('./routes/profiles');
const personalizationRouter = require('./routes/personalization');
const { authMiddleware, loginHandler, logoutHandler, meHandler } = require('./middleware/auth');
const { loginLimiter } = require('./middleware/rateLimit');
const lineRouter = require('./routes/line'); // LINE Bridge v1 (mounted before auth + body parsers)
const { createDiscordRouter } = require('./routes/discord'); // P5 Discord gateway (raw-body signature verification)
const { createGatewayAdminRouter } = require('./routes/gateway');
const { createGatewayArtifactRouter } = require('./routes/gatewayArtifacts');
const knowledgeRouter = require('./routes/knowledge'); // P6 Knowledge Base
const { createSyncRouter } = require('./routes/sync'); // P7 Neon sync / backup
const { createMcpRouter } = require('./routes/mcp'); // P8 MCP & Integration Platform
const { createWorkerEventsRouter } = require('./routes/workerEvents'); // P9 canonical event stream
const { createP9WorkersRouter } = require('./routes/p9Workers'); // P9 drivers/health/approvals
const { createVoiceRouter } = require('./routes/voice'); // P9 voice gateway
const { createReposRouter } = require('./routes/repos'); // P9 repo bootstrap + config
const { createExtensionsRouter } = require('./routes/extensions'); // P9 compatibility + package verification
const { createComputerRouter } = require('./routes/computer'); // P10 computer use sessions
const { createUsageRouter } = require('./routes/usage'); // P11 cloud app usage monitoring

validateEnv();

// Production Native Tools: register the bundled read-only tools
// (calculator, gmail.*, calendar.*, github.*) into the shared ToolRegistry
// so Agent Core can serve them via API. Idempotent — safe on warm
// serverless invocations and re-requires; tests keep isolation via
// toolRegistry._clearForTests().
require('./services/tools/nativeTools').registerNativeTools();

const app = express();

// CORS: restrict via ALLOWED_ORIGINS in production, allow all in development
const isProd = process.env.NODE_ENV === 'production';
const allowedOrigins = process.env.ALLOWED_ORIGINS
    ? process.env.ALLOWED_ORIGINS.split(',').map(s => s.trim()).filter(Boolean)
    : null;

if (isProd) {
    // Production: ALLOWED_ORIGINS is required (validated in validateEnv.js)
    // Never allow * with credentials
    app.use(cors({
        origin: (origin, cb) => {
            if (!origin) return cb(null, true); // same-origin / curl / server-to-server
            if (allowedOrigins && allowedOrigins.includes(origin)) return cb(null, true);
            return cb(null, false); // reject silently — no CORS headers
        },
        credentials: true
    }));
} else {
    // Development: allow all origins for local testing
    app.use(cors());
}

// LINE Bridge v1 webhook + Connector transport: mounted before the global
// body parsers so the webhook handler can read the RAW request body for
// x-line-signature verification. Connector routes parse JSON themselves.
app.use('/api/line', lineRouter);
app.use('/api/discord', createDiscordRouter());
app.use('/api/gateway/artifacts', createGatewayArtifactRouter());

// P6: knowledge text imports may carry a bounded document body (2 MiB cap in
// the service). The larger parser is scoped to /api/knowledge only; every other
// route keeps the 100kb limit.
app.use('/api/knowledge', express.json({ limit: '3mb' }));
app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: false, limit: '100kb' }));
app.use(cookieParser());

// Init DB (non-blocking, does not crash on failure)
initDb();
const pingInterval = setInterval(() => {
    const { ping } = require('./db/db');
    ping().catch(() => console.warn('[DB] ping failed'));
}, 30000);
if (pingInterval.unref) pingInterval.unref();

// Static frontend
app.use(express.static(path.join(__dirname, '../public')));

// Routes: health & login are public, rest requires auth
app.use('/api', healthRouter);
app.use('/api', debugEnvRouter); // TEMPORARY diagnostic, to be deleted
app.post('/api/auth/login', loginLimiter, loginHandler);
app.post('/api/auth/logout', logoutHandler);
app.use('/api', authMiddleware);
app.get('/api/auth/me', meHandler);
app.use('/api', chatRouter);
app.use('/api', streamRouter);
app.use('/api', sessionsRouter);
app.use('/api', workspacesRouter);
app.use('/api', filesystemRouter);
app.use('/api', gitRouter);
app.use('/api', commandRouter);
app.use('/api', testRouter);
app.use('/api', changeProposalsRouter);
app.use('/api', checkpointsRouter);
app.use('/api', codingRouter);
app.use('/api', taskControlRouter);
app.use('/api', stellaRouter);
app.use('/api', tasksRouter);
app.use('/api', plansRouter);
app.use('/api', memoriesRouter);
app.use('/api', projectMemoryRouter);
app.use('/api/orchestrator', workerRegistryRouter);
app.use('/api', memoryRetrievalRouter);
app.use('/api', memoryConsolidationRouter);
app.use('/api', preferencesRouter);
app.use('/api', habitsRouter);
app.use('/api', profilesRouter);
app.use('/api', personalizationRouter);
app.use('/api', knowledgeRouter);
app.use('/api', createSyncRouter());
app.use('/api', createMcpRouter());
app.use('/api', createVoiceRouter());
app.use('/api', createReposRouter());
app.use('/api', createExtensionsRouter());
app.use('/api/computer', createComputerRouter());
app.use('/api/usage', createUsageRouter());
app.use('/api/orchestrator', createWorkerEventsRouter());
app.use('/api/orchestrator', createP9WorkersRouter());
app.use('/api', createGatewayAdminRouter());

// Consistent error handler
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
    console.error('[Unhandled Error]', err);
    if (res.headersSent) return next(err);
    const status = err.status || 500;
    res.status(status).json({ error: err.message || 'Internal Server Error', details: err.details || undefined });
});

// 404 for API
app.use('/api', (req, res) => {
    res.status(404).json({ error: 'Not Found', details: `${req.method} ${req.path} not found` });
});

module.exports = app;
