import { chmodSync } from 'node:fs';
import { createServer } from 'node:http';
import { relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

export const gatewayPrefix = '/app/sillytavern';
const packagedAssetCache = 'private, max-age=300, must-revalidate';
const publicDir = fileURLToPath(new URL('./public/', import.meta.url));

export const packagedStaticOptions = {
    setHeaders(res, file) {
        const asset = relative(publicDir, file).split(sep).join('/');
        if (asset === 'css/user.css' || asset.startsWith('scripts/extensions/third-party/')) return;
        if (/^(?:css|img|lib|locales|scripts|sounds|webfonts)\//.test(asset)
            || /^(?:favicon\.ico|lib\.js|manifest\.json|script\.js|style\.css|st(?:-launcher)?\.ico)$/.test(asset)) {
            res.setHeader('Cache-Control', packagedAssetCache);
        }
    },
};

// Trust these headers only on the gateway socket. This is the NAS account ID.
export function getGatewayIdentity(request) {
    const uid = request.get('X-Trim-Userid');
    const admin = request.get('X-Trim-Isadmin');
    if (!/^(?:0|[1-9]\d{0,19})$/.test(uid ?? '') || (admin !== 'true' && admin !== 'false')) return null;
    return Object.freeze({ uid, isAdmin: admin === 'true', username: request.get('X-Trim-Username') ?? '' });
}

export async function listenGateway(upstream, socketPath) {
    const gateway = express();
    const routes = express.Router();

    // Trust identity headers only on the private Unix socket.
    routes.use((req, res, next) => {
        // Only the handlers that actually serve packaged assets opt into caching.
        res.set('Cache-Control', 'private, no-store');
        req.fnosIdentity = getGatewayIdentity(req);
        if (!req.fnosIdentity) {
            return res.sendStatus(403);
        }
        next();
    });

    routes.get('/_fnos_health', (_req, res) => res.sendStatus(204));
    routes.use((req, res, next) => {
        const writeHead = res.writeHead;
        res.writeHead = function (...args) {
            // Express session middleware may set cookies just before the headers are sent.
            if (this.getHeader('Cache-Control') === packagedAssetCache) this.removeHeader('Set-Cookie');
            return writeHead.apply(this, args);
        };
        const setHeader = res.setHeader;
        res.setHeader = function (name, value) {
            const header = name.toLowerCase();
            // Clearing site data would affect the entire NAS origin.
            if (header === 'clear-site-data') return this;
            if (header === 'location' && typeof value === 'string'
                && /^\/(?!\/)/.test(value) && value !== gatewayPrefix
                && !value.startsWith(gatewayPrefix + '/')) {
                value = gatewayPrefix + value;
            }
            return setHeader.call(this, name, value);
        };
        next();
    });
    routes.use(upstream);
    gateway.use(gatewayPrefix, routes);

    const server = createServer(gateway);
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(socketPath, resolve);
    });
    chmodSync(socketPath, 0o600);
}

export function bindGatewaySession(req, _res, next) {
    if (req.session.fnosUid !== req.fnosIdentity.uid) {
        req.session = { fnosUid: req.fnosIdentity.uid };
    }
    next();
}
