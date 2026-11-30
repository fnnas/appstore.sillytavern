import { linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, parseDocument } from 'yaml';

const [, , operation, configPath] = process.argv;

function initialize() {
    const template = readFileSync(fileURLToPath(new URL('./default/config.yaml', import.meta.url)), 'utf8');
    const config = parseDocument(template);
    config.set('listen', false);
    config.setIn(['browserLaunch', 'enabled'], false);
    config.set('whitelistMode', false);
    config.set('basicAuthMode', false);
    config.set('enableUserAccounts', true);
    config.set('enableKeepAlive', true);
    config.setIn(['performance', 'lazyLoadCharacters'], true);
    config.setIn(['performance', 'requestCompression', 'enabled'], true);
    config.setIn(['extensions', 'autoUpdate'], false);
    config.set('enableServerPluginsAutoUpdate', false);

    // Publish a complete private file without replacing an existing configuration.
    const tempDir = mkdtempSync(join(dirname(configPath), '.sillytavern-config-'));
    try {
        const temporaryConfig = join(tempDir, 'config.yaml');
        writeFileSync(temporaryConfig, config.toString(), { mode: 0o600 });
        try {
            linkSync(temporaryConfig, configPath);
        } catch (error) {
            if (error.code !== 'EEXIST') throw error;
        }
    } finally {
        rmSync(tempDir, { recursive: true, force: true });
    }
}

function validate() {
    const config = parse(readFileSync(configPath, 'utf8'));
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
        process.exitCode = 1;
    }
}

try {
    if (operation === 'init') {
        initialize();
    } else if (operation === 'validate') {
        validate();
    } else {
        process.exitCode = 1;
    }
} catch {
    // YAML parser diagnostics may include credentials from an existing config.
    process.exitCode = 1;
}
