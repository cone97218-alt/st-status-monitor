// ==SillyTavern Helper Script==
// 名称：状态监测（Storage & 运行状态监控）
// 用途：按需监测本地存储占用与明细、自动中文解读键名用途、爆满及时提醒清理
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
        lsQuotaBytes: 5 * 1024 * 1024, // 5MB 配额估算（UTF-16 每字符 2 字节）
        warnRatio: 0.75,               // 75% 黄色警告
        dangerRatio: 0.90,             // 90% 红色危险提醒
        domWarnCount: 15000,           // 页面元素过多提醒阈值
    };

    const state = {
        isOpen: false,
        activeTab: 'ls', // 'ls' | 'overview'
        searchQuery: '',
        sortBy: 'size',  // 'size' | 'name'
        expandedKey: null,
        selectMode: false,
        selectedKeys: new Set(),
        menuObserver: null,
        snapshot: null,
        updateChecking: false,
    };

    // 常见 localStorage 键名中文词典与清理建议
    // advice: 'core'(核心勿删) | 'safe'(通常可清理) | 'ext'(扩展/偏好数据)
    const KEY_RULES = [
        { re: /^settings$/i, title: '酒馆全局设置', desc: '核心界面与功能开关配置，删除会恢复默认设置', advice: 'core' },
        { re: /^power_user/i, title: '酒馆高级用户设置', desc: '排版、主题、上下文等高级配置，建议保留', advice: 'core' },
        { re: /^themes?$/i, title: '界面主题配置', desc: '自定义配色与主题设置，删除会恢复默认主题', advice: 'core' },
        { re: /^presets?$/i, title: '模型参数预设', desc: 'AI 回复参数与提示词预设，重要数据请保留', advice: 'core' },
        { re: /^(oai|openai|claude|makersuite|google|deepseek|openrouter|mistral|cohere|groq|perplexity|vertex)/i, title: 'API 接口配置', desc: '大模型接口地址、模型选择或对话参数', advice: 'core' },
        { re: /^(nai|novelai|kobold|textgen|horde|ollama|vllm|tabby|aphrodite)/i, title: '本地/第三方模型配置', desc: '对应模型后端的连接与生成参数', advice: 'core' },
        { re: /(api[_-]?key|token|auth|secret|csrf|session)/i, title: '登录凭证或密钥', desc: '身份验证或接口密钥信息，建议保留', advice: 'core' },
        { re: /^(extensions|extension_settings)/i, title: '扩展插件总配置', desc: '已安装扩展的开关与参数设置', advice: 'core' },
        { re: /^(tavern_helper|js_slash_runner|th_)/i, title: '酒馆助手数据', desc: '酒馆助手脚本或变量配置', advice: 'core' },
        { re: /(world[_-]?info|lorebook|wi_)/i, title: '世界书相关设置', desc: '世界书排序、筛选或状态记录', advice: 'ext' },
        { re: /(regex|quick[_-]?repl|qr_)/i, title: '正则或快捷回复配置', desc: '正则脚本或快捷按钮的本地状态', advice: 'ext' },
        { re: /(prompt|preset|instruct|context|sysprompt)/i, title: '提示词/预设配置', desc: '对话模板、系统提示词或预设偏好', advice: 'core' },
        { re: /(chat[_-]?meta|chat[_-]?list|chat[_-]?manager|last[_-]?chat)/i, title: '聊天记录索引/状态', desc: '记录最近打开的聊天或聊天管理偏好', advice: 'ext' },
        { re: /(char|character|group|avatar|card)/i, title: '角色卡/群聊偏好', desc: '角色列表排序、筛选、分组或封面缓存', advice: 'ext' },
        { re: /(theme|style|css|font|color|dark|light|bg|background|wallpaper|ui_|layout|sidebar|drawer|panel|toolbar|width|height|pos|position)/i, title: '界面外观与布局记忆', desc: '字体、背景、面板位置或折叠状态记忆', advice: 'ext' },
        { re: /(cache|cached|bundle|hot[_-]?reload|etag|sha|version|update)/i, title: '脚本或资源缓存', desc: '远程脚本或资源缓存，删除后下次会自动重新拉取', advice: 'safe' },
        { re: /(image|img|pic|photo|cover|thumb|icon|base64|blob)/i, title: '本地图片缓存', desc: '图片缓存容易占满空间，删除通常不影响聊天记录', advice: 'safe' },
        { re: /(log|logs|debug|trace|history|recent|temp|tmp|draft|backup)/i, title: '日志/临时/历史缓存', desc: '临时草稿、运行日志或历史记录，通常可安全清理', advice: 'safe' },
        { re: /(tts|voice|audio|sound|music|bgm|sd_|stable[_-]?diffusion|comfy|translate|trans_)/i, title: '语音/生图/翻译扩展数据', desc: '多媒体或翻译类扩展保存的本地配置', advice: 'ext' },
        { re: /(vector|memory|summar|rag|smart[_-]?context|chromadb)/i, title: '记忆/总结/向量扩展数据', desc: '长期记忆或自动总结扩展的本地配置', advice: 'ext' },
        { re: /(mvu|stat|status|hud|rpg|game|inventory|quest)/i, title: '状态栏/变量插件数据', desc: '角色状态栏或跑团变量类脚本的本地数据', advice: 'ext' },
        { re: /^(st_|sillytavern)/i, title: '酒馆内置/扩展状态', desc: '酒馆或其扩展保存的本地偏好数据', advice: 'ext' },
        { re: /(scroll|collapse|expand|open|closed|tab|page|sort|filter|search|selected|active|pin|favorite|star|tag|folder)/i, title: '操作状态记忆', desc: '记住上次停留的标签页、筛选条件或展开状态', advice: 'safe' },
    ];

    function describeStorageKey(key, value) {
        const val = typeof value === 'string' ? value : '';
        const trimmed = val.trim();

        // 先检测值内容特征（例如巨型 Base64 图片或整段 JS 代码缓存）
        if (/^data:image\//i.test(trimmed) || (trimmed.length > 30000 && trimmed.includes('data:image/'))) {
            return {
                title: '图片 Base64 缓存',
                desc: '包含 Base64 图片数据，非常占空间，通常可安全清理',
                advice: 'safe',
            };
        }

        if (trimmed.length > 10000 && (
            trimmed.startsWith('// ==') ||
            trimmed.startsWith('(function') ||
            trimmed.startsWith('!function') ||
            (trimmed.includes('function(') && trimmed.includes('return '))
        )) {
            return {
                title: '脚本代码缓存',
                desc: '远程脚本缓存下来的代码副本，删除后刷新会自动重下',
                advice: 'safe',
            };
        }

        for (let i = 0; i < KEY_RULES.length; i++) {
            const rule = KEY_RULES[i];
            if (rule.re.test(key)) {
                return {
                    title: rule.title,
                    desc: rule.desc,
                    advice: rule.advice,
                };
            }
        }

        // 未命中词典时，按值类型给出通俗中文说明
        if (trimmed === 'true' || trimmed === 'false') {
            return {
                title: '功能开关记录',
                desc: `第三方扩展或脚本保存的布尔开关（当前为 ${trimmed === 'true' ? '开启' : '关闭'}）`,
                advice: 'ext',
            };
        }
        if (/^\d+(\.\d+)?$/.test(trimmed)) {
            const num = Number(trimmed);
            if (num > 1600000000000 && num < 2200000000000) {
                return {
                    title: '时间戳记录',
                    desc: '记录某项操作或缓存的更新时间，通常可安全清理',
                    advice: 'safe',
                };
            }
            return {
                title: '数值设置项',
                desc: '第三方扩展或脚本保存的单个数字参数',
                advice: 'ext',
            };
        }
        if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
            return {
                title: '扩展/脚本配置数据',
                desc: '结构化数据（JSON），不用对应插件时可考虑清理，点开可预览',
                advice: 'ext',
            };
        }
        if (/^https?:\/\//i.test(trimmed)) {
            return {
                title: '网址/链接记录',
                desc: '保存的接口地址、图片链接或资源 URL',
                advice: 'ext',
            };
        }
        return {
            title: '第三方插件/脚本数据',
            desc: '由某个扩展或脚本写入的本地文本，可点开预览内容确认',
            advice: 'ext',
        };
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
                host.toastr[type](message, title || '状态监测', { timeOut: type === 'error' ? 8000 : 5000 });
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
                const info = describeStorageKey(key, value);
                items.push({
                    key,
                    bytes,
                    chars: value.length,
                    title: info.title,
                    desc: info.desc,
                    advice: info.advice,
                    isCore: info.advice === 'core',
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
        const topHint = topItem ? `（最大项：${topItem.title}「${topItem.key}」，占 ${formatBytes(topItem.bytes)}）` : '';

        if (snap.level === 'danger') {
            notify(
                'error',
                `本地存储已占用 ${formatBytes(snap.ls.totalBytes)}（约 ${pct}%），即将爆满可能导致设置丢失或脚本异常${topHint}。请在扩展菜单打开「状态监测」及时清理。`,
                '存储空间告急'
            );
        } else if (snap.level === 'warn') {
            notify(
                'warning',
                `本地存储已占用 ${formatBytes(snap.ls.totalBytes)}（约 ${pct}%）${topHint}，建议抽空检查清理冗余缓存。`,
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
                white-space: nowrap;
            }
            #${MODAL_ID} .stm-ver-pill {
                font-size: 10px;
                font-weight: 600;
                padding: 2px 6px;
                border-radius: 999px;
                background: rgba(128, 128, 128, 0.2);
                opacity: 0.78;
                white-space: nowrap;
            }
            #${MODAL_ID} .stm-header-actions {
                display: flex;
                align-items: center;
                gap: 6px;
                flex-shrink: 0;
            }
            #${MODAL_ID} .stm-icon-btn {
                display: inline-flex;
                align-items: center;
                justify-content: center;
                gap: 5px;
                min-width: 32px;
                height: 32px;
                padding: 0 9px;
                border-radius: 8px;
                border: 1px solid var(--SmartThemeBorderColor, rgba(255, 255, 255, 0.16));
                background: rgba(128, 128, 128, 0.12);
                color: inherit;
                font-size: 13px;
                cursor: pointer;
                white-space: nowrap;
            }
            #${MODAL_ID} .stm-icon-btn:hover {
                background: rgba(128, 128, 128, 0.24);
            }
            #${MODAL_ID} .stm-icon-btn.is-clean {
                border-color: rgba(34, 197, 94, 0.42);
                background: rgba(34, 197, 94, 0.14);
                color: #4ade80;
            }
            #${MODAL_ID} .stm-icon-btn.is-clean:hover {
                background: rgba(34, 197, 94, 0.25);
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
            #${MODAL_ID} .stm-item.is-selected {
                border-color: rgba(239, 68, 68, 0.55);
                background: rgba(239, 68, 68, 0.1);
            }
            #${MODAL_ID} .stm-check-box {
                width: 20px;
                height: 20px;
                border-radius: 6px;
                border: 1.5px solid var(--SmartThemeBorderColor, rgba(255, 255, 255, 0.28));
                background: rgba(0, 0, 0, 0.16);
                display: inline-flex;
                align-items: center;
                justify-content: center;
                flex-shrink: 0;
                font-size: 11px;
                color: transparent;
                transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
            }
            #${MODAL_ID} .stm-item.is-selected .stm-check-box {
                border-color: #ef4444;
                background: #ef4444;
                color: #ffffff;
            }
            #${MODAL_ID} .stm-batch-bar {
                display: none;
                align-items: center;
                justify-content: space-between;
                gap: 8px;
                padding: 10px 16px;
                border-top: 1px solid var(--SmartThemeBorderColor, rgba(255, 255, 255, 0.12));
                background: rgba(0, 0, 0, 0.18);
                flex-shrink: 0;
                flex-wrap: wrap;
            }
            #${MODAL_ID} .stm-batch-bar.is-visible {
                display: flex;
            }
            #${MODAL_ID} .stm-batch-info {
                font-size: 12px;
                opacity: 0.9;
            }
            #${MODAL_ID} .stm-batch-actions {
                display: flex;
                align-items: center;
                gap: 6px;
                flex-wrap: wrap;
            }
            #${MODAL_ID} .stm-icon-btn.is-active {
                border-color: rgba(59, 130, 246, 0.55);
                background: rgba(59, 130, 246, 0.2);
                color: #60a5fa;
            }
            #${MODAL_ID} .stm-item-main {
                min-width: 0;
                flex: 1;
            }
            #${MODAL_ID} .stm-item-title-row {
                font-size: 13px;
                font-weight: 700;
                display: flex;
                align-items: center;
                gap: 6px;
                flex-wrap: wrap;
            }
            #${MODAL_ID} .stm-item-key {
                font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
                font-size: 11px;
                opacity: 0.65;
                word-break: break-all;
                margin-top: 2px;
            }
            #${MODAL_ID} .stm-item-desc {
                font-size: 11.5px;
                opacity: 0.85;
                margin-top: 4px;
                line-height: 1.4;
            }
            #${MODAL_ID} .stm-tag {
                font-size: 10px;
                padding: 2px 6px;
                border-radius: 999px;
                font-weight: 600;
            }
            #${MODAL_ID} .stm-tag.is-core {
                background: rgba(59, 130, 246, 0.22);
                color: #60a5fa;
            }
            #${MODAL_ID} .stm-tag.is-safe {
                background: rgba(34, 197, 94, 0.2);
                color: #4ade80;
            }
            #${MODAL_ID} .stm-tag.is-ext {
                background: rgba(168, 85, 247, 0.2);
                color: #c084fc;
            }
            #${MODAL_ID} .stm-tag.is-large {
                background: rgba(245, 158, 11, 0.22);
                color: #f59e0b;
            }
            #${MODAL_ID} .stm-item-meta {
                font-size: 11px;
                opacity: 0.68;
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
                <span>状态监测</span>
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
        badge.textContent = `${pct}%`;
        badge.classList.remove('is-warn', 'is-danger');
        if (state.snapshot.level === 'warn') badge.classList.add('is-warn');
        else if (state.snapshot.level === 'danger') badge.classList.add('is-danger');
    }

    // 创建主弹窗骨架（只挂载一次，内部按需局部更新）
    function ensureModal() {
        let overlay = doc.getElementById(MODAL_ID);
        if (overlay) return overlay;

        const verTag = BUILD_HASH && !BUILD_HASH.startsWith('__')
            ? `v${BUILD_VERSION}`
            : 'local';

        overlay = doc.createElement('div');
        overlay.id = MODAL_ID;
        overlay.innerHTML = `
            <div class="stm-panel" role="dialog" aria-modal="true" aria-label="状态监测">
                <div class="stm-header">
                    <h3 class="stm-title">
                        <i class="fa-solid fa-gauge-high"></i>
                        <span>状态监测</span>
                        <span class="stm-ver-pill">${escapeHtml(verTag)}</span>
                    </h3>
                    <div class="stm-header-actions">
                        <button type="button" class="stm-icon-btn is-clean" data-action="clean-safe" title="一键清理可清理缓存" aria-label="一键清理">
                            <i class="fa-solid fa-broom"></i>
                        </button>
                        <button type="button" class="stm-icon-btn" data-action="export" title="备份" aria-label="备份">
                            <i class="fa-solid fa-download"></i>
                        </button>
                        <button type="button" class="stm-icon-btn" data-action="refresh" title="刷新" aria-label="刷新">
                            <i class="fa-solid fa-rotate-right"></i>
                        </button>
                        <button type="button" class="stm-icon-btn" data-action="close" title="关闭" aria-label="关闭">
                            <i class="fa-solid fa-xmark"></i>
                        </button>
                    </div>
                </div>
                <div class="stm-summary" data-role="summary"></div>
                <div class="stm-tabs">
                    <div class="stm-tab-group">
                        <button type="button" class="stm-tab-btn is-active" data-tab="ls">本地存储明细</button>
                        <button type="button" class="stm-tab-btn" data-tab="overview">运行与配额</button>
                    </div>
                    <div class="stm-toolbar" data-role="ls-toolbar">
                        <input type="search" class="stm-search" data-role="search" placeholder="搜索中文用途或英文名..." />
                        <button type="button" class="stm-icon-btn" data-action="toggle-select" data-role="select-btn" title="批量删除">
                            <i class="fa-solid fa-list-check"></i><span>批量</span>
                        </button>
                        <button type="button" class="stm-icon-btn" data-action="toggle-sort" title="切换排序">
                            <i class="fa-solid fa-arrow-down-wide-short"></i><span data-role="sort-label">按大小</span>
                        </button>
                    </div>
                </div>
                <div class="stm-body" data-role="body"></div>
                <div class="stm-batch-bar" data-role="batch-bar">
                    <div class="stm-batch-info" data-role="batch-info">已选 0 项</div>
                    <div class="stm-batch-actions">
                        <button type="button" class="stm-btn-sm" data-action="select-non-core">全选非核心</button>
                        <button type="button" class="stm-btn-sm" data-action="clear-selection">清空勾选</button>
                        <button type="button" class="stm-btn-sm stm-btn-danger" data-action="batch-delete">删除已选</button>
                        <button type="button" class="stm-btn-sm" data-action="toggle-select">取消</button>
                    </div>
                </div>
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
            if (action === 'clean-safe') {
                promptCleanSafeItems();
                return;
            }
            if (action === 'toggle-sort') {
                state.sortBy = state.sortBy === 'size' ? 'name' : 'size';
                const label = overlay.querySelector('[data-role="sort-label"]');
                if (label) label.textContent = state.sortBy === 'size' ? '按大小' : '按名称';
                renderBody();
                return;
            }
            if (action === 'toggle-select') {
                state.selectMode = !state.selectMode;
                if (!state.selectMode) state.selectedKeys.clear();
                updateBatchUi();
                renderBody();
                return;
            }
            if (action === 'select-non-core') {
                selectAllNonCore();
                return;
            }
            if (action === 'clear-selection') {
                state.selectedKeys.clear();
                updateBatchUi();
                renderBody();
                return;
            }
            if (action === 'batch-delete') {
                promptBatchDelete();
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
                const title = btn.getAttribute('data-title') || '';
                const isCore = btn.getAttribute('data-core') === '1';
                const bytes = Number(btn.getAttribute('data-bytes') || 0);
                promptDeleteKey(key, title, bytes, isCore);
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
                updateBatchUi();
                renderBody();
                return;
            }

            const toggleKey = btn.getAttribute('data-toggle-key');
            if (toggleKey !== null) {
                if (state.selectMode) {
                    if (state.selectedKeys.has(toggleKey)) state.selectedKeys.delete(toggleKey);
                    else state.selectedKeys.add(toggleKey);
                    updateBatchUi();
                    renderBody();
                } else {
                    state.expandedKey = state.expandedKey === toggleKey ? null : toggleKey;
                    renderBody();
                }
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
            notify('info', `已刷新：本地存储占用 ${formatBytes(snap.ls.totalBytes)}（${(snap.ratio * 100).toFixed(1)}%）`);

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

    async function promptDeleteKey(key, itemTitle, bytes, isCore) {
        const extraWarn = isCore
            ? '注意：该项属于核心配置，删除后可能导致部分设置恢复默认！建议先点击右上角「备份」。'
            : '删除后无法撤销，如不确定可先点击右上角「备份」。';
        const label = itemTitle ? `${itemTitle}（${key}）` : key;
        const confirmed = await openConfirmDialog({
            title: '确认删除该存储项？',
            message: `目标：${label}，占用 ${formatBytes(bytes)}。${extraWarn}`,
            confirmText: '确认删除',
            danger: true,
        });
        if (!confirmed) return;

        try {
            host.localStorage.removeItem(key);
            if (state.expandedKey === key) state.expandedKey = null;
            notify('success', `已删除「${itemTitle || key}」，释放 ${formatBytes(bytes)}`);
            await refreshModal(false);
        } catch (err) {
            notify('error', `删除失败：${err && err.message ? err.message : err}`);
        }
    }

    async function promptCleanSafeItems() {
        const snap = state.snapshot || await collectSnapshot();
        const safeItems = snap.ls.items.filter((it) => it.advice === 'safe');
        if (safeItems.length === 0) {
            notify('info', '当前没有标记为「可清理」的缓存项，无需清理。');
            return;
        }

        const totalBytes = safeItems.reduce((sum, it) => sum + it.bytes, 0);
        const previewNames = safeItems
            .slice(0, 5)
            .map((it) => `${it.title}（${formatBytes(it.bytes)}）`)
            .join('、');
        const moreText = safeItems.length > 5 ? ` 等共 ${safeItems.length} 项` : ` 共 ${safeItems.length} 项`;

        const confirmed = await openConfirmDialog({
            title: '一键清理安全缓存？',
            message: `将清理：${previewNames}${moreText}，预计释放 ${formatBytes(totalBytes)}。不会删除任何「核心·勿删」或「扩展/偏好」配置。`,
            confirmText: '开始清理',
            danger: true,
        });
        if (!confirmed) return;

        let removedCount = 0;
        let freedBytes = 0;
        for (let i = 0; i < safeItems.length; i++) {
            const it = safeItems[i];
            try {
                host.localStorage.removeItem(it.key);
                removedCount += 1;
                freedBytes += it.bytes;
                if (state.expandedKey === it.key) state.expandedKey = null;
            } catch (_) { /* ignore single failure */ }
        }

        notify('success', `已清理 ${removedCount} 项缓存，共释放 ${formatBytes(freedBytes)}`);
        await refreshModal(false);
    }

    function getFilteredLsItems() {
        if (!state.snapshot) return [];
        let list = state.snapshot.ls.items.slice();
        if (state.searchQuery) {
            const q = state.searchQuery;
            list = list.filter((it) =>
                it.key.toLowerCase().includes(q) ||
                it.title.toLowerCase().includes(q) ||
                it.desc.toLowerCase().includes(q)
            );
        }
        if (state.sortBy === 'name') {
            list.sort((a, b) => a.key.localeCompare(b.key));
        } else {
            list.sort((a, b) => b.bytes - a.bytes);
        }
        return list;
    }

    function updateBatchUi() {
        const overlay = doc.getElementById(MODAL_ID);
        if (!overlay) return;

        const selectBtn = overlay.querySelector('[data-role="select-btn"]');
        if (selectBtn) selectBtn.classList.toggle('is-active', state.selectMode);

        const batchBar = overlay.querySelector('[data-role="batch-bar"]');
        if (!batchBar) return;
        const visible = state.selectMode && state.activeTab === 'ls';
        batchBar.classList.toggle('is-visible', visible);
        if (!visible) return;

        const itemsByKey = new Map();
        if (state.snapshot) {
            state.snapshot.ls.items.forEach((it) => itemsByKey.set(it.key, it));
        }
        let selectedBytes = 0;
        let selectedCount = 0;
        state.selectedKeys.forEach((k) => {
            const it = itemsByKey.get(k);
            if (it) {
                selectedCount += 1;
                selectedBytes += it.bytes;
            }
        });

        const info = overlay.querySelector('[data-role="batch-info"]');
        if (info) {
            info.textContent = selectedCount > 0
                ? `已选 ${selectedCount} 项（共 ${formatBytes(selectedBytes)}）`
                : '点击下方条目勾选要删除的项';
        }
    }

    function selectAllNonCore() {
        const list = getFilteredLsItems();
        list.forEach((it) => {
            if (!it.isCore) state.selectedKeys.add(it.key);
        });
        updateBatchUi();
        renderBody();
    }

    async function promptBatchDelete() {
        if (!state.snapshot) return;
        const targets = state.snapshot.ls.items.filter((it) => state.selectedKeys.has(it.key));
        if (targets.length === 0) {
            notify('info', '请先勾选要删除的存储项');
            return;
        }

        const totalBytes = targets.reduce((sum, it) => sum + it.bytes, 0);
        const coreCount = targets.filter((it) => it.isCore).length;
        const coreWarn = coreCount > 0
            ? ` 特别注意：其中包含 ${coreCount} 项「核心·勿删」配置，删除后可能导致酒馆部分设置重置！强烈建议先点右上角下载图标备份。`
            : ' 删除后无法撤销，如不确定可先点右上角下载图标备份。';

        const confirmed = await openConfirmDialog({
            title: `确认批量删除这 ${targets.length} 项？`,
            message: `预计释放 ${formatBytes(totalBytes)}。${coreWarn}`,
            confirmText: `删除 ${targets.length} 项`,
            danger: true,
        });
        if (!confirmed) return;

        let removedCount = 0;
        let freedBytes = 0;
        for (let i = 0; i < targets.length; i++) {
            const it = targets[i];
            try {
                host.localStorage.removeItem(it.key);
                removedCount += 1;
                freedBytes += it.bytes;
                state.selectedKeys.delete(it.key);
                if (state.expandedKey === it.key) state.expandedKey = null;
            } catch (_) { /* ignore single failure */ }
        }

        if (state.selectedKeys.size === 0) state.selectMode = false;
        notify('success', `已批量删除 ${removedCount} 项，释放 ${formatBytes(freedBytes)}`);
        await refreshModal(false);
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
            notify('success', '已导出本地存储备份文件');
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
                <span><strong>本地存储（localStorage）：</strong>${formatBytes(snap.ls.totalBytes)} / ${formatBytes(CONFIG.lsQuotaBytes)}（${pctText}% · ${snap.ls.count} 项）</span>
                <span class="${levelClass}" style="font-weight:600;">${statusText}</span>
            </div>
            <div class="stm-meter-track">
                <div class="stm-meter-fill ${levelClass}" style="width: ${pct}%;"></div>
            </div>
            <div class="stm-stats-grid">
                <div class="stm-stat-card">
                    <div class="stm-stat-label">浏览器总存储</div>
                    <div class="stm-stat-val" title="${escapeHtml(quotaText)}">${escapeHtml(quotaText)}</div>
                </div>
                <div class="stm-stat-card">
                    <div class="stm-stat-label">当前聊天 / 已渲染</div>
                    <div class="stm-stat-val">${snap.runtime.chatLength !== null ? `${snap.runtime.chatLength} 条` : '--'} / ${snap.runtime.renderedMsgs}</div>
                </div>
                <div class="stm-stat-card">
                    <div class="stm-stat-label">页面元素数量</div>
                    <div class="stm-stat-val ${domWarn ? 'is-warn' : ''}">${snap.runtime.domNodes.toLocaleString()}</div>
                </div>
                <div class="stm-stat-card">
                    <div class="stm-stat-label">页面内存占用</div>
                    <div class="stm-stat-val">${escapeHtml(memText)}</div>
                </div>
            </div>
        `;
    }

    function renderAdviceTag(advice) {
        if (advice === 'core') return '<span class="stm-tag is-core">核心·勿删</span>';
        if (advice === 'safe') return '<span class="stm-tag is-safe">可清理</span>';
        return '<span class="stm-tag is-ext">扩展/偏好</span>';
    }

    function renderBody() {
        const overlay = doc.getElementById(MODAL_ID);
        if (!overlay || !state.snapshot) return;
        const body = overlay.querySelector('[data-role="body"]');
        if (!body) return;

        const snap = state.snapshot;

        if (state.activeTab === 'ls') {
            const list = getFilteredLsItems();
            updateBatchUi();

            if (list.length === 0) {
                body.innerHTML = `<div class="stm-empty">${state.searchQuery ? '没有匹配的存储项' : '本地存储当前为空'}</div>`;
                return;
            }

            const html = list.map((it) => {
                const share = snap.ls.totalBytes > 0 ? ((it.bytes / snap.ls.totalBytes) * 100).toFixed(1) : '0.0';
                const isLarge = it.bytes >= 200 * 1024;
                const isSelected = state.selectMode && state.selectedKeys.has(it.key);
                const isExpanded = !state.selectMode && state.expandedKey === it.key;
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

                const checkBoxHtml = state.selectMode
                    ? `<div class="stm-check-box" aria-hidden="true"><i class="fa-solid fa-check"></i></div>`
                    : '';

                const actionsHtml = state.selectMode ? '' : `
                    <div class="stm-item-actions">
                        <button type="button" class="stm-btn-sm" data-action="copy-val" data-key="${escapeHtml(it.key)}" title="复制内容">
                            <i class="fa-regular fa-copy"></i>
                        </button>
                        <button type="button" class="stm-btn-sm stm-btn-danger" data-action="delete-key" data-key="${escapeHtml(it.key)}" data-title="${escapeHtml(it.title)}" data-bytes="${it.bytes}" data-core="${it.isCore ? '1' : '0'}" title="删除">
                            <i class="fa-solid fa-trash-can"></i>
                        </button>
                    </div>
                `;

                return `
                    <div class="stm-item ${isSelected ? 'is-selected' : ''}">
                        <div class="stm-item-head" data-toggle-key="${escapeHtml(it.key)}">
                            ${checkBoxHtml}
                            <div class="stm-item-main">
                                <div class="stm-item-title-row">
                                    <span>${escapeHtml(it.title)}</span>
                                    ${renderAdviceTag(it.advice)}
                                    ${isLarge ? '<span class="stm-tag is-large">大体积</span>' : ''}
                                </div>
                                <div class="stm-item-key">${escapeHtml(it.key)}</div>
                                <div class="stm-item-desc">${escapeHtml(it.desc)}</div>
                                <div class="stm-item-meta">${formatBytes(it.bytes)}（占已用 ${share}% · ${it.chars.toLocaleString()} 字符）· ${state.selectMode ? (isSelected ? '已勾选' : '点击勾选') : `点击${isExpanded ? '收起' : '预览内容'}`}</div>
                            </div>
                            ${actionsHtml}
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
                : '<div class="stm-kv-row"><span>暂无本地数据库</span><span>--</span></div>')
            : '<div class="stm-kv-row"><span>当前浏览器不支持列出数据库</span><span>--</span></div>';

        const ssRows = snap.ss.items.slice(0, 8).map((it) =>
            `<div class="stm-kv-row"><span>${escapeHtml(it.title)}（${escapeHtml(it.key)}）</span><span>${formatBytes(it.bytes)}</span></div>`
        ).join('') || '<div class="stm-kv-row"><span>当前为空</span><span>0 B</span></div>';

        const versionLabel = BUILD_HASH && !BUILD_HASH.startsWith('__')
            ? `v${BUILD_VERSION} (${BUILD_HASH.slice(0, 7)})`
            : '本地版本';

        body.innerHTML = `
            <div class="stm-section">
                <h4><i class="fa-solid fa-comments"></i> 酒馆运行状态</h4>
                <div class="stm-kv-list">
                    <div class="stm-kv-row"><span>当前角色 / 群聊</span><span>${escapeHtml(snap.runtime.activeName)}</span></div>
                    <div class="stm-kv-row"><span>聊天记录总数 / 当前渲染楼层</span><span>${snap.runtime.chatLength !== null ? snap.runtime.chatLength : '--'} / ${snap.runtime.renderedMsgs}</span></div>
                    <div class="stm-kv-row"><span>角色卡数 / 群聊数</span><span>${snap.runtime.charCount !== null ? snap.runtime.charCount : '--'} / ${snap.runtime.groupCount !== null ? snap.runtime.groupCount : '--'}</span></div>
                    <div class="stm-kv-row"><span>页面元素数量</span><span>${snap.runtime.domNodes.toLocaleString()}${snap.runtime.domNodes >= CONFIG.domWarnCount ? '（偏高，建议调小渲染楼层数）' : ''}</span></div>
                </div>
            </div>
            <div class="stm-section">
                <h4><i class="fa-solid fa-database"></i> 本地数据库（IndexedDB）</h4>
                <div class="stm-kv-list">${idbRows}</div>
            </div>
            <div class="stm-section">
                <h4><i class="fa-solid fa-clock-rotate-left"></i> 临时会话缓存（共 ${snap.ss.count} 项 · ${formatBytes(snap.ss.totalBytes)}）</h4>
                <div class="stm-kv-list">${ssRows}</div>
            </div>
            <div class="stm-section">
                <h4><i class="fa-solid fa-code-branch"></i> 脚本信息</h4>
                <div class="stm-kv-list">
                    <div class="stm-kv-row"><span>当前版本</span><span>${escapeHtml(versionLabel)}</span></div>
                    <div class="stm-kv-row"><span>检测模式</span><span>按需检测（进入 / 打开面板 / 手动刷新）</span></div>
                </div>
            </div>
        `;
    }

    async function refreshModal(showToast) {
        const snap = await collectSnapshot();
        renderSummary();
        renderBody();
        if (showToast) {
            notify('info', `已刷新：本地存储占用 ${formatBytes(snap.ls.totalBytes)}（${(snap.ratio * 100).toFixed(1)}%）`);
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
            notify('success', `已热更新至 v${BUILD_VERSION}`);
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
