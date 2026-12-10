const express = require('express');
const axios = require('axios');
const cheerio = require('cheerio');
const fs = require('fs/promises');
const fsSync = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');
const http = require('http');
const https = require('https');

// -----------------------------------------------------------
// --- 日志与实时日志流 (Ring Buffer + SSE) ---
// -----------------------------------------------------------
const MAX_PATH_LENGTH_LOG = 60;
const RESET = '\x1b[0m';
const BRIGHT = '\x1b[1m';
const FG_RED = '\x1b[31m';
const FG_GREEN = '\x1b[32m';
const FG_YELLOW = '\x1b[33m';
const FG_CYAN = '\x1b[36m';

let DEBUG_MODE = process.env.NODE_ENV !== 'production';
let MAX_LOG_LINES = 500;
let logSeq = 0;
const logBuffer = [];
const logSseClients = new Set();

function formatLogTime(date = new Date()) {
    const pad = (n, w = 2) => String(n).padStart(w, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
           `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}

const getRequestTag = (reqPath) => {
    if (!reqPath || reqPath.length <= MAX_PATH_LENGTH_LOG) return reqPath || '/';
    const pathPart = reqPath.split('?')[0];
    if (pathPart.length > MAX_PATH_LENGTH_LOG) {
        return pathPart.substring(0, MAX_PATH_LENGTH_LOG) + '...';
    }
    return reqPath;
};

function pushLogEntry(level, tag, message) {
    const entry = {
        id: ++logSeq,
        time: formatLogTime(),
        level,
        tag,
        message: String(message ?? '')
    };

    logBuffer.push(entry);
    if (logBuffer.length > MAX_LOG_LINES) {
        logBuffer.splice(0, logBuffer.length - MAX_LOG_LINES);
    }

    if (logSseClients.size > 0) {
        const payload = `data: ${JSON.stringify(entry)}\n\n`;
        for (const client of logSseClients) {
            try {
                client.write(payload);
            } catch (e) {
                logSseClients.delete(client);
            }
        }
    }
    return entry;
}

const ALWAYS_STDOUT_TAGS = new Set(['SYS', 'ADMIN', 'CACHE', 'API']);

const logMessage = (level, tag, message, colorCode, forceEmit = false) => {
    const shouldEmit = forceEmit || DEBUG_MODE || level === 'ERROR' || level === 'WARN' || ALWAYS_STDOUT_TAGS.has(tag);
    if (!shouldEmit) return;

    const entry = pushLogEntry(level, tag, message);

    const timeDisplay = `${entry.time}`;
    const tagDisplay = `${FG_CYAN}${BRIGHT}[${tag}]${RESET}`;
    const levelDisplay = `${colorCode}${BRIGHT}${level}:${RESET}`;
    const finalMessage = `${timeDisplay} ${tagDisplay} ${levelDisplay} ${colorCode}${message}${RESET}`;

    if (level === 'WARN') {
        console.warn(finalMessage);
    } else if (level === 'ERROR') {
        console.error(finalMessage);
    } else {
        console.log(finalMessage);
    }
};

const logInfo = (tag, message, forceEmit = false) => logMessage('INFO', tag, message, FG_GREEN, forceEmit);
const logWarn = (tag, message) => logMessage('WARN', tag, message, FG_YELLOW);
const logError = (tag, message) => logMessage('ERROR', tag, message, FG_RED);

// -----------------------------------------------------------
// --- 运行统计 ---
// -----------------------------------------------------------
const STATS = {
    startedAt: Date.now(),
    totalRequests: 0,
    translatedPages: 0,
    phraseCacheHits: 0,
    phraseCorrectionHits: 0,
    phraseApiCalls: 0,
    apiErrors: 0,
    proxyErrors: 0,
    lastCacheSaveAt: null,
    isSavingCache: false
};

// -----------------------------------------------------------
// --- 默认配置与语言映射表 ---
// -----------------------------------------------------------
const DEFAULT_LANGUAGES = {
    'en':    { lt_code: 'en', hreflang: 'en',      name: 'English' },
    'zh':    { lt_code: 'zh', hreflang: 'zh-Hans', name: '简体中文' },
    'zt':    { lt_code: 'zt', hreflang: 'zh-Hant', name: '繁體中文' },
    'zh-cn': { lt_code: 'zh', hreflang: 'zh-CN',   name: '简体中文(CN)' },
    'zh-tw': { lt_code: 'zt', hreflang: 'zh-TW',   name: '繁體中文(TW)' },
    'ja':    { lt_code: 'ja', hreflang: 'ja',      name: '日本語' },
    'ko':    { lt_code: 'ko', hreflang: 'ko',      name: '한국어' },
    'th':    { lt_code: 'th', hreflang: 'th',      name: 'ไทย' },
    'vi':    { lt_code: 'vi', hreflang: 'vi',      name: 'Tiếng Việt' },
    'id':    { lt_code: 'id', hreflang: 'id',      name: 'Bahasa Indonesia' },
    'es':    { lt_code: 'es', hreflang: 'es',      name: 'Español' },
    'fr':    { lt_code: 'fr', hreflang: 'fr',      name: 'Français' },
    'de':    { lt_code: 'de', hreflang: 'de',      name: 'Deutsch' },
    'it':    { lt_code: 'it', hreflang: 'it',      name: 'Italiano' },
    'pt':    { lt_code: 'pt', hreflang: 'pt',      name: 'Português' },
    'ru':    { lt_code: 'ru', hreflang: 'ru',      name: 'Русский' },
    'tr':    { lt_code: 'tr', hreflang: 'tr',      name: 'Türkçe' },
    'pl':    { lt_code: 'pl', hreflang: 'pl',      name: 'Polski' },
    'nl':    { lt_code: 'nl', hreflang: 'nl',      name: 'Nederlands' },
    'sv':    { lt_code: 'sv', hreflang: 'sv',      name: 'Svenska' },
    'da':    { lt_code: 'da', hreflang: 'da',      name: 'Dansk' },
    'fi':    { lt_code: 'fi', hreflang: 'fi',      name: 'Suomi' },
    'cs':    { lt_code: 'cs', hreflang: 'cs',      name: 'čeština' },
    'ar':    { lt_code: 'ar', hreflang: 'ar',      name: 'العربية', dir: 'rtl' },
    'iw':    { lt_code: 'iw', hreflang: 'he',      name: 'עִבְרִית', dir: 'rtl' },
    'hi':    { lt_code: 'hi', hreflang: 'hi',      name: 'हिन्दी或हिंदी' }
};

const DEFAULT_PROMPT_TEMPLATE = 'Translate the following segment into {{targetLanguage}}, without additional explanation.\n\n{{text}}';
const DEFAULT_SKIP_TAGS = ['script', 'style', 'noscript', 'textarea', 'template'];
const DEFAULT_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

function escapeRegex(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compileHostMatcher(pattern) {
    const cleaned = String(pattern || '').trim().toLowerCase();
    if (!cleaned) return null;
    if (cleaned.startsWith('*.')) {
        const suffix = cleaned.slice(2);
        const re = new RegExp(`^.+\\.${escapeRegex(suffix)}$`, 'i');
        return (host) => re.test(host);
    }
    return (host) => host === cleaned;
}

function resolvePathFromBase(targetPath, baseDir) {
    if (!targetPath) return baseDir;
    return path.isAbsolute(targetPath) ? targetPath : path.resolve(baseDir, targetPath);
}

function parseBoolEnv(val) {
    if (val === undefined || val === null || val === '') return undefined;
    const lower = String(val).trim().toLowerCase();
    if (['true', '1', 'yes', 'on'].includes(lower)) return true;
    if (['false', '0', 'no', 'off'].includes(lower)) return false;
    return undefined;
}

function compileSiteConfig(rawSite, globalLanguages, index) {
    if (!rawSite || typeof rawSite !== 'object') {
        throw new Error(`sites[${index}] 配置无效`);
    }

    const baseDomain = String(rawSite.baseDomain || '').trim().toLowerCase().replace(/^\.+|\.+$/g, '');
    if (!baseDomain) {
        throw new Error(`sites[${index}] 缺少 baseDomain`);
    }

    const sourceUrlRaw = String(rawSite.sourceUrl || '').trim().replace(/\/+$/, '');
    if (!sourceUrlRaw) {
        throw new Error(`sites[${index}] (${baseDomain}) 缺少 sourceUrl`);
    }

    let parsedSource;
    try {
        parsedSource = new URL(sourceUrlRaw);
    } catch (e) {
        throw new Error(`sites[${index}] (${baseDomain}) 的 sourceUrl 无效: ${sourceUrlRaw}`);
    }

    const sourceUrlHostname = parsedSource.hostname.toLowerCase();
    const defaultPrimaryHost = (sourceUrlHostname === baseDomain || sourceUrlHostname.endsWith(`.${baseDomain}`))
        ? sourceUrlHostname
        : `www.${baseDomain}`;
    const primaryHost = String(rawSite.primaryHost || defaultPrimaryHost).trim().toLowerCase();
    const sourceLang = String(rawSite.sourceLang || 'en').trim().toLowerCase();
    const publicProtocol = String(rawSite.publicProtocol || 'https').trim().toLowerCase();

    const rewriteDomainSet = new Set([baseDomain, primaryHost, sourceUrlHostname]);
    if (Array.isArray(rawSite.rewriteDomains)) {
        for (const d of rawSite.rewriteDomains) {
            const normalized = String(d || '').trim().toLowerCase();
            if (normalized) rewriteDomainSet.add(normalized);
        }
    }

    const ignorePaths = Array.isArray(rawSite.ignorePaths)
        ? rawSite.ignorePaths.map(p => String(p || '').trim()).filter(Boolean)
        : [];

    const allowedHostMatchers = Array.isArray(rawSite.allowedHosts)
        ? rawSite.allowedHosts.map(compileHostMatcher).filter(Boolean)
        : [];

    const siteAllLanguages = { ...globalLanguages };
    const replacedTargets = new Set();
    const aliasByTarget = new Map();
    const definedAliases = new Set();

    if (rawSite.subdomainAliases && typeof rawSite.subdomainAliases === 'object' && !Array.isArray(rawSite.subdomainAliases)) {
        for (const [rawAlias, rawTarget] of Object.entries(rawSite.subdomainAliases)) {
            const alias = String(rawAlias || '').trim().toLowerCase();
            if (!alias) continue;
            definedAliases.add(alias);

            if (typeof rawTarget === 'string') {
                const targetKey = rawTarget.trim().toLowerCase();
                if (!globalLanguages[targetKey]) {
                    throw new Error(`sites[${index}] (${baseDomain}) 的子域名别名 "${alias} -> ${targetKey}" 指向未知语言代码`);
                }
                siteAllLanguages[alias] = { ...globalLanguages[targetKey] };
                if (alias !== targetKey) {
                    replacedTargets.add(targetKey);
                    if (!aliasByTarget.has(targetKey)) aliasByTarget.set(targetKey, []);
                    aliasByTarget.get(targetKey).push(alias);
                }
            } else if (rawTarget && typeof rawTarget === 'object' && !Array.isArray(rawTarget)) {
                siteAllLanguages[alias] = {
                    lt_code: String(rawTarget.lt_code || alias).trim().toLowerCase(),
                    hreflang: String(rawTarget.hreflang || alias).trim(),
                    name: String(rawTarget.name || alias).trim(),
                    dir: rawTarget.dir ? String(rawTarget.dir).trim().toLowerCase() : undefined
                };
            } else {
                throw new Error(`sites[${index}] (${baseDomain}) 的子域名别名 "${alias}" 配置无效`);
            }
        }
    }

    let siteLanguages = {};
    if (Array.isArray(rawSite.enabledLanguages) && rawSite.enabledLanguages.length > 0) {
        const normalizedEnabled = rawSite.enabledLanguages.map(c => String(c || '').trim().toLowerCase()).filter(Boolean);
        const enabledSet = new Set(normalizedEnabled);
        for (const key of normalizedEnabled) {
            if (replacedTargets.has(key) && !definedAliases.has(key)) {
                const mappedAliases = aliasByTarget.get(key) || [];
                const alreadyExplicit = mappedAliases.some(a => enabledSet.has(a));
                if (!alreadyExplicit) {
                    for (const a of mappedAliases) {
                        siteLanguages[a] = siteAllLanguages[a];
                    }
                    continue;
                }
            }
            if (siteAllLanguages[key]) {
                siteLanguages[key] = siteAllLanguages[key];
            }
        }
    } else {
        for (const [k, v] of Object.entries(siteAllLanguages)) {
            if (replacedTargets.has(k) && !definedAliases.has(k)) continue;
            siteLanguages[k] = v;
        }
    }

    const skipTags = Array.isArray(rawSite.skipTags) && rawSite.skipTags.length > 0
        ? rawSite.skipTags.map(t => String(t).trim().toLowerCase()).filter(Boolean)
        : DEFAULT_SKIP_TAGS;

    return {
        name: rawSite.name || baseDomain,
        baseDomain,
        primaryHost,
        sourceUrl: sourceUrlRaw,
        sourceUrlHostname,
        isHttpsSource: parsedSource.protocol === 'https:',
        sourceLang,
        publicProtocol,
        rewriteDomainSet,
        ignorePaths,
        allowedHostMatchers,
        languages: siteLanguages,
        seo: rawSite.seo !== false,
        autoRtl: rawSite.autoRtl === true,
        forwardCookies: rawSite.forwardCookies !== false,
        allowProxyMethods: rawSite.allowProxyMethods !== false,
        sourceHeaders: (rawSite.sourceHeaders && typeof rawSite.sourceHeaders === 'object' && !Array.isArray(rawSite.sourceHeaders))
            ? rawSite.sourceHeaders
            : {},
        skipTagsSet: new Set(skipTags)
    };
}

function compileConfigFromRaw(raw, configPath) {
    if (!raw || typeof raw !== 'object') {
        throw new Error('配置根对象必须为 JSON Object');
    }

    const configDir = path.dirname(configPath);
    const rawServer = raw.server || {};
    const rawAdmin = raw.admin || {};
    const rawTranslation = raw.translation || {};
    const rawCache = raw.cache || {};

    const languages = {};
    const sourceLangMap = (raw.languages && typeof raw.languages === 'object' && Object.keys(raw.languages).length > 0)
        ? raw.languages
        : DEFAULT_LANGUAGES;
    for (const [k, v] of Object.entries(sourceLangMap)) {
        if (v && typeof v === 'object') {
            const key = k.trim().toLowerCase();
            languages[key] = {
                lt_code: String(v.lt_code || key).trim().toLowerCase(),
                hreflang: String(v.hreflang || key).trim(),
                name: String(v.name || key).trim(),
                dir: v.dir ? String(v.dir).trim().toLowerCase() : undefined
            };
        }
    }

    if (raw.sites !== undefined && !Array.isArray(raw.sites)) {
        throw new Error('配置文件中的 sites 必须为数组');
    }

    const sites = (raw.sites || [])
        .map((s, idx) => compileSiteConfig(s, languages, idx))
        .sort((a, b) => b.baseDomain.length - a.baseDomain.length);

    const apiUrl = String(process.env.TRANSLATION_API_URL || rawTranslation.apiUrl || '').trim();
    const apiKey = String(
        process.env.TRANSLATION_API_KEY ??
        process.env.TRANSLATION_API_TOKEN ??
        rawTranslation.apiKey ??
        ''
    ).trim();
    const model = String(process.env.TRANSLATION_MODEL || rawTranslation.model || '').trim();

    if (apiUrl) {
        try {
            new URL(apiUrl);
        } catch (e) {
            throw new Error(`翻译服务地址无效: ${apiUrl}`);
        }
    }

    const envDebug = parseBoolEnv(process.env.DEBUG);
    const debug = envDebug !== undefined
        ? envDebug
        : (rawServer.debug !== undefined ? Boolean(rawServer.debug) : process.env.NODE_ENV !== 'production');

    const port = Number(process.env.PORT || rawServer.port || 8080);

    const envAdminEnabled = parseBoolEnv(process.env.ADMIN_ENABLED);
    const adminEnabled = envAdminEnabled !== undefined
        ? envAdminEnabled
        : (rawAdmin.enabled !== undefined ? Boolean(rawAdmin.enabled) : true);
    const adminPort = Number(process.env.ADMIN_PORT || rawAdmin.port || 4000);
    const adminHost = String(process.env.ADMIN_HOST || rawAdmin.host || '0.0.0.0').trim();
    const adminPassword = String(process.env.ADMIN_PASSWORD ?? rawAdmin.password ?? '').trim();
    const adminSessionTtlMs = Math.max(60000, Number(rawAdmin.sessionTtlMs || 86400000));
    const maxLogLines = Math.max(50, Math.min(5000, Number(rawAdmin.maxLogLines || 500)));

    return {
        configPath,
        server: {
            port,
            debug,
            healthCheckPath: rawServer.healthCheckPath === false ? null : (rawServer.healthCheckPath || '/_proxy_health'),
            userAgent: rawServer.userAgent || DEFAULT_USER_AGENT,
            sourceTimeoutMs: Number(rawServer.sourceTimeoutMs || 15000),
            rejectUnauthorized: rawServer.rejectUnauthorized !== false,
            maxBodySize: rawServer.maxBodySize || '20mb'
        },
        admin: {
            enabled: adminEnabled,
            port: adminPort,
            host: adminHost,
            password: adminPassword,
            sessionTtlMs: adminSessionTtlMs,
            maxLogLines
        },
        translation: {
            apiUrl,
            apiKey,
            model,
            isHttps: apiUrl.startsWith('https://'),
            timeoutMs: Number(rawTranslation.timeoutMs || 90000),
            concurrency: Math.max(1, Number(rawTranslation.concurrency || 12)),
            maxCharChunk: Math.max(100, Number(rawTranslation.maxCharChunk || 1000)),
            maxItemsChunk: Math.max(1, Number(rawTranslation.maxItemsChunk || 1)),
            contextWindow: Math.max(1024, Number(rawTranslation.contextWindow || 4096)),
            temperature: rawTranslation.temperature !== undefined ? Number(rawTranslation.temperature) : 0,
            systemPrompt: String(rawTranslation.systemPrompt || '').trim(),
            promptTemplate: String(rawTranslation.promptTemplate || DEFAULT_PROMPT_TEMPLATE),
            extraHeaders: (rawTranslation.extraHeaders && typeof rawTranslation.extraHeaders === 'object')
                ? rawTranslation.extraHeaders
                : {}
        },
        cache: {
            dir: resolvePathFromBase(process.env.CACHE_DIR || rawCache.dir || './cache', configDir),
            correctionsFile: resolvePathFromBase(process.env.CORRECTIONS_FILE || rawCache.correctionsFile || './translation_corrections.json', configDir),
            cleanupThreshold: Number(rawCache.cleanupThreshold || 600000),
            maxPhraseLength: Number(rawCache.maxPhraseLength || 3000),
            saveIntervalMs: Number(rawCache.saveIntervalMs || 3600000)
        },
        sites,
        languages
    };
}

function loadInitialConfig() {
    const configPath = process.env.CONFIG_PATH
        ? path.resolve(process.env.CONFIG_PATH)
        : path.join(__dirname, 'config.json');

    if (!fsSync.existsSync(configPath)) {
        console.error(`${FG_RED}${BRIGHT}[FATAL] 未找到配置文件: ${configPath}${RESET}`);
        console.error(`${FG_YELLOW}请先复制 config.example.json 为 config.json 并填入你的域名和翻译服务器信息。${RESET}`);
        console.error(`${FG_YELLOW}如果使用 Docker / Portainer 部署，请确保已挂载 config.json 到容器内的 /app/config.json（或通过 CONFIG_PATH 指定路径）。${RESET}`);
        process.exit(1);
    }

    let raw;
    try {
        raw = JSON.parse(fsSync.readFileSync(configPath, 'utf-8'));
    } catch (e) {
        console.error(`${FG_RED}${BRIGHT}[FATAL] 配置文件 JSON 解析失败 (${configPath}): ${e.message}${RESET}`);
        process.exit(1);
    }

    try {
        const compiled = compileConfigFromRaw(raw, configPath);
        return { raw, compiled };
    } catch (e) {
        console.error(`${FG_RED}${BRIGHT}[FATAL] 配置校验失败: ${e.message}${RESET}`);
        process.exit(1);
    }
}

const initialLoaded = loadInitialConfig();
let RAW_CONFIG = initialLoaded.raw;
let CONFIG = initialLoaded.compiled;
DEBUG_MODE = CONFIG.server.debug;
MAX_LOG_LINES = CONFIG.admin.maxLogLines;

// -----------------------------------------------------------
// --- 连接池 ---
// -----------------------------------------------------------
const sourceHttpAgent = new http.Agent({ keepAlive: true });
let sourceHttpsAgent = new https.Agent({
    keepAlive: true,
    rejectUnauthorized: CONFIG.server.rejectUnauthorized
});
const translationHttpAgent = new http.Agent({ keepAlive: true, maxSockets: 64 });
const translationHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 64 });

async function saveAndReloadConfig(nextRaw) {
    const nextCompiled = compileConfigFromRaw(nextRaw, CONFIG.configPath);
    await fs.writeFile(CONFIG.configPath, JSON.stringify(nextRaw, null, 2) + '\n', 'utf-8');

    const prevRejectUnauth = CONFIG.server.rejectUnauthorized;
    RAW_CONFIG = nextRaw;
    CONFIG = nextCompiled;
    DEBUG_MODE = CONFIG.server.debug;
    MAX_LOG_LINES = CONFIG.admin.maxLogLines;

    if (prevRejectUnauth !== CONFIG.server.rejectUnauthorized) {
        sourceHttpsAgent = new https.Agent({
            keepAlive: true,
            rejectUnauthorized: CONFIG.server.rejectUnauthorized
        });
    }
    return CONFIG;
}

// -----------------------------------------------------------
// --- 缓存与纠错字典 (按语言脏标记增量定时持久化) ---
// -----------------------------------------------------------
let globalTranslationCache = {};
const dirtyLangs = new Set();
let translationCorrections = {};
let rawCorrectionsObject = {};

function normalizeCacheKey(text) {
    return text.trim().toLowerCase();
}

async function loadPhraseCache() {
    let loadedCount = 0;
    let failedCount = 0;
    try {
        await fs.mkdir(CONFIG.cache.dir, { recursive: true });
        const files = await fs.readdir(CONFIG.cache.dir);
        for (const file of files) {
            if (!file.endsWith('.json')) continue;
            const lang = file.slice(0, -5);
            const filePath = path.join(CONFIG.cache.dir, file);
            try {
                const data = await fs.readFile(filePath, 'utf-8');
                const parsed = JSON.parse(data);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    globalTranslationCache[lang] = parsed;
                    loadedCount++;
                } else {
                    failedCount++;
                    logWarn('SYS', `缓存文件 ${file} 结构无效（非对象），已跳过`);
                }
            } catch (fileErr) {
                failedCount++;
                logError('SYS', `加载缓存文件 ${file} 失败，已跳过: ${fileErr.message}`);
            }
        }
        const suffix = failedCount > 0 ? `，跳过损坏文件 ${failedCount} 个` : '';
        logInfo('SYS', `缓存加载完成: ${loadedCount} 种语言${suffix} (${CONFIG.cache.dir})`);
    } catch (e) {
        logError('SYS', '读取缓存目录失败: ' + e.message);
    }
}

async function savePhraseCache() {
    if (STATS.isSavingCache) {
        return { savedLangs: [], skipped: true, reason: '正在执行缓存写盘，请稍候' };
    }
    if (dirtyLangs.size === 0) {
        return { savedLangs: [], skipped: false };
    }

    STATS.isSavingCache = true;
    const langsToSave = Array.from(dirtyLangs);
    dirtyLangs.clear();

    const savedLangs = [];
    const failedLangs = [];
    let lastError = null;

    try {
        await fs.mkdir(CONFIG.cache.dir, { recursive: true });
        for (const lang of langsToSave) {
            const cache = globalTranslationCache[lang];
            if (!cache) continue;

            const keys = Object.keys(cache);
            if (keys.length > CONFIG.cache.cleanupThreshold) {
                const sorted = keys.sort((a, b) => (cache[a].c || 0) - (cache[b].c || 0));
                for (let i = 0; i < Math.floor(keys.length * 0.2); i++) {
                    delete cache[sorted[i]];
                }
            }

            const finalPath = path.join(CONFIG.cache.dir, `${lang}.json`);
            const tmpPath = path.join(CONFIG.cache.dir, `${lang}.json.tmp`);
            try {
                await fs.writeFile(tmpPath, JSON.stringify(cache), 'utf-8');
                await fs.rename(tmpPath, finalPath);
                savedLangs.push(lang);
            } catch (langErr) {
                failedLangs.push(lang);
                lastError = langErr;
                await fs.unlink(tmpPath).catch(() => {});
                logError('CACHE', `保存缓存文件 ${lang}.json 失败: ${langErr.message}`);
            }
        }

        if (failedLangs.length > 0) {
            failedLangs.forEach(lang => dirtyLangs.add(lang));
        }
        if (savedLangs.length > 0) {
            STATS.lastCacheSaveAt = Date.now();
            logInfo('CACHE', `缓存持久化成功 (本次更新 ${savedLangs.length} 种语言: ${savedLangs.join(', ')})`);
        }
        if (lastError) {
            throw lastError;
        }
        return { savedLangs, skipped: false };
    } catch (e) {
        if (savedLangs.length === 0 && failedLangs.length === 0) {
            langsToSave.forEach(lang => dirtyLangs.add(lang));
            logError('CACHE', '保存缓存失败: ' + e.message);
        }
        throw e;
    } finally {
        STATS.isSavingCache = false;
    }
}

function compileCorrectionsObject(raw) {
    const compiled = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('纠错字典必须为 JSON 对象');
    }
    for (const [k, v] of Object.entries(raw)) {
        if (v && typeof v === 'object' && !Array.isArray(v)) {
            const langKey = k.trim().toLowerCase();
            compiled[langKey] = {};
            for (const [subK, subV] of Object.entries(v)) {
                if (typeof subV === 'string') {
                    compiled[langKey][normalizeCacheKey(subK)] = subV;
                }
            }
        } else if (typeof v === 'string') {
            if (!compiled._global) compiled._global = {};
            compiled._global[normalizeCacheKey(k)] = v;
        }
    }
    return compiled;
}

async function loadCorrectionsFile() {
    try {
        const data = await fs.readFile(CONFIG.cache.correctionsFile, 'utf-8');
        const raw = JSON.parse(data);
        translationCorrections = compileCorrectionsObject(raw);
        rawCorrectionsObject = raw;
        logInfo('SYS', `人工纠错字典加载完成 (${CONFIG.cache.correctionsFile})`);
    } catch (e) {
        translationCorrections = {};
        rawCorrectionsObject = {};
        if (e.code !== 'ENOENT') {
            logWarn('SYS', `加载人工纠错字典失败: ${e.message}`);
        }
    }
}

async function saveCorrectionsFile(nextRaw) {
    const compiled = compileCorrectionsObject(nextRaw);
    await fs.writeFile(CONFIG.cache.correctionsFile, JSON.stringify(nextRaw, null, 2) + '\n', 'utf-8');
    rawCorrectionsObject = nextRaw;
    translationCorrections = compiled;
    logInfo('ADMIN', `人工纠错字典已更新并热生效 (${CONFIG.cache.correctionsFile})`);
}

function getCorrection(targetLang, normalizedKey) {
    if (translationCorrections[targetLang] && translationCorrections[targetLang][normalizedKey] !== undefined) {
        return translationCorrections[targetLang][normalizedKey];
    }
    if (translationCorrections._global && translationCorrections._global[normalizedKey] !== undefined) {
        return translationCorrections._global[normalizedKey];
    }
    return null;
}

// -----------------------------------------------------------
// --- OpenAI 兼容翻译 API 调用 ---
// -----------------------------------------------------------
function buildPrompt(text, targetName, sourceLangName, promptTemplate = CONFIG.translation.promptTemplate) {
    return String(promptTemplate || DEFAULT_PROMPT_TEMPLATE)
        .replace(/\{\{targetLanguage\}\}/g, targetName)
        .replace(/\{\{sourceLanguage\}\}/g, sourceLangName)
        .replace(/\{\{text\}\}/g, text);
}

async function callTranslationApi(textToTranslate, targetName, sourceLangName, overrideCfg = null) {
    const cfg = overrideCfg || CONFIG.translation;
    if (!cfg.apiUrl || !cfg.model) {
        throw new Error('尚未配置翻译服务 apiUrl 或 model，请在 config.json 或管理后台配置');
    }
    const prompt = buildPrompt(textToTranslate, targetName, sourceLangName, cfg.promptTemplate);

    const estimatedInputTokens = Math.ceil(prompt.length / 2) + 50;
    const contextWindow = Math.max(1024, Number(cfg.contextWindow || 4096));
    const dynamicMaxTokens = Math.max(512, contextWindow - estimatedInputTokens - 50);

    const headers = {
        'Content-Type': 'application/json',
        ...(cfg.extraHeaders && typeof cfg.extraHeaders === 'object' ? cfg.extraHeaders : {})
    };
    if (cfg.apiKey) {
        headers['Authorization'] = `Bearer ${cfg.apiKey}`;
    }

    const axiosConfig = {
        timeout: Number(cfg.timeoutMs || 90000),
        headers
    };

    if (String(cfg.apiUrl).startsWith('https://')) {
        axiosConfig.httpsAgent = translationHttpsAgent;
    } else {
        axiosConfig.httpAgent = translationHttpAgent;
    }

    const messages = [];
    if (cfg.systemPrompt) {
        messages.push({ role: 'system', content: cfg.systemPrompt });
    }
    messages.push({ role: 'user', content: prompt });

    const response = await axios.post(cfg.apiUrl, {
        model: cfg.model,
        messages,
        temperature: cfg.temperature !== undefined ? Number(cfg.temperature) : 0,
        max_tokens: dynamicMaxTokens
    }, axiosConfig);

    const content = response.data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) {
        throw new Error('翻译接口返回内容为空');
    }
    return content.trim();
}

async function translateSingleChunk(currentChunk, targetName, sourceLangName, requestTag) {
    try {
        STATS.phraseApiCalls++;
        const content = await callTranslationApi(currentChunk[0], targetName, sourceLangName);
        return [content];
    } catch (e) {
        STATS.apiErrors++;
        logError('API', `块翻译失败 (${requestTag}): ${e.message}`);
        return currentChunk;
    }
}

function chunkArray(texts, maxChar, maxItems) {
    const chunks = [];
    let curr = [];
    let currLen = 0;
    for (const t of texts) {
        if (curr.length > 0 && (currLen + t.length > maxChar || curr.length >= maxItems)) {
            chunks.push(curr);
            curr = [t];
            currLen = t.length;
        } else {
            curr.push(t);
            currLen += t.length;
        }
    }
    if (curr.length) chunks.push(curr);
    return chunks;
}

async function translateTexts(texts, targetLang, sourceLang, siteLanguages, requestTag) {
    if (!texts || texts.length === 0) return { translatedTexts: [], hasError: false };
    const targetName = CONFIG.languages[targetLang]?.name || siteLanguages[targetLang]?.name || targetLang;
    const sourceLangName = CONFIG.languages[sourceLang]?.name || siteLanguages[sourceLang]?.name || sourceLang;

    const textChunks = chunkArray(texts, CONFIG.translation.maxCharChunk, CONFIG.translation.maxItemsChunk);
    const results = new Array(textChunks.length);

    for (let i = 0; i < textChunks.length; i += CONFIG.translation.concurrency) {
        const batch = textChunks.slice(i, i + CONFIG.translation.concurrency);
        const batchResults = await Promise.all(
            batch.map((chunk) => translateSingleChunk(chunk, targetName, sourceLangName, requestTag))
        );
        for (let j = 0; j < batchResults.length; j++) {
            results[i + j] = batchResults[j];
        }
    }

    let allTranslatedTexts = [];
    let hasError = false;

    results.forEach((translated, i) => {
        const currentChunk = textChunks[i];
        if (translated && translated.length === currentChunk.length) {
            allTranslatedTexts = allTranslatedTexts.concat(translated);
        } else {
            const aligned = (translated || []).slice(0, currentChunk.length);
            while (aligned.length < currentChunk.length) aligned.push(currentChunk[aligned.length]);
            allTranslatedTexts = allTranslatedTexts.concat(aligned);
            hasError = true;
        }
    });

    return { translatedTexts: allTranslatedTexts, hasError };
}

// -----------------------------------------------------------
// --- 文本清洗与站点路由匹配 ---
// -----------------------------------------------------------
function splitWhitespace(rawText) {
    if (!rawText) return { leading: '', core: '', trailing: '' };
    const leadingMatch = rawText.match(/^\s*/);
    const trailingMatch = rawText.match(/\s*$/);
    const leading = leadingMatch ? leadingMatch[0] : '';
    const trailing = trailingMatch ? trailingMatch[0] : '';
    const core = rawText.trim();
    return { leading, core, trailing };
}

function shouldSkipText(txt) {
    if (!txt) return true;
    if (/^[\d\s.,()\-/:&%×|+=]+$/.test(txt)) return true;
    if (txt.length <= 2 && /^[a-zA-Z]+$/.test(txt)) return true;
    if (/[a-f0-9]{16,}/i.test(txt) && !/\s/.test(txt)) return true;
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(txt) || /^https?:\/\/\S+$/i.test(txt)) return true;
    return false;
}

function matchSiteAndLanguage(hostHeader) {
    if (!hostHeader) return null;
    const hostWithoutPort = hostHeader.split(':')[0].trim().toLowerCase();
    if (!hostWithoutPort) return null;

    for (const site of CONFIG.sites) {
        let subdomainPrefix = null;
        if (hostWithoutPort === site.baseDomain) {
            subdomainPrefix = '';
        } else if (hostWithoutPort.endsWith(`.${site.baseDomain}`)) {
            subdomainPrefix = hostWithoutPort.slice(0, -(site.baseDomain.length + 1));
        } else if (site.allowedHostMatchers.some(fn => fn(hostWithoutPort))) {
            subdomainPrefix = hostWithoutPort.split('.')[0];
        }

        if (subdomainPrefix !== null) {
            const langConfig = subdomainPrefix
                ? (site.languages[subdomainPrefix] || site.languages[subdomainPrefix.split('.')[0]] || null)
                : null;
            return { site, langConfig, hostWithoutPort };
        }
    }

    return null;
}

// -----------------------------------------------------------
// --- URL / srcset / Cookie / SEO 重写逻辑 ---
// -----------------------------------------------------------
const SKIP_URL_SCHEME_RE = /^(?:#|mailto:|tel:|javascript:|data:|blob:|about:)/i;

function rewriteUrlToProxy(rawUrl, site, host) {
    if (!rawUrl || typeof rawUrl !== 'string') return rawUrl;
    const trimmed = rawUrl.trim();
    if (!trimmed || SKIP_URL_SCHEME_RE.test(trimmed)) return rawUrl;

    if (/^(?:https?:)?\/\//i.test(trimmed)) {
        try {
            const parsed = new URL(trimmed.startsWith('//') ? `https:${trimmed}` : trimmed);
            if (site.rewriteDomainSet.has(parsed.hostname.toLowerCase())) {
                const rebuiltPath = (parsed.pathname || '/').replace(/^([^/])/, '/$1') + parsed.search + parsed.hash;
                return `//${host}${rebuiltPath}`;
            }
        } catch (e) {
            return rawUrl;
        }
        return rawUrl;
    }

    if (trimmed.startsWith('/')) {
        return `//${host}${trimmed}`;
    }

    return rawUrl;
}

