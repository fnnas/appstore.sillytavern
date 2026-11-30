import { randomBytes, randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import compression from 'compression';
import cookieSession from 'cookie-session';
import express from 'express';
import { bindGatewaySession, gatewayPrefix, listenGateway } from './fnos-gateway.mjs';
import { createImporter, emptyDestination, ImportError } from './fnos-import.mjs';

export let setupGatewayActive = false;
const previewLifetime = 15 * 60 * 1000;
const maximumPreviews = 32;

export async function startFnosSetup(destination, socket, loadUpstream) {
    if (!socket || !process.env.TRIM_API_TOKEN || !await emptyDestination(destination)) return false;
    const dataRoot = await realpath(destination);
    const planImport = createImporter(dataRoot);
    const setup = express();
    const publicDir = fileURLToPath(new URL('./public/', import.meta.url));
    const loginFile = join(publicDir, 'login.html');
    let upstream;
    let starting;
    let importing = false;
    let terminalFailure = false;
    const previews = new Map();

    function rememberPreview(id, preview) {
        const now = Date.now();
        for (const [savedId, saved] of previews) {
            if (saved.expires <= now || previews.size >= maximumPreviews) previews.delete(savedId);
        }
        previews.set(id, { ...preview, expires: now + previewLifetime });
    }

    function finish() {
        starting ??= loadUpstream().then(app => {
            upstream = app;
        }).catch(error => {
            terminalFailure = true;
            console.error('Unable to initialize SillyTavern:', error);
            throw new ImportError('startup');
        });
        return starting;
    }

    setup.use(compression());
    setup.use((_req, res, next) => {
        res.set('Cache-Control', 'private, no-store');
        res.set('Referrer-Policy', 'no-referrer');
        res.set('X-Content-Type-Options', 'nosniff');
        next();
    });
    setup.use(cookieSession({
        name: 'sillytavern-fnos-setup',
        secret: randomBytes(32).toString('hex'),
        httpOnly: true,
        sameSite: 'lax',
        path: gatewayPrefix + '/',
    }));
    setup.use(bindGatewaySession);
    setup.get('/csrf-token', (req, res) => {
        req.session.csrfToken ??= randomUUID();
        res.json({ token: req.session.csrfToken });
    });
    setup.use('/api', (req, res, next) => {
        if (req.method !== 'GET' && (!req.session.csrfToken || req.get('X-CSRF-Token') !== req.session.csrfToken)) {
            return res.status(403).json({ error: 'denied' });
        }
        next();
    });
    setup.get('/api/users/fnos-identity', (req, res) => {
        const { uid, isAdmin, username } = req.fnosIdentity;
        res.json({ uid, isAdmin, username, setup: true, canImport: isAdmin && !terminalFailure });
    });
    setup.post('/api/users/list', (_req, res) => res.json([]));
    setup.post('/api/users/fnos-login', asyncHandler(async (_req, res) => {
        if (importing) throw new ImportError('busy');
        await finish();
        res.set('X-SillyTavern-Setup', 'complete').sendStatus(204);
    }));

    setup.use('/api/fnos-import', (req, res, next) => {
        if (!req.fnosIdentity.isAdmin || !Number.isSafeInteger(Number(req.fnosIdentity.uid))) {
            return res.status(403).json({ error: 'denied' });
        }
        if (importing || starting) return res.status(409).json({ error: terminalFailure ? 'startup' : 'busy' });
        next();
    }, express.json({ limit: '32kb' }));
    setup.post('/api/fnos-import/preview', asyncHandler(async (req, res) => {
        const { root, overrides = {}, language = 'en-US' } = req.body ?? {};
        if (typeof root !== 'string' || Object.getPrototypeOf(overrides ?? []) !== Object.prototype
            || typeof language !== 'string' || !/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$/.test(language)) {
            return res.status(400).json({ error: 'denied' });
        }
        const selection = { root, overrides, language };
        const { uid } = req.fnosIdentity;
        const { preview: result, signature } = await planImport(Number(uid), selection, { waitForGrant: true });
        if (importing || starting) throw new ImportError(terminalFailure ? 'startup' : 'busy');
        const id = result.issue ? null : randomUUID();
        if (id) rememberPreview(id, { uid, session: req.session.csrfToken, selection, signature });
        res.json({ ...result, id });
    }));
    setup.post('/api/fnos-import/commit', asyncHandler(async (req, res) => {
        const { uid } = req.fnosIdentity;
        const id = req.body?.id;
        const current = previews.get(id);
        if (!current || current.uid !== uid || current.session !== req.session.csrfToken || current.expires <= Date.now()) {
            return res.status(409).json({ error: 'changed' });
        }
        importing = true;
        previews.delete(id);
        try {
            const verified = await planImport(Number(uid), current.selection);
            if (verified.preview.issue) throw new ImportError(verified.preview.issue, verified.preview.issuePath);
            if (verified.signature !== current.signature) throw new ImportError('changed');
            await verified.copy(req.fnosIdentity);
            await finish();
            res.sendStatus(204);
        } finally {
            importing = false;
        }
    }));

    setup.get('/import-picker-return', (_req, res) => res.type('html').send('<!doctype html>'));
    setup.get(['/', '/login', '/login.html', '/index.html'], (_req, res) => res.sendFile(loginFile));
    // Only serve immutable package assets while first-run setup is active.
    setup.use(express.static(publicDir, { index: false, redirect: false }));
    setup.use((_req, res) => res.sendStatus(404));
    setup.use((error, _req, res, _next) => {
        const code = error instanceof ImportError ? error.code : 'unreadable';
        let status = 409;
        if (['denied', 'notAuthorized', 'appDenied', 'invalidSource'].includes(code)) status = 403;
        if (code === 'unavailable' || code === 'startup') status = 503;
        res.status(status).json({ error: code, issuePath: error instanceof ImportError ? error.issuePath : undefined });
    });
    setupGatewayActive = true;
    await listenGateway((req, res, next) => (upstream ?? setup)(req, res, next), socket);
    return true;
}

function asyncHandler(handler) {
    return (req, res, next) => handler(req, res).catch(next);
}
