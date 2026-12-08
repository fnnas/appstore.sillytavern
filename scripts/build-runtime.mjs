import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'acorn';
import { minify } from 'terser';
import webpack from 'webpack';
import getPublicLibConfig from './webpack.config.js';

const appDir = fileURLToPath(new URL('./', import.meta.url));
const publicDir = path.join(appDir, 'public');
const mapDir = process.argv[2];
const mapComment = /(?:^[ \t]*\/\/[#@]\s*sourceMappingURL=[^\r\n]*|\/\*[#@]\s*sourceMappingURL=[^*]*\*\/)/gm;
const frontend = { scripts: 0, originalBytes: 0, minifiedBytes: 0 };
const backend = { scripts: 0, originalBytes: 0, minifiedBytes: 0 };

async function saveMap(relative, content) {
    const target = path.join(mapDir, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
}

function isModule(source, filename) {
    if (filename.endsWith('.mjs')) return true;
    if (filename.endsWith('.cjs')) return false;
    try {
        parse(source, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true });
        return false;
    } catch {
        return true;
    }
}

async function* walkFiles(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) {
            yield* walkFiles(file);
        } else if (entry.isFile()) {
            yield file;
        }
    }
}

async function optimizeScript(file, relative, mapName, source, stats) {
    const result = await minify({ [relative]: source }, {
        module: isModule(source, relative),
        keep_classnames: true,
        keep_fnames: true,
        format: { comments: /^!|@license|@preserve/i },
        sourceMap: { filename: path.basename(file), includeSources: true },
    });
    if (typeof result.code !== 'string' || typeof result.map !== 'string') throw new Error('Missing output for ' + relative);
    const code = result.code + '\n';
    await writeFile(file, code);
    await saveMap(mapName, result.map);
    stats.scripts++;
    stats.originalBytes += Buffer.byteLength(source);
    stats.minifiedBytes += Buffer.byteLength(code);
}

async function optimizeFrontend() {
    for await (const file of walkFiles(publicDir)) {
        const relative = path.relative(publicDir, file).split(path.sep).join('/');
        if (relative.endsWith('.map')) {
            await saveMap(relative, await readFile(file));
            await unlink(file);
            continue;
        }
        if (!/\.(?:js|mjs|css)$/.test(relative) || relative === 'lib.js') continue;
        const source = await readFile(file, 'utf8');
        const withoutMap = source.replace(mapComment, '');
        // Keep vendor code as supplied and detach any existing maps.
        if (relative.startsWith('lib/') || /\.min\.(?:js|mjs)$/.test(relative) || relative.endsWith('.css')) {
            if (withoutMap !== source) await writeFile(file, withoutMap);
            continue;
        }
        await optimizeScript(file, relative, relative + '.map', withoutMap, frontend);
    }
}

async function optimizeBackend() {
    async function optimize(file) {
        const relative = path.relative(appDir, file);
        const mapName = path.join('server', relative + '.map');
        await optimizeScript(file, relative, mapName, await readFile(file, 'utf8'), backend);
    }

    for (const entry of await readdir(appDir, { withFileTypes: true })) {
        if (entry.isFile() && /^(?:server\.js|webpack\.config\.js|fnos-.+\.mjs)$/.test(entry.name)) {
            await optimize(path.join(appDir, entry.name));
        }
    }
    for (const directory of ['src', 'tools']) {
        for await (const file of walkFiles(path.join(appDir, directory))) {
            if (/\.[cm]?js$/.test(file)) await optimize(file);
        }
    }
}

async function compileLibraries() {
    const output = await mkdtemp(path.join(tmpdir(), 'sillytavern-frontend.'));
    try {
        const config = getPublicLibConfig({ forceDist: true });
        config.devtool = 'hidden-source-map';
        config.cache = false;
        config.output.path = output;
        const compiler = webpack(config);
        await new Promise((resolve, reject) => {
            compiler.run((error, stats) => {
                compiler.close(closeError => {
                    if (error || closeError) return reject(error || closeError);
                    if (stats.hasErrors()) return reject(new Error(stats.toString({ all: false, errors: true })));
                    resolve();
                });
            });
        });
        const map = await readFile(path.join(output, 'lib.js.map'));
        await saveMap('lib.js.map', map);
        for (const entry of await readdir(output)) {
            if (!entry.endsWith('.map')) await copyFile(path.join(output, entry), path.join(publicDir, entry));
        }
    } finally {
        await rm(output, { force: true, recursive: true });
    }
}

await optimizeFrontend();
await compileLibraries();
await optimizeBackend();
await unlink(path.join(publicDir, 'global.d.ts'));
await unlink(path.join(publicDir, 'jsconfig.json'));
for (const [label, stats] of Object.entries({ frontend, backend })) {
    console.log(`Minified ${stats.scripts} ${label} scripts (${stats.originalBytes} to ${stats.minifiedBytes} bytes).`);
}