function rewriteSrcset(srcset, site, host) {
    if (!srcset) return srcset;
    return srcset
        .split(',')
        .map(part => {
            const item = part.trim();
            if (!item) return item;
            const spaceIdx = item.search(/\s/);
            if (spaceIdx === -1) {
                return rewriteUrlToProxy(item, site, host);
            }
            const urlPart = item.slice(0, spaceIdx);
            const descriptor = item.slice(spaceIdx);
            return rewriteUrlToProxy(urlPart, site, host) + descriptor;
        })
        .join(', ');
}

function rewriteSetCookieHeaders(setCookieHeader, site, hostWithoutPort) {
    if (!setCookieHeader) return null;
    const list = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
    const isUnderBaseDomain = hostWithoutPort === site.baseDomain || hostWithoutPort.endsWith(`.${site.baseDomain}`);

    return list.map(cookie => {
        return cookie.replace(/;\s*Domain=([^;]+)/i, (match, domainVal) => {
            const cleanDomain = domainVal.trim().replace(/^\./, '').toLowerCase();
            if (site.rewriteDomainSet.has(cleanDomain) || cleanDomain === site.baseDomain) {
                return isUnderBaseDomain ? `; Domain=.${site.baseDomain}` : '';
            }
            return match;
        });
    });
}

