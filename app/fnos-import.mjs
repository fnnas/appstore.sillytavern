import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, rename, rm, statfs } from 'node:fs/promises';
import { request } from 'node:http';
import { basename, dirname, isAbsolute, join, normalize, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import storage from 'node-persist';
import { DEFAULT_USER, USER_KEY_PREFIX } from './src/constants.js';
import { dataMarkers, migrationDirectories } from './tools/migration-layout.mjs';

export const importedOwnerFile = '_fnos_import_owner';
const excluded = new Set([importedOwnerFile, 'cookie-secret.txt']);

export class ImportError extends Error {
    constructor(code, issuePath) {
        super(code);
        this.code = code;
        this.issuePath = issuePath;
    }
}

export function nasFileApi(method, data) {
    const body = JSON.stringify({ reqId: randomUUID(), req: 'trim.file.' + method, appName: 'sillytavern', data });
    return new Promise((resolve, reject) => {
        const fail = () => reject(new ImportError('unavailable'));
        const req = request({
            socketPath: '/var/run/trim_open_gateway_apiscope.socket',
            path: '/api/v1/trimapp',
            method: 'POST',
            headers: {
                Authorization: 'Bearer ' + process.env.TRIM_API_TOKEN,
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(body),
            },
        }, async res => {
            try {
                let response = '';
                for await (const chunk of res.setEncoding('utf8')) {
                    response += chunk;
                    if (response.length > 2 * 1024 * 1024) {
                        res.destroy();
                        return fail();
                    }
                }
                const payload = JSON.parse(response);
                if (res.statusCode !== 200 || payload.code !== 0) return fail();
                resolve(payload.data);
            } catch {
                fail();
            }
        });
        req.setTimeout(10000, () => req.destroy());
        req.on('error', fail);
        req.end(body);
    });
}

function validPath(path) {
    return typeof path === 'string' && path.length <= 4096 && isAbsolute(path) && path !== sep
        && !path.includes('\0') && normalize(path).replace(/\/$/, '') === path;
}

function stripTrailingSlashes(path) {
    return typeof path === 'string' ? path.replace(/\/+$/, '') || path : path;
}

function within(path, parent) {
    return path === parent || path.startsWith(parent + sep);
}

function fdPath(file) {
    return '/proc/self/fd/' + file.fd;
}

// Walk one component at a time from an open directory. A replacement symlink
// cannot redirect a subsequent open to a path outside the NAS authorization.
async function withSource(path, directory, use) {
    // Linux O_PATH requires search access on ancestors, without requiring
    // permission to list unrelated directories on the way to the grant.
    const pathFlags = 0o10000000 | constants.O_NOFOLLOW;
    const dirFlags = pathFlags | constants.O_DIRECTORY;
    let current = await open(sep, dirFlags);
    try {
        const parts = path.split(sep).slice(1);
        for (const [index, part] of parts.entries()) {
            const flags = directory || index < parts.length - 1
                ? dirFlags : pathFlags;
            const child = await open(join(fdPath(current), part), flags);
            const parent = current;
            current = child;
            await parent.close();
        }
        return await use(current);
    } finally {
        await current.close();
    }
}

async function hasDirectory(path, predicate) {
    try {
        return await withSource(path, true, predicate);
    } catch (error) {
        if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return false;
        throw error;
    }
}

export async function emptyDestination(path) {
    const info = await lstat(path);
    return info.isDirectory() && (await readdir(path)).length === 0;
}

async function bindImportedSingleUser(dataRoot, entries, identity) {
    const storageDir = entries.get('_storage');
    const defaultDirectory = entries.get(DEFAULT_USER.handle)?.directory;
    if (!storageDir?.directory && !defaultDirectory) return;

    const imported = storage.create({
        dir: join(dataRoot, '_storage'),
        ttl: false,
        expiredInterval: 0,
        writeQueue: false,
    });
    await imported.init();
    const defaultKey = USER_KEY_PREFIX + DEFAULT_USER.handle;
    const keys = await imported.keys(entry => entry.key?.startsWith(USER_KEY_PREFIX));
    if (keys.length > 1 || (keys.length === 1 && keys[0] !== defaultKey)) return;
    if (keys.length === 0 && !defaultDirectory) return;

    const profile = keys.length === 1 ? await imported.getItem(defaultKey) : DEFAULT_USER;
    if (profile?.handle !== DEFAULT_USER.handle) throw new ImportError('unreadable');
    await imported.setItem(defaultKey, {
        ...profile,
        fnosUid: identity.uid,
        name: identity.username || profile.name,
        admin: identity.isAdmin,
    });
}

export function createImporter(destination, api = nasFileApi) {
    async function plan(uid, selection, { waitForGrant = false } = {}) {
        const { language } = selection;
        const root = stripTrailingSlashes(selection.root);
        const overrides = Object.fromEntries(Object.entries(selection.overrides)
            .map(([key, path]) => [key, stripTrailingSlashes(path)]));
        const requested = [root, ...Object.values(overrides).filter(path => path !== '')];
        const acceptableSource = path => validPath(path) && !within(path, destination) && !within(destination, path);
        if (!requested.every(acceptableSource)) throw new ImportError('invalidSource');

        let grants = [];
        const authorized = path => acceptableSource(path) && grants.some(grant => within(path, grant));
        const retryDelays = waitForGrant ? [0, 200, 500] : [0];
        for (const delay of retryDelays) {
            if (delay) await new Promise(resolve => setTimeout(resolve, delay));
            const authorization = await api('getUserAccessibleFolders', { uid });
            if (!Array.isArray(authorization?.paths)) throw new ImportError('unavailable');
            grants = authorization.paths.map(stripTrailingSlashes).filter(validPath);
            if (requested.every(authorized)) break;
        }
        if (!requested.every(authorized)) throw new ImportError('notAuthorized');

        async function readable(paths) {
            if (!paths.length) return new Set();
            if (!paths.every(authorized)) throw new ImportError('notAuthorized');
            const result = await api('checkUserACL', { uid, path: paths });
            if (!Array.isArray(result)) throw new ImportError('unavailable');
            return new Set(result.filter(entry => entry?.readable === true).map(entry => stripTrailingSlashes(entry.path)));
        }

        async function checkLocalAccess(displayPath, action) {
            try {
                return await action();
            } catch (error) {
                if (error.code === 'EACCES' || error.code === 'EPERM') {
                    throw new ImportError('appDenied', displayPath);
                }
                throw error;
            }
        }

        async function requireDirectory(path, predicate) {
            if (!(await readable([path])).has(path)) throw new ImportError('denied', basename(path));
            return checkLocalAccess(basename(path), () => hasDirectory(path, predicate));
        }

        if (!await requireDirectory(root, () => true)) throw new ImportError('invalidSource');

        async function candidates(roots, paths, predicate) {
            const options = [...new Set(roots.flatMap(base => paths.map(part => join(base, part))))].filter(authorized);
            const allowed = await readable(options);
            const found = [];
            for (const path of options) {
                if (allowed.has(path) && await checkLocalAccess(basename(path), () => hasDirectory(path, predicate))) found.push(path);
            }
            return found;
        }
        const dataDirectory = async file => {
            for (const name of dataMarkers) {
                const info = await lstat(join(fdPath(file), name)).catch(error => {
                    if (error.code !== 'ENOENT') throw error;
                });
                if (info?.isDirectory()) return true;
            }
            return false;
        };

        const dataCandidates = await candidates([root], migrationDirectories[0].paths, dataDirectory);
        const roots = dataCandidates.includes(root) ? [root, dirname(root)] : [root];
        const rows = [];
        for (const { key, paths, target } of migrationDirectories) {
            const found = key === 'data' ? dataCandidates
                : await candidates(roots, paths, async file => (await readdir(fdPath(file))).length > 0);
            let source = found.length === 1 ? found[0] : found.length === 0 && key !== 'data' ? '' : null;
            if (Object.hasOwn(overrides, key)) {
                const override = overrides[key];
                if (override === '' && key !== 'data') {
                    source = '';
                } else if (await requireDirectory(override, key === 'data' ? dataDirectory : () => true)) {
                    source = override;
                } else {
                    throw new ImportError(key === 'data' ? 'noData' : 'invalidSource');
                }
            }
            rows.push({ key, target, source, candidates: found, embedded: false });
        }

        const entries = new Map();
        let bytes = 0n;
        let files = 0;
        const fingerprint = createHash('sha256');
        const identity = info => [info.dev, info.ino, info.mode, info.size, info.mtimeNs, info.ctimeNs].join(':');

        async function children(folder, relative, expected) {
            return checkLocalAccess(relative || basename(folder), () => withSource(folder, true, async file => {
                const current = identity(await file.stat({ bigint: true }));
                if (expected && current !== expected) throw new ImportError('changed');
                const listing = await readdir(fdPath(file), { withFileTypes: true });
                if (current !== identity(await file.stat({ bigint: true }))) throw new ImportError('changed');
                // The root itself has no corresponding destination entry.
                if (!relative) fingerprint.update(JSON.stringify([folder, current]));
                return listing.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0).flatMap(entry => {
                    if (!relative && excluded.has(entry.name)) return [];
                    if (!entry.isDirectory() && !entry.isFile()) throw new ImportError('unsupported');
                    return [{ source: join(folder, entry.name), path: join(relative, entry.name), directory: entry.isDirectory() }];
                });
            }));
        }

        async function walk(queue) {
            for (let offset = 0; offset < queue.length;) {
                const batch = queue.slice(offset, offset + 128);
                offset += batch.length;
                const allowed = await readable(batch.map(item => item.source));
                for (const entry of batch) {
                    if (!allowed.has(entry.source)) throw new ImportError('denied', entry.path);
                    const info = await checkLocalAccess(entry.path, () => withSource(entry.source, entry.directory, async file => {
                        const stat = await file.stat({ bigint: true });
                        if (entry.directory ? !stat.isDirectory() : !stat.isFile()) throw new ImportError('unsupported');
                        if (!entry.directory) {
                            // O_PATH observes metadata even when the package user cannot read the file.
                            const reader = await open(fdPath(file), constants.O_RDONLY);
                            await reader.close();
                        }
                        return stat;
                    }));
                    const existing = entries.get(entry.path);
                    if (existing && (!existing.directory || !entry.directory)) throw new ImportError('conflict');
                    entry.identity = identity(info);
                    if (!existing) entries.set(entry.path, entry);
                    fingerprint.update(JSON.stringify([entry.path, entry.source, entry.identity]));
                    if (entry.directory) {
                        for (const child of await children(entry.source, entry.path, entry.identity)) queue.push(child);
                    } else {
                        bytes += info.size;
                        files++;
                    }
                }
            }
        }

        let issue = null;
        let issuePath;
        try {
            if (!await emptyDestination(destination)) throw new ImportError('destination');
            const [data, ...extras] = rows;
            if (!data.source) throw new ImportError('noData');
            for (const row of extras) {
                const embeddedPath = join(data.source, row.target);
                row.embedded = (await readable([embeddedPath])).has(embeddedPath)
                    && await checkLocalAccess(row.target, () => hasDirectory(embeddedPath, () => true));
            }
            if (extras.some(row => row.source === null)) throw new ImportError('ambiguous');
            await walk(await children(data.source, ''));
            for (const row of extras) {
                if (row.source && row.source !== join(data.source, row.target)) {
                    await walk([{ source: row.source, path: row.target, directory: true }]);
                }
            }
            const space = await statfs(destination, { bigint: true });
            if (bytes > space.bavail * space.bsize) throw new ImportError('space');
        } catch (error) {
            issue = error instanceof ImportError ? error.code : 'unreadable';
            issuePath = error instanceof ImportError ? error.issuePath : undefined;
        }

        const paths = [...new Set([root, ...rows.flatMap(row => [row.source, ...row.candidates])].filter(Boolean))];
        const labels = new Map();
        try {
            const converted = await api('convertPath', { path: paths, language });
            if (Array.isArray(converted?.result)) {
                for (const entry of converted.result) labels.set(entry.path, entry.semanticPath);
            }
        } catch {
            // Path conversion is presentational. It cannot affect authorization.
        }
        const describe = path => path ? { path, label: labels.get(path) || basename(path) } : null;
        return {
            preview: {
                rows: rows.map(({ key, target, source, candidates, embedded }) => ({
                    key, target, source: describe(source), candidates: candidates.map(describe), embedded,
                })),
                root: describe(root), issue, issuePath, files, bytes: String(bytes),
            },
            signature: fingerprint.digest('hex'),
            async copy(gatewayUser) {
                if (issue || !await emptyDestination(destination)) throw new ImportError('destination');
                if (!gatewayUser?.isAdmin || gatewayUser.uid !== String(uid)) throw new ImportError('denied');
                const staged = await mkdtemp(join(dirname(destination), '.sillytavern-import-'));
                let installed = false;
                try {
                    for (const { directory, path, source, identity: expected } of entries.values()) {
                        const target = join(staged, path);
                        if (directory) await mkdir(target, { mode: 0o700 });
                        else {
                            await withSource(source, false, async file => {
                                const info = await file.stat({ bigint: true });
                                if (!info.isFile() || expected !== identity(info)) throw new ImportError('changed');
                                const reader = await checkLocalAccess(path, () => open(fdPath(file), constants.O_RDONLY));
                                try {
                                    const writable = createWriteStream(target, {
                                        flags: 'wx',
                                        mode: 0o600 | Number(info.mode & 0o100n),
                                    });
                                    await pipeline(reader.createReadStream({ autoClose: false }), writable);
                                    if (expected !== identity(await reader.stat({ bigint: true }))) throw new ImportError('changed');
                                } finally {
                                    await reader.close();
                                }
                            });
                        }
                    }
                    // Bind on the staged copy before the new data becomes visible.
                    await bindImportedSingleUser(staged, entries, gatewayUser);
                    // On Linux an atomic directory rename only replaces an empty directory.
                    if (!await emptyDestination(destination)) throw new ImportError('destination');
                    await rename(staged, destination);
                    installed = true;
                } finally {
                    if (!installed) await rm(staged, { recursive: true, force: true });
                }
            },
        };
    }

    return plan;
}
