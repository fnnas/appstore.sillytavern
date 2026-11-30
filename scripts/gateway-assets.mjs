import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'acorn';
import { gatewayPrefix } from './fnos-gateway.mjs';

const publicDir = new URL('./public/', import.meta.url);
const manifest = new URL('./manifest.json', publicDir);
const scope = gatewayPrefix + '/';
const route = /^\/(?:api\/|assets\/|backgrounds\/|callback\/|characters\/|locales\/|img\/|lib\/|notes\/|scripts\/|sounds\/|user\/|User(?:%20| )Avatars\/|(?:help|csrf-token|version|thumbnail|delchat|script\.js|lib\.js|favicon\.ico|manifest\.json)(?=$|[/?#]))/;

function rewriteJavaScript(text) {
    const edits = new Set();
    function visit(node, parent) {
        if (!node || typeof node.type !== 'string') return;
        // URL.pathname assignments in upstream extensions target model services.
        if (parent?.type === 'AssignmentExpression' && parent.right === node
            && parent.left.type === 'MemberExpression' && parent.left.property.name === 'pathname') return;
        if (node.type === 'Literal') {
            if (typeof node.value === 'string' && route.test(node.value) && text[node.start + 1] === '/') {
                edits.add(node.start + 1);
            }
        } else if (node.type === 'TemplateLiteral') {
            const first = node.quasis[0];
            if (route.test(first.value.raw)) edits.add(first.start);
        }
        for (const child of Object.values(node)) {
            if (Array.isArray(child)) child.forEach(item => visit(item, node));
            else visit(child, node);
        }
    }
    visit(parse(text, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true }));
    for (const offset of [...edits].sort((a, b) => b - a)) {
        text = text.slice(0, offset) + gatewayPrefix + text.slice(offset);
    }
    return text;
}

function rewriteTree(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const file = join(dir, entry.name);
        if (entry.isDirectory()) {
            // Vendor bundles use their own asset loading paths and need no rewriting.
            if (entry.name !== 'lib' && entry.name !== 'vendor') rewriteTree(file);
            continue;
        }
        if (!entry.isFile() || !/\.(?:html|css|js|mjs)$/.test(file) || /\.min\.[cm]?js$/.test(file)) continue;

        const original = readFileSync(file, 'utf8');
        let updated;
        if (file.endsWith('.html')) {
            updated = original.replace('<base href="/">', '<base href="' + scope + '">')
                .replace(/(\b(?:href|src|action)\s*=\s*["'])(\/[^"']*)/gi,
                    (match, attribute, url) => route.test(url) ? attribute + gatewayPrefix + url : match);
        } else if (file.endsWith('.css')) {
            updated = original.replace(/(url\(\s*["']?)(\/[^"')\s]*)/gi,
                (match, start, url) => route.test(url) ? start + gatewayPrefix + url : match);
        } else {
            try {
                updated = rewriteJavaScript(original);
            } catch (error) {
                throw new Error('Unable to adapt frontend paths in ' + file, { cause: error });
            }
        }
        if (updated !== original) writeFileSync(file, updated);
    }
}

rewriteTree(fileURLToPath(publicDir));
const pwa = JSON.parse(readFileSync(manifest, 'utf8'));
pwa.start_url = scope;
pwa.scope = scope;
writeFileSync(manifest, JSON.stringify(pwa, null, 4) + '\n');