const STRIPPED_RESPONSE_HEADERS = new Set([
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailers',
    'transfer-encoding',
    'upgrade',
    'content-encoding',
    'content-length'
]);

function applyResponseHeaders(res, upstreamHeaders, site, hostWithoutPort, isHtml) {
    for (const [key, value] of Object.entries(upstreamHeaders || {})) {
        const lower = key.toLowerCase();
        if (STRIPPED_RESPONSE_HEADERS.has(lower)) continue;
        if (isHtml && lower === 'etag') continue;

        if (lower === 'set-cookie') {
            if (site.forwardCookies) {
                const rewritten = rewriteSetCookieHeaders(value, site, hostWithoutPort);
                if (rewritten) res.setHeader('Set-Cookie', rewritten);
            }
            continue;
        }

        if (value !== undefined) {
            res.setHeader(key, value);
        }
    }
}

function resolvePublicProtocol(site, req) {
    if (site.publicProtocol === 'auto') {
        const forwarded = req.headers['x-forwarded-proto'];
        if (typeof forwarded === 'string' && forwarded.trim()) {
            return forwarded.split(',')[0].trim().toLowerCase();
        }
        return req.protocol || 'https';
    }
    return site.publicProtocol;
}

function applySeoTags($, site, host, reqUrl, langConfig, req) {
    const protocol = resolvePublicProtocol(site, req);
    const sourceLangConfig = site.languages[site.sourceLang] || CONFIG.languages[site.sourceLang];
    const sourceHreflang = sourceLangConfig ? sourceLangConfig.hreflang : site.sourceLang;
    const currentHreflang = langConfig ? langConfig.hreflang : sourceHreflang;

    $('html').attr('lang', currentHreflang);
    if (site.autoRtl && langConfig && langConfig.dir === 'rtl') {
        $('html').attr('dir', 'rtl');
    }

    let canonicalPath = reqUrl;
    const $existingCanonical = $('link[rel="canonical"]').first();
    if ($existingCanonical.length && $existingCanonical.attr('href')) {
        try {
            const parsed = new URL($existingCanonical.attr('href'), `${protocol}://${site.primaryHost}`);
            canonicalPath = parsed.pathname + parsed.search;
        } catch (e) {
            // 解析失败保留 reqUrl
        }
    }

    const $head = $('head');
    if (!$head.length) return;

    const selfCanonicalUrl = `${protocol}://${host}${canonicalPath}`;
    if ($existingCanonical.length) {
        $existingCanonical.attr('href', selfCanonicalUrl);
    } else {
        $head.append(`\n<link rel="canonical" href="${selfCanonicalUrl}" />`);
    }

    const $ogUrl = $('meta[property="og:url"]').first();
    if ($ogUrl.length) {
        $ogUrl.attr('content', selfCanonicalUrl);
    }

    $('link[rel="alternate"][hreflang]').remove();

    const hreflangTags = [
        `<link rel="alternate" hreflang="${sourceHreflang}" href="${protocol}://${site.primaryHost}${canonicalPath}" />`,
        `<link rel="alternate" hreflang="x-default" href="${protocol}://${site.primaryHost}${canonicalPath}" />`
    ];

    for (const [subdomain, cfg] of Object.entries(site.languages)) {
        if (subdomain === site.sourceLang || cfg.lt_code === site.sourceLang) continue;
        hreflangTags.push(
            `<link rel="alternate" hreflang="${cfg.hreflang}" href="${protocol}://${subdomain}.${site.baseDomain}${canonicalPath}" />`
        );
    }

    $head.append(`\n${hreflangTags.join('\n')}\n`);
}

// -----------------------------------------------------------
// --- 翻译代理 Express 应用 (默认端口 8080) ---
// -----------------------------------------------------------
const app = express();
app.disable('x-powered-by');
app.use(express.raw({ type: '*/*', limit: CONFIG.server.maxBodySize }));

if (CONFIG.server.healthCheckPath) {
    app.get(CONFIG.server.healthCheckPath, (req, res) => {
        res.json({
            status: 'ok',
            sites: CONFIG.sites.map(s => ({
                name: s.name,
                baseDomain: s.baseDomain,
                sourceLang: s.sourceLang
            })),
            cachedLanguages: Object.keys(globalTranslationCache).length
        });
    });
}

