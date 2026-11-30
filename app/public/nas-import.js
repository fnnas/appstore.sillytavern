import { nasImportCopy } from './nas-import-i18n.js';

const locales = Object.keys(nasImportCopy);

export function configureNasImport(getToken, signIn) {
    const wizard = document.getElementById('nasImportWizard');
    const open = document.getElementById('nasImportOpen');
    const panel = document.getElementById('nasImportPanel');
    const choose = document.getElementById('nasImportChoose');
    const close = document.getElementById('nasImportClose');
    const picker = document.getElementById('nasImportPicker');
    const pickerClose = document.getElementById('nasImportPickerClose');
    const pickerLoading = document.getElementById('nasImportPickerLoading');
    const status = document.getElementById('nasImportStatus');
    const summary = document.getElementById('nasImportSummary');
    const rows = document.getElementById('nasImportRows');
    const submit = document.getElementById('nasImportSubmit');
    const retry = document.getElementById('nasImportRetry');
    const loginButton = document.getElementById('fnosLoginButton');
    let language = 'en';
    let root;
    let overrides = {};
    let result;
    let issue;
    let issuePath;
    let busy = false;
    let copied = false;
    let sdkPromise;
    const standaloneBrowser = window.parent === window && !/FNAppVer\/\d/i.test(navigator.userAgent);

    function render() {
        const copy = nasImportCopy[language];
        open.textContent = copy.open;
        choose.textContent = copy.choose;
        close.textContent = copy.close;
        picker.setAttribute('aria-label', copy.choose);
        pickerClose.setAttribute('aria-label', copy.close);
        pickerClose.title = copy.close;
        pickerLoading.textContent = copy.working;
        retry.textContent = copy.retry;
        retry.hidden = !root || !!result?.id || copied;
        retry.disabled = busy;
        submit.textContent = busy && result ? copy.working : copy.submit;
        open.disabled = busy;
        choose.disabled = close.disabled = busy || copied;
        submit.disabled = busy || (!result?.id && !copied);

        const message = issue ? copy[issue] ?? copy.unreadable : '';
        status.textContent = message && issuePath ? `${message} (${issuePath})` : message;
        summary.textContent = result?.id
            ? copy.summary.replace('{files}', new Intl.NumberFormat(language).format(result.files))
                .replace('{size}', new Intl.NumberFormat(language, { style: 'unit', unit: 'byte' }).format(BigInt(result.bytes)))
            : '';
        rows.replaceChildren();
        for (const row of result?.rows ?? []) {
            const section = document.createElement('fieldset');
            const name = document.createElement('legend');
            name.textContent = copy[row.key];
            const description = document.createElement('p');
            description.textContent = row.source?.label
                ?? (row.candidates.length > 1 ? copy.ambiguous : row.key === 'data' ? copy.noData : copy.missing);
            if (row.embedded) description.textContent = row.source ? row.source.label + ' · ' + copy.embedded : copy.embedded;
            description.textContent += ' → data/' + row.target;
            section.append(name, description);
            for (const candidate of row.candidates) {
                if (candidate.path !== row.source?.path) {
                    section.append(action(candidate.label, () => select(row.key, candidate.path)));
                }
            }
            const change = action(copy.change, () => pick(row.key));
            change.dataset.importSource = row.key;
            section.append(change);
            if (row.key !== 'data' && (row.source || row.candidates.length > 1)) {
                section.append(action(copy.skip, () => select(row.key, '')));
            }
            rows.append(section);
        }
    }

    function action(label, handler) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'menu_button';
        button.textContent = label;
        button.disabled = busy || copied;
        button.addEventListener('click', handler);
        return button;
    }

    async function request(endpoint, body) {
        const url = new URL('api/fnos-import/' + endpoint, document.baseURI);
        const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': getToken() },
            body: JSON.stringify(body),
        });
        if (response.status === 204) return;
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
            const error = new Error(data.error ?? 'changed');
            error.issuePath = data.issuePath;
            throw error;
        }
        return data;
    }

    async function scan(selection = { root, overrides }) {
        const previous = result;
        try {
            result = await request('preview', { ...selection, language: language === 'en' ? 'en-US' : language });
            issue = result.issue;
            issuePath = result.issuePath;
            root = result.root.path;
            overrides = selection.overrides;
            return true;
        } catch (error) {
            result = previous && { ...previous, id: null };
            issue = error.message;
            issuePath = error.issuePath;
            return false;
        }
    }

    async function run(handler) {
        if (busy) return;
        busy = true;
        issue = null;
        issuePath = undefined;
        render();
        try {
            await handler();
        } catch (error) {
            issue = error.message;
            issuePath = error.issuePath;
        } finally {
            busy = false;
            render();
        }
    }

    async function applySelection(key, path) {
        const selection = key === 'root'
            ? { root: path, overrides: {} }
            : { root, overrides: { ...overrides, [key]: path } };
        if (!root) root = selection.root;
        await scan(selection);
    }

    const select = (key, path) => run(() => applySelection(key, path));
    function getSdk() {
        sdkPromise ??= import('../lib/trim-web-app.js')
            .then(({ TrimApp }) => new TrimApp())
            .catch(error => {
                sdkPromise = undefined;
                throw error;
            });
        return sdkPromise;
    }

    async function pickInPage(sdkReady, options) {
        const state = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
        const returnUrl = new URL('import-picker-return', document.baseURI);
        const frame = document.createElement('iframe');
        frame.title = options.title;
        frame.hidden = true;
        const events = new AbortController();
        let loadTimeout;
        try {
            pickerLoading.hidden = false;
            picker.showModal();
            return await new Promise((resolve, reject) => {
                picker.addEventListener('close', () => resolve(), { signal: events.signal });
                loadTimeout = setTimeout(() => reject(new Error('picker')), 15000);
                sdkReady.then(async sdk => {
                    const authUrl = new URL(await sdk.buildAppAuthUrl('pickUserFile', {
                        ...options,
                        appName: 'sillytavern',
                        state,
                        redirectUri: returnUrl.pathname,
                    }));
                    if (events.signal.aborted || !picker.open) return;
                    if (authUrl.origin !== returnUrl.origin) throw new Error('picker');

                    frame.addEventListener('load', () => {
                        let current;
                        try {
                            current = new URL(frame.contentWindow.location.href);
                        } catch {
                            // A cross-origin page cannot return a selection to the wizard.
                            return;
                        }
                        if (current.origin !== returnUrl.origin) return;
                        if (current.pathname !== returnUrl.pathname) {
                            clearTimeout(loadTimeout);
                            frame.hidden = false;
                            pickerLoading.hidden = true;
                            return;
                        }

                        const callback = sdk.parseAppAuthCallback(current);
                        if (callback.state !== state || callback.appName !== 'sillytavern' || callback.method !== 'pickUserFile') {
                            reject(new Error('picker'));
                        } else if (callback.status === 'cancel') {
                            resolve();
                        } else if (callback.error || callback.path?.length !== 1) {
                            reject(new Error('picker'));
                        } else {
                            resolve(callback.path[0]);
                        }
                    }, { signal: events.signal });
                    frame.src = authUrl.href;
                    picker.append(frame);
                }).catch(reject);
            });
        } finally {
            clearTimeout(loadTimeout);
            events.abort();
            frame.remove();
            if (picker.open) picker.close();
        }
    }

    function pick(key) {
        return run(async () => {
            try {
                const options = {
                    directory: true,
                    title: nasImportCopy[language].choose,
                    sidebarGroup: ['myFiles', 'otherShare', 'team', 'external', 'remote', 'favorites'],
                };
                if (standaloneBrowser) {
                    // The web authorization URL and callback do not need the host bridge.
                    const path = await pickInPage(getSdk(), options);
                    if (path) await applySelection(key, path);
                    return;
                }
                const sdk = await getSdk();
                await sdk.ready();
                if (sdk.isStandaloneWeb) {
                    const path = await pickInPage(Promise.resolve(sdk), options);
                    if (path) await applySelection(key, path);
                    return;
                }
                const response = await sdk.pickUserFile(options);
                if (!response) return;
                const paths = Array.isArray(response) ? response : response.code === 0 ? response.data : undefined;
                if (paths?.length === 1) await applySelection(key, paths[0]);
                else if (!paths) issue = 'picker';
            } catch {
                issue = 'picker';
            }
        }).then(() => {
            const trigger = key === 'root' ? choose : rows.querySelector(`[data-import-source="${key}"]`);
            trigger?.focus();
        });
    }

    open.addEventListener('click', () => {
        panel.hidden = false;
        open.hidden = true;
        choose.focus();
        void getSdk().catch(() => {});
    });
    close.addEventListener('click', () => {
        panel.hidden = true;
        open.hidden = false;
        open.focus();
    });
    pickerClose.addEventListener('click', () => picker.close());
    choose.addEventListener('click', () => pick('root'));
    retry.addEventListener('click', () => run(() => scan()));
    submit.addEventListener('click', () => run(async () => {
        if (!result?.id && !copied) return;
        loginButton.disabled = true;
        try {
            if (!copied) {
                await request('commit', { id: result.id });
                copied = true;
            }
            if (!await signIn()) throw new Error('signIn');
        } catch (error) {
            if (!copied && error.message === 'changed') {
                if (await scan()) issue ??= 'changed';
            } else if (!copied && result) {
                result.id = null;
            }
            throw error;
        } finally {
            loginButton.disabled = false;
        }
    }));
    wizard.hidden = false;
    render();

    return locale => {
        language = locales.includes(locale) ? locale : 'en';
        render();
    };
}
