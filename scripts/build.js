'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SRC_PATH = path.join(ROOT, 'src', 'main.js');
const LOADER_PATH = path.join(ROOT, 'loader', 'st-status-monitor-loader.js');
const DIST_DIR = path.join(ROOT, 'dist');
const BUNDLE_PATH = path.join(DIST_DIR, 'bundle.js');
const VERSION_PATH = path.join(DIST_DIR, 'version.json');

const VERSION = '1.2.0';

function checkFile(filePath, label) {
    execFileSync(process.execPath, ['--check', filePath], { stdio: 'inherit' });
    const content = fs.readFileSync(filePath, 'utf8');
    if (/\b(window\.)?(alert|confirm|prompt)\s*\(/.test(content)) {
        throw new Error(`[${label}] Found forbidden native dialog (alert/confirm/prompt)`);
    }
    if (/\p{Extended_Pictographic}/u.test(content)) {
        throw new Error(`[${label}] Found forbidden native Emoji`);
    }
    console.log(`[OK] ${label} passed syntax & lint checks`);
}

function build() {
    const src = fs.readFileSync(SRC_PATH, 'utf8');
    const buildHash = crypto.createHash('sha256').update(src, 'utf8').digest('hex').slice(0, 12);
    const buildTime = new Date().toISOString();

    const bundle = src
        .replace(/__BUILD_VERSION__/g, VERSION)
        .replace(/__BUILD_HASH__/g, buildHash)
        .replace(/__BUILD_TIME__/g, buildTime);

    fs.mkdirSync(DIST_DIR, { recursive: true });
    fs.writeFileSync(BUNDLE_PATH, bundle, 'utf8');

    const versionInfo = {
        version: VERSION,
        buildHash,
        buildTime,
        bundlePath: 'dist/bundle.js',
    };
    fs.writeFileSync(VERSION_PATH, JSON.stringify(versionInfo, null, 2) + '\n', 'utf8');

    checkFile(BUNDLE_PATH, 'dist/bundle.js');
    checkFile(LOADER_PATH, 'loader/st-status-monitor-loader.js');

    // 验证 dist/bundle.js 满足 Loader 的完整性校验规则
    if (
        bundle.length < 500 ||
        !bundle.includes("SCRIPT_ID = 'st-status-monitor'") ||
        !bundle.includes('BUILD_HASH') ||
        !bundle.trim().endsWith('})();')
    ) {
        throw new Error('[dist/bundle.js] Failed loader integrity validation');
    }
    console.log('[OK] dist/bundle.js passed loader integrity validation');

    console.log(`[DONE] Built v${VERSION} (${buildHash}) at ${buildTime}`);
}

build();