app.all(/.*/, async (req, res) => {
    const startTs = Date.now();
    const requestTag = getRequestTag(req.originalUrl);
    const host = req.headers.host;
    const matched = matchSiteAndLanguage(host);

    STATS.totalRequests++;

    if (!matched) {
        logWarn('PROXY', `403 ${host || '(no-host)'} ${req.method} ${requestTag} (未配置域名)`);
        return res.status(403).send('Forbidden: Domain not configured');
    }

    const { site, langConfig, hostWithoutPort } = matched;

    if (!site.allowProxyMethods && req.method !== 'GET' && req.method !== 'HEAD') {
        logWarn('PROXY', `405 ${host} ${req.method} ${requestTag}`);
        return res.status(405).send('Method Not Allowed');
    }

    const targetLangCode = langConfig ? langConfig.lt_code : site.sourceLang;
    const isIgnoredPath = site.ignorePaths.some(p => req.originalUrl.startsWith(p));
    const shouldTranslate = (targetLangCode !== site.sourceLang) && !isIgnoredPath;

    try {
        const upstreamHeaders = {
            'User-Agent': CONFIG.server.userAgent
        };
        if (req.headers['accept']) {
            upstreamHeaders['Accept'] = req.headers['accept'];
        }
        if (site.forwardCookies && req.headers['cookie']) {
            upstreamHeaders['Cookie'] = req.headers['cookie'];
        }
        const hasBody = !['GET', 'HEAD'].includes(req.method) && Buffer.isBuffer(req.body) && req.body.length > 0;
        if (hasBody && req.headers['content-type']) {
            upstreamHeaders['Content-Type'] = req.headers['content-type'];
        }
        Object.assign(upstreamHeaders, site.sourceHeaders);

        const upstreamConfig = {
            method: req.method,
            url: site.sourceUrl + req.originalUrl,
            responseType: 'arraybuffer',
            headers: upstreamHeaders,
            timeout: CONFIG.server.sourceTimeoutMs,
            maxRedirects: 0,
            validateStatus: () => true
        };

        if (site.isHttpsSource) {
            upstreamConfig.httpsAgent = sourceHttpsAgent;
        } else {
            upstreamConfig.httpAgent = sourceHttpAgent;
        }

        if (hasBody) {
            upstreamConfig.data = req.body;
        }

        const response = await axios(upstreamConfig);

        if (response.status >= 300 && response.status < 400 && response.headers['location']) {
            if (site.forwardCookies && response.headers['set-cookie']) {
                const rewrittenCookies = rewriteSetCookieHeaders(response.headers['set-cookie'], site, hostWithoutPort);
                if (rewrittenCookies) res.setHeader('Set-Cookie', rewrittenCookies);
            }

            const loc = response.headers['location'];
            let finalLoc = loc;
            try {
                const targetUrlObj = new URL(loc, site.sourceUrl + req.originalUrl);
                const targetPath = targetUrlObj.pathname + targetUrlObj.search + targetUrlObj.hash;
                const shouldRewriteLoc = !targetUrlObj.hostname || site.rewriteDomainSet.has(targetUrlObj.hostname.toLowerCase());
                finalLoc = shouldRewriteLoc ? `//${host}${targetPath}` : loc;
            } catch (e) {
                finalLoc = loc;
            }
            logInfo('PROXY', `${response.status} ${host} ${req.method} ${requestTag} -> ${finalLoc} (${Date.now() - startTs}ms)`);
            return res.redirect(response.status, finalLoc);
        }

        const contentType = response.headers['content-type'] || '';
        const responseIsHtml = contentType.toLowerCase().includes('text/html');

        if (responseIsHtml && req.method !== 'HEAD') {
            const $ = cheerio.load(Buffer.from(response.data).toString('utf-8'), { decodeEntities: false });
            let pageCacheHits = 0;
            let pageApiItems = 0;

            if (shouldTranslate) {
                STATS.translatedPages++;
                if (!globalTranslationCache[targetLangCode]) {
                    globalTranslationCache[targetLangCode] = {};
                }
                const cache = globalTranslationCache[targetLangCode];

                const queue = [];
                const nodeGroups = [];
                const pendingMap = new Map();

                const enqueueOrResolve = (rawText, applyFn) => {
                    const { leading, core, trailing } = splitWhitespace(rawText);
                    if (!core || shouldSkipText(core)) return;

                    const k = normalizeCacheKey(core);

                    const corrected = getCorrection(targetLangCode, k);
                    if (corrected !== null) {
                        STATS.phraseCorrectionHits++;
                        pageCacheHits++;
                        applyFn(leading + corrected + trailing);
                        return;
                    }

                    if (cache[k]) {
                        const entry = cache[k];
                        const translatedText = entry.t || entry;
                        STATS.phraseCacheHits++;
                        pageCacheHits++;
                        applyFn(leading + translatedText + trailing);
                        if (entry.c !== undefined) entry.c++;
                        return;
                    }

                    if (pendingMap.has(k)) {
                        const idx = pendingMap.get(k);
                        nodeGroups[idx].push({ leading, trailing, applyFn });
                        return;
                    }

                    const newIdx = queue.length;
                    pendingMap.set(k, newIdx);
                    queue.push(core);
                    nodeGroups.push([{ leading, trailing, applyFn }]);
                };

                const title = $('title');
                const tText = title.text();
                if (tText && tText.trim() && !title.closest('.notranslate, [data-no-translate]').length) {
                    enqueueOrResolve(tText, (finalStr) => title.text(finalStr));
                }

                const metaSelectors = [
                    'meta[name="description"]',
                    'meta[name="keywords"]',
                    'meta[property="og:title"]',
                    'meta[property="og:description"]',
                    'meta[name="twitter:title"]',
                    'meta[name="twitter:description"]'
                ];
                $(metaSelectors.join(', ')).each((i, el) => {
                    const $el = $(el);
                    if ($el.closest('.notranslate, [data-no-translate]').length) return;
                    const content = $el.attr('content');
                    if (content && content.trim()) {
                        enqueueOrResolve(content, (finalStr) => $el.attr('content', finalStr));
                    }
                });

                $('[alt], [title], [placeholder]').each((i, el) => {
                    const $el = $(el);
                    if ($el.closest('.notranslate, [data-no-translate]').length) return;
                    ['alt', 'title', 'placeholder'].forEach(attrName => {
                        const attrVal = $el.attr(attrName);
                        if (attrVal && attrVal.trim()) {
                            enqueueOrResolve(attrVal, (finalStr) => $el.attr(attrName, finalStr));
                        }
                    });
                });

                $('input[type="submit"][value], input[type="button"][value]').each((i, el) => {
                    const $el = $(el);
                    if ($el.closest('.notranslate, [data-no-translate]').length) return;
                    const val = $el.attr('value');
                    if (val && val.trim()) {
                        enqueueOrResolve(val, (finalStr) => $el.attr('value', finalStr));
                    }
                });

                $('body').find('*').contents().each((i, el) => {
                    if (el.type === 'text') {
                        const parent = $(el).parent().prop('tagName')?.toLowerCase();
                        if (site.skipTagsSet.has(parent)) return;
                        if ($(el).closest('.notranslate, [data-no-translate]').length) return;

                        enqueueOrResolve(el.data, (finalStr) => {
                            el.data = finalStr;
                        });
                    }
                });

                pageApiItems = queue.length;
                if (queue.length > 0) {
                    const { translatedTexts } = await translateTexts(
                        queue,
                        targetLangCode,
                        site.sourceLang,
                        site.languages,
                        requestTag
                    );
                    translatedTexts.forEach((t, i) => {
                        if (t && typeof t === 'string') {
                            const targets = nodeGroups[i];
                            const original = queue[i];

                            const isDirty = (original.length < 3 && t.length > 8) ||
                                            t.includes('[object Object]') ||
                                            t.includes('undefined') ||
                                            (original === ',' && t !== ',') ||
                                            (original === ')' && t !== ')');

                            if (!isDirty) {
                                for (const nodeObj of targets) {
                                    nodeObj.applyFn(nodeObj.leading + t + nodeObj.trailing);
                                }

                                if (t.trim().toLowerCase() !== original.trim().toLowerCase()) {
                                    if (original.length <= CONFIG.cache.maxPhraseLength) {
                                        cache[normalizeCacheKey(original)] = { t, c: targets.length };
                                        dirtyLangs.add(targetLangCode);
                                    }
                                }
                            } else {
                                logWarn('CACHE', `拦截到脏数据: "${original}" -> "${t}"`);
                            }
                        }
                    });
                }
            }

            $('[src], [href], form[action]').each((i, el) => {
                const $el = $(el);
                if ($el.closest('.notranslate, [data-no-translate]').length) return;

                ['src', 'href', 'action'].forEach(attr => {
                    const val = $el.attr(attr);
                    if (val) {
                        const rewritten = rewriteUrlToProxy(val, site, host);
                        if (rewritten && rewritten !== val) {
                            $el.attr(attr, rewritten);
                        }
                    }
                });
            });

            $('[srcset]').each((i, el) => {
                const $el = $(el);
                if ($el.closest('.notranslate, [data-no-translate]').length) return;
                const val = $el.attr('srcset');
                if (val) {
                    $el.attr('srcset', rewriteSrcset(val, site, host));
                }
            });

            if (site.seo && !isIgnoredPath) {
                applySeoTags($, site, host, req.originalUrl, langConfig, req);
            }

            applyResponseHeaders(res, response.headers, site, hostWithoutPort, true);
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            const elapsed = Date.now() - startTs;
            const statSuffix = shouldTranslate
                ? ` [${targetLangCode} cache:${pageCacheHits} api:${pageApiItems} ${elapsed}ms]`
                : ` [pass ${elapsed}ms]`;
            logInfo('PROXY', `${response.status} ${host} ${req.method} ${requestTag}${statSuffix}`, shouldTranslate);
            return res.status(response.status).send($.html());
        }

        applyResponseHeaders(res, response.headers, site, hostWithoutPort, false);
        logInfo('PROXY', `${response.status} ${host} ${req.method} ${requestTag} [asset ${Date.now() - startTs}ms]`);
        return res.status(response.status).send(response.data);
    } catch (e) {
        STATS.proxyErrors++;
        logError('PROXY', `502 ${host} ${req.method} ${requestTag} (${site.baseDomain}): ${e.message}`);
        return res.status(502).send(`Proxy Error: ${e.message}`);
    }
});

// -----------------------------------------------------------
// --- 管理后台 (独立端口 + 密码登录 + 实时日志 + 热配置) ---
// -----------------------------------------------------------
const ADMIN_COOKIE_NAME = 'tp_admin_session';
const adminSessions = new Map();
const loginAttempts = new Map();

function maskSecret(secret) {
    if (!secret) return '';
    const str = String(secret);
    if (str.length <= 8) return '****';
    return `${str.slice(0, 4)}****${str.slice(-4)}`;
}

function timingSafeCompare(a, b) {
    const hashA = crypto.createHash('sha256').update(String(a || '')).digest();
    const hashB = crypto.createHash('sha256').update(String(b || '')).digest();
    return crypto.timingSafeEqual(hashA, hashB);
}

function parseCookies(cookieHeader) {
    const out = {};
    if (!cookieHeader) return out;
    for (const part of cookieHeader.split(';')) {
        const idx = part.indexOf('=');
        if (idx > 0) {
            const k = part.slice(0, idx).trim();
            const v = part.slice(idx + 1).trim();
            try {
                out[k] = decodeURIComponent(v);
            } catch (e) {
                out[k] = v;
            }
        }
    }
    return out;
}

function getClientIp(req) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) {
        return xff.split(',')[0].trim();
    }
    return req.socket?.remoteAddress || 'unknown';
}

function isRateLimited(ip) {
    const rec = loginAttempts.get(ip);
    if (!rec) return false;
    if (Date.now() > rec.resetAt) {
        loginAttempts.delete(ip);
        return false;
    }
    return rec.count >= 10;
}

function recordFailedLogin(ip) {
    const now = Date.now();
    const rec = loginAttempts.get(ip);
    if (!rec || now > rec.resetAt) {
        loginAttempts.set(ip, { count: 1, resetAt: now + 15 * 60 * 1000 });
    } else {
        rec.count++;
    }
}

function isAdminAuthenticated(req) {
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies[ADMIN_COOKIE_NAME];
    if (!token) return false;
    const session = adminSessions.get(token);
    if (!session) return false;
    if (Date.now() > session.expiresAt) {
        adminSessions.delete(token);
        return false;
    }
    return true;
}

function requireAdminAuth(req, res, next) {
    if (!isAdminAuthenticated(req)) {
        return res.status(401).json({ error: '未登录或会话已过期' });
    }
    return next();
}

