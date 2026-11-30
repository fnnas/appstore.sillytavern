import {
    chownSync,
    chmodSync,
    constants,
    copyFileSync,
    existsSync,
    lstatSync,
    mkdirSync,
    readdirSync,
    realpathSync,
    rmdirSync,
    statSync,
    statfsSync,
    unlinkSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { stdin, stdout } from 'node:process';
import { dataMarkers, migrationDirectories } from './migration-layout.mjs';

const [destinationPath, owner, group] = process.argv.slice(2);
const uid = Number(owner);
const gid = Number(group);

function checkDestination(destination) {
    if (!lstatSync(destination).isDirectory()) {
        throw new Error(`Expected a real directory at ${destination}`);
    }
    const entries = readdirSync(destination);
    if (entries.length) {
        const preview = entries.slice(0, 5).map(name => JSON.stringify(name)).join(', ');
        throw new Error(
            `The destination is not empty at ${destination}. Found ${preview}.`
            + ' Move the existing contents you want to keep outside this directory, then run the tool again.',
        );
    }
}

function resolveSource(path, destination) {
    const source = realpathSync(path);
    if (!lstatSync(source).isDirectory()) throw new Error(`Expected a source directory at ${source}`);
    if (source === sep || source === destination
        || source.startsWith(destination + sep) || destination.startsWith(source + sep)) {
        throw new Error(`The source and destination overlap at ${source}. Select the old instance's data outside the app share.`);
    }
    return source;
}

function planTree(source, destination, plan) {
    const info = lstatSync(source, { bigint: true });
    if (!info.isDirectory() && !info.isFile()) {
        throw new Error(`The source contains a link or special file at ${source}. Use a source directory of regular files and directories.`);
    }
    const existing = plan.get(destination);
    if (existing && (!existing.info.isDirectory() || !info.isDirectory())) {
        throw new Error(`Both ${existing.source} and ${source} map to ${destination}. Select source directories without conflicting files.`);
    }
    if (!existing) plan.set(destination, { source, info });
    if (info.isDirectory()) {
        for (const entry of readdirSync(source).sort()) {
            planTree(join(source, entry), join(destination, entry), plan);
        }
    }
}

function isDataDirectory(path) {
    return dataMarkers.some(name => lstatSync(join(path, name), { throwIfNoEntry: false })?.isDirectory());
}

function detectDirectories(sourceRoots, relativePaths, matches) {
    const detected = new Set();
    for (const root of sourceRoots) {
        for (const relativePath of relativePaths) {
            const candidate = join(root, relativePath);
            if (existsSync(candidate) && statSync(candidate).isDirectory() && matches(candidate)) {
                detected.add(realpathSync(candidate));
            }
        }
    }
    return [...detected];
}

function findMatches(input, destination) {
    const root = resolveSource(input, destination);
    const roots = new Set([resolve(input), root]);
    const dataCandidates = detectDirectories(roots, migrationDirectories[0].paths, isDataDirectory);
    if (dataCandidates.includes(root)) {
        roots.add(dirname(resolve(input)));
        roots.add(dirname(root));
    }
    const hasFiles = path => readdirSync(path).length > 0;
    const matches = migrationDirectories.map(({ label, paths, target }, index) => ({
        label, target: join(destination, target), required: index === 0,
        candidates: index === 0 ? dataCandidates : detectDirectories(roots, paths, hasFiles),
    }));
    for (const match of matches) {
        if (match.candidates.length === 1) match.source = match.candidates[0];
        else if (match.candidates.length === 0 && !match.required) match.source = '';
    }
    return matches;
}

function prepareCopy(matches, destination) {
    const [data, ...extras] = matches;
    if (matches.some(match => match.source === undefined)) {
        throw new Error('Choose a source for each unresolved item. Use - to skip an optional directory.');
    }
    for (const { source } of matches) {
        if (source && resolveSource(source, destination) !== source) {
            throw new Error(`The source path changed at ${source}. Select its current directory before copying.`);
        }
    }
    const plan = new Map();
    const dataInfo = lstatSync(data.source, { bigint: true });
    for (const entry of readdirSync(data.source).sort()) planTree(join(data.source, entry), join(destination, entry), plan);
    for (const { source, target } of extras) {
        if (source && source !== plan.get(target)?.source) planTree(source, target, plan);
    }
    let fileCount = 0;
    let bytes = 0n;
    const signature = createHash('sha256');
    const record = (source, target, info) => {
        const attributes = [info.dev, info.ino, info.mode, info.size, info.mtimeNs, info.ctimeNs].map(String);
        signature.update(JSON.stringify([source, target, attributes]));
    };
    record(data.source, destination, dataInfo);
    for (const [target, { source, info }] of plan) {
        record(source, target, info);
        if (info.isFile()) {
            fileCount++;
            bytes += info.size;
        }
    }
    const space = statfsSync(destination, { bigint: true });
    if (bytes > space.bavail * space.bsize) {
        throw new Error(`Insufficient space at ${destination}. Free space on the target volume, then retry.`);
    }
    return { plan, signature: signature.digest('hex'), fileCount, bytes };
}

function copyPlan(plan) {
    const created = [];
    try {
        for (const [destination, { source, info }] of plan) {
            if (info.isDirectory()) {
                mkdirSync(destination, { mode: 0o700 });
            } else {
                copyFileSync(source, destination, constants.COPYFILE_EXCL);
            }
            const identity = lstatSync(destination, { bigint: true });
            created.push({ destination, identity });
            if (info.isFile()) chmodSync(destination, 0o600 | Number(info.mode & 0o100n));
            chownSync(destination, uid, gid);
        }
    } catch (error) {
        // Only roll back paths created by this run, without touching either original tree.
        for (const { destination, identity } of created.reverse()) {
            try {
                const current = lstatSync(destination, { bigint: true });
                if (current.dev !== identity.dev || current.ino !== identity.ino) continue;
                if (identity.isDirectory()) rmdirSync(destination);
                else unlinkSync(destination);
            } catch (cleanupError) {
                console.error(`Check ${destination} before retrying. ${cleanupError.message}`);
            }
        }
        throw error;
    }
}

async function main() {
    if (!destinationPath || !/^\d+$/.test(owner ?? '') || !/^\d+$/.test(group ?? '')) {
        throw new Error('Start the migration tool with migrate-data.sh.');
    }
    checkDestination(destinationPath);
    const destination = realpathSync(destinationPath);
    const terminal = createInterface({ input: stdin, output: stdout });
    const lines = terminal[Symbol.asyncIterator]();
    async function ask(prompt) {
        stdout.write(prompt);
        const answer = await lines.next();
        if (answer.done) throw new Error('Input ended before migration was confirmed.');
        return answer.value.trim();
    }

    try {
        console.log(`Destination data directory: ${destination}`);
        const input = await ask('Old SillyTavern installation, Docker Compose, or data directory: ');
        if (!input) throw new Error('Enter the path to the old SillyTavern instance.');
        const matches = findMatches(input, destination);
        while (true) {
            console.log('\nMatched source and destination directories');
            for (const [index, match] of matches.entries()) {
                const data = matches[0].source;
                const embedded = index > 0 && data && join(data, basename(match.target));
                let source = match.source ?? 'Select a source';
                if (embedded && existsSync(embedded)) {
                    source = match.source === '' ? `${embedded} (included with data)` : `${embedded} and ${source}`;
                }
                console.log(`${index + 1}. ${match.label}: ${source || 'No separate directory'} -> ${match.target}`);
                if (match.source === undefined) {
                    for (const candidate of match.candidates) console.log(`   ${candidate}`);
                }
            }

            let preview;
            try {
                preview = prepareCopy(matches, destination);
                console.log(`Files to copy: ${preview.fileCount} (${preview.bytes} bytes)`);
            } catch (error) {
                console.error(error.message);
            }

            const choice = await ask(preview ? 'Enter to copy, 1-3 to change a path, or q to quit: ' : 'Choose 1-3 to change a path, or q to quit: ');
            if (!choice && preview) {
                checkDestination(destination);
                let confirmed;
                try {
                    confirmed = prepareCopy(matches, destination);
                } catch (error) {
                    console.error(error.message);
                    continue;
                }
                if (confirmed.signature !== preview.signature) {
                    console.error('The source data changed. Review the refreshed preview before copying.');
                    continue;
                }
                copyPlan(confirmed.plan);
                console.log('Copy complete. Set fnosLegacyOwnerUid manually if needed, then start SillyTavern in App Center.');
                return;
            }
            if (choice.toLowerCase() === 'q') {
                console.log('Migration cancelled.');
                return;
            }
            if (!/^[1-3]$/.test(choice)) continue;
            const match = matches[Number(choice) - 1];
            const path = await ask(match.required
                ? `New ${match.label} directory (Enter to keep): `
                : `New ${match.label} directory (Enter to keep, - to skip): `);
            if (!path) continue;
            try {
                const source = !match.required && path === '-' ? '' : resolveSource(path, destination);
                if (match.required && !isDataDirectory(source)) {
                    throw new Error('Choose a data directory containing _storage or default-user.');
                }
                match.source = source;
            } catch (error) {
                console.error(error.message);
            }
        }
    } finally {
        terminal.close();
    }
}

main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});
