// ==SillyTavern Helper Script==
// 名称：酒馆状态监测（Storage & 运行状态监控）
// 用途：按需监测 localStorage 占用与明细、Storage 配额、IndexedDB、聊天/DOM/内存状态，爆满时及时提醒清理
// 仓库：https://github.com/cone97218-alt/st-status-monitor

(function () {
    'use strict';

    const host = (window.parent && window.parent !== window) ? window.parent : window;
    const doc = host.document;

    const SCRIPT_ID = 'st-status-monitor';
    const RUNTIME_KEY = Symbol.for(`${SCRIPT_ID}-runtime`);
    const LOADER_KEY = Symbol.for(`${SCRIPT_ID}-loader`);
    const RELOAD_STATE_KEY = Symbol.for(`${SCRIPT_ID}-reload-state`);
    const STYLE_ID = `${SCRIPT_ID}-style`;
    const MENU_ITEM_ID = `${SCRIPT_ID}-menu-item`;
    const MODAL_ID = `${SCRIPT_ID}-modal`;

    const BUILD_VERSION = '__BUILD_VERSION__';
    const BUILD_HASH = '__BUILD_HASH__';
    const BUILD_TIME = '__BUILD_TIME__';

    // 清理旧实例（热重载 / 重复执行幂等）
    if (typeof host[RUNTIME_KEY] === 'function') {
        try { host[RUNTIME_KEY](); } catch (err) { console.warn('[ST-Monitor] cleanup error:', err); }
    }

    const HostAbortController = host.AbortController || AbortController;
    const ac = new HostAbortController();
    const signal = ac.signal;

    // 监测配置（按需检测：进入时检测一次 + 打开面板/手动刷新时检测一次，零后台定时器）
    const CONFIG = {
        // 大多数浏览器 localStorage 实际配额为 5MB（按 UTF-16 每字符 2 字节计算约 5 * 1024 * 1024 bytes）
        lsQuotaBytes: 5 * 1024 * 1024,
        warnRatio: 0.75,      // 75% 黄色警告
        dangerRatio: 0.90,    // 90% 红色危险提醒
        domWarnCount: 15000,  // DOM 节点过多提醒阈值
    };

    const state = {
        isOpen: false,
        activeTab: 'ls', // 'ls' | 'overview'
        searchQuery: '',
        sortBy: 'size',  // 'size' | 'name'
        expandedKey: null,
        menuObserver: null,
        snapshot: null,
        updateChecking: false,
    };

    // 常见核心/敏感 Key 关键词（仅用于给用户打标提示，防止误删）
    const CORE_KEY_PATTERNS = [
        /^settings$/i,
        /^themes?$/i,
        /^presets?$/i,
        /^sillytavern/i,
        /^st_/i,
        /^power_user/i,
        /^oai_/i,
        /^nai_/i,
        /^kobold/i,
        /^textgen/i,
        /^extensions/i,
        /^tavern_helper/i,
    ];

    function isLikelyCoreKey(key) {
        return CORE_KEY_PATTERNS.some((re) => re.test(key));
    }

    function formatBytes(bytes) {
        if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
        if (bytes < 1024) return `${bytes} B`;
        if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
        return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
    }

    function escapeHtml(str) {
        return String(str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function notify(type, message, title) {
        try {
            if (host.toastr && typeof host.toastr[type] === 'function') {
                host.toastr[type](message, title || '酒馆状态监测', { timeOut: type === 'error' ? 8000 : 5000 });
                return;
            }
        } catch (_) { /* ignore */ }
        console.log(`[ST-Monitor][${type}] ${title || ''}: ${message}`);
    }

    // 估算 Storage（按浏览器 UTF-16 编码每字符 2 字节）
    function inspectWebStorage(storage) {
        const items = [];
        let totalBytes = 0;
        let error = null;

        try {
            const len = storage.length;
            for (let i = 0; i < len; i++) {
                const key = storage.key(i);
                if (key === null) continue;
                let value = '';
                try {
                    value = storage.getItem(key) || '';
                } catch (_) {
                    value = '';
                }
                const bytes = (key.length + value.length) * 2;
                totalBytes += bytes;
                items.push({
                    key,
                    bytes,
                    chars: value.length,
                    isCore: isLikelyCoreKey(key),
                });
            }
        } catch (err) {
            error = err && err.message ? err.message : String(err);
        }

        items.sort((a, b) => b.bytes - a.bytes);
        return {
            items,
            count: items.length,
            totalBytes,
            error,
        };
    }

    // 读取 SillyTavern 上下文与运行指标
    function inspectTavernRuntime() {
        let chatLength = null;
        let activeName = '未打开聊天';
        let charCount = null;
        let groupCount = null;

        try {
            if (host.SillyTavern && typeof host.SillyTavern.getContext === 'function') {
                const ctx = host.SillyTavern.getContext();
                if (ctx) {
                    if (Array.isArray(ctx.chat)) chatLength = ctx.chat.length;
                    if (Array.isArray(ctx.characters)) charCount = ctx.characters.length;
                    if (Array.isArray(ctx.groups)) groupCount = ctx.groups.length;
                    if (ctx.name2) activeName = String(ctx.name2);
                    else if (ctx.groupId && Array.isArray(ctx.groups)) {
                        const g = ctx.groups.find((x) => x && x.id === ctx.groupId);
                        if (g && g.name) activeName = `[群聊] ${g.name}`;
                    }
                }
            }
        } catch (_) { /* ignore */ }

        const domNodes = doc.getElementsByTagName('*').length;
        const chatEl = doc.getElementById('chat');
        const renderedMsgs = chatEl ? chatEl.querySelectorAll('.mes').length : 0;

        let memory = null;
        try {
            const perfMem = host.performance && host.performance.memory;
            if (perfMem && Number.isFinite(perfMem.usedJSHeapSize)) {
                memory = {
                    used: perfMem.usedJSHeapSize,
                    total: perfMem.totalJSHeapSize,
                    limit: perfMem.jsHeapSizeLimit,
                };
            }
        } catch (_) { /* ignore */ }

        return {
            activeName,
            chatLength,
            renderedMsgs,
            charCount,
            groupCount,
            domNodes,
            memory,
        };
    }

    // 异步读取 StorageManager 配额与 IndexedDB 列表
    async function inspectAsyncStorage() {
        let estimate = null;
        let idbList = null;

        try {
            if (host.navigator && host.navigator.storage && typeof host.navigator.storage.estimate === 'function') {
                const est = await host.navigator.storage.estimate();
                if (est) {
                    estimate = {
                        usage: Number(est.usage || 0),
                        quota: Number(est.quota || 0),
                    };
                }
            }
        } catch (_) { /* ignore */ }

        try {
            if (host.indexedDB && typeof host.indexedDB.databases === 'function') {
                const dbs = await host.indexedDB.databases();
                if (Array.isArray(dbs)) {
                    idbList = dbs
                        .filter((d) => d && d.name)
                        .map((d) => ({ name: d.name, version: d.version || 1 }))
                        .sort((a, b) => a.name.localeCompare(b.name));
                }
            }
        } catch (_) { /* ignore */ }

        return { estimate, idbList };
    }

    async function collectSnapshot() {
        const ls = inspectWebStorage(host.localStorage);
        const ss = inspectWebStorage(host.sessionStorage);
        const runtime = inspectTavernRuntime();
        const asyncInfo = await inspectAsyncStorage();

        const ratio = ls.totalBytes / CONFIG.lsQuotaBytes;
        let level = 'ok';
        if (ratio >= CONFIG.dangerRatio) level = 'danger';
        else if (ratio >= CONFIG.warnRatio) level = 'warn';

        state.snapshot = {
            timestamp: Date.now(),
            ls,
            ss,
            runtime,
            estimate: asyncInfo.estimate,
            idbList: asyncInfo.idbList,
            ratio,
            level,
        };

        updateMenuBadge();
        return state.snapshot;
    }

    function alertIfNeeded(snap) {
        if (!snap || snap.level === 'ok') return;
        const pct = Math.min(100, (snap.ratio * 100)).toFixed(1);
        const topItem = snap.ls.items[0];
        const topHint = topItem ? `（最大项：${topItem.key}，占 ${formatBytes(topItem.bytes)}）` : '';

        if (snap.level === 'danger') {
            notify(
                'error',
                `localStorage 已占用 ${formatBytes(snap.ls.totalBytes)}（约 ${pct}%），即将爆满可能导致设置丢失或脚本异常${topHint}。请在扩展菜单打开「酒馆状态监测」及时清理。`,
                '存储空间告急'
            );
        } else if (snap.level === 'warn') {
            notify(
                'warning',
                `localStorage 已占用 ${formatBytes(snap.ls.totalBytes)}（约 ${pct}%）${topHint}，建议抽空检查清理冗余缓存。`,
                '存储空间提醒'
            );
        }
    }

    // 注入样式（SmartTheme 自适应 + 手机端安全区 + 零重影底色）
    function injectStyles() {
        const old = doc.getElementById(STYLE_ID);
        if (old) old.remove();

        const style = doc.createElement('style');
        style.id = STYLE_ID;
        style.textContent = `
            #${MENU_ITEM_ID} {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 8px;
                cursor: pointer;
            }
            #${MENU_ITEM_ID} .stm-menu-left {
                display: flex;
                align-items: center;
                gap: 8px;
                min-width: 0;
            }
            #${MENU_ITEM_ID} .stm-menu-badge {
                font-size: 11px;
                line-height: 1;
                padding: 3px 6px;
                border-radius: 999px;
                font-weight: 600;
                background: rgba(128, 128, 128, 0.22);
                color: var(--SmartThemeBodyColor, #e2e8f0);
                white-space: nowrap;
            }
            #${MENU_ITEM_ID} .stm-menu-badge.is-warn {
                background: rgba(245, 158, 11, 0.22);
                color: #f59e0b;
            }
            #${MENU_ITEM_ID} .stm-menu-badge.is-danger {
                background: rgba(239, 68, 68, 0.24);
                color: #ef4444;
            }

            #${MODAL_ID} {
                position: fixed !important;
                inset: 0 !important;
                width: 100vw !important;
                height: 100dvh !important;
                z-index: 2147483000 !important;
                display: flex;
                align-items: center;
                justify-content: center;
                padding: max(12px, env(safe-area-inset-top)) 12px max(12px, env(safe-area-inset-bottom));
                box-sizing: border-box;
                background: rgba(0, 0, 0, 0.56);
                opacity: 0;
                pointer-events: none;
                transition: opacity 150ms ease;
                font-family: var(--mainFontFamily, system-ui, -apple-system, sans-serif);
                color: var(--SmartThemeBodyColor, #e5e7eb);
            }
            #${MODAL_ID}.is-open {
                opacity: 1;
                pointer-events: auto;
            }
            #${MODAL_ID} * {
                box-sizing: border-box;
            }
            #${MODAL_ID} i.fa-regular {
                font-family: "Font Awesome 6 Free" !important;
                font-weight: 400 !important;
            }

            #${MODAL_ID} .stm-panel {
                width: min(760px, 100%);
                max-height: 100%;
                display: flex;
                flex-direction: column;
                border-radius: 14px;
                border: 1px solid var(--SmartThemeBorderColor, rgba(255, 255, 255, 0.14));
                background: var(--SmartThemeBlurTintColor, #1e1f24);
                background: rgb(from var(--SmartThemeChatTintColor, #1e1f24) r g b / 0.97);
                box-shadow: 0 18px 48px rgba(0, 0, 0, 0.45);
                overflow: hidden;
                transform: translate3d(0, 8px, 0) scale(0.98);
                transition: transform 160ms ease;
            }
            #${MODAL_ID}.is-open .stm-panel {
                transform: translate3d(0, 0, 0) scale(1);
            }

            #${MODAL_ID} .stm-header {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 10px;
                padding: 14px 16px;
                border-bottom: 1px solid var(--SmartThemeBorderColor, rgba(255, 255, 255, 0.12));
                flex-shrink: 0;
            }
            #${MODAL_ID} .stm-title {
                display: flex;
                align-items: center;
                gap: 8px;
                font-size: 16px;
                font-weight: 700;
                margin: 0;
                min-width: 0;
            }
            #${MODAL_ID} .stm-ver-pill {
                font-size: 10px;
                font-weight: 600;
                padding: 2px 6px;
                border-radius: 999px;
                background: rgba(128, 128, 128, 0.2);
                opacity: 0.8;
                white-space: nowrap;
            }
            #${MODAL_ID} .stm-header-actions {
                display: flex;
                align-items: center;
                gap: 8px;
                flex-shrink: 0;
            }
            #${MODAL_ID} .stm-icon-btn {
                display: inline-flex;
                align-items: center;
                justify-content: center;
                gap: 5px;
                height: 32px;
                padding: 0 10px;
                border-radius: 8px;
                border: 1px solid var(--SmartThemeBorderColor, rgba(255, 255, 255, 0.16));
                background: rgba(128, 128, 128, 0.12);
                color: inherit;
                font-size: 12px;
                cursor: pointer;
            }
            #${MODAL_ID} .stm-icon-btn:hover {
                background: rgba(128, 128, 128, 0.24);
            }
            #${MODAL_ID} .stm-icon-btn.is-spinning i {
                animation: stm-spin 0.8s linear infinite;
            }
            @keyframes stm-spin {
                from { transform: rotate(0deg); }
                to { transform: rotate(360deg); }
            }

            #${MODAL_ID} .stm-summary {
                padding: 12px 16px;
                border-bottom: 1px solid var(--SmartThemeBorderColor, rgba(255, 255, 255, 0.1));
                display: flex;
                flex-direction: column;
                gap: 10px;
                flex-shrink: 0;
            }
            #${MODAL_ID} .stm-meter-row {
                display: flex;
                align-items: baseline;
                justify-content: space-between;
                gap: 8px;
                flex-wrap: wrap;
                font-size: 13px;
            }
            #${MODAL_ID} .stm-meter-track {
                width: 100%;
                height: 10px;
                border-radius: 999px;
                background: rgba(128, 128, 128, 0.22);
                overflow: hidden;
            }
            #${MODAL_ID} .stm-meter-fill {
                height: 100%;
                border-radius: 999px;
                background: #22c55e;
                transition: width 220ms ease, background-color 220ms ease;
            }
            #${MODAL_ID} .stm-meter-fill.is-warn { background: #f59e0b; }
            #${MODAL_ID} .stm-meter-fill.is-danger { background: #ef4444; }

            #${MODAL_ID} .stm-stats-grid {
                display: grid;
                grid-template-columns: repeat(4, minmax(0, 1fr));
                gap: 8px;
            }
            @media (max-width: 640px) {
                #${MODAL_ID} .stm-stats-grid {
                    grid-template-columns: repeat(2, minmax(0, 1fr));
                }
            }
            #${MODAL_ID} .stm-stat-card {
                padding: 8px 10px;
                border-radius: 8px;
                background: rgba(128, 128, 128, 0.1);
                border: 1px solid var(--SmartThemeBorderColor, rgba(255, 255, 255, 0.08));
                min-width: 0;
            }
            #${MODAL_ID} .stm-stat-label {
                font-size: 11px;
                opacity: 0.72;
                margin-bottom: 3px;
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
            }
            #${MODAL_ID} .stm-stat-val {
                font-size: 13px;
                font-weight: 700;
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
            }
            #${MODAL_ID} .stm-stat-val.is-warn { color: #f59e0b; }
            #${MODAL_ID} .stm-stat-val.is-danger { color: #ef4444; }

            #${MODAL_ID} .stm-tabs {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 8px;
                padding: 8px 16px;
                border-bottom: 1px solid var(--SmartThemeBorderColor, rgba(255, 255, 255, 0.1));
                flex-shrink: 0;
                flex-wrap: wrap;
            }
            #${MODAL_ID} .stm-tab-group {
                display: flex;
                gap: 6px;
            }
            #${MODAL_ID} .stm-tab-btn {
                padding: 6px 12px;
                border-radius: 8px;
                border: 1px solid transparent;
                background: transparent;
                color: inherit;
                opacity: 0.75;
                font-size: 13px;
                font-weight: 600;
                cursor: pointer;
            }
            #${MODAL_ID} .stm-tab-btn.is-active {
                opacity: 1;
                background: rgba(128, 128, 128, 0.2);
                border-color: var(--SmartThemeBorderColor, rgba(255, 255, 255, 0.16));
            }

            #${MODAL_ID} .stm-toolbar {
                display: flex;
                align-items: center;
                gap: 8px;
                flex: 1;
                min-width: 200px;
                justify-content: flex-end;
            }
            #${MODAL_ID} .stm-search {
                flex: 1;
                max-width: 260px;
                height: 30px;
                padding: 0 10px;
                border-radius: 8px;
                border: 1px solid var(--SmartThemeBorderColor, rgba(255, 255, 255, 0.16));
                background: rgba(0, 0, 0, 0.18);
                color: inherit;
                font-size: 12px;
                outline: none;
            }

            #${MODAL_ID} .stm-body {
                flex: 1;
                min-height: 0;
                overflow-y: auto;
                padding: 10px 16px 16px;
            }
            #${MODAL_ID} .stm-list {
                display: flex;
                flex-direction: column;
                gap: 8px;
            }
            #${MODAL_ID} .stm-item {
                border-radius: 10px;
                border: 1px solid var(--SmartThemeBorderColor, rgba(255, 255, 255, 0.1));
                background: rgba(128, 128, 128, 0.08);
                overflow: hidden;
            }
            #${MODAL_ID} .stm-item-head {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 10px;
                padding: 10px 12px;
                cursor: pointer;
            }
            #${MODAL_ID} .stm-item-main {
                min-width: 0;
                flex: 1;
            }
            #${MODAL_ID} .stm-item-key {
                font-size: 13px;
                font-weight: 600;
                word-break: break-all;
                display: flex;
                align-items: center;
                gap: 6px;
                flex-wrap: wrap;
            }
            #${MODAL_ID} .stm-tag {
                font-size: 10px;
                padding: 2px 6px;
                border-radius: 999px;
                font-weight: 600;
                background: rgba(59, 130, 246, 0.2);
                color: #60a5fa;
            }
            #${MODAL_ID} .stm-tag.is-large {
                background: rgba(245, 158, 11, 0.22);
                color: #f59e0b;
            }
            #${MODAL_ID} .stm-item-meta {
                font-size: 11px;
                opacity: 0.72;
                margin-top: 3px;
            }
            #${MODAL_ID} .stm-item-actions {
                display: flex;
                align-items: center;
                gap: 6px;
                flex-shrink: 0;
            }
            #${MODAL_ID} .stm-btn-sm {
                height: 28px;
                padding: 0 8px;
                border-radius: 6px;
                border: 1px solid var(--SmartThemeBorderColor, rgba(255, 255, 255, 0.14));
                background: rgba(128, 128, 128, 0.14);
                color: inherit;
                font-size: 12px;
                cursor: pointer;
            }
            #${MODAL_ID} .stm-btn-sm:hover {
                background: rgba(128, 128, 128, 0.28);
            }
            #${MODAL_ID} .stm-btn-danger {
                border-color: rgba(239, 68, 68, 0.45);
                background: rgba(239, 68, 68, 0.16);
                color: #f87171;
            }
            #${MODAL_ID} .stm-btn-danger:hover {
                background: rgba(239, 68, 68, 0.28);
            }

            #${MODAL_ID} .stm-preview {
                border-top: 1px solid var(--SmartThemeBorderColor, rgba(255, 255, 255, 0.1));
                padding: 10px 12px;
                background: rgba(0, 0, 0, 0.22);
            }
            #${MODAL_ID} .stm-preview pre {
                margin: 0;
                max-height: 200px;
                overflow: auto;
                white-space: pre-wrap;
                word-break: break-all;
                font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
                font-size: 11px;
                line-height: 1.45;
                opacity: 0.9;
            }

            #${MODAL_ID} .stm-section {
                margin-bottom: 14px;
                padding: 12px;
                border-radius: 10px;
                border: 1px solid var(--SmartThemeBorderColor, rgba(255, 255, 255, 0.1));
                background: rgba(128, 128, 128, 0.08);
            }
            #${MODAL_ID} .stm-section h4 {
                margin: 0 0 8px;
                font-size: 13px;
                font-weight: 700;
            }
            #${MODAL_ID} .stm-kv-list {
                display: flex;
                flex-direction: column;
                gap: 6px;
                font-size: 12px;
            }
            #${MODAL_ID} .stm-kv-row {
                display: flex;
                justify-content: space-between;
                gap: 12px;
            }
            #${MODAL_ID} .stm-kv-row span:first-child {
                opacity: 0.75;
            }
            #${MODAL_ID} .stm-empty {
                text-align: center;
                padding: 28px 12px;
                opacity: 0.7;
                font-size: 13px;
            }

            /* 内置主题确认弹窗（替代原生 confirm） */
            #${MODAL_ID} .stm-confirm-mask {
                position: absolute;
                inset: 0;
                z-index: 10;
                background: rgba(0, 0, 0, 0.55);
                display: flex;
                align-items: center;
                justify-content: center;
                padding: 16px;
            }
            #${MODAL_ID} .stm-confirm-box {
                width: min(380px, 100%);
                border-radius: 12px;
                padding: 16px;
                border: 1px solid var(--SmartThemeBorderColor, rgba(255, 255, 255, 0.16));
                background: var(--SmartThemeBlurTintColor, #1e1f24);
                background: rgb(from var(--SmartThemeChatTintColor, #1e1f24) r g b / 0.99);
                box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
            }
            #${MODAL_ID} .stm-confirm-title {
                font-size: 15px;
                font-weight: 700;
                margin: 0 0 8px;
            }
            #${MODAL_ID} .stm-confirm-msg {
                font-size: 13px;
                line-height: 1.5;
                opacity: 0.88;
                margin: 0 0 14px;
                word-break: break-word;
            }
            #${MODAL_ID} .stm-confirm-actions {
                display: flex;
                justify-content: flex-end;
                gap: 8px;
            }
        `;
        doc.head.appendChild(style);
    }

    // 挂载扩展菜单入口
    function ensureMenuEntry() {
        const menu = doc.getElementById('extensionsMenu');
        if (!menu) return false;
        if (doc.getElementById(MENU_ITEM_ID)) return true;

        const item = doc.createElement('div');
        item.id = MENU_ITEM_ID;
        item.className = 'list-group-item flex-container flexGap5 interactable';
        item.setAttribute('tabindex', '0');
        item.innerHTML = `
            <div class="stm-menu-left">
                <i class="fa-solid fa-gauge-high fa-fw"></i>
                <span>酒馆状态监测</span>
            </div>
            <span class="stm-menu-badge" data-role="badge">--</span>
        `;

        item.addEventListener('click', (e) => {
            e.stopPropagation();
            openModal().catch((err) => {
                notify('error', `打开状态监测面板失败：${err && err.message ? err.message : err}`);
            });
        }, { signal });

        menu.appendChild(item);
        updateMenuBadge();
        return true;
    }

    function updateMenuBadge() {
        const item = doc.getElementById(MENU_ITEM_ID);
        if (!item || !state.snapshot) return;
        const badge = item.querySelector('[data-role="badge"]');
        if (!badge) return;
        const pct = Math.min(100, state.snapshot.ratio * 100).toFixed(0);
        badge.textContent = `LS ${pct}%`;
        badge.classList.remove('is-warn', 'is-danger');
        if (state.snapshot.level === 'warn') badge.classList.add('is-warn');
        else if (state.snapshot.level === 'danger') badge.classList.add('is-danger');
    }

    // 创建主弹窗骨架（只挂载一次，内部按需局部更新）
    function ensureModal() {
        let overlay = doc.getElementById(MODAL_ID);
        if (overlay) return overlay;

        const verTag = BUILD_HASH && !BUILD_HASH.startsWith('__')
            ? `v${BUILD_VERSION} · ${BUILD_HASH.slice(0, 7)}`
            : 'local';

        overlay = doc.createElement('div');
        overlay.id = MODAL_ID;
        overlay.innerHTML = `
            <div class="stm-panel" role="dialog" aria-modal="true" aria-label="酒馆状态监测">
                <div class="stm-header">
                    <h3 class="stm-title">
                        <i class="fa-solid fa-gauge-high"></i>
                        <span>酒馆状态监测</span>
                        <span class="stm-ver-pill" title="构建时间：${escapeHtml(BUILD_TIME)}">${escapeHtml(verTag)}</span>
                    </h3>
                    <div class="stm-header-actions">
                        <button type="button" class="stm-icon-btn" data-action="export" title="导出 localStorage JSON 备份">
                            <i class="fa-solid fa-download"></i><span>备份</span>
                        </button>
                        <button type="button" class="stm-icon-btn" data-action="refresh" title="刷新状态并静默检查更新">
                            <i class="fa-solid fa-rotate-right"></i><span>刷新</span>
                        </button>
                        <button type="button" class="stm-icon-btn" data-action="close" title="关闭">
                            <i class="fa-solid fa-xmark"></i>
                        </button>
                    </div>
                </div>
                <div class="stm-summary" data-role="summary"></div>
                <div class="stm-tabs">
                    <div class="stm-tab-group">
                        <button type="button" class="stm-tab-btn is-active" data-tab="ls">localStorage 明细</button>
                        <button type="button" class="stm-tab-btn" data-tab="overview">运行与配额详情</button>
                    </div>
                    <div class="stm-toolbar" data-role="ls-toolbar">
                        <input type="search" class="stm-search" data-role="search" placeholder="搜索 Key 名称..." />
                        <button type="button" class="stm-icon-btn" data-action="toggle-sort" title="切换排序方式">
                            <i class="fa-solid fa-arrow-down-wide-short"></i><span data-role="sort-label">按大小</span>
                        </button>
                    </div>
                </div>
                <div class="stm-body" data-role="body"></div>
            </div>
        `;

        // 阻止事件冒泡，避免点击弹窗时把 ST 扩展抽屉一起关掉
        ['pointerdown', 'mousedown', 'touchstart', 'click'].forEach((evtName) => {
            overlay.addEventListener(evtName, (e) => {
                e.stopPropagation();
            }, { signal });
        });

        // 点击遮罩关闭
        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) closeModal();
        }, { signal });

        // 面板内交互事件委托
        overlay.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-action], [data-tab], [data-toggle-key]');
            if (!btn) return;

            const action = btn.getAttribute('data-action');
            if (action === 'close') {
                closeModal();
                return;
            }
            if (action === 'refresh') {
                handleManualRefresh(btn);
                return;
            }
            if (action === 'export') {
                exportLocalStorage();
                return;
            }
            if (action === 'toggle-sort') {
                state.sortBy = state.sortBy === 'size' ? 'name' : 'size';
                const label = overlay.querySelector('[data-role="sort-label"]');
                if (label) label.textContent = state.sortBy === 'size' ? '按大小' : '按名称';
                renderBody();
                return;
            }
            if (action === 'copy-val') {
                const key = btn.getAttribute('data-key');
                try {
                    const val = host.localStorage.getItem(key) || '';
                    copyToClipboard(val, `已复制「${key}」的内容`);
                } catch (err) {
                    notify('error', `读取失败：${err.message}`);
                }
                return;
            }
            if (action === 'delete-key') {
                const key = btn.getAttribute('data-key');
                const isCore = btn.getAttribute('data-core') === '1';
                const bytes = Number(btn.getAttribute('data-bytes') || 0);
                promptDeleteKey(key, bytes, isCore);
                return;
            }

            const tab = btn.getAttribute('data-tab');
            if (tab && (tab === 'ls' || tab === 'overview')) {
                state.activeTab = tab;
                overlay.querySelectorAll('.stm-tab-btn').forEach((el) => {
                    el.classList.toggle('is-active', el.getAttribute('data-tab') === tab);
                });
                const toolbar = overlay.querySelector('[data-role="ls-toolbar"]');
                if (toolbar) toolbar.style.display = tab === 'ls' ? 'flex' : 'none';
                renderBody();
                return;
            }

            const toggleKey = btn.getAttribute('data-toggle-key');
            if (toggleKey !== null) {
                state.expandedKey = state.expandedKey === toggleKey ? null : toggleKey;
                renderBody();
            }
        }, { signal });

        const searchInput = overlay.querySelector('[data-role="search"]');
        if (searchInput) {
            searchInput.addEventListener('input', (e) => {
                state.searchQuery = (e.target.value || '').trim().toLowerCase();
                renderBody();
            }, { signal });
        }

        doc.body.appendChild(overlay);
        return overlay;
    }

    // 手动刷新：同步刷新业务数据 + 并行静默检查远端 version.json（发现新版自动原地热更新）
    async function handleManualRefresh(btn) {
        if (btn) btn.classList.add('is-spinning');
        try {
            const snap = await refreshModal(false);
            notify('info', `已刷新：localStorage 占用 ${formatBytes(snap.ls.totalBytes)}（${(snap.ratio * 100).toFixed(1)}%）`);

            // 并行静默检查热更新（手机端无 Shift 键陷阱，普通点击即检查）
            const loaderApi = host[LOADER_KEY];
            if (loaderApi && typeof loaderApi.checkAndReload === 'function' && !state.updateChecking) {
                state.updateChecking = true;
                loaderApi.checkAndReload({
                    currentHash: BUILD_HASH,
                    wasOpen: state.isOpen,
                    activeTab: state.activeTab,
                }).catch((err) => {
                    console.warn('[ST-Monitor] silent update check failed:', err);
                }).finally(() => {
                    state.updateChecking = false;
                });
            }
        } catch (err) {
            notify('error', `刷新失败：${err && err.message ? err.message : err}`);
        } finally {
            if (btn) btn.classList.remove('is-spinning');
        }
    }

    function openConfirmDialog({ title, message, confirmText, danger }) {
        return new Promise((resolve) => {
            const overlay = ensureModal();
            const panel = overlay.querySelector('.stm-panel');
            if (!panel) { resolve(false); return; }

            const mask = doc.createElement('div');
            mask.className = 'stm-confirm-mask';
            mask.innerHTML = `
                <div class="stm-confirm-box" role="alertdialog" aria-modal="true">
                    <h4 class="stm-confirm-title">${escapeHtml(title)}</h4>
                    <p class="stm-confirm-msg">${escapeHtml(message)}</p>
                    <div class="stm-confirm-actions">
                        <button type="button" class="stm-btn-sm" data-confirm="cancel">取消</button>
                        <button type="button" class="stm-btn-sm ${danger ? 'stm-btn-danger' : ''}" data-confirm="ok">${escapeHtml(confirmText || '确认')}</button>
                    </div>
                </div>
            `;

            const cleanupConfirm = (result) => {
                doc.removeEventListener('keydown', onKeyDown, true);
                mask.remove();
                resolve(result);
            };

            const onKeyDown = (e) => {
                if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    cleanupConfirm(false);
                }
            };

            mask.addEventListener('click', (e) => {
                e.stopPropagation();
                if (e.target === mask) {
                    cleanupConfirm(false);
                    return;
                }
                const btn = e.target.closest('[data-confirm]');
                if (!btn) return;
                cleanupConfirm(btn.getAttribute('data-confirm') === 'ok');
            });

            doc.addEventListener('keydown', onKeyDown, true);
            panel.style.position = 'relative';
            panel.appendChild(mask);
        });
    }

    async function promptDeleteKey(key, bytes, isCore) {
        const extraWarn = isCore
            ? '注意：该项看起来属于酒馆或扩展核心配置，删除后可能导致部分设置恢复默认！建议先点击右上角「备份」。'
            : '删除后无法撤销，建议确认该项为冗余缓存或不再需要的脚本数据。';
        const confirmed = await openConfirmDialog({
            title: '确认删除该 localStorage 项？',
            message: `键名：${key}（${formatBytes(bytes)}）。${extraWarn}`,
            confirmText: '确认删除',
            danger: true,
        });
        if (!confirmed) return;

        try {
            host.localStorage.removeItem(key);
            if (state.expandedKey === key) state.expandedKey = null;
            notify('success', `已删除「${key}」，释放 ${formatBytes(bytes)}`);
            await refreshModal(false);
        } catch (err) {
            notify('error', `删除失败：${err && err.message ? err.message : err}`);
        }
    }

    function exportLocalStorage() {
        try {
            const dump = {};
            for (let i = 0; i < host.localStorage.length; i++) {
                const k = host.localStorage.key(i);
                if (k !== null) dump[k] = host.localStorage.getItem(k);
            }
            const blob = new Blob([JSON.stringify(dump, null, 2)], { type: 'application/json;charset=utf-8' });
            const url = host.URL.createObjectURL(blob);
            const a = doc.createElement('a');
            const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
            a.href = url;
            a.download = `st-localStorage-backup-${stamp}.json`;
            doc.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => host.URL.revokeObjectURL(url), 3000);
            notify('success', '已导出 localStorage 备份文件');
        } catch (err) {
            notify('error', `导出失败：${err && err.message ? err.message : err}`);
        }
    }

    function copyToClipboard(text, successMsg) {
        try {
            if (host.navigator && host.navigator.clipboard && typeof host.navigator.clipboard.writeText === 'function') {
                host.navigator.clipboard.writeText(String(text))
                    .then(() => notify('success', successMsg))
                    .catch(() => fallbackCopy(text, successMsg));
                return;
            }
        } catch (_) { /* fallback */ }
        fallbackCopy(text, successMsg);
    }

    function fallbackCopy(text, successMsg) {
        try {
            const ta = doc.createElement('textarea');
            ta.value = String(text);
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            doc.body.appendChild(ta);
            ta.select();
            doc.execCommand('copy');
            ta.remove();
            notify('success', successMsg);
        } catch (err) {
            notify('error', `复制失败：${err && err.message ? err.message : err}`);
        }
    }

    function renderSummary() {
        const overlay = doc.getElementById(MODAL_ID);
        if (!overlay || !state.snapshot) return;
        const summary = overlay.querySelector('[data-role="summary"]');
        if (!summary) return;

        const snap = state.snapshot;
        const pct = Math.min(100, snap.ratio * 100);
        const pctText = pct.toFixed(1);
        const levelClass = snap.level === 'danger' ? 'is-danger' : (snap.level === 'warn' ? 'is-warn' : '');
        const statusText = snap.level === 'danger' ? '即将爆满，请尽快清理' : (snap.level === 'warn' ? '空间偏高，建议清理' : '状态健康');

        const quotaText = snap.estimate
            ? `${formatBytes(snap.estimate.usage)} / ${formatBytes(snap.estimate.quota)}`
            : '浏览器未提供';

        const domWarn = snap.runtime.domNodes >= CONFIG.domWarnCount;
        const memText = snap.runtime.memory
            ? `${formatBytes(snap.runtime.memory.used)} / ${formatBytes(snap.runtime.memory.limit)}`
            : '不支持读取';

        summary.innerHTML = `
            <div class="stm-meter-row">
                <span><strong>localStorage 占用：</strong>${formatBytes(snap.ls.totalBytes)} / ${formatBytes(CONFIG.lsQuotaBytes)}（${pctText}% · ${snap.ls.count} 项）</span>
                <span class="${levelClass}" style="font-weight:600;">${statusText}</span>
            </div>
            <div class="stm-meter-track">
                <div class="stm-meter-fill ${levelClass}" style="width: ${pct}%;"></div>
            </div>
            <div class="stm-stats-grid">
                <div class="stm-stat-card">
                    <div class="stm-stat-label">站点总存储（含 IDB）</div>
                    <div class="stm-stat-val" title="${escapeHtml(quotaText)}">${escapeHtml(quotaText)}</div>
                </div>
                <div class="stm-stat-card">
                    <div class="stm-stat-label">当前聊天 / 已渲染</div>
                    <div class="stm-stat-val">${snap.runtime.chatLength !== null ? `${snap.runtime.chatLength} 条` : '--'} / ${snap.runtime.renderedMsgs}</div>
                </div>
                <div class="stm-stat-card">
                    <div class="stm-stat-label">页面 DOM 节点数</div>
                    <div class="stm-stat-val ${domWarn ? 'is-warn' : ''}">${snap.runtime.domNodes.toLocaleString()}</div>
                </div>
                <div class="stm-stat-card">
                    <div class="stm-stat-label">JS 堆内存</div>
                    <div class="stm-stat-val">${escapeHtml(memText)}</div>
                </div>
            </div>
        `;
    }

    function renderBody() {
        const overlay = doc.getElementById(MODAL_ID);
        if (!overlay || !state.snapshot) return;
        const body = overlay.querySelector('[data-role="body"]');
        if (!body) return;

        const snap = state.snapshot;

        if (state.activeTab === 'ls') {
            let list = snap.ls.items.slice();
            if (state.searchQuery) {
                list = list.filter((it) => it.key.toLowerCase().includes(state.searchQuery));
            }
            if (state.sortBy === 'name') {
                list.sort((a, b) => a.key.localeCompare(b.key));
            } else {
                list.sort((a, b) => b.bytes - a.bytes);
            }

            if (list.length === 0) {
                body.innerHTML = `<div class="stm-empty">${state.searchQuery ? '没有匹配的 localStorage 项' : 'localStorage 当前为空'}</div>`;
                return;
            }

            const html = list.map((it) => {
                const share = snap.ls.totalBytes > 0 ? ((it.bytes / snap.ls.totalBytes) * 100).toFixed(1) : '0.0';
                const isLarge = it.bytes >= 200 * 1024; // >= 200KB 标记大体积
                const isExpanded = state.expandedKey === it.key;
                let previewHtml = '';

                if (isExpanded) {
                    let raw = '';
                    try { raw = host.localStorage.getItem(it.key) || ''; } catch (_) { raw = '[读取失败]'; }
                    const truncated = raw.length > 3000 ? `${raw.slice(0, 3000)}\n\n...（共 ${raw.length} 字符，已截断预览）` : raw;
                    previewHtml = `
                        <div class="stm-preview">
                            <pre>${escapeHtml(truncated)}</pre>
                        </div>
                    `;
                }

                return `
                    <div class="stm-item">
                        <div class="stm-item-head" data-toggle-key="${escapeHtml(it.key)}">
                            <div class="stm-item-main">
                                <div class="stm-item-key">
                                    <span>${escapeHtml(it.key)}</span>
                                    ${it.isCore ? '<span class="stm-tag">核心配置</span>' : ''}
                                    ${isLarge ? '<span class="stm-tag is-large">大体积</span>' : ''}
                                </div>
                                <div class="stm-item-meta">${formatBytes(it.bytes)}（占已用 ${share}% · ${it.chars.toLocaleString()} 字符）· 点击${isExpanded ? '收起' : '预览'}</div>
                            </div>
                            <div class="stm-item-actions">
                                <button type="button" class="stm-btn-sm" data-action="copy-val" data-key="${escapeHtml(it.key)}" title="复制内容">
                                    <i class="fa-regular fa-copy"></i>
                                </button>
                                <button type="button" class="stm-btn-sm stm-btn-danger" data-action="delete-key" data-key="${escapeHtml(it.key)}" data-bytes="${it.bytes}" data-core="${it.isCore ? '1' : '0'}" title="删除该项">
                                    <i class="fa-solid fa-trash-can"></i>
                                </button>
                            </div>
                        </div>
                        ${previewHtml}
                    </div>
                `;
            }).join('');

            body.innerHTML = `<div class="stm-list">${html}</div>`;
            return;
        }

        // 运行与配额详情页
        const idbRows = snap.idbList
            ? (snap.idbList.length
                ? snap.idbList.map((d) => `<div class="stm-kv-row"><span>${escapeHtml(d.name)}</span><span>v${d.version}</span></div>`).join('')
                : '<div class="stm-kv-row"><span>无 IndexedDB 数据库</span><span>--</span></div>')
            : '<div class="stm-kv-row"><span>当前浏览器不支持列出 IndexedDB 列表</span><span>--</span></div>';

        const ssRows = snap.ss.items.slice(0, 8).map((it) =>
            `<div class="stm-kv-row"><span>${escapeHtml(it.key)}</span><span>${formatBytes(it.bytes)}</span></div>`
        ).join('') || '<div class="stm-kv-row"><span>当前为空</span><span>0 B</span></div>';

        const versionLabel = BUILD_HASH && !BUILD_HASH.startsWith('__')
            ? `v${BUILD_VERSION} (${BUILD_HASH.slice(0, 7)})`
            : '本地版本';

        body.innerHTML = `
            <div class="stm-section">
                <h4><i class="fa-solid fa-comments"></i> 酒馆上下文状态</h4>
                <div class="stm-kv-list">
                    <div class="stm-kv-row"><span>当前角色 / 群聊</span><span>${escapeHtml(snap.runtime.activeName)}</span></div>
                    <div class="stm-kv-row"><span>聊天记录总数 / 当前渲染楼层</span><span>${snap.runtime.chatLength !== null ? snap.runtime.chatLength : '--'} / ${snap.runtime.renderedMsgs}</span></div>
                    <div class="stm-kv-row"><span>角色卡数 / 群聊数</span><span>${snap.runtime.charCount !== null ? snap.runtime.charCount : '--'} / ${snap.runtime.groupCount !== null ? snap.runtime.groupCount : '--'}</span></div>
                    <div class="stm-kv-row"><span>页面 DOM 节点数</span><span>${snap.runtime.domNodes.toLocaleString()}${snap.runtime.domNodes >= CONFIG.domWarnCount ? '（偏高，建议调小渲染楼层数）' : ''}</span></div>
                </div>
            </div>
            <div class="stm-section">
                <h4><i class="fa-solid fa-database"></i> IndexedDB 数据库</h4>
                <div class="stm-kv-list">${idbRows}</div>
            </div>
            <div class="stm-section">
                <h4><i class="fa-solid fa-clock-rotate-left"></i> sessionStorage（共 ${snap.ss.count} 项 · ${formatBytes(snap.ss.totalBytes)}）</h4>
                <div class="stm-kv-list">${ssRows}</div>
            </div>
            <div class="stm-section">
                <h4><i class="fa-solid fa-code-branch"></i> 脚本信息</h4>
                <div class="stm-kv-list">
                    <div class="stm-kv-row"><span>当前版本</span><span>${escapeHtml(versionLabel)}</span></div>
                    <div class="stm-kv-row"><span>检测模式</span><span>按需检测（启动 / 打开面板 / 手动刷新）</span></div>
                </div>
            </div>
        `;
    }

    async function refreshModal(showToast) {
        const snap = await collectSnapshot();
        renderSummary();
        renderBody();
        if (showToast) {
            notify('info', `已刷新：localStorage 占用 ${formatBytes(snap.ls.totalBytes)}（${(snap.ratio * 100).toFixed(1)}%）`);
        }
        return snap;
    }

    async function openModal() {
        const overlay = ensureModal();
        await refreshModal(false);
        state.isOpen = true;
        // 同步强制回流，避免跨 iframe requestAnimationFrame 节流卡死
        void overlay.offsetWidth;
        overlay.classList.add('is-open');
    }

    function closeModal() {
        const overlay = doc.getElementById(MODAL_ID);
        state.isOpen = false;
        if (overlay) overlay.classList.remove('is-open');
    }

    // 监听 Esc 关闭弹窗
    doc.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && state.isOpen) {
            const overlay = doc.getElementById(MODAL_ID);
            if (overlay && overlay.querySelector('.stm-confirm-mask')) return;
            closeModal();
        }
    }, { signal });

    // 初始化：注入样式、挂载扩展菜单入口
    injectStyles();
    if (!ensureMenuEntry()) {
        const observer = new (host.MutationObserver || MutationObserver)(() => {
            if (ensureMenuEntry()) {
                observer.disconnect();
                state.menuObserver = null;
            }
        });
        observer.observe(doc.body, { childList: true, subtree: true });
        state.menuObserver = observer;
    }

    // 检查是否来自热重载恢复，恢复打开状态并给出真实升版提示
    const reloadState = host[RELOAD_STATE_KEY];
    if (reloadState) {
        delete host[RELOAD_STATE_KEY];
        if (reloadState.activeTab === 'overview' || reloadState.activeTab === 'ls') {
            state.activeTab = reloadState.activeTab;
        }
        if (reloadState.wasOpen) {
            openModal().then(() => {
                const overlay = doc.getElementById(MODAL_ID);
                if (overlay && state.activeTab === 'overview') {
                    overlay.querySelectorAll('.stm-tab-btn').forEach((el) => {
                        el.classList.toggle('is-active', el.getAttribute('data-tab') === 'overview');
                    });
                    const toolbar = overlay.querySelector('[data-role="ls-toolbar"]');
                    if (toolbar) toolbar.style.display = 'none';
                    renderBody();
                }
            }).catch(() => { /* ignore */ });
        } else {
            collectSnapshot().catch(() => { /* ignore */ });
        }
        if (reloadState.prevHash && BUILD_HASH && reloadState.prevHash !== BUILD_HASH) {
            notify('success', `已热更新至 v${BUILD_VERSION}（${BUILD_HASH.slice(0, 7)}）`);
        }
    } else {
        // 首次进入时检测一次，仅在偏高/爆满时提醒
        collectSnapshot()
            .then((snap) => alertIfNeeded(snap))
            .catch(() => { /* ignore */ });
    }

    // 注册幂等清理钩子
    function cleanup() {
        ac.abort();
        if (state.menuObserver) {
            state.menuObserver.disconnect();
            state.menuObserver = null;
        }
        const styleEl = doc.getElementById(STYLE_ID);
        if (styleEl) styleEl.remove();
        const menuEl = doc.getElementById(MENU_ITEM_ID);
        if (menuEl) menuEl.remove();
        const modalEl = doc.getElementById(MODAL_ID);
        if (modalEl) modalEl.remove();
    }

    host[RUNTIME_KEY] = cleanup;
    window.addEventListener('unload', cleanup);
})();