function createAdminApp() {
    const adminApp = express();
    adminApp.disable('x-powered-by');
    adminApp.use(express.json({ limit: '5mb' }));
    adminApp.use('/images', express.static(path.join(__dirname, 'images'), { maxAge: '7d' }));

    adminApp.get('/', (req, res) => {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.send(renderAdminHtml());
    });

    adminApp.get('/api/me', (req, res) => {
        res.json({ authenticated: isAdminAuthenticated(req) });
    });

    adminApp.post('/api/login', (req, res) => {
        const ip = getClientIp(req);
        if (isRateLimited(ip)) {
            logWarn('ADMIN', `登录触发频率限制 (IP: ${ip})`);
            return res.status(429).json({ error: '登录失败次数过多，请 15 分钟后再试' });
        }

        const password = String(req.body?.password || '');
        if (!password || !timingSafeCompare(password, CONFIG.admin.password)) {
            recordFailedLogin(ip);
            logWarn('ADMIN', `后台登录密码错误 (IP: ${ip})`);
            return res.status(401).json({ error: '密码错误' });
        }

        loginAttempts.delete(ip);
        const token = crypto.randomBytes(32).toString('hex');
        const ttl = CONFIG.admin.sessionTtlMs;
        adminSessions.set(token, { expiresAt: Date.now() + ttl, createdAt: Date.now(), ip });

        const isSecure = req.secure || String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https';
        const cookieParts = [
            `${ADMIN_COOKIE_NAME}=${encodeURIComponent(token)}`,
            'HttpOnly',
            'SameSite=Lax',
            'Path=/',
            `Max-Age=${Math.floor(ttl / 1000)}`
        ];
        if (isSecure) cookieParts.push('Secure');
        res.setHeader('Set-Cookie', cookieParts.join('; '));

        logInfo('ADMIN', `管理员登录成功 (IP: ${ip})`);
        return res.json({ ok: true });
    });

    adminApp.post('/api/logout', (req, res) => {
        const cookies = parseCookies(req.headers.cookie);
        const token = cookies[ADMIN_COOKIE_NAME];
        if (token) adminSessions.delete(token);
        res.setHeader('Set-Cookie', `${ADMIN_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
        return res.json({ ok: true });
    });

    // 状态总览
    adminApp.get('/api/status', requireAdminAuth, (req, res) => {
        const mem = process.memoryUsage();
        let totalPhrases = 0;
        const langStats = Object.entries(globalTranslationCache).map(([lang, map]) => {
            const count = map ? Object.keys(map).length : 0;
            totalPhrases += count;
            return {
                lang,
                name: CONFIG.languages[lang]?.name || lang,
                count,
                dirty: dirtyLangs.has(lang)
            };
        }).sort((a, b) => b.count - a.count);

        const totalHits = STATS.phraseCacheHits + STATS.phraseCorrectionHits;
        const totalLookups = totalHits + STATS.phraseApiCalls;
        const hitRate = totalLookups > 0 ? Number(((totalHits / totalLookups) * 100).toFixed(1)) : 0;

        res.json({
            uptimeMs: Date.now() - STATS.startedAt,
            memory: {
                rssMb: Number((mem.rss / 1024 / 1024).toFixed(1)),
                heapUsedMb: Number((mem.heapUsed / 1024 / 1024).toFixed(1)),
                heapTotalMb: Number((mem.heapTotal / 1024 / 1024).toFixed(1))
            },
            stats: {
                ...STATS,
                hitRate,
                totalPhrases,
                cachedLanguages: langStats.length,
                dirtyLanguages: Array.from(dirtyLangs)
            },
            server: {
                proxyPort: CONFIG.server.port,
                adminPort: CONFIG.admin.port,
                debug: DEBUG_MODE,
                configPath: CONFIG.configPath,
                sitesCount: CONFIG.sites.length,
                model: CONFIG.translation.model,
                apiUrl: CONFIG.translation.apiUrl
            },
            langStats
        });
    });

    // 快捷操作
    adminApp.post('/api/actions/save-cache', requireAdminAuth, async (req, res) => {
        try {
            const result = await savePhraseCache();
            if (result.skipped) {
                return res.status(409).json({ error: result.reason });
            }
            const msg = result.savedLangs.length > 0
                ? `已落盘 ${result.savedLangs.length} 种语言: ${result.savedLangs.join(', ')}`
                : '当前没有新增变更的缓存需要保存';
            return res.json({ ok: true, savedLangs: result.savedLangs, message: msg });
        } catch (e) {
            return res.status(500).json({ error: `保存缓存失败: ${e.message}` });
        }
    });

    adminApp.post('/api/actions/reload-corrections', requireAdminAuth, async (req, res) => {
        await loadCorrectionsFile();
        return res.json({ ok: true, message: '人工纠错字典已重新加载' });
    });

    adminApp.post('/api/actions/toggle-debug', requireAdminAuth, async (req, res) => {
        try {
            const nextDebug = req.body?.debug !== undefined ? Boolean(req.body.debug) : !DEBUG_MODE;
            const nextRaw = JSON.parse(JSON.stringify(RAW_CONFIG));
            nextRaw.server = nextRaw.server || {};
            nextRaw.server.debug = nextDebug;
            await saveAndReloadConfig(nextRaw);
            logInfo('ADMIN', `调试日志模式已切换为: ${DEBUG_MODE ? '开启' : '关闭'}`);
            return res.json({ ok: true, debug: DEBUG_MODE });
        } catch (e) {
            return res.status(500).json({ error: e.message });
        }
    });

    // 实时日志 SSE 流与最近日志快照
    adminApp.get('/api/logs/recent', requireAdminAuth, (req, res) => {
        const limit = Math.min(MAX_LOG_LINES, Math.max(1, Number(req.query.limit || 200)));
        res.json({ logs: logBuffer.slice(-limit) });
    });

    adminApp.get('/api/logs/stream', requireAdminAuth, (req, res) => {
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        if (typeof res.flushHeaders === 'function') res.flushHeaders();

        const historyCount = Math.min(MAX_LOG_LINES, Math.max(0, Number(req.query.history || 200)));
        const initialLogs = historyCount > 0 ? logBuffer.slice(-historyCount) : [];
        res.write(`event: init\ndata: ${JSON.stringify(initialLogs)}\n\n`);

        logSseClients.add(res);
        const heartbeat = setInterval(() => {
            try {
                res.write(': ping\n\n');
            } catch (e) {
                clearInterval(heartbeat);
                logSseClients.delete(res);
            }
        }, 25000);

        req.on('close', () => {
            clearInterval(heartbeat);
            logSseClients.delete(res);
        });
    });

    // 配置读取（脱敏）
    adminApp.get('/api/config', requireAdminAuth, (req, res) => {
        const rawT = RAW_CONFIG.translation || {};
        const effectiveApiKey = CONFIG.translation.apiKey;
        res.json({
            sites: RAW_CONFIG.sites || [],
            translation: {
                apiUrl: CONFIG.translation.apiUrl,
                apiKeyMasked: maskSecret(effectiveApiKey),
                hasApiKey: Boolean(effectiveApiKey),
                model: CONFIG.translation.model,
                timeoutMs: CONFIG.translation.timeoutMs,
                concurrency: CONFIG.translation.concurrency,
                maxCharChunk: CONFIG.translation.maxCharChunk,
                maxItemsChunk: CONFIG.translation.maxItemsChunk,
                contextWindow: CONFIG.translation.contextWindow,
                temperature: CONFIG.translation.temperature,
                systemPrompt: CONFIG.translation.systemPrompt,
                promptTemplate: CONFIG.translation.promptTemplate,
                extraHeaders: rawT.extraHeaders || {}
            },
            languages: CONFIG.languages,
            envOverrides: {
                apiUrl: Boolean(process.env.TRANSLATION_API_URL),
                apiKey: Boolean(process.env.TRANSLATION_API_KEY || process.env.TRANSLATION_API_TOKEN),
                model: Boolean(process.env.TRANSLATION_MODEL)
            }
        });
    });

    // 保存站点配置并热生效
    adminApp.put('/api/sites', requireAdminAuth, async (req, res) => {
        try {
            const sites = req.body?.sites;
            if (!Array.isArray(sites)) {
                return res.status(400).json({ error: 'sites 必须为数组' });
            }
            const nextRaw = JSON.parse(JSON.stringify(RAW_CONFIG));
            nextRaw.sites = sites;
            await saveAndReloadConfig(nextRaw);
            logInfo('ADMIN', `站点配置已保存并热生效 (共 ${CONFIG.sites.length} 个站点${CONFIG.sites.length ? ': ' + CONFIG.sites.map(s => s.baseDomain).join(', ') : ''})`);
            return res.json({ ok: true, sites: RAW_CONFIG.sites });
        } catch (e) {
            return res.status(400).json({ error: e.message });
        }
    });

    // 保存翻译服务配置并热生效
    adminApp.put('/api/translation', requireAdminAuth, async (req, res) => {
        try {
            const input = req.body || {};
            const nextRaw = JSON.parse(JSON.stringify(RAW_CONFIG));
            const prevT = nextRaw.translation || {};

            const nextT = {
                ...prevT,
                apiUrl: String(input.apiUrl ?? prevT.apiUrl ?? '').trim(),
                model: String(input.model ?? prevT.model ?? '').trim(),
                timeoutMs: Number(input.timeoutMs ?? prevT.timeoutMs ?? 90000),
                concurrency: Number(input.concurrency ?? prevT.concurrency ?? 12),
                maxCharChunk: Number(input.maxCharChunk ?? prevT.maxCharChunk ?? 1000),
                maxItemsChunk: Number(input.maxItemsChunk ?? prevT.maxItemsChunk ?? 1),
                contextWindow: Number(input.contextWindow ?? prevT.contextWindow ?? 4096),
                temperature: input.temperature !== undefined ? Number(input.temperature) : (prevT.temperature ?? 0),
                systemPrompt: String(input.systemPrompt ?? prevT.systemPrompt ?? ''),
                promptTemplate: String(input.promptTemplate ?? prevT.promptTemplate ?? DEFAULT_PROMPT_TEMPLATE),
                extraHeaders: (input.extraHeaders && typeof input.extraHeaders === 'object' && !Array.isArray(input.extraHeaders))
                    ? input.extraHeaders
                    : (prevT.extraHeaders || {})
            };

            // 仅当明确传入新密钥或要求清空时才覆盖 apiKey
            if (input.clearApiKey === true) {
                nextT.apiKey = '';
            } else if (typeof input.apiKey === 'string' && input.apiKey.trim() !== '') {
                nextT.apiKey = input.apiKey.trim();
            }

            nextRaw.translation = nextT;
            await saveAndReloadConfig(nextRaw);
            logInfo('ADMIN', `翻译服务配置已保存并热生效 (${CONFIG.translation.model} @ ${CONFIG.translation.apiUrl})`);
            return res.json({
                ok: true,
                apiKeyMasked: maskSecret(CONFIG.translation.apiKey),
                hasApiKey: Boolean(CONFIG.translation.apiKey)
            });
        } catch (e) {
            return res.status(400).json({ error: e.message });
        }
    });

    // 一键测试翻译连通性
    adminApp.post('/api/translation/test', requireAdminAuth, async (req, res) => {
        const start = Date.now();
        try {
            const body = req.body || {};
            const text = String(body.text || 'Hello, welcome to our website!').trim();
            const targetLang = String(body.targetLang || 'zh').trim().toLowerCase();
            const targetName = CONFIG.languages[targetLang]?.name || targetLang;

            const testCfg = {
                ...CONFIG.translation,
                apiUrl: String(body.apiUrl || CONFIG.translation.apiUrl).trim(),
                model: String(body.model || CONFIG.translation.model).trim(),
                apiKey: body.clearApiKey === true
                    ? ''
                    : (typeof body.apiKey === 'string' && body.apiKey.trim() ? body.apiKey.trim() : CONFIG.translation.apiKey),
                systemPrompt: body.systemPrompt !== undefined ? String(body.systemPrompt) : CONFIG.translation.systemPrompt,
                promptTemplate: body.promptTemplate ? String(body.promptTemplate) : CONFIG.translation.promptTemplate,
                temperature: body.temperature !== undefined ? Number(body.temperature) : CONFIG.translation.temperature,
                timeoutMs: Math.min(30000, Number(body.timeoutMs || CONFIG.translation.timeoutMs || 30000))
            };

            const translated = await callTranslationApi(text, targetName, 'auto', testCfg);
            const latencyMs = Date.now() - start;
            logInfo('ADMIN', `翻译连通性测试成功 (${testCfg.model}, ${latencyMs}ms): "${text}" -> "${translated}"`);
            return res.json({ ok: true, original: text, translated, latencyMs, model: testCfg.model });
        } catch (e) {
            const latencyMs = Date.now() - start;
            logWarn('ADMIN', `翻译连通性测试失败 (${latencyMs}ms): ${e.message}`);
            return res.status(502).json({ error: `测试失败: ${e.message}`, latencyMs });
        }
    });

    // 人工纠错字典读写
    adminApp.get('/api/corrections', requireAdminAuth, (req, res) => {
        res.json({ corrections: rawCorrectionsObject });
    });

    adminApp.put('/api/corrections', requireAdminAuth, async (req, res) => {
        try {
            const next = req.body?.corrections;
            await saveCorrectionsFile(next);
            return res.json({ ok: true, corrections: rawCorrectionsObject });
        } catch (e) {
            return res.status(400).json({ error: e.message });
        }
    });

    // 缓存搜索 / 单条修改 / 单条删除
    adminApp.get('/api/cache/search', requireAdminAuth, (req, res) => {
        const lang = String(req.query.lang || '').trim().toLowerCase();
        const q = String(req.query.q || '').trim().toLowerCase();
        const limit = Math.min(200, Math.max(1, Number(req.query.limit || 50)));

        if (!lang || !globalTranslationCache[lang]) {
            return res.json({ lang, totalInLang: 0, matchedCount: 0, items: [] });
        }

        const cache = globalTranslationCache[lang];
        const allKeys = Object.keys(cache);
        const items = [];
        let matchedCount = 0;

        for (let i = 0; i < allKeys.length; i++) {
            const k = allKeys[i];
            const entry = cache[k];
            const val = typeof entry === 'string' ? entry : (entry?.t || '');
            const hits = typeof entry === 'object' && entry !== null ? (entry.c || 0) : 0;

            if (!q || k.includes(q) || String(val).toLowerCase().includes(q)) {
                matchedCount++;
                if (items.length < limit) {
                    items.push({ key: k, translation: String(val), hits });
                }
            }
        }

        return res.json({
            lang,
            dirty: dirtyLangs.has(lang),
            totalInLang: allKeys.length,
            matchedCount,
            items
        });
    });

    adminApp.put('/api/cache/entry', requireAdminAuth, (req, res) => {
        const lang = String(req.body?.lang || '').trim().toLowerCase();
        const key = normalizeCacheKey(String(req.body?.key || ''));
        const translation = String(req.body?.translation || '').trim();

        if (!lang || !key || !translation) {
            return res.status(400).json({ error: 'lang、key、translation 均不能为空' });
        }
        if (!globalTranslationCache[lang]) {
            globalTranslationCache[lang] = {};
        }
        const existing = globalTranslationCache[lang][key];
        const prevCount = (existing && typeof existing === 'object' && existing.c) ? existing.c : 1;
        globalTranslationCache[lang][key] = { t: translation, c: prevCount };
        dirtyLangs.add(lang);

        logInfo('ADMIN', `更新缓存词条 [${lang}] "${key.slice(0, 40)}" -> "${translation.slice(0, 40)}"`);
        return res.json({ ok: true });
    });

    adminApp.delete('/api/cache/entry', requireAdminAuth, (req, res) => {
        const lang = String(req.body?.lang || '').trim().toLowerCase();
        const key = normalizeCacheKey(String(req.body?.key || ''));

        if (!lang || !key) {
            return res.status(400).json({ error: 'lang 和 key 不能为空' });
        }
        if (globalTranslationCache[lang] && globalTranslationCache[lang][key] !== undefined) {
            delete globalTranslationCache[lang][key];
            dirtyLangs.add(lang);
            logInfo('ADMIN', `删除缓存词条 [${lang}] "${key.slice(0, 50)}"`);
            return res.json({ ok: true, deleted: true });
        }
        return res.json({ ok: true, deleted: false });
    });

    return adminApp;
}

function renderAdminHtml() {
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Translation Proxy 管理后台</title>
<style>
  :root {
    --bg: #0f172a; --panel: #1e293b; --panel-2: #162033; --border: #334155;
    --text: #e2e8f0; --muted: #94a3b8; --primary: #3b82f6; --primary-h: #2563eb;
    --green: #22c55e; --yellow: #eab308; --red: #ef4444; --cyan: #06b6d4;
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--text); font-size: 14px; }
  .hidden { display: none !important; }
  button { cursor: pointer; border: 1px solid var(--border); background: #263449; color: var(--text); padding: 7px 14px; border-radius: 6px; font-size: 13px; transition: .15s; }
  button:hover { background: #334155; }
  button.primary { background: var(--primary); border-color: var(--primary); color: #fff; }
  button.primary:hover { background: var(--primary-h); }
  button.danger { background: rgba(239,68,68,.15); border-color: rgba(239,68,68,.5); color: #fca5a5; }
  button.danger:hover { background: rgba(239,68,68,.3); }
  button:disabled { opacity: .5; cursor: not-allowed; }
  input, select, textarea { width: 100%; background: #0b1220; border: 1px solid var(--border); color: var(--text); padding: 8px 10px; border-radius: 6px; font-size: 13px; font-family: inherit; }
  input:focus, select:focus, textarea:focus { outline: none; border-color: var(--primary); }
  label { display: block; font-size: 12px; color: var(--muted); margin-bottom: 4px; }
  .login-wrap { min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 20px; }
  .login-card { width: 100%; max-width: 380px; background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 28px; box-shadow: 0 20px 50px rgba(0,0,0,.4); }
  .login-card h1 { margin: 0 0 6px; font-size: 20px; }
  .login-card p { margin: 0 0 20px; color: var(--muted); font-size: 13px; }
  .layout { display: flex; min-height: 100vh; }
  .sidebar { width: 210px; background: var(--panel-2); border-right: 1px solid var(--border); padding: 16px 12px; display: flex; flex-direction: column; flex-shrink: 0; }
  .brand { font-weight: 700; font-size: 15px; padding: 6px 10px 16px; border-bottom: 1px solid var(--border); margin-bottom: 12px; color: #fff; }
  .brand span { display: block; font-size: 11px; font-weight: 400; color: var(--muted); margin-top: 2px; }
  .nav-btn { width: 100%; text-align: left; background: transparent; border: none; padding: 10px 12px; border-radius: 8px; margin-bottom: 4px; color: var(--muted); font-size: 13px; }
  .nav-btn:hover { background: rgba(255,255,255,.05); color: var(--text); }
  .nav-btn.active { background: rgba(59,130,246,.18); color: #93c5fd; font-weight: 600; }
  .sidebar-footer { margin-top: auto; padding-top: 12px; border-top: 1px solid var(--border); }
  .main { flex: 1; padding: 22px 26px; overflow-x: auto; max-width: 100%; }
  .page-header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 18px; flex-wrap: wrap; gap: 10px; }
  .page-header h2 { margin: 0; font-size: 18px; }
  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(185px, 1fr)); gap: 12px; margin-bottom: 18px; }
  .card { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; }
  .card .k { font-size: 12px; color: var(--muted); margin-bottom: 6px; }
  .card .v { font-size: 22px; font-weight: 700; color: #fff; }
  .card .sub { font-size: 11px; color: var(--muted); margin-top: 4px; }
  .box { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 16px; margin-bottom: 16px; }
  .box h3 { margin: 0 0 12px; font-size: 14px; color: #fff; }
  .row { display: flex; gap: 12px; flex-wrap: wrap; align-items: center; }
  .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 12px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 9px 10px; border-bottom: 1px solid var(--border); vertical-align: middle; }
  th { color: var(--muted); font-weight: 600; font-size: 12px; }
  .badge { display: inline-block; padding: 2px 7px; border-radius: 999px; font-size: 11px; font-weight: 600; }
  .b-green { background: rgba(34,197,94,.16); color: #86efac; }
  .b-yellow { background: rgba(234,179,8,.16); color: #fde047; }
  .b-red { background: rgba(239,68,68,.18); color: #fca5a5; }
  .b-blue { background: rgba(59,130,246,.18); color: #93c5fd; }
  .terminal { background: #050911; border: 1px solid #1f2937; border-radius: 8px; height: 64vh; overflow-y: auto; padding: 12px; font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 12px; line-height: 1.55; }
  .log-line { white-space: pre-wrap; word-break: break-all; padding: 1px 0; }
  .log-time { color: #64748b; margin-right: 6px; }
  .log-tag { color: #38bdf8; margin-right: 6px; font-weight: 600; }
  .log-INFO { color: #4ade80; }
  .log-WARN { color: #facc15; }
  .log-ERROR { color: #f87171; }
  .dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; margin-right: 6px; }
  .dot-on { background: var(--green); box-shadow: 0 0 8px var(--green); }
  .dot-off { background: var(--red); }
  .modal-bg { position: fixed; inset: 0; background: rgba(0,0,0,.65); display: flex; align-items: center; justify-content: center; padding: 16px; z-index: 50; }
  .modal { width: 100%; max-width: 720px; max-height: 90vh; overflow-y: auto; background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 20px; }
  .toast { position: fixed; right: 20px; bottom: 20px; background: #1e293b; border: 1px solid var(--border); color: #fff; padding: 10px 16px; border-radius: 8px; box-shadow: 0 10px 30px rgba(0,0,0,.45); z-index: 99; max-width: 420px; }
  .toast.ok { border-left: 4px solid var(--green); }
  .toast.err { border-left: 4px solid var(--red); }
  .chk { display: flex; align-items: center; gap: 6px; font-size: 13px; color: var(--text); cursor: pointer; }
  .chk input { width: auto; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; }
  .lang-flag { width: 18px; height: 18px; object-fit: contain; vertical-align: middle; border-radius: 2px; flex-shrink: 0; }
  .lang-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; margin-bottom: 6px; }
  .lang-toolbar .mini-btn { padding: 3px 8px; font-size: 11px; }
  .lang-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(152px, 1fr)); gap: 6px; max-height: 220px; overflow-y: auto; padding: 8px; background: #0b1220; border: 1px solid var(--border); border-radius: 8px; }
  .lang-opt { display: flex; align-items: center; gap: 6px; padding: 6px 8px; margin: 0; border-radius: 6px; border: 1px solid transparent; background: rgba(30,41,59,.55); color: var(--text); font-size: 12px; cursor: pointer; user-select: none; transition: .12s; }
  .lang-opt:hover { background: rgba(51,65,85,.75); border-color: var(--border); }
  .lang-opt.checked { background: rgba(59,130,246,.2); border-color: var(--primary); color: #fff; }
  .lang-opt input { width: auto; margin: 0; flex-shrink: 0; }
  .lang-opt .lang-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
  .lang-opt .lang-code { font-size: 10px; color: var(--muted); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  .lang-chip { display: inline-flex; align-items: center; gap: 4px; padding: 2px 6px; margin: 2px 4px 2px 0; background: #0b1220; border: 1px solid var(--border); border-radius: 5px; font-size: 11px; }
  .lang-inline { display: inline-flex; align-items: center; gap: 6px; }
  @media (max-width: 760px) {
    .layout { flex-direction: column; }
    .sidebar { width: 100%; flex-direction: row; flex-wrap: wrap; align-items: center; gap: 4px; }
    .brand { border-bottom: none; margin: 0 12px 0 0; padding: 4px; }
    .nav-btn { width: auto; padding: 6px 10px; margin: 0; }
    .sidebar-footer { margin: 0 0 0 auto; padding: 0; border: none; }
  }
</style>
</head>
<body>

<div id="loginView" class="login-wrap hidden">
  <div class="login-card">
    <h1>Translation Proxy</h1>
    <p>请输入管理后台密码以继续</p>
    <form id="loginForm">
      <div style="margin-bottom:14px;">
        <label>管理员密码</label>
        <input id="loginPassword" type="password" autocomplete="current-password" placeholder="输入 admin.password 或 ADMIN_PASSWORD" required />
      </div>
      <div id="loginError" style="color:#fca5a5;font-size:12px;margin-bottom:12px;" class="hidden"></div>
      <button type="submit" class="primary" style="width:100%;padding:10px;">登录</button>
    </form>
  </div>
</div>

<div id="appView" class="layout hidden">
  <aside class="sidebar">
    <div class="brand">Translation Proxy<span>多语言反代管理后台</span></div>
    <button class="nav-btn active" data-tab="dashboard">状态总览</button>
    <button class="nav-btn" data-tab="logs">实时日志</button>
    <button class="nav-btn" data-tab="sites">站点管理</button>
    <button class="nav-btn" data-tab="translation">翻译服务</button>
    <button class="nav-btn" data-tab="corrections">人工纠错</button>
    <button class="nav-btn" data-tab="cache">缓存管理</button>
    <div class="sidebar-footer">
      <button id="logoutBtn" style="width:100%;">退出登录</button>
    </div>
  </aside>

  <main class="main">
    <!-- Dashboard -->
    <section id="tab-dashboard" class="tab-sec">
      <div class="page-header">
        <h2>状态总览</h2>
        <div class="row">
          <button id="btnToggleDebug">切换调试日志</button>
          <button id="btnReloadCorr">重载纠错字典</button>
          <button id="btnSaveCache" class="primary">立即保存缓存到磁盘</button>
          <button id="btnRefreshDash">刷新</button>
        </div>
      </div>
      <div class="cards" id="dashCards"></div>
      <div class="box">
        <h3>运行信息</h3>
        <div id="dashMeta" class="mono" style="color:var(--muted);line-height:1.8;"></div>
      </div>
      <div class="box">
        <h3>各语种内存缓存分布</h3>
        <div style="overflow-x:auto;">
          <table>
            <thead><tr><th>语言代码</th><th>名称</th><th>词条数</th><th>状态</th></tr></thead>
            <tbody id="dashLangTable"></tbody>
          </table>
        </div>
      </div>
    </section>

    <!-- Live Logs -->
    <section id="tab-logs" class="tab-sec hidden">
      <div class="page-header">
        <h2>实时日志 <span id="logStatus" style="font-size:12px;font-weight:400;margin-left:8px;color:var(--muted);"><span class="dot dot-off"></span>未连接</span></h2>
        <div class="row">
          <select id="logLevelFilter" style="width:110px;">
            <option value="ALL">全部级别</option>
            <option value="INFO">仅 INFO</option>
            <option value="WARN">仅 WARN</option>
            <option value="ERROR">仅 ERROR</option>
          </select>
          <input id="logSearchFilter" placeholder="关键词 / 域名 / 标签过滤..." style="width:210px;" />
          <label class="chk" style="margin:0;"><input id="logAutoScroll" type="checkbox" checked />自动滚动</label>
          <button id="btnLogPause">暂停</button>
          <button id="btnLogClear">清屏</button>
        </div>
      </div>
      <div id="logTerminal" class="terminal"></div>
    </section>

    <!-- Sites -->
    <section id="tab-sites" class="tab-sec hidden">
      <div class="page-header">
        <h2>站点管理</h2>
        <button id="btnAddSite" class="primary">+ 新增站点</button>
      </div>
      <div class="box" style="overflow-x:auto;">
        <table>
          <thead><tr><th>名称</th><th>根域名</th><th>源语言</th><th>回源地址</th><th>启用语种</th><th>选项</th><th>操作</th></tr></thead>
          <tbody id="sitesTable"></tbody>
        </table>
      </div>
    </section>

    <!-- Translation -->
    <section id="tab-translation" class="tab-sec hidden">
      <div class="page-header">
        <h2>翻译服务配置</h2>
      </div>
      <div id="envOverrideWarn" class="box hidden" style="border-color:var(--yellow);color:#fde047;font-size:12px;"></div>
      <div class="box">
        <form id="transForm">
          <div class="grid-2">
            <div><label>API 地址 (OpenAI 兼容)</label><input id="tApiUrl" required /></div>
            <div><label>模型名称 (model)</label><input id="tModel" required /></div>
            <div><label>API Key (留空则保留原密钥)</label><input id="tApiKey" type="password" placeholder="已保存密钥已脱敏，留空不修改" /></div>
            <div style="display:flex;align-items:flex-end;padding-bottom:6px;"><label class="chk"><input id="tClearKey" type="checkbox" />清空 API Key（无鉴权本地节点如 Ollama）</label></div>
            <div><label>单页并发数 (concurrency)</label><input id="tConcurrency" type="number" min="1" /></div>
            <div><label>单次请求超时 ms (timeoutMs)</label><input id="tTimeout" type="number" min="1000" /></div>
            <div><label>单块最大字符 (maxCharChunk)</label><input id="tMaxChar" type="number" min="100" /></div>
            <div><label>上下文长度 (contextWindow)</label><input id="tCtxWin" type="number" min="1024" /></div>
            <div><label>采样温度 (temperature)</label><input id="tTemp" type="number" step="0.1" min="0" max="2" /></div>
            <div><label>单块条数 (maxItemsChunk)</label><input id="tMaxItems" type="number" min="1" /></div>
          </div>
          <div style="margin-top:12px;"><label>System Prompt（可选）</label><textarea id="tSysPrompt" rows="2"></textarea></div>
          <div style="margin-top:12px;"><label>Prompt 模板（支持 {{targetLanguage}} / {{sourceLanguage}} / {{text}}）</label><textarea id="tPromptTpl" rows="3"></textarea></div>
          <div class="row" style="margin-top:14px;">
            <button type="submit" class="primary">保存并热生效</button>
          </div>
        </form>
      </div>
      <div class="box">
        <h3>一键测试翻译连通性</h3>
        <div class="grid-2">
          <div><label>测试原文</label><input id="testText" value="Welcome to our multilingual website!" /></div>
          <div><label>目标语言</label><select id="testLang"></select></div>
        </div>
        <div class="row" style="margin-top:12px;">
          <button id="btnTestTrans" class="primary">发送测试请求</button>
        </div>
        <div id="testResult" class="mono hidden" style="margin-top:12px;padding:10px;background:#0b1220;border:1px solid var(--border);border-radius:6px;"></div>
      </div>
    </section>

    <!-- Corrections -->
    <section id="tab-corrections" class="tab-sec hidden">
      <div class="page-header">
        <h2>人工纠错字典</h2>
        <div class="row">
          <button id="btnToggleCorrJson">切换 JSON 编辑</button>
          <button id="btnSaveCorr" class="primary">保存并热生效</button>
        </div>
      </div>
      <div id="corrTableWrap">
        <div class="box">
          <h3>新增纠错词条</h3>
          <div class="grid-2">
            <div><label>目标语言代码（如 zh / ja / _global）</label><input id="corrLang" value="zh" /></div>
            <div><label>原文（忽略大小写）</label><input id="corrSrc" placeholder="例如：Example Brand" /></div>
            <div><label>指定译文</label><input id="corrDst" placeholder="例如：示例品牌" /></div>
            <div style="display:flex;align-items:flex-end;"><button id="btnAddCorr" class="primary">添加到列表</button></div>
          </div>
        </div>
        <div class="box" style="overflow-x:auto;">
          <table>
            <thead><tr><th>语言</th><th>原文</th><th>指定译文</th><th>操作</th></tr></thead>
            <tbody id="corrTable"></tbody>
          </table>
        </div>
      </div>
      <div id="corrJsonWrap" class="box hidden">
        <label>原始 translation_corrections.json</label>
        <textarea id="corrJsonText" rows="16" class="mono"></textarea>
      </div>
    </section>

    <!-- Cache -->
    <section id="tab-cache" class="tab-sec hidden">
      <div class="page-header">
        <h2>内存缓存查改删</h2>
        <button id="btnSaveCache2" class="primary">将修改落盘保存</button>
      </div>
      <div class="box">
        <div class="row">
          <select id="cacheLangSel" style="width:180px;"></select>
          <input id="cacheQuery" placeholder="输入原文或译文关键词检索（最多返回前 80 条）..." style="flex:1;min-width:220px;" />
          <button id="btnSearchCache" class="primary">搜索</button>
        </div>
        <div id="cacheMeta" style="margin-top:10px;font-size:12px;color:var(--muted);"></div>
      </div>
      <div class="box" style="overflow-x:auto;">
        <table>
          <thead><tr><th style="width:36%;">原文 Key</th><th style="width:44%;">当前译文</th><th>命中次数</th><th>操作</th></tr></thead>
          <tbody id="cacheTable"></tbody>
        </table>
      </div>
    </section>
  </main>
</div>

<!-- Site Edit Modal -->
<div id="siteModal" class="modal-bg hidden">
  <div class="modal">
    <div class="page-header" style="margin-bottom:12px;">
      <h2 id="siteModalTitle">编辑站点</h2>
      <button id="btnCloseSiteModal">关闭</button>
    </div>
    <form id="siteForm">
      <input type="hidden" id="sIdx" />
      <div class="grid-2">
        <div><label>站点名称</label><input id="sName" placeholder="My Website" /></div>
        <div><label>根域名 (baseDomain) *</label><input id="sBaseDomain" required placeholder="example.com" /></div>
        <div><label>主站域名 (primaryHost)</label><input id="sPrimaryHost" placeholder="www.example.com" /></div>
        <div><label>回源地址 (sourceUrl) *</label><input id="sSourceUrl" required placeholder="https://www.example.com" /></div>
        <div><label>源站语言 (sourceLang)</label>
          <div style="display:flex;align-items:center;gap:8px;">
            <img id="sSourceLangFlag" class="lang-flag" style="width:24px;height:24px;" src="/images/lang/24/en.png" alt="" onerror="this.hidden=true" />
            <input id="sSourceLang" value="en" />
          </div>
        </div>
        <div><label>公开协议 (publicProtocol)</label>
          <select id="sProtocol"><option value="https">https</option><option value="http">http</option><option value="auto">auto</option></select>
        </div>
      </div>
      <div class="grid-2" style="margin-top:10px;">
        <div><label>需重写域名 (rewriteDomains，逗号分隔)</label><input id="sRewriteDomains" placeholder="example.com, www.example.com" /></div>
        <div><label>忽略路径前缀 (ignorePaths，逗号分隔)</label><input id="sIgnorePaths" placeholder="/admin, /api" /></div>
        <div><label>跳过标签 (skipTags，逗号分隔)</label><input id="sSkipTags" placeholder="script, style, noscript, textarea, template" /></div>
        <div><label>子域名别名 (subdomainAliases，如 cn=zh, tw=zt, jp=ja)</label><input id="sSubdomainAliases" placeholder="cn=zh, tw=zt, jp=ja" /></div>
      </div>
      <div style="margin-top:12px;">
        <div class="lang-toolbar">
          <label style="margin:0;">启用语种 (enabledLanguages) <span id="sLangSummary" class="badge b-blue" style="margin-left:6px;">全部语种</span></label>
          <div class="row" style="gap:6px;">
            <button type="button" class="mini-btn" id="btnLangAllMode">全部语种（清空勾选）</button>
            <button type="button" class="mini-btn" id="btnLangSelectAll">全选</button>
            <button type="button" class="mini-btn" id="btnLangInvert">反选</button>
          </div>
        </div>
        <div id="sLangGrid" class="lang-grid"></div>
        <div style="font-size:11px;color:var(--muted);margin-top:4px;">不勾选任何语种 = 启用全部语种；勾选指定语种 = 仅启用所选语种。</div>
      </div>
      <div style="margin-top:10px;">
        <label>自定义回源请求头 (sourceHeaders JSON，例如 {"Host":"www.example.com"})</label>
        <textarea id="sSourceHeaders" rows="2" class="mono">{}</textarea>
      </div>
      <div class="row" style="margin-top:12px;">
        <label class="chk"><input id="sSeo" type="checkbox" checked />自动注入 SEO/hreflang</label>
        <label class="chk"><input id="sCookies" type="checkbox" checked />透传与重写 Cookie</label>
        <label class="chk"><input id="sMethods" type="checkbox" checked />允许 POST 等非 GET 请求</label>
        <label class="chk"><input id="sRtl" type="checkbox" />RTL 语种自动设 dir="rtl"</label>
      </div>
      <div class="row" style="margin-top:16px;justify-content:flex-end;">
        <button type="button" id="btnCancelSiteModal">取消</button>
        <button type="submit" class="primary">保存站点并热生效</button>
      </div>
    </form>
  </div>
</div>

<div id="toast" class="toast hidden"></div>

<script>
const $ = (id) => document.getElementById(id);
let state = { sites: [], languages: {}, corrections: {}, corrRows: [], cacheItems: [], corrJsonMode: false, logSource: null, logPaused: false, logs: [] };

function esc(s) {
  return String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}
function toast(msg, isErr = false) {
  const el = $('toast');
  el.textContent = msg;
  el.className = 'toast ' + (isErr ? 'err' : 'ok');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.add('hidden'), 3500);
}
function langIconHtml(code, size = 18) {
  const c = String(code || '').trim().toLowerCase();
  if (!c) return '';
  return '<img class="lang-flag" style="width:' + size + 'px;height:' + size + 'px;" src="/images/lang/24/' + encodeURIComponent(c) + '.png" alt="" onerror="this.hidden=true" />';
}
function updateSourceLangFlag() {
  const c = $('sSourceLang').value.trim().toLowerCase();
  const img = $('sSourceLangFlag');
  if (!c) { img.hidden = true; return; }
  img.hidden = false;
  img.src = '/images/lang/24/' + encodeURIComponent(c) + '.png';
}
$('sSourceLang').addEventListener('input', updateSourceLangFlag);

function updateLangSummary() {
  const chks = Array.from(document.querySelectorAll('#sLangGrid .s-lang-chk'));
  let checkedCount = 0;
  chks.forEach(cb => {
    cb.closest('.lang-opt').classList.toggle('checked', cb.checked);
    if (cb.checked) checkedCount++;
  });
  const badge = $('sLangSummary');
  if (checkedCount === 0) {
    badge.className = 'badge b-green';
    badge.textContent = '全部语种 (未限制)';
  } else {
    badge.className = 'badge b-blue';
    badge.textContent = '已选 ' + checkedCount + ' / ' + chks.length + ' 种';
  }
}

function renderSiteLangCheckboxes(selectedList, aliasesObj) {
  const selectedSet = new Set((Array.isArray(selectedList) ? selectedList : []).map(x => String(x).trim().toLowerCase()).filter(Boolean));
  const aliasMap = (aliasesObj && typeof aliasesObj === 'object') ? aliasesObj : {};
  const entries = [];

  for (const code of selectedSet) {
    if (!state.languages[code]) {
      const mapped = typeof aliasMap[code] === 'string' ? aliasMap[code].toLowerCase() : '';
      const iconCode = mapped || code;
      const baseName = state.languages[mapped]?.name || code;
      entries.push({ code, name: mapped ? (baseName + ' (别名)') : code, iconCode });
    }
  }
  for (const [code, cfg] of Object.entries(state.languages)) {
    entries.push({ code, name: cfg.name || code, iconCode: code });
  }

  $('sLangGrid').innerHTML = entries.map(item => {
    const isChecked = selectedSet.has(item.code);
    return '<label class="lang-opt' + (isChecked ? ' checked' : '') + '">' +
      '<input type="checkbox" class="s-lang-chk" value="' + esc(item.code) + '"' + (isChecked ? ' checked' : '') + ' />' +
      langIconHtml(item.iconCode, 18) +
      '<span class="lang-name" title="' + esc(item.name) + '">' + esc(item.name) + '</span>' +
      '<span class="lang-code">' + esc(item.code) + '</span>' +
      '</label>';
  }).join('');

  document.querySelectorAll('#sLangGrid .s-lang-chk').forEach(cb => {
    cb.addEventListener('change', updateLangSummary);
  });
  updateLangSummary();
}

$('btnLangAllMode').addEventListener('click', () => {
  document.querySelectorAll('#sLangGrid .s-lang-chk').forEach(cb => { cb.checked = false; });
  updateLangSummary();
});
$('btnLangSelectAll').addEventListener('click', () => {
  document.querySelectorAll('#sLangGrid .s-lang-chk').forEach(cb => { cb.checked = true; });
  updateLangSummary();
});
$('btnLangInvert').addEventListener('click', () => {
  document.querySelectorAll('#sLangGrid .s-lang-chk').forEach(cb => { cb.checked = !cb.checked; });
  updateLangSummary();
});

function fmtUptime(ms) {
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return (d ? d + '天 ' : '') + h + '时 ' + m + '分 ' + sec + '秒';
}

async function api(url, opts = {}) {
  const r = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined
  });
  if (r.status === 401 && url !== '/api/login') {
    showLogin();
    throw new Error('会话已过期，请重新登录');
  }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || '请求失败 (' + r.status + ')');
  return data;
}

function showLogin() {
  stopLogStream();
  $('appView').classList.add('hidden');
  $('loginView').classList.remove('hidden');
  $('loginPassword').focus();
}
function showApp() {
  $('loginView').classList.add('hidden');
  $('appView').classList.remove('hidden');
  loadDashboard();
  loadConfig();
}

// Auth
$('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('loginError').classList.add('hidden');
  try {
    await api('/api/login', { method: 'POST', body: { password: $('loginPassword').value } });
    $('loginPassword').value = '';
    showApp();
  } catch (err) {
    $('loginError').textContent = err.message;
    $('loginError').classList.remove('hidden');
  }
});
$('logoutBtn').addEventListener('click', async () => {
  await api('/api/logout', { method: 'POST' }).catch(() => {});
  showLogin();
});

// Tabs
document.querySelectorAll('.nav-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    const tab = btn.dataset.tab;
    document.querySelectorAll('.nav-btn').forEach(b => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.tab-sec').forEach(sec => sec.classList.toggle('hidden', sec.id !== 'tab-' + tab));
    if (tab === 'dashboard') loadDashboard();
    if (tab === 'logs') startLogStream(); else stopLogStream();
    if (tab === 'sites' || tab === 'translation') loadConfig();
    if (tab === 'corrections') loadCorrections();
    if (tab === 'cache') initCacheTab();
  });
});

// Dashboard
async function loadDashboard() {
  try {
    const d = await api('/api/status');
    $('dashCards').innerHTML = [
      ['运行时长', fmtUptime(d.uptimeMs), '代理端口 :' + d.server.proxyPort + ' / 后台 :' + d.server.adminPort],
      ['代理请求总数', d.stats.totalRequests.toLocaleString(), '已翻译页面: ' + d.stats.translatedPages.toLocaleString()],
      ['短语缓存命中率', d.stats.hitRate + '%', '命中 ' + (d.stats.phraseCacheHits + d.stats.phraseCorrectionHits).toLocaleString() + ' / API ' + d.stats.phraseApiCalls.toLocaleString()],
      ['内存缓存总词条', d.stats.totalPhrases.toLocaleString(), d.stats.cachedLanguages + ' 种语言，待落盘 ' + d.stats.dirtyLanguages.length + ' 种'],
      ['进程内存 (RSS)', d.memory.rssMb + ' MB', 'Heap: ' + d.memory.heapUsedMb + ' / ' + d.memory.heapTotalMb + ' MB'],
      ['异常计数', (d.stats.apiErrors + d.stats.proxyErrors), 'API 失败 ' + d.stats.apiErrors + ' / 回源失败 ' + d.stats.proxyErrors]
    ].map(([k, v, sub]) => '<div class="card"><div class="k">' + esc(k) + '</div><div class="v">' + esc(v) + '</div><div class="sub">' + esc(sub) + '</div></div>').join('');

    $('dashMeta').innerHTML =
      '配置文件: ' + esc(d.server.configPath) + '<br>' +
      '翻译模型: ' + (d.server.model ? (esc(d.server.model) + ' (' + esc(d.server.apiUrl) + ')') : '<span class="badge b-yellow">尚未配置，请前往「翻译服务」填写</span>') + '<br>' +
      '调试日志: ' + (d.server.debug ? '<span class="badge b-green">开启</span>' : '<span class="badge b-blue">关闭</span>') +
      ' &nbsp;|&nbsp; 上次落盘: ' + (d.stats.lastCacheSaveAt ? new Date(d.stats.lastCacheSaveAt).toLocaleString() : '本次启动后尚未落盘');

    $('dashLangTable').innerHTML = d.langStats.length
      ? d.langStats.map(x => '<tr><td class="mono"><span class="lang-inline">' + langIconHtml(x.lang, 18) + esc(x.lang) + '</span></td><td>' + esc(x.name) + '</td><td>' + x.count.toLocaleString() + '</td><td>' + (x.dirty ? '<span class="badge b-yellow">有新增未落盘</span>' : '<span class="badge b-green">已同步</span>') + '</td></tr>').join('')
      : '<tr><td colspan="4" style="color:var(--muted);">暂无缓存数据</td></tr>';
  } catch (err) { toast(err.message, true); }
}

async function doSaveCache() {
  try {
    const r = await api('/api/actions/save-cache', { method: 'POST' });
    toast(r.message || '保存成功');
    loadDashboard();
  } catch (err) { toast(err.message, true); }
}
$('btnSaveCache').addEventListener('click', doSaveCache);
$('btnSaveCache2').addEventListener('click', doSaveCache);
$('btnRefreshDash').addEventListener('click', loadDashboard);
$('btnReloadCorr').addEventListener('click', async () => {
  try { const r = await api('/api/actions/reload-corrections', { method: 'POST' }); toast(r.message); }
  catch (err) { toast(err.message, true); }
});
$('btnToggleDebug').addEventListener('click', async () => {
  try { const r = await api('/api/actions/toggle-debug', { method: 'POST', body: {} }); toast('调试日志已' + (r.debug ? '开启' : '关闭')); loadDashboard(); }
  catch (err) { toast(err.message, true); }
});

// Live Logs (SSE)
function formatLogLineHtml(entry) {
  return '<div class="log-line"><span class="log-time">' + esc(entry.time) + '</span>' +
    '<span class="log-tag">[' + esc(entry.tag) + ']</span>' +
    '<span class="log-' + esc(entry.level) + '">' + esc(entry.level) + ': ' + esc(entry.message) + '</span></div>';
}
function matchesLogFilter(entry) {
  const lv = $('logLevelFilter').value;
  if (lv !== 'ALL' && entry.level !== lv) return false;
  const kw = $('logSearchFilter').value.trim().toLowerCase();
  if (!kw) return true;
  return (entry.tag + ' ' + entry.level + ' ' + entry.message).toLowerCase().includes(kw);
}
function renderAllLogs() {
  const term = $('logTerminal');
  term.innerHTML = state.logs.filter(matchesLogFilter).map(formatLogLineHtml).join('');
  if ($('logAutoScroll').checked) term.scrollTop = term.scrollHeight;
}
function appendLogEntry(entry) {
  state.logs.push(entry);
  if (state.logs.length > 1000) state.logs.shift();
  if (state.logPaused || !matchesLogFilter(entry)) return;
  const term = $('logTerminal');
  term.insertAdjacentHTML('beforeend', formatLogLineHtml(entry));
  if ($('logAutoScroll').checked) term.scrollTop = term.scrollHeight;
}
function setLogStatus(connected, text) {
  $('logStatus').innerHTML = '<span class="dot ' + (connected ? 'dot-on' : 'dot-off') + '"></span>' + esc(text);
}
function startLogStream() {
  if (state.logSource) return;
  setLogStatus(false, '连接中...');
  const es = new EventSource('/api/logs/stream?history=250');
  state.logSource = es;
  es.addEventListener('init', (e) => {
    setLogStatus(true, '实时连接中');
    state.logs = JSON.parse(e.data || '[]');
    renderAllLogs();
  });
  es.onmessage = (e) => {
    setLogStatus(true, '实时连接中');
    try { appendLogEntry(JSON.parse(e.data)); } catch {}
  };
  es.onerror = () => { setLogStatus(false, '断开，正在重连...'); };
}
function stopLogStream() {
  if (state.logSource) {
    state.logSource.close();
    state.logSource = null;
    setLogStatus(false, '已断开');
  }
}
$('logLevelFilter').addEventListener('change', renderAllLogs);
$('logSearchFilter').addEventListener('input', renderAllLogs);
$('btnLogPause').addEventListener('click', () => {
  state.logPaused = !state.logPaused;
  $('btnLogPause').textContent = state.logPaused ? '继续' : '暂停';
  if (!state.logPaused) renderAllLogs();
});
$('btnLogClear').addEventListener('click', () => { state.logs = []; $('logTerminal').innerHTML = ''; });

// Config (Sites + Translation)
async function loadConfig() {
  try {
    const d = await api('/api/config');
    state.sites = d.sites || [];
    state.languages = d.languages || {};
    renderSitesTable();
    fillTranslationForm(d.translation, d.envOverrides);
    populateLangSelects();
  } catch (err) { toast(err.message, true); }
}

function populateLangSelects() {
  const opts = Object.entries(state.languages).map(([k, v]) => '<option value="' + esc(k) + '">' + esc(k + ' - ' + v.name) + '</option>').join('');
  if (!$('testLang').innerHTML) { $('testLang').innerHTML = opts; $('testLang').value = state.languages.zh ? 'zh' : Object.keys(state.languages)[0]; }
  const prevCacheLang = $('cacheLangSel').value;
  $('cacheLangSel').innerHTML = opts;
  if (prevCacheLang && state.languages[prevCacheLang]) $('cacheLangSel').value = prevCacheLang;
  else if (state.languages.zh) $('cacheLangSel').value = 'zh';
}

function renderSitesTable() {
  if (!state.sites.length) {
    $('sitesTable').innerHTML = '<tr><td colspan="7" style="color:var(--muted);text-align:center;padding:24px;">尚未配置任何站点，请点击右上角「+ 新增站点」开始配置。</td></tr>';
    return;
  }
  $('sitesTable').innerHTML = state.sites.map((s, idx) => {
    const aliases = (s.subdomainAliases && typeof s.subdomainAliases === 'object') ? s.subdomainAliases : {};
    let langsHtml = '<span class="badge b-green">全部语种</span>';
    if (Array.isArray(s.enabledLanguages) && s.enabledLanguages.length) {
      const shown = s.enabledLanguages.slice(0, 6);
      const chips = shown.map(code => {
        const k = String(code).trim().toLowerCase();
        const iconKey = typeof aliases[k] === 'string' ? aliases[k].toLowerCase() : k;
        return '<span class="lang-chip">' + langIconHtml(iconKey, 15) + '<span class="mono">' + esc(k) + '</span></span>';
      }).join('');
      const extra = s.enabledLanguages.length > 6 ? '<span class="badge b-blue">+' + (s.enabledLanguages.length - 6) + '</span>' : '';
      langsHtml = chips + extra;
    }
    const aliasText = formatAliases(s.subdomainAliases);
    const flags = [
      s.seo !== false ? '<span class="badge b-green">SEO</span>' : '',
      s.forwardCookies !== false ? '<span class="badge b-blue">Cookie</span>' : '',
      s.autoRtl ? '<span class="badge b-yellow">RTL</span>' : ''
    ].filter(Boolean).join(' ');
    return '<tr>' +
      '<td><strong>' + esc(s.name || s.baseDomain) + '</strong></td>' +
      '<td class="mono">' + esc(s.baseDomain) + '<div style="font-size:11px;color:var(--muted);">主站: ' + esc(s.primaryHost || 'www.' + s.baseDomain) + '</div></td>' +
      '<td class="mono"><span class="lang-inline">' + langIconHtml(s.sourceLang || 'en', 16) + esc(s.sourceLang || 'en') + '</span></td>' +
      '<td class="mono">' + esc(s.sourceUrl) + '</td>' +
      '<td style="font-size:12px;">' + langsHtml + (aliasText ? '<div class="mono" style="font-size:11px;color:#93c5fd;margin-top:4px;">别名: ' + esc(aliasText) + '</div>' : '') + '</td>' +
      '<td>' + flags + '</td>' +
      '<td><div class="row"><button onclick="openSiteModal(' + idx + ')">编辑</button><button class="danger" onclick="deleteSite(' + idx + ')">删除</button></div></td>' +
      '</tr>';
  }).join('');
}

window.openSiteModal = function(idx) {
  const isNew = idx === -1;
  const s = isNew ? { sourceLang: 'en', publicProtocol: 'https', seo: true, forwardCookies: true, allowProxyMethods: true, skipTags: ['script','style','noscript','textarea','template'] } : state.sites[idx];
  $('siteModalTitle').textContent = isNew ? '新增站点' : '编辑站点: ' + (s.name || s.baseDomain);
  $('sIdx').value = String(idx);
  $('sName').value = s.name || '';
  $('sBaseDomain').value = s.baseDomain || '';
  $('sPrimaryHost').value = s.primaryHost || '';
  $('sSourceUrl').value = s.sourceUrl || '';
  $('sSourceLang').value = s.sourceLang || 'en';
  updateSourceLangFlag();
  $('sProtocol').value = s.publicProtocol || 'https';
  $('sRewriteDomains').value = (s.rewriteDomains || []).join(', ');
  $('sIgnorePaths').value = (s.ignorePaths || []).join(', ');
  renderSiteLangCheckboxes(s.enabledLanguages, s.subdomainAliases);
  $('sSubdomainAliases').value = formatAliases(s.subdomainAliases);
  $('sSkipTags').value = (s.skipTags || ['script','style','noscript','textarea','template']).join(', ');
  $('sSourceHeaders').value = JSON.stringify(s.sourceHeaders || {}, null, 2);
  $('sSeo').checked = s.seo !== false;
  $('sCookies').checked = s.forwardCookies !== false;
  $('sMethods').checked = s.allowProxyMethods !== false;
  $('sRtl').checked = s.autoRtl === true;
  $('siteModal').classList.remove('hidden');
};

function closeSiteModal() { $('siteModal').classList.add('hidden'); }
$('btnAddSite').addEventListener('click', () => openSiteModal(-1));
$('btnCloseSiteModal').addEventListener('click', closeSiteModal);
$('btnCancelSiteModal').addEventListener('click', closeSiteModal);

function splitCsv(val) {
  return String(val || '').split(/[,，\\n]/).map(x => x.trim()).filter(Boolean);
}

function formatAliases(obj) {
  if (!obj || typeof obj !== 'object') return '';
  return Object.entries(obj).map(([k, v]) => {
    const val = (v && typeof v === 'object') ? (v.lt_code || '') : v;
    return k + '=' + val;
  }).join(', ');
}

function parseAliases(str) {
  const out = {};
  for (const item of splitCsv(str)) {
    const m = item.match(/^([a-zA-Z0-9-]+)\\s*(?:=|:|->)\\s*([a-zA-Z0-9-]+)$/);
    if (!m) throw new Error('子域名别名格式错误: "' + item + '"，请使用如 cn=zh, tw=zt 的格式');
    out[m[1].toLowerCase()] = m[2].toLowerCase();
  }
  return out;
}

$('siteForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const hdrText = $('sSourceHeaders').value.trim();
    const sourceHeaders = hdrText ? JSON.parse(hdrText) : {};
    const enabledArr = Array.from(document.querySelectorAll('#sLangGrid .s-lang-chk:checked')).map(cb => cb.value);
    const subdomainAliases = parseAliases($('sSubdomainAliases').value);
    const nextSite = {
      name: $('sName').value.trim() || $('sBaseDomain').value.trim(),
      baseDomain: $('sBaseDomain').value.trim(),
      primaryHost: $('sPrimaryHost').value.trim() || undefined,
      sourceUrl: $('sSourceUrl').value.trim(),
      sourceLang: $('sSourceLang').value.trim() || 'en',
      publicProtocol: $('sProtocol').value,
      rewriteDomains: splitCsv($('sRewriteDomains').value),
      ignorePaths: splitCsv($('sIgnorePaths').value),
      enabledLanguages: enabledArr.length ? enabledArr : null,
      subdomainAliases,
      seo: $('sSeo').checked,
      autoRtl: $('sRtl').checked,
      forwardCookies: $('sCookies').checked,
      allowProxyMethods: $('sMethods').checked,
      sourceHeaders,
      skipTags: splitCsv($('sSkipTags').value)
    };
    const nextSites = JSON.parse(JSON.stringify(state.sites));
    const idx = Number($('sIdx').value);
    if (idx === -1) nextSites.push(nextSite); else nextSites[idx] = nextSite;

    const r = await api('/api/sites', { method: 'PUT', body: { sites: nextSites } });
    state.sites = r.sites;
    renderSitesTable();
    closeSiteModal();
    toast('站点配置已保存并热生效');
  } catch (err) { toast(err.message, true); }
});

window.deleteSite = async function(idx) {
  if (!confirm('确定删除站点 ' + state.sites[idx].baseDomain + ' ？')) return;
  try {
    const nextSites = state.sites.filter((_, i) => i !== idx);
    const r = await api('/api/sites', { method: 'PUT', body: { sites: nextSites } });
    state.sites = r.sites;
    renderSitesTable();
    toast('站点已删除并热生效');
  } catch (err) { toast(err.message, true); }
};

// Translation
function fillTranslationForm(t, envOverrides) {
  $('tApiUrl').value = t.apiUrl || '';
  $('tModel').value = t.model || '';
  $('tApiKey').value = '';
  $('tApiKey').placeholder = t.hasApiKey ? ('当前已配置: ' + t.apiKeyMasked + '（留空不修改）') : '当前未配置 API Key';
  $('tClearKey').checked = false;
  $('tConcurrency').value = t.concurrency ?? 12;
  $('tTimeout').value = t.timeoutMs ?? 90000;
  $('tMaxChar').value = t.maxCharChunk ?? 1000;
  $('tMaxItems').value = t.maxItemsChunk ?? 1;
  $('tCtxWin').value = t.contextWindow ?? 4096;
  $('tTemp').value = t.temperature ?? 0;
  $('tSysPrompt').value = t.systemPrompt || '';
  $('tPromptTpl').value = t.promptTemplate || '';

  const envList = [];
  if (envOverrides?.apiUrl) envList.push('TRANSLATION_API_URL');
  if (envOverrides?.apiKey) envList.push('TRANSLATION_API_KEY/TOKEN');
  if (envOverrides?.model) envList.push('TRANSLATION_MODEL');
  if (envList.length) {
    $('envOverrideWarn').textContent = '提示：当前容器设置了环境变量 ' + envList.join(', ') + '，这些字段运行时会优先取环境变量值。';
    $('envOverrideWarn').classList.remove('hidden');
  } else {
    $('envOverrideWarn').classList.add('hidden');
  }
}

$('transForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const r = await api('/api/translation', {
      method: 'PUT',
      body: {
        apiUrl: $('tApiUrl').value.trim(),
        model: $('tModel').value.trim(),
        apiKey: $('tApiKey').value,
        clearApiKey: $('tClearKey').checked,
        concurrency: Number($('tConcurrency').value),
        timeoutMs: Number($('tTimeout').value),
        maxCharChunk: Number($('tMaxChar').value),
        maxItemsChunk: Number($('tMaxItems').value),
        contextWindow: Number($('tCtxWin').value),
        temperature: Number($('tTemp').value),
        systemPrompt: $('tSysPrompt').value,
        promptTemplate: $('tPromptTpl').value
      }
    });
    $('tApiKey').value = '';
    $('tClearKey').checked = false;
    $('tApiKey').placeholder = r.hasApiKey ? ('当前已配置: ' + r.apiKeyMasked + '（留空不修改）') : '当前未配置 API Key';
    toast('翻译服务配置已保存并热生效');
  } catch (err) { toast(err.message, true); }
});

$('btnTestTrans').addEventListener('click', async () => {
  const btn = $('btnTestTrans');
  btn.disabled = true; btn.textContent = '测试中...';
  $('testResult').classList.add('hidden');
  try {
    const r = await api('/api/translation/test', {
      method: 'POST',
      body: {
        text: $('testText').value,
        targetLang: $('testLang').value,
        apiUrl: $('tApiUrl').value.trim(),
        model: $('tModel').value.trim(),
        apiKey: $('tApiKey').value,
        clearApiKey: $('tClearKey').checked,
        systemPrompt: $('tSysPrompt').value,
        promptTemplate: $('tPromptTpl').value,
        temperature: Number($('tTemp').value)
      }
    });
    $('testResult').style.color = '#86efac';
    $('testResult').textContent = '测试成功 (' + r.latencyMs + 'ms | ' + r.model + ')\\n译文: ' + r.translated;
    $('testResult').classList.remove('hidden');
  } catch (err) {
    $('testResult').style.color = '#fca5a5';
    $('testResult').textContent = err.message;
    $('testResult').classList.remove('hidden');
  } finally {
    btn.disabled = false; btn.textContent = '发送测试请求';
  }
});

// Corrections
async function loadCorrections() {
  try {
    const d = await api('/api/corrections');
    state.corrections = d.corrections || {};
    renderCorrections();
  } catch (err) { toast(err.message, true); }
}

function renderCorrections() {
  $('corrJsonText').value = JSON.stringify(state.corrections, null, 2);
  const rows = [];
  for (const [k, v] of Object.entries(state.corrections)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      for (const [subK, subV] of Object.entries(v)) {
        rows.push({ lang: k, src: subK, dst: subV });
      }
    } else if (typeof v === 'string') {
      rows.push({ lang: '_global', src: k, dst: v });
    }
  }
  state.corrRows = rows;
  $('corrTable').innerHTML = rows.length
    ? rows.map((r, i) => '<tr><td class="mono">' + esc(r.lang) + '</td><td>' + esc(r.src) + '</td><td>' + esc(r.dst) + '</td><td><button class="danger" onclick="removeCorr(' + i + ')">删除</button></td></tr>').join('')
    : '<tr><td colspan="4" style="color:var(--muted);">暂无纠错词条</td></tr>';
}

$('btnAddCorr').addEventListener('click', () => {
  const lang = $('corrLang').value.trim() || 'zh';
  const src = $('corrSrc').value.trim();
  const dst = $('corrDst').value.trim();
  if (!src || !dst) return toast('请填写原文和指定译文', true);
  if (lang === '_global') {
    state.corrections[src] = dst;
  } else {
    if (!state.corrections[lang] || typeof state.corrections[lang] !== 'object') state.corrections[lang] = {};
    state.corrections[lang][src] = dst;
  }
  $('corrSrc').value = ''; $('corrDst').value = '';
  renderCorrections();
  toast('已加入列表，请点击右上角「保存并热生效」');
});

window.removeCorr = function(idx) {
  const row = state.corrRows[idx];
  if (!row) return;
  if (row.lang === '_global') delete state.corrections[row.src];
  else if (state.corrections[row.lang]) {
    delete state.corrections[row.lang][row.src];
    if (Object.keys(state.corrections[row.lang]).length === 0) delete state.corrections[row.lang];
  }
  renderCorrections();
};

$('btnToggleCorrJson').addEventListener('click', () => {
  state.corrJsonMode = !state.corrJsonMode;
  $('corrTableWrap').classList.toggle('hidden', state.corrJsonMode);
  $('corrJsonWrap').classList.toggle('hidden', !state.corrJsonMode);
  if (state.corrJsonMode) $('corrJsonText').value = JSON.stringify(state.corrections, null, 2);
});

$('btnSaveCorr').addEventListener('click', async () => {
  try {
    const payload = state.corrJsonMode ? JSON.parse($('corrJsonText').value) : state.corrections;
    const r = await api('/api/corrections', { method: 'PUT', body: { corrections: payload } });
    state.corrections = r.corrections;
    renderCorrections();
    toast('人工纠错字典已保存并热生效');
  } catch (err) { toast(err.message, true); }
});

// Cache Inspector
async function initCacheTab() {
  if (!Object.keys(state.languages).length) await loadConfig();
  searchCache();
}
async function searchCache() {
  const lang = $('cacheLangSel').value;
  if (!lang) return;
  try {
    const q = $('cacheQuery').value.trim();
    const d = await api('/api/cache/search?lang=' + encodeURIComponent(lang) + '&q=' + encodeURIComponent(q) + '&limit=80');
    state.cacheItems = d.items || [];
    $('cacheMeta').textContent = '语言 [' + d.lang + '] 共 ' + d.totalInLang.toLocaleString() + ' 条缓存，当前匹配 ' + d.matchedCount.toLocaleString() + ' 条（展示前 ' + d.items.length + ' 条）' + (d.dirty ? ' · 有未落盘变更' : '');
    $('cacheTable').innerHTML = d.items.length
      ? d.items.map((it, idx) => '<tr>' +
          '<td class="mono" style="word-break:break-word;">' + esc(it.key) + '</td>' +
          '<td><input id="ce-' + idx + '" value="' + esc(it.translation) + '" /></td>' +
          '<td>' + esc(it.hits) + '</td>' +
          '<td><div class="row"><button class="primary" onclick="saveCacheItem(' + idx + ')">修改</button><button class="danger" onclick="delCacheItem(' + idx + ')">删除</button></div></td>' +
          '</tr>').join('')
      : '<tr><td colspan="4" style="color:var(--muted);">无匹配词条</td></tr>';
  } catch (err) { toast(err.message, true); }
}
$('btnSearchCache').addEventListener('click', searchCache);
$('cacheLangSel').addEventListener('change', searchCache);
$('cacheQuery').addEventListener('keydown', (e) => { if (e.key === 'Enter') searchCache(); });

window.saveCacheItem = async function(idx) {
  const item = state.cacheItems[idx];
  if (!item) return;
  const lang = $('cacheLangSel').value;
  const translation = $('ce-' + idx).value.trim();
  try {
    await api('/api/cache/entry', { method: 'PUT', body: { lang, key: item.key, translation } });
    item.translation = translation;
    toast('已更新内存缓存（可点击右上角立即落盘）');
  } catch (err) { toast(err.message, true); }
};
window.delCacheItem = async function(idx) {
  const item = state.cacheItems[idx];
  if (!item) return;
  const lang = $('cacheLangSel').value;
  if (!confirm('确定删除该条缓存？')) return;
  try {
    await api('/api/cache/entry', { method: 'DELETE', body: { lang, key: item.key } });
    toast('已从内存删除');
    searchCache();
  } catch (err) { toast(err.message, true); }
};

// Boot
api('/api/me').then(d => d.authenticated ? showApp() : showLogin()).catch(() => showLogin());
</script>
</body>
</html>`;
}

// -----------------------------------------------------------
// --- 启动代理服务与管理后台 (先加载完缓存再对外监听) ---
// -----------------------------------------------------------
async function bootstrap() {
    await loadCorrectionsFile();
    await loadPhraseCache();

    setInterval(async () => {
        if (dirtyLangs.size > 0) {
            await savePhraseCache().catch(() => {});
        }
        // 清理过期的后台会话与登录频控记录
        const now = Date.now();
        for (const [token, sess] of adminSessions.entries()) {
            if (now > sess.expiresAt) adminSessions.delete(token);
        }
        for (const [ip, rec] of loginAttempts.entries()) {
            if (now > rec.resetAt) loginAttempts.delete(ip);
        }
    }, CONFIG.cache.saveIntervalMs);

    app.listen(CONFIG.server.port, () => {
        logInfo('SYS', `通用多语言翻译代理已启动: http://0.0.0.0:${CONFIG.server.port}`);
        logInfo('SYS', `配置文件: ${CONFIG.configPath}`);
        if (CONFIG.translation.apiUrl && CONFIG.translation.model) {
            logInfo('SYS', `翻译模型: ${CONFIG.translation.model} (${CONFIG.translation.apiUrl})`);
        } else {
            logWarn('SYS', '尚未配置翻译服务 (translation.apiUrl / translation.model)，请在 config.json 或管理后台配置。');
        }
        if (CONFIG.sites.length > 0) {
            logInfo('SYS', `已加载站点 (${CONFIG.sites.length}): ${CONFIG.sites.map(s => `${s.baseDomain} -> ${s.sourceUrl}`).join(', ')}`);
        } else {
            logWarn('SYS', '尚未配置任何站点，请在 config.json 或管理后台添加站点。');
        }
    });

    if (CONFIG.admin.enabled) {
        if (!CONFIG.admin.password) {
            logWarn('ADMIN', '未配置 admin.password（或环境变量 ADMIN_PASSWORD），出于安全考虑已跳过启动管理后台。');
        } else {
            const adminApp = createAdminApp();
            adminApp.listen(CONFIG.admin.port, CONFIG.admin.host, () => {
                logInfo('ADMIN', `管理后台已启动: http://${CONFIG.admin.host}:${CONFIG.admin.port}`);
            });
        }
    }
}

bootstrap().catch((err) => {
    logError('SYS', `服务启动失败: ${err.message}`);
    process.exit(1);
});
