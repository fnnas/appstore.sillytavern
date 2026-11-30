import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { getNasLoginError, getNasLoginLanguage, nasLoginCopy } from '../app/public/nas-login-i18n.js';
import { nasImportCopy } from '../app/public/nas-import-i18n.js';

const [upstreamRoutes] = process.argv.slice(2);
const routes = readFileSync(upstreamRoutes, 'utf8');
const upstreamMessages = [...new Set(
    Array.from(routes.matchAll(/\{ error: '([^']+)' \}/g), ([, message]) => message),
)];
assert.ok(upstreamMessages.length > 0, 'No upstream login errors found');

const i18n = new URL('../package/i18n/', import.meta.url);
const locales = readdirSync(i18n).sort();
assert.deepEqual(locales, Object.keys(nasLoginCopy).sort());
assert.deepEqual(locales, Object.keys(nasImportCopy).sort());
const copyKeys = Object.keys(nasLoginCopy.en).sort();
const importKeys = Object.keys(nasImportCopy.en).sort();

for (const locale of locales) {
    const copy = nasLoginCopy[locale];
    assert.deepEqual(Object.keys(copy).sort(), copyKeys, locale);
    assert.ok(Object.values(copy).every(value => typeof value === 'string' && value.trim()), locale);
    const importCopy = nasImportCopy[locale];
    assert.deepEqual(Object.keys(importCopy).sort(), importKeys, locale);
    assert.ok(Object.values(importCopy).every(value => typeof value === 'string' && value.trim()), locale);
    assert.match(importCopy.summary, /\{files\}.*\{size\}/, locale);
    assert.equal(getNasLoginLanguage(locale), locale);

    const manifest = new TextDecoder('utf-8', { fatal: true })
        .decode(readFileSync(new URL(locale, i18n)));
    assert.match(manifest, /^\[manifest\]\r?\ndesc=.+\r?\nchangelog=.+@UPSTREAM_VERSION@.*\r?\n$/, locale);
    assert.doesNotMatch(manifest, /^desc=.*@(?:UPSTREAM|PACKAGE)_VERSION@/m, locale);

    const fallback = getNasLoginError(locale);
    assert.ok(fallback.trim(), locale);
    assert.equal(getNasLoginError(locale, 'Unrecognized response'), fallback, locale);
    const translated = upstreamMessages.map(message => {
        const value = getNasLoginError(locale, message);
        assert.ok(value.trim(), locale);
        assert.notEqual(value, fallback, `${locale}: ${message}`);
        if (locale === 'en') assert.equal(value, message);
        else assert.notEqual(value, message, `${locale}: ${message}`);
        return value;
    });
    assert.equal(new Set(translated).size, upstreamMessages.length, locale);
}
assert.equal(getNasLoginLanguage('ko-KP'), 'ko-KR');
assert.equal(getNasLoginLanguage(['ja-JP']), 'ja-JP');
console.log(`Checked ${locales.length} login locales and ${upstreamMessages.length} upstream error messages.`);
