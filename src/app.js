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
const changeProposalsRouter = require('./routes/changeProposals');
const checkpointsRouter = require('./routes/checkpoints');
const tasksRouter = require('./routes/tasks');
const plansRouter = require('./routes/plans');
const memoriesRouter = require('./routes/memories');
const memoryRetrievalRouter = require('./routes/memoryRetrieval');
const memoryConsolidationRouter = require('./routes/memoryConsolidation');
const preferencesRouter = require('./routes/preferences');
const habitsRouter = require('./routes/habits');
const profilesRouter = require('./routes/profiles');
const { authMiddleware, loginHandler, logoutHandler, meHandler } = require('./middleware/auth');
const { loginLimiter } = require('./middleware/rateLimit');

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
app.use('/api', changeProposalsRouter);
app.use('/api', checkpointsRouter);
app.use('/api', tasksRouter);
app.use('/api', plansRouter);
app.use('/api', memoriesRouter);
app.use('/api', memoryRetrievalRouter);
app.use('/api', memoryConsolidationRouter);
app.use('/api', preferencesRouter);
app.use('/api', habitsRouter);
app.use('/api', profilesRouter);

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
