// ==SillyTavern Helper Script (Remote Hot-Reload Loader)==
// 名称：酒馆状态监测（远程热更新引导器）
// 仓库：https://github.com/cone97218-alt/st-status-monitor
// 说明：将此文件全部内容粘贴到酒馆助手（Tavern Helper / JS-Slash-Runner）全局脚本并启用即可。
//       后续仓库更新后，点击面板内「刷新」按钮或刷新酒馆页面即可自动热更新。

(function () {
    'use strict';

    const host = (window.parent && window.parent !== window) ? window.parent : window;

    const SCRIPT_ID = 'st-status-monitor';
    const RUNTIME_KEY = Symbol.for(`${SCRIPT_ID}-runtime`);
    const LOADER_KEY = Symbol.for(`${SCRIPT_ID}-loader`);
    const RELOAD_STATE_KEY = Symbol.for(`${SCRIPT_ID}-reload-state`);

    const REPO = 'cone97218-alt/st-status-monitor';
    const BRANCH = 'main';
    const BUNDLE_PATH = 'dist/bundle.js';
    const VERSION_PATH = 'dist/version.json';

    const IDB_NAME = `${SCRIPT_ID}-cache-db`;
    const IDB_STORE = 'bundle';
    const IDB_KEY = 'latest';

    const JSDELIVR_HOSTS = [
        'https://fastly.jsdelivr.net',
        'https://gcore.jsdelivr.net',
        'https://testingcf.jsdelivr.net',
        'https://cdn.jsdelivr.net',
    ];

    let reloadInFlight = false;

    function notify(type, message, title) {
        try {
            if (host.toastr && typeof host.toastr[type] === 'function') {
                host.toastr[type](message, title || '酒馆状态监测', { timeOut: type === 'error' ? 8000 : 5000 });
                return;
            }
        } catch (_) { /* ignore */ }
        console.log(`[ST-Monitor-Loader][${type}] ${message}`);
    }

    // 兼容旧 WebView 的 Promise.any 替代实现
    function firstFulfilled(promises) {
        return new Promise((resolve, reject) => {
            if (!promises || promises.length === 0) {
                reject(new Error('No promises provided'));
                return;
            }
            let remaining = promises.length;
            const errors = [];
            promises.forEach((p, idx) => {
                Promise.resolve(p).then(resolve, (err) => {
                    errors[idx] = err;
                    remaining -= 1;
                    if (remaining === 0) {
                        reject(new Error(errors.map((e) => (e && e.message) || String(e)).join(' | ')));
                    }
                });
            });
        });
    }

    // 无 AbortSignal 的超时竞速 fetch（规避手机端跨 iframe AbortSignal TypeError）
    function fetchTextWithTimeout(url, timeoutMs) {
        const fetchFn = (host.fetch || fetch).bind(host);
        return new Promise((resolve, reject) => {
            let settled = false;
            const timer = host.setTimeout(() => {
                if (settled) return;
                settled = true;
                reject(new Error(`Timeout (${timeoutMs}ms): ${url}`));
            }, timeoutMs);

            fetchFn(url, { cache: 'no-store' })
                .then((res) => {
                    if (!res || !res.ok) {
                        throw new Error(`HTTP ${res ? res.status : 0}: ${url}`);
                    }
                    return res.text();
                })
                .then((text) => {
                    if (settled) return;
                    settled = true;
                    host.clearTimeout(timer);
                    resolve(text);
                })
                .catch((err) => {
                    if (settled) return;
                    settled = true;
                    host.clearTimeout(timer);
                    reject(err);
                });
        });
    }

    // IndexedDB 抗爆仓缓存（完全不占用 localStorage）
    function openCacheDb() {
        return new Promise((resolve, reject) => {
            const idb = host.indexedDB || indexedDB;
            if (!idb) {
                reject(new Error('IndexedDB unavailable'));
                return;
            }
            const req = idb.open(IDB_NAME, 1);
            req.onupgradeneeded = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains(IDB_STORE)) {
                    db.createObjectStore(IDB_STORE);
                }
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error || new Error('IDB open failed'));
        });
    }

    async function readCache() {
        try {
            const db = await openCacheDb();
            return await new Promise((resolve) => {
                const tx = db.transaction(IDB_STORE, 'readonly');
                const store = tx.objectStore(IDB_STORE);
                const req = store.get(IDB_KEY);
                req.onsuccess = () => resolve(req.result || null);
                req.onerror = () => resolve(null);
            });
        } catch (_) {
            return null;
        }
    }

    async function writeCache(record) {
        try {
            const db = await openCacheDb();
            await new Promise((resolve) => {
                const tx = db.transaction(IDB_STORE, 'readwrite');
                const store = tx.objectStore(IDB_STORE);
                store.put(record, IDB_KEY);
                tx.oncomplete = () => resolve();
                tx.onerror = () => resolve();
            });
        } catch (_) {
            // 缓存写入失败绝不阻断运行
        }
    }

    // 解析 GitHub 最新 commit SHA（4s 超时）
    async function resolveLatestSha() {
        try {
            const apiUrl = `https://api.github.com/repos/${REPO}/commits/${BRANCH}?t=${Date.now()}`;
            const raw = await fetchTextWithTimeout(apiUrl, 4000);
            const data = JSON.parse(raw);
            if (data && typeof data.sha === 'string' && /^[0-9a-f]{7,40}$/i.test(data.sha)) {
                return data.sha;
            }
        } catch (_) { /* fallback */ }
        return null;
    }

    function silentPurgeJsDelivr(filePath) {
        const fetchFn = (host.fetch || fetch).bind(host);
        try {
            fetchFn(`https://purge.jsdelivr.net/gh/${REPO}@${BRANCH}/${filePath}`, { mode: 'no-cors' }).catch(() => {});
        } catch (_) { /* ignore */ }
    }

    // 标准防旧缓存多节点拉取策略
    async function fetchRepoFile(filePath, sha) {
        if (sha) {
            const urls = [
                ...JSDELIVR_HOSTS.map((h) => `${h}/gh/${REPO}@${sha}/${filePath}`),
                `https://raw.githubusercontent.com/${REPO}/${sha}/${filePath}`,
            ];
            return firstFulfilled(urls.map((u) => fetchTextWithTimeout(u, 7000)));
        }

        // 未拿到 SHA 时：先短超时直连 raw，避免 jsDelivr@main 旧缓存赢过竞速
        const rawUrl = `https://raw.githubusercontent.com/${REPO}/${BRANCH}/${filePath}?t=${Date.now()}`;
        try {
            return await fetchTextWithTimeout(rawUrl, 5000);
        } catch (_) {
            // raw 不可达时静默 purge 并并发竞速 4 个 jsDelivr 镜像
            silentPurgeJsDelivr(filePath);
            const fallbackUrls = JSDELIVR_HOSTS.map((h) => `${h}/gh/${REPO}@${BRANCH}/${filePath}`);
            return firstFulfilled(fallbackUrls.map((u) => fetchTextWithTimeout(u, 7000)));
        }
    }

    function validateBundleCode(code) {
        if (typeof code !== 'string' || code.length < 500) return false;
        if (!code.includes("SCRIPT_ID = 'st-status-monitor'")) return false;
        if (!code.includes('BUILD_HASH')) return false;
        if (!code.trim().endsWith('})();')) return false;
        return true;
    }

    function runBundle(code) {
        const runner = new Function(code);
        runner();
    }

    async function fetchRemoteVersion(sha) {
        const text = await fetchRepoFile(VERSION_PATH, sha);
        const data = JSON.parse(text);
        if (!data || typeof data.buildHash !== 'string') {
            throw new Error('Invalid version.json');
        }
        return data;
    }

    async function downloadAndApply({ wasOpen, activeTab, prevHash, sha } = {}) {
        if (reloadInFlight) return false;
        reloadInFlight = true;
        try {
            const targetSha = sha || await resolveLatestSha();
            const [verInfo, code] = await Promise.all([
                fetchRemoteVersion(targetSha).catch(() => null),
                fetchRepoFile(BUNDLE_PATH, targetSha),
            ]);

            if (!validateBundleCode(code)) {
                throw new Error('远端脚本校验失败（内容不完整）');
            }

            const newHash = (verInfo && verInfo.buildHash) || targetSha || '';
            const newVersion = (verInfo && verInfo.version) || '';

            if (wasOpen !== undefined || prevHash) {
                host[RELOAD_STATE_KEY] = {
                    wasOpen: Boolean(wasOpen),
                    activeTab: activeTab || 'ls',
                    prevHash: prevHash || '',
                };
            }

            // 先执行再异步写缓存，缓存失败绝不阻断运行
            if (typeof host[RUNTIME_KEY] === 'function') {
                try { host[RUNTIME_KEY](); } catch (_) { /* ignore */ }
            }
            runBundle(code);

            writeCache({
                code,
                buildHash: newHash,
                version: newVersion,
                updatedAt: Date.now(),
            });
            return true;
        } finally {
            reloadInFlight = false;
        }
    }

    async function checkAndReload({ currentHash, wasOpen, activeTab } = {}) {
        if (reloadInFlight) return false;
        const sha = await resolveLatestSha();
        const remoteVer = await fetchRemoteVersion(sha);
        if (remoteVer && remoteVer.buildHash && remoteVer.buildHash !== currentHash) {
            return downloadAndApply({
                wasOpen,
                activeTab,
                prevHash: currentHash,
                sha,
            });
        }
        return false;
    }

    // 暴露给主脚本用于一键刷新热更新
    host[LOADER_KEY] = {
        checkAndReload,
        reloadNow: (opts) => downloadAndApply(opts || {}),
    };

    // 启动流程：优先秒开 IndexedDB 本地缓存，再静默检查远端更新；无缓存则冷启动拉取
    async function bootstrap() {
        const cached = await readCache();
        if (cached && validateBundleCode(cached.code)) {
            try {
                runBundle(cached.code);
            } catch (err) {
                console.warn('[ST-Monitor-Loader] cached bundle run error, redownloading:', err);
                await downloadAndApply({}).catch((e) => {
                    notify('error', `酒馆状态监测加载失败：${e && e.message ? e.message : e}`);
                });
                return;
            }

            // 后台静默检查远端是否有新版（有则原地无感热更新）
            checkAndReload({
                currentHash: cached.buildHash || '',
                wasOpen: false,
                activeTab: 'ls',
            }).catch(() => { /* 离线或网络波动时静默保持缓存版本 */ });
            return;
        }

        // 首次冷启动（无本地缓存）
        try {
            await downloadAndApply({});
        } catch (err) {
            notify('error', `酒馆状态监测首次加载失败（请检查网络）：${err && err.message ? err.message : err}`);
        }
    }

    bootstrap();
})();
