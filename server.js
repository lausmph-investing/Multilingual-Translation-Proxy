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
const { SqliteCacheStore } = require('./cache_store');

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
let ACCESS_LOG_STDOUT = true;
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

    if (tag === 'PROXY' && level === 'INFO' && !ACCESS_LOG_STDOUT && !DEBUG_MODE) {
        return;
    }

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
        throw new Error(`Invalid site configuration at sites[${index}]`);
    }

    const baseDomain = String(rawSite.baseDomain || '').trim().toLowerCase().replace(/^\.+|\.+$/g, '');
    if (!baseDomain) {
        throw new Error(`sites[${index}] is missing baseDomain`);
    }

    const sourceUrlRaw = String(rawSite.sourceUrl || '').trim().replace(/\/+$/, '');
    if (!sourceUrlRaw) {
        throw new Error(`sites[${index}] (${baseDomain}) is missing sourceUrl`);
    }

    let parsedSource;
    try {
        parsedSource = new URL(sourceUrlRaw);
    } catch (e) {
        throw new Error(`sites[${index}] (${baseDomain}) has invalid sourceUrl: ${sourceUrlRaw}`);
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
                    throw new Error(`sites[${index}] (${baseDomain}) subdomainAlias "${alias} -> ${targetKey}" references unknown language code`);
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
                throw new Error(`sites[${index}] (${baseDomain}) has invalid subdomainAlias "${alias}"`);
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
        throw new Error('Root config must be a JSON object');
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
        throw new Error('Config "sites" must be an array');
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
            throw new Error(`Invalid translation apiUrl: ${apiUrl}`);
        }
    }

    const rawEndpoints = Array.isArray(rawTranslation.endpoints) ? rawTranslation.endpoints : [];
    const compiledExtraEndpoints = [];
    for (let i = 0; i < rawEndpoints.length; i++) {
        const ep = rawEndpoints[i];
        if (!ep || typeof ep !== 'object') continue;
        const epUrl = String(ep.apiUrl || '').trim();
        if (!epUrl) continue;
        try {
            new URL(epUrl);
        } catch (e) {
            throw new Error(`Invalid translation endpoint[${i}] apiUrl: ${epUrl}`);
        }
        const epKey = String(ep.apiKey || '').trim();
        const epModel = String(ep.model || '').trim();
        compiledExtraEndpoints.push({
            apiUrl: epUrl,
            apiKey: epKey || apiKey,
            ownApiKey: epKey,
            model: epModel || model,
            ownModel: epModel,
            enabled: ep.enabled !== false,
            inFlight: 0,
            cooldownUntil: 0,
            totalCalls: 0,
            totalErrors: 0
        });
    }

    const activeEndpoints = [];
    if (apiUrl && model) {
        activeEndpoints.push({
            apiUrl,
            apiKey,
            model,
            enabled: true,
            inFlight: 0,
            cooldownUntil: 0,
            totalCalls: 0,
            totalErrors: 0
        });
    }
    for (const ep of compiledExtraEndpoints) {
        if (ep.enabled && ep.apiUrl && ep.model) {
            activeEndpoints.push(ep);
        }
    }

    const envDebug = parseBoolEnv(process.env.DEBUG);
    const debug = envDebug !== undefined
        ? envDebug
        : (rawServer.debug !== undefined ? Boolean(rawServer.debug) : process.env.NODE_ENV !== 'production');

    const envAccessLog = parseBoolEnv(process.env.ACCESS_LOG);
    const accessLog = envAccessLog !== undefined
        ? envAccessLog
        : (rawServer.accessLog !== undefined ? Boolean(rawServer.accessLog) : true);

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
            accessLog,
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
            endpoints: activeEndpoints,
            extraEndpoints: compiledExtraEndpoints,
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
            cleanupThreshold: rawCache.cleanupThreshold !== undefined ? Number(rawCache.cleanupThreshold) : 0,
            hotCacheSize: Math.max(1000, Number(process.env.HOT_CACHE_SIZE || rawCache.hotCacheSize || 100000)),
            maxPhraseLength: Number(rawCache.maxPhraseLength || 3000),
            saveIntervalMs: Number(rawCache.saveIntervalMs || 300000)
        },
        sites,
        languages
    };
}

function ensureDataDirInitialized(dataDir, configPath) {
    fsSync.mkdirSync(path.dirname(configPath), { recursive: true });
    fsSync.mkdirSync(path.join(dataDir, 'cache'), { recursive: true });
    fsSync.mkdirSync(path.join(dataDir, 'logs'), { recursive: true });

    if (!fsSync.existsSync(configPath)) {
        const examplePath = path.join(__dirname, 'config.example.json');
        if (fsSync.existsSync(examplePath)) {
            fsSync.copyFileSync(examplePath, configPath);
        } else {
            fsSync.writeFileSync(configPath, JSON.stringify({
                server: { port: 8080, debug: false },
                admin: { enabled: true, port: 4000, host: '0.0.0.0', password: '' },
                translation: { apiUrl: '', apiKey: '', model: '' },
                cache: { dir: './cache', correctionsFile: './translation_corrections.json' },
                sites: []
            }, null, 2) + '\n', 'utf-8');
        }
        console.log(`${FG_GREEN}[SYS] Initialized default config file: ${configPath}${RESET}`);
    }

    const corrPath = path.join(path.dirname(configPath), 'translation_corrections.json');
    if (!fsSync.existsSync(corrPath)) {
        const corrExample = path.join(__dirname, 'translation_corrections.example.json');
        if (fsSync.existsSync(corrExample)) {
            fsSync.copyFileSync(corrExample, corrPath);
        } else {
            fsSync.writeFileSync(corrPath, '{}\n', 'utf-8');
        }
        console.log(`${FG_GREEN}[SYS] Initialized default glossary file: ${corrPath}${RESET}`);
    }
}

function loadInitialConfig() {
    const dataDir = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : null;
    const configPath = process.env.CONFIG_PATH
        ? path.resolve(process.env.CONFIG_PATH)
        : (dataDir ? path.join(dataDir, 'config.json') : path.join(__dirname, 'config.json'));

    if (dataDir) {
        try {
            ensureDataDirInitialized(dataDir, configPath);
        } catch (e) {
            console.error(`${FG_RED}${BRIGHT}[FATAL] Failed to initialize DATA_DIR (${dataDir}): ${e.message}${RESET}`);
            process.exit(1);
        }
    }

    if (!fsSync.existsSync(configPath)) {
        console.error(`${FG_RED}${BRIGHT}[FATAL] Config file not found: ${configPath}${RESET}`);
        console.error(`${FG_YELLOW}Copy config.example.json to config.json, or set DATA_DIR=/app/data with a directory/volume mount to auto-initialize.${RESET}`);
        process.exit(1);
    }

    if (fsSync.statSync(configPath).isDirectory()) {
        console.error(`${FG_RED}${BRIGHT}[FATAL] Config path is a directory, not a file: ${configPath}${RESET}`);
        console.error(`${FG_YELLOW}Docker creates a directory when mounting a missing single file. Either create config.json on the host first, or mount a folder/volume to /app/data and set DATA_DIR=/app/data.${RESET}`);
        process.exit(1);
    }

    let raw;
    try {
        raw = JSON.parse(fsSync.readFileSync(configPath, 'utf-8'));
    } catch (e) {
        console.error(`${FG_RED}${BRIGHT}[FATAL] Failed to parse config JSON (${configPath}): ${e.message}${RESET}`);
        process.exit(1);
    }

    try {
        const compiled = compileConfigFromRaw(raw, configPath);
        return { raw, compiled };
    } catch (e) {
        console.error(`${FG_RED}${BRIGHT}[FATAL] Config validation failed: ${e.message}${RESET}`);
        process.exit(1);
    }
}

const initialLoaded = loadInitialConfig();
let RAW_CONFIG = initialLoaded.raw;
let CONFIG = initialLoaded.compiled;
DEBUG_MODE = CONFIG.server.debug;
ACCESS_LOG_STDOUT = CONFIG.server.accessLog;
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
    ACCESS_LOG_STDOUT = CONFIG.server.accessLog;
    MAX_LOG_LINES = CONFIG.admin.maxLogLines;

    if (prevRejectUnauth !== CONFIG.server.rejectUnauthorized) {
        sourceHttpsAgent = new https.Agent({
            keepAlive: true,
            rejectUnauthorized: CONFIG.server.rejectUnauthorized
        });
    }
    if (cacheStore) {
        cacheStore.updateLimits({
            hotCacheSize: CONFIG.cache.hotCacheSize,
            cleanupThreshold: CONFIG.cache.cleanupThreshold
        });
    }
    return CONFIG;
}

// -----------------------------------------------------------
// --- 缓存与纠错字典 (SQLite 磁盘持久化 + 有界内存 LRU 热缓存) ---
// -----------------------------------------------------------
let cacheStore = null;
let translationCorrections = {};
let rawCorrectionsObject = {};

function normalizeCacheKey(text) {
    return text.trim().toLowerCase();
}

async function loadPhraseCache() {
    try {
        cacheStore = new SqliteCacheStore({
            cacheDir: CONFIG.cache.dir,
            hotCacheSize: CONFIG.cache.hotCacheSize,
            cleanupThreshold: CONFIG.cache.cleanupThreshold,
            logger: {
                info: (m) => logInfo('CACHE', m),
                warn: (m) => logWarn('CACHE', m),
                error: (m) => logError('CACHE', m)
            }
        }).init();
        const langCount = cacheStore.getLanguageCount();
        logInfo('SYS', `SQLite cache ready: ${langCount} languages (${cacheStore.dbPath}, hot LRU=${CONFIG.cache.hotCacheSize})`);
    } catch (e) {
        logError('SYS', 'Failed to initialize SQLite cache: ' + e.message);
        throw e;
    }
}

async function savePhraseCache() {
    if (!cacheStore) {
        return { savedLangs: [], skipped: true, reason: 'Cache store not initialized' };
    }
    if (STATS.isSavingCache) {
        return { savedLangs: [], skipped: true, reason: 'Cache save already in progress' };
    }

    STATS.isSavingCache = true;
    try {
        const { flushedHits, evicted } = cacheStore.flush({
            cleanupThreshold: CONFIG.cache.cleanupThreshold
        });
        STATS.lastCacheSaveAt = Date.now();
        if (flushedHits > 0 || evicted > 0) {
            logInfo('CACHE', `SQLite checkpoint completed (hit counts synced: ${flushedHits}, evicted: ${evicted})`);
        }
        return { savedLangs: flushedHits > 0 ? ['sqlite'] : [], skipped: false, flushedHits, evicted };
    } catch (e) {
        logError('CACHE', 'Failed to flush SQLite cache: ' + e.message);
        throw e;
    } finally {
        STATS.isSavingCache = false;
    }
}

function compileCorrectionsObject(raw) {
    const compiled = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('Corrections file must be a JSON object');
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
        logInfo('SYS', `Glossary corrections loaded (${CONFIG.cache.correctionsFile})`);
    } catch (e) {
        translationCorrections = {};
        rawCorrectionsObject = {};
        if (e.code !== 'ENOENT') {
            logWarn('SYS', `Failed to load glossary corrections: ${e.message}`);
        }
    }
}

async function saveCorrectionsFile(nextRaw) {
    const compiled = compileCorrectionsObject(nextRaw);
    await fs.writeFile(CONFIG.cache.correctionsFile, JSON.stringify(nextRaw, null, 2) + '\n', 'utf-8');
    rawCorrectionsObject = nextRaw;
    translationCorrections = compiled;
    logInfo('ADMIN', `Glossary corrections updated and hot-reloaded (${CONFIG.cache.correctionsFile})`);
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

let endpointRoundRobinCursor = 0;
const ENDPOINT_COOLDOWN_MS = 30000;

function pickEndpointOrder(endpoints) {
    const now = Date.now();
    const n = endpoints.length;
    const startIdx = endpointRoundRobinCursor % n;
    endpointRoundRobinCursor = (endpointRoundRobinCursor + 1) % n;

    const healthy = [];
    const cooling = [];
    for (let i = 0; i < n; i++) {
        const idx = (startIdx + i) % n;
        const ep = endpoints[idx];
        if ((ep.cooldownUntil || 0) <= now) {
            healthy.push({ ep, order: i });
        } else {
            cooling.push(ep);
        }
    }
    healthy.sort((a, b) => (a.ep.inFlight - b.ep.inFlight) || (a.order - b.order));
    cooling.sort((a, b) => (a.cooldownUntil || 0) - (b.cooldownUntil || 0));
    return [...healthy.map(x => x.ep), ...cooling];
}

async function callSingleTranslationEndpoint(ep, textToTranslate, targetName, sourceLangName, cfg) {
    const prompt = buildPrompt(textToTranslate, targetName, sourceLangName, cfg.promptTemplate);

    const estimatedInputTokens = Math.ceil(prompt.length / 2) + 50;
    const contextWindow = Math.max(1024, Number(cfg.contextWindow || 4096));
    const dynamicMaxTokens = Math.max(512, contextWindow - estimatedInputTokens - 50);

    const headers = {
        'Content-Type': 'application/json',
        ...(cfg.extraHeaders && typeof cfg.extraHeaders === 'object' ? cfg.extraHeaders : {})
    };
    if (ep.apiKey) {
        headers['Authorization'] = `Bearer ${ep.apiKey}`;
    }

    const axiosConfig = {
        timeout: Number(cfg.timeoutMs || 90000),
        headers
    };

    if (String(ep.apiUrl).startsWith('https://')) {
        axiosConfig.httpsAgent = translationHttpsAgent;
    } else {
        axiosConfig.httpAgent = translationHttpAgent;
    }

    const messages = [];
    if (cfg.systemPrompt) {
        messages.push({ role: 'system', content: cfg.systemPrompt });
    }
    messages.push({ role: 'user', content: prompt });

    const response = await axios.post(ep.apiUrl, {
        model: ep.model,
        messages,
        temperature: cfg.temperature !== undefined ? Number(cfg.temperature) : 0,
        max_tokens: dynamicMaxTokens
    }, axiosConfig);

    const content = response.data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) {
        throw new Error('Translation API returned empty content');
    }
    return content.trim();
}

async function callTranslationApi(textToTranslate, targetName, sourceLangName, overrideCfg = null) {
    if (overrideCfg) {
        if (!overrideCfg.apiUrl || !overrideCfg.model) {
            throw new Error('Translation apiUrl or model is not configured yet');
        }
        return callSingleTranslationEndpoint(
            { apiUrl: overrideCfg.apiUrl, apiKey: overrideCfg.apiKey || '', model: overrideCfg.model },
            textToTranslate, targetName, sourceLangName, overrideCfg
        );
    }

    const cfg = CONFIG.translation;
    const endpoints = Array.isArray(cfg.endpoints) && cfg.endpoints.length > 0
        ? cfg.endpoints
        : (cfg.apiUrl && cfg.model ? [{ apiUrl: cfg.apiUrl, apiKey: cfg.apiKey || '', model: cfg.model, inFlight: 0, cooldownUntil: 0 }] : []);

    if (endpoints.length === 0) {
        throw new Error('Translation apiUrl or model is not configured yet');
    }

    const ordered = endpoints.length === 1 ? endpoints : pickEndpointOrder(endpoints);
    let lastError = null;
    for (let i = 0; i < ordered.length; i++) {
        const ep = ordered[i];
        ep.inFlight = (ep.inFlight || 0) + 1;
        ep.totalCalls = (ep.totalCalls || 0) + 1;
        try {
            const result = await callSingleTranslationEndpoint(ep, textToTranslate, targetName, sourceLangName, cfg);
            ep.cooldownUntil = 0;
            return result;
        } catch (e) {
            lastError = e;
            ep.totalErrors = (ep.totalErrors || 0) + 1;
            if (ordered.length > 1) {
                ep.cooldownUntil = Date.now() + ENDPOINT_COOLDOWN_MS;
                logWarn('API', `Endpoint failed (${ep.apiUrl}): ${e.message}${i + 1 < ordered.length ? ' -> failing over to next endpoint' : ''}`);
            }
        } finally {
            ep.inFlight = Math.max(0, (ep.inFlight || 1) - 1);
        }
    }
    throw lastError || new Error('All translation endpoints failed');
}

async function translateSingleChunk(currentChunk, targetName, sourceLangName, requestTag) {
    try {
        STATS.phraseApiCalls++;
        const content = await callTranslationApi(currentChunk[0], targetName, sourceLangName);
        return [content];
    } catch (e) {
        STATS.apiErrors++;
        logError('API', `Chunk translation failed (${requestTag}): ${e.message}`);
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

const JSONLD_URL_KEYS = new Set(['url', '@id', 'item', 'mainEntityOfPage']);
const JSONLD_TEXT_KEYS = new Set(['name', 'headline', 'description', 'alternateName', 'caption', 'text', 'articleSection']);

function hasNoTranslateAncestor(el) {
    let cur = el;
    while (cur) {
        const attribs = cur.attribs;
        if (attribs) {
            if (attribs['data-no-translate'] !== undefined) return true;
            const cls = attribs.class;
            if (cls && cls.includes('notranslate') && /(?:^|\s)notranslate(?:\s|$)/.test(cls)) {
                return true;
            }
        }
        cur = cur.parent;
    }
    return false;
}

function rewriteAbsoluteProxyUrl(rawUrl, site, protocol, host) {
    if (!rawUrl || typeof rawUrl !== 'string') return rawUrl;
    const trimmed = rawUrl.trim();
    if (!/^https?:\/\//i.test(trimmed)) return rawUrl;
    try {
        const parsed = new URL(trimmed);
        if (site.rewriteDomainSet.has(parsed.hostname.toLowerCase())) {
            const rebuiltPath = (parsed.pathname || '/').replace(/^([^/])/, '/$1') + parsed.search + parsed.hash;
            return `${protocol}://${host}${rebuiltPath}`;
        }
    } catch (e) {
        return rawUrl;
    }
    return rawUrl;
}

function processJsonLdNode(node, site, protocol, host, currentHreflang, enqueueOrResolve) {
    let modified = false;
    if (!node || typeof node !== 'object') return false;

    if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) {
            if (processJsonLdNode(node[i], site, protocol, host, currentHreflang, enqueueOrResolve)) {
                modified = true;
            }
        }
        return modified;
    }

    for (const key of Object.keys(node)) {
        const val = node[key];
        if (typeof val === 'string') {
            if (JSONLD_URL_KEYS.has(key)) {
                const rewritten = rewriteAbsoluteProxyUrl(val, site, protocol, host);
                if (rewritten !== val) {
                    node[key] = rewritten;
                    modified = true;
                }
            } else if (key === 'inLanguage' && currentHreflang) {
                if (val !== currentHreflang) {
                    node[key] = currentHreflang;
                    modified = true;
                }
            } else if (enqueueOrResolve && JSONLD_TEXT_KEYS.has(key) && val.trim() && !/^https?:\/\//i.test(val.trim())) {
                const targetObj = node;
                const targetKey = key;
                enqueueOrResolve(val, (finalStr) => {
                    targetObj[targetKey] = finalStr;
                });
                modified = true;
            }
        } else if (val && typeof val === 'object') {
            if (processJsonLdNode(val, site, protocol, host, currentHreflang, enqueueOrResolve)) {
                modified = true;
            }
        }
    }

    return modified;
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
            cachedLanguages: cacheStore ? cacheStore.getLanguageCount() : 0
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
        logWarn('PROXY', `403 ${host || '(no-host)'} ${req.method} ${requestTag} (unconfigured domain)`);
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
            const jsonLdTargets = [];
            const publicProtocol = resolvePublicProtocol(site, req);
            const sourceLangCfg = site.languages[site.sourceLang] || CONFIG.languages[site.sourceLang];
            const currentHreflang = langConfig ? langConfig.hreflang : (sourceLangCfg ? sourceLangCfg.hreflang : site.sourceLang);

            const collectJsonLd = (enqueueFn) => {
                if (isIgnoredPath) return;
                $('script[type="application/ld+json"]').each((i, el) => {
                    if (hasNoTranslateAncestor(el)) return;
                    const $el = $(el);
                    const rawJson = $el.html();
                    if (!rawJson || !rawJson.trim()) return;
                    try {
                        const parsed = JSON.parse(rawJson);
                        const touched = processJsonLdNode(parsed, site, publicProtocol, host, currentHreflang, enqueueFn);
                        if (touched) {
                            jsonLdTargets.push({ $el, parsed });
                        }
                    } catch (e) {
                        // Invalid JSON-LD left untouched
                    }
                });
            };

            if (shouldTranslate) {
                STATS.translatedPages++;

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

                    const cachedEntry = cacheStore ? cacheStore.get(targetLangCode, k) : null;
                    if (cachedEntry) {
                        STATS.phraseCacheHits++;
                        pageCacheHits++;
                        applyFn(leading + cachedEntry.t + trailing);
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
                if (tText && tText.trim() && (!title[0] || !hasNoTranslateAncestor(title[0]))) {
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
                    if (hasNoTranslateAncestor(el)) return;
                    const $el = $(el);
                    const content = $el.attr('content');
                    if (content && content.trim()) {
                        enqueueOrResolve(content, (finalStr) => $el.attr('content', finalStr));
                    }
                });

                $('[alt], [title], [placeholder]').each((i, el) => {
                    if (hasNoTranslateAncestor(el)) return;
                    const $el = $(el);
                    ['alt', 'title', 'placeholder'].forEach(attrName => {
                        const attrVal = $el.attr(attrName);
                        if (attrVal && attrVal.trim()) {
                            enqueueOrResolve(attrVal, (finalStr) => $el.attr(attrName, finalStr));
                        }
                    });
                });

                $('input[type="submit"][value], input[type="button"][value]').each((i, el) => {
                    if (hasNoTranslateAncestor(el)) return;
                    const $el = $(el);
                    const val = $el.attr('value');
                    if (val && val.trim()) {
                        enqueueOrResolve(val, (finalStr) => $el.attr('value', finalStr));
                    }
                });

                $('body').find('*').contents().each((i, el) => {
                    if (el.type === 'text') {
                        const parentEl = el.parent;
                        const parentTag = parentEl && parentEl.name ? parentEl.name.toLowerCase() : '';
                        if (site.skipTagsSet.has(parentTag)) return;
                        if (hasNoTranslateAncestor(parentEl)) return;

                        enqueueOrResolve(el.data, (finalStr) => {
                            el.data = finalStr;
                        });
                    }
                });

                collectJsonLd(enqueueOrResolve);

                pageApiItems = queue.length;
                if (queue.length > 0) {
                    const { translatedTexts } = await translateTexts(
                        queue,
                        targetLangCode,
                        site.sourceLang,
                        site.languages,
                        requestTag
                    );
                    const newCacheBatch = [];
                    translatedTexts.forEach((t, i) => {
                        if (t && typeof t === 'string') {
                            const targets = nodeGroups[i];
                            const original = queue[i];

                            const hasCjk = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/.test(original);
                            const isExtremeExpansion = hasCjk
                                ? (original.length <= 2 && t.length > 50)
                                : (original.length < 3 && t.length > 12);
                            const isDirty = isExtremeExpansion ||
                                            t.includes('[object Object]') ||
                                            (t.trim() === 'undefined' && original.trim().toLowerCase() !== 'undefined') ||
                                            (original === ',' && t !== ',') ||
                                            (original === ')' && t !== ')');

                            if (!isDirty) {
                                for (const nodeObj of targets) {
                                    nodeObj.applyFn(nodeObj.leading + t + nodeObj.trailing);
                                }

                                if (t.trim().toLowerCase() !== original.trim().toLowerCase()) {
                                    if (original.length <= CONFIG.cache.maxPhraseLength) {
                                        newCacheBatch.push([normalizeCacheKey(original), t, targets.length]);
                                    }
                                }
                            } else {
                                logWarn('CACHE', `Blocked dirty translation: "${original}" -> "${t}"`);
                            }
                        }
                    });
                    if (newCacheBatch.length > 0 && cacheStore) {
                        cacheStore.setMany(targetLangCode, newCacheBatch);
                    }
                }
            } else {
                collectJsonLd(null);
            }

            for (const item of jsonLdTargets) {
                item.$el.text(JSON.stringify(item.parsed).replace(/<\/script/gi, '<\\/script'));
            }

            $('[src], [href], form[action]').each((i, el) => {
                if (hasNoTranslateAncestor(el)) return;
                const $el = $(el);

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
                if (hasNoTranslateAncestor(el)) return;
                const $el = $(el);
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
        return res.status(401).json({ error: 'Unauthorized or session expired' });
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
            logWarn('ADMIN', `Login rate-limited (IP: ${ip})`);
            return res.status(429).json({ error: 'Too many failed login attempts. Try again in 15 minutes.' });
        }

        const password = String(req.body?.password || '');
        if (!password || !timingSafeCompare(password, CONFIG.admin.password)) {
            recordFailedLogin(ip);
            logWarn('ADMIN', `Invalid admin password (IP: ${ip})`);
            return res.status(401).json({ error: 'Invalid password' });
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

        logInfo('ADMIN', `Admin login succeeded (IP: ${ip})`);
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
        const rawLangStats = cacheStore ? cacheStore.getLangStats() : [];
        let totalPhrases = 0;
        const langStats = rawLangStats.map((row) => {
            totalPhrases += row.entries;
            return {
                lang: row.lang,
                name: CONFIG.languages[row.lang]?.name || row.lang,
                count: row.entries,
                dirty: false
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
                dirtyLanguages: [],
                hotCacheSize: cacheStore ? cacheStore.hot.size : 0,
                hotCacheMax: CONFIG.cache.hotCacheSize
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
            const msg = `SQLite checkpoint completed (hit counts synced: ${result.flushedHits || 0}, evicted: ${result.evicted || 0})`;
            return res.json({ ok: true, savedLangs: result.savedLangs, flushedHits: result.flushedHits || 0, evicted: result.evicted || 0, message: msg });
        } catch (e) {
            return res.status(500).json({ error: `Failed to save cache: ${e.message}` });
        }
    });

    adminApp.post('/api/actions/reload-corrections', requireAdminAuth, async (req, res) => {
        await loadCorrectionsFile();
        return res.json({ ok: true, message: 'Glossary corrections reloaded' });
    });

    adminApp.post('/api/actions/toggle-debug', requireAdminAuth, async (req, res) => {
        try {
            const nextDebug = req.body?.debug !== undefined ? Boolean(req.body.debug) : !DEBUG_MODE;
            const nextRaw = JSON.parse(JSON.stringify(RAW_CONFIG));
            nextRaw.server = nextRaw.server || {};
            nextRaw.server.debug = nextDebug;
            await saveAndReloadConfig(nextRaw);
            logInfo('ADMIN', `Debug logging ${DEBUG_MODE ? 'enabled' : 'disabled'}`);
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
                extraHeaders: rawT.extraHeaders || {},
                endpoints: (Array.isArray(rawT.endpoints) ? rawT.endpoints : []).map(ep => ({
                    apiUrl: String(ep.apiUrl || '').trim(),
                    model: String(ep.model || '').trim(),
                    hasApiKey: Boolean(ep.apiKey),
                    apiKeyMasked: maskSecret(ep.apiKey || ''),
                    enabled: ep.enabled !== false
                }))
            },
            languages: CONFIG.languages,
            cache: {
                hotCacheSize: CONFIG.cache.hotCacheSize,
                cleanupThreshold: CONFIG.cache.cleanupThreshold,
                maxPhraseLength: CONFIG.cache.maxPhraseLength,
                saveIntervalMs: CONFIG.cache.saveIntervalMs
            },
            server: {
                debug: CONFIG.server.debug,
                accessLog: CONFIG.server.accessLog
            },
            envOverrides: {
                apiUrl: Boolean(process.env.TRANSLATION_API_URL),
                apiKey: Boolean(process.env.TRANSLATION_API_KEY || process.env.TRANSLATION_API_TOKEN),
                model: Boolean(process.env.TRANSLATION_MODEL),
                adminPassword: Boolean(process.env.ADMIN_PASSWORD),
                hotCacheSize: Boolean(process.env.HOT_CACHE_SIZE)
            }
        });
    });

    // 保存站点配置并热生效
    adminApp.put('/api/sites', requireAdminAuth, async (req, res) => {
        try {
            const sites = req.body?.sites;
            if (!Array.isArray(sites)) {
                return res.status(400).json({ error: 'sites must be an array' });
            }
            const nextRaw = JSON.parse(JSON.stringify(RAW_CONFIG));
            nextRaw.sites = sites;
            await saveAndReloadConfig(nextRaw);
            logInfo('ADMIN', `Sites updated and hot-reloaded (${CONFIG.sites.length} sites${CONFIG.sites.length ? ': ' + CONFIG.sites.map(s => s.baseDomain).join(', ') : ''})`);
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

            if (Array.isArray(input.endpoints)) {
                const prevEndpoints = Array.isArray(prevT.endpoints) ? prevT.endpoints : [];
                nextT.endpoints = input.endpoints
                    .map((ep, idx) => {
                        if (!ep || typeof ep !== 'object') return null;
                        const epUrl = String(ep.apiUrl || '').trim();
                        if (!epUrl) return null;
                        const prevMatch = prevEndpoints[idx] && prevEndpoints[idx].apiUrl === epUrl
                            ? prevEndpoints[idx]
                            : prevEndpoints.find(p => p && p.apiUrl === epUrl);
                        let epKey = prevMatch ? String(prevMatch.apiKey || '') : '';
                        if (ep.clearApiKey === true) {
                            epKey = '';
                        } else if (typeof ep.apiKey === 'string' && ep.apiKey.trim() !== '') {
                            epKey = ep.apiKey.trim();
                        }
                        return {
                            apiUrl: epUrl,
                            model: String(ep.model || '').trim(),
                            apiKey: epKey,
                            enabled: ep.enabled !== false
                        };
                    })
                    .filter(Boolean);
            }

            nextRaw.translation = nextT;
            await saveAndReloadConfig(nextRaw);
            logInfo('ADMIN', `Translation settings saved and hot-reloaded (${CONFIG.translation.endpoints.length} active endpoint(s), primary: ${CONFIG.translation.model} @ ${CONFIG.translation.apiUrl})`);
            return res.json({
                ok: true,
                apiKeyMasked: maskSecret(CONFIG.translation.apiKey),
                hasApiKey: Boolean(CONFIG.translation.apiKey),
                endpoints: (nextT.endpoints || []).map(ep => ({
                    apiUrl: ep.apiUrl,
                    model: ep.model,
                    hasApiKey: Boolean(ep.apiKey),
                    apiKeyMasked: maskSecret(ep.apiKey || ''),
                    enabled: ep.enabled !== false
                }))
            });
        } catch (e) {
            return res.status(400).json({ error: e.message });
        }
    });

    adminApp.post('/api/translation/test', requireAdminAuth, async (req, res) => {
        const start = Date.now();
        try {
            const body = req.body || {};
            const text = String(body.text || 'Hello, welcome to our website!').trim();
            const targetLang = String(body.targetLang || 'zh').trim().toLowerCase();
            const targetName = CONFIG.languages[targetLang]?.name || targetLang;

            const rawEndpoints = Array.isArray(RAW_CONFIG.translation?.endpoints) ? RAW_CONFIG.translation.endpoints : [];
            const epIdx = Number.isInteger(body.endpointIndex) ? body.endpointIndex : -1;
            const savedEpKey = (epIdx >= 0 && rawEndpoints[epIdx] && rawEndpoints[epIdx].apiKey) ? rawEndpoints[epIdx].apiKey : '';
            const testCfg = {
                ...CONFIG.translation,
                apiUrl: String(body.apiUrl || CONFIG.translation.apiUrl).trim(),
                model: String(body.model || CONFIG.translation.model).trim(),
                apiKey: body.clearApiKey === true
                    ? ''
                    : (typeof body.apiKey === 'string' && body.apiKey.trim() ? body.apiKey.trim() : (savedEpKey || CONFIG.translation.apiKey)),
                systemPrompt: body.systemPrompt !== undefined ? String(body.systemPrompt) : CONFIG.translation.systemPrompt,
                promptTemplate: body.promptTemplate ? String(body.promptTemplate) : CONFIG.translation.promptTemplate,
                temperature: body.temperature !== undefined ? Number(body.temperature) : CONFIG.translation.temperature,
                timeoutMs: Math.min(30000, Number(body.timeoutMs || CONFIG.translation.timeoutMs || 30000))
            };

            const translated = await callTranslationApi(text, targetName, 'auto', testCfg);
            const latencyMs = Date.now() - start;
            logInfo('ADMIN', `Translation test succeeded (${testCfg.model}, ${latencyMs}ms): "${text}" -> "${translated}"`);
            return res.json({ ok: true, original: text, translated, latencyMs, model: testCfg.model });
        } catch (e) {
            const latencyMs = Date.now() - start;
            logWarn('ADMIN', `Translation test failed (${latencyMs}ms): ${e.message}`);
            return res.status(502).json({ error: `Test failed: ${e.message}`, latencyMs });
        }
    });

    // 系统与缓存设置热保存（含管理员密码修改）
    adminApp.put('/api/settings', requireAdminAuth, async (req, res) => {
        try {
            const input = req.body || {};
            const nextRaw = JSON.parse(JSON.stringify(RAW_CONFIG));
            nextRaw.cache = nextRaw.cache || {};
            nextRaw.server = nextRaw.server || {};
            nextRaw.admin = nextRaw.admin || {};

            if (input.hotCacheSize !== undefined) {
                const v = Number(input.hotCacheSize);
                if (!Number.isFinite(v) || v < 1000) {
                    return res.status(400).json({ error: 'hotCacheSize must be >= 1000' });
                }
                nextRaw.cache.hotCacheSize = Math.floor(v);
            }
            if (input.cleanupThreshold !== undefined) {
                const v = Number(input.cleanupThreshold);
                if (!Number.isFinite(v) || v < 0) {
                    return res.status(400).json({ error: 'cleanupThreshold must be >= 0 (0 = unlimited)' });
                }
                nextRaw.cache.cleanupThreshold = Math.floor(v);
            }
            if (input.maxPhraseLength !== undefined) {
                const v = Number(input.maxPhraseLength);
                if (!Number.isFinite(v) || v < 100) {
                    return res.status(400).json({ error: 'maxPhraseLength must be >= 100' });
                }
                nextRaw.cache.maxPhraseLength = Math.floor(v);
            }
            if (input.saveIntervalMs !== undefined) {
                const v = Number(input.saveIntervalMs);
                if (!Number.isFinite(v) || v < 10000) {
                    return res.status(400).json({ error: 'saveIntervalMs must be >= 10000' });
                }
                nextRaw.cache.saveIntervalMs = Math.floor(v);
            }
            if (input.debug !== undefined) {
                nextRaw.server.debug = Boolean(input.debug);
            }

            let passwordChanged = false;
            if (typeof input.newPassword === 'string' && input.newPassword.length > 0) {
                if (process.env.ADMIN_PASSWORD) {
                    return res.status(400).json({
                        error: 'ADMIN_PASSWORD environment variable is set and overrides config.json. Remove ADMIN_PASSWORD from your container env to manage password in the Web UI.'
                    });
                }
                const currentPassword = String(input.currentPassword || '');
                if (!timingSafeCompare(currentPassword, CONFIG.admin.password)) {
                    return res.status(400).json({ error: 'Current admin password is incorrect' });
                }
                if (input.newPassword.length < 6) {
                    return res.status(400).json({ error: 'New password must be at least 6 characters' });
                }
                nextRaw.admin.password = input.newPassword;
                passwordChanged = true;
            }

            await saveAndReloadConfig(nextRaw);

            if (passwordChanged) {
                // Keep current session valid, invalidate other sessions
                const currentToken = parseCookies(req.headers.cookie || '')[ADMIN_COOKIE_NAME];
                for (const token of Array.from(adminSessions.keys())) {
                    if (token !== currentToken) adminSessions.delete(token);
                }
                logInfo('ADMIN', 'Admin password updated via Web UI (other sessions invalidated)');
            } else {
                logInfo('ADMIN', `System/cache settings saved and hot-reloaded (hotCacheSize=${CONFIG.cache.hotCacheSize}, cleanupThreshold=${CONFIG.cache.cleanupThreshold})`);
            }

            return res.json({
                ok: true,
                passwordChanged,
                cache: {
                    hotCacheSize: CONFIG.cache.hotCacheSize,
                    cleanupThreshold: CONFIG.cache.cleanupThreshold,
                    maxPhraseLength: CONFIG.cache.maxPhraseLength,
                    saveIntervalMs: CONFIG.cache.saveIntervalMs
                },
                server: {
                    debug: CONFIG.server.debug
                }
            });
        } catch (e) {
            return res.status(400).json({ error: e.message });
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

    // 缓存搜索 / 单条修改 / 单条删除 (SQLite)
    adminApp.get('/api/cache/search', requireAdminAuth, (req, res) => {
        const lang = String(req.query.lang || '').trim().toLowerCase();
        const q = String(req.query.q || '').trim();
        const limit = Math.min(200, Math.max(1, Number(req.query.limit || 50)));

        if (!lang || !cacheStore) {
            return res.json({ lang, totalInLang: 0, matchedCount: 0, items: [] });
        }

        const { total, items } = cacheStore.search(lang, q, limit);
        return res.json({
            lang,
            dirty: false,
            totalInLang: total,
            matchedCount: items.length,
            items
        });
    });

    adminApp.put('/api/cache/entry', requireAdminAuth, (req, res) => {
        const lang = String(req.body?.lang || '').trim().toLowerCase();
        const key = normalizeCacheKey(String(req.body?.key || ''));
        const translation = String(req.body?.translation || '').trim();

        if (!lang || !key || !translation) {
            return res.status(400).json({ error: 'lang, key, and translation are required' });
        }
        const existing = cacheStore ? cacheStore.get(lang, key) : null;
        const prevCount = existing ? existing.c : 1;
        if (cacheStore) {
            cacheStore.set(lang, key, translation, prevCount);
        }

        logInfo('ADMIN', `Updated cache entry [${lang}] "${key.slice(0, 40)}" -> "${translation.slice(0, 40)}"`);
        return res.json({ ok: true });
    });

    adminApp.delete('/api/cache/entry', requireAdminAuth, (req, res) => {
        const lang = String(req.body?.lang || '').trim().toLowerCase();
        const key = normalizeCacheKey(String(req.body?.key || ''));

        if (!lang || !key) {
            return res.status(400).json({ error: 'lang and key are required' });
        }
        const deleted = cacheStore ? cacheStore.delete(lang, key) : false;
        if (deleted) {
            logInfo('ADMIN', `Deleted cache entry [${lang}] "${key.slice(0, 50)}"`);
        }
        return res.json({ ok: true, deleted });
    });

    return adminApp;
}

function renderAdminHtml() {
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Translation Proxy Admin</title>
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
  .login-card { width: 100%; max-width: 390px; background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 28px; box-shadow: 0 20px 50px rgba(0,0,0,.4); }
  .login-top { display: flex; align-items: center; justify-content: space-between; margin-bottom: 6px; }
  .login-card h1 { margin: 0; font-size: 20px; }
  .login-card p { margin: 0 0 20px; color: var(--muted); font-size: 13px; }
  .layout { display: flex; min-height: 100vh; }
  .sidebar { width: 220px; background: var(--panel-2); border-right: 1px solid var(--border); padding: 16px 12px; display: flex; flex-direction: column; flex-shrink: 0; }
  .brand { font-weight: 700; font-size: 15px; padding: 6px 10px 16px; border-bottom: 1px solid var(--border); margin-bottom: 12px; color: #fff; }
  .brand span { display: block; font-size: 11px; font-weight: 400; color: var(--muted); margin-top: 2px; }
  .nav-btn { width: 100%; text-align: left; background: transparent; border: none; padding: 10px 12px; border-radius: 8px; margin-bottom: 4px; color: var(--muted); font-size: 13px; }
  .nav-btn:hover { background: rgba(255,255,255,.05); color: var(--text); }
  .nav-btn.active { background: rgba(59,130,246,.18); color: #93c5fd; font-weight: 600; }
  .sidebar-footer { margin-top: auto; padding-top: 12px; border-top: 1px solid var(--border); display: flex; flex-direction: column; gap: 8px; }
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
  .modal { width: 100%; max-width: 740px; max-height: 90vh; overflow-y: auto; background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 20px; }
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
    .sidebar-footer { margin: 0 0 0 auto; padding: 0; border: none; flex-direction: row; }
  }
</style>
</head>
<body>

<div id="loginView" class="login-wrap hidden">
  <div class="login-card">
    <div class="login-top">
      <h1>Translation Proxy</h1>
      <button type="button" class="lang-switch-btn" style="padding:4px 10px;font-size:12px;">EN / 中文</button>
    </div>
    <p data-i18n="loginSubtitle">Enter the admin password to continue</p>
    <form id="loginForm">
      <div style="margin-bottom:14px;">
        <label data-i18n="adminPassword">Admin Password</label>
        <input id="loginPassword" type="password" autocomplete="current-password" data-i18n-ph="loginPlaceholder" placeholder="Enter admin.password or ADMIN_PASSWORD" required />
      </div>
      <div id="loginError" style="color:#fca5a5;font-size:12px;margin-bottom:12px;" class="hidden"></div>
      <button type="submit" class="primary" style="width:100%;padding:10px;" data-i18n="signIn">Sign In</button>
    </form>
  </div>
</div>

<div id="appView" class="layout hidden">
  <aside class="sidebar">
    <div class="brand">Translation Proxy<span data-i18n="brandSub">Multilingual Proxy Admin</span></div>
    <button class="nav-btn active" data-tab="dashboard" data-i18n="navDashboard">Dashboard</button>
    <button class="nav-btn" data-tab="logs" data-i18n="navLogs">Live Logs</button>
    <button class="nav-btn" data-tab="sites" data-i18n="navSites">Sites</button>
    <button class="nav-btn" data-tab="translation" data-i18n="navTranslation">Translation API</button>
    <button class="nav-btn" data-tab="corrections" data-i18n="navCorrections">Glossary</button>
    <button class="nav-btn" data-tab="cache" data-i18n="navCache">Cache Inspector</button>
    <button class="nav-btn" data-tab="settings" data-i18n="navSettings">System Settings</button>
    <div class="sidebar-footer">
      <button type="button" class="lang-switch-btn" style="width:100%;">EN / 中文</button>
      <button id="logoutBtn" style="width:100%;" data-i18n="logout">Sign Out</button>
    </div>
  </aside>

  <main class="main">
    <!-- Dashboard -->
    <section id="tab-dashboard" class="tab-sec">
      <div class="page-header">
        <h2 data-i18n="navDashboard">Dashboard</h2>
        <div class="row">
          <button id="btnToggleDebug" data-i18n="toggleDebug">Toggle Debug Logs</button>
          <button id="btnReloadCorr" data-i18n="reloadGlossary">Reload Glossary</button>
          <button id="btnSaveCache" class="primary" data-i18n="saveCacheDisk">Save Cache to Disk</button>
          <button id="btnRefreshDash" data-i18n="refresh">Refresh</button>
        </div>
      </div>
      <div class="cards" id="dashCards"></div>
      <div class="box">
        <h3 data-i18n="runtimeInfo">Runtime Info</h3>
        <div id="dashMeta" class="mono" style="color:var(--muted);line-height:1.8;"></div>
      </div>
      <div class="box">
        <h3 data-i18n="cacheByLang">In-Memory Phrase Cache by Language</h3>
        <div style="overflow-x:auto;">
          <table>
            <thead><tr><th data-i18n="colLangCode">Code</th><th data-i18n="colName">Name</th><th data-i18n="colEntries">Entries</th><th data-i18n="colStatus">Status</th></tr></thead>
            <tbody id="dashLangTable"></tbody>
          </table>
        </div>
      </div>
    </section>

    <!-- Live Logs -->
    <section id="tab-logs" class="tab-sec hidden">
      <div class="page-header">
        <h2><span data-i18n="navLogs">Live Logs</span> <span id="logStatus" style="font-size:12px;font-weight:400;margin-left:8px;color:var(--muted);"><span class="dot dot-off"></span></span></h2>
        <div class="row">
          <select id="logLevelFilter" style="width:120px;">
            <option value="ALL" data-i18n="levelAll">All Levels</option>
            <option value="INFO">INFO</option>
            <option value="WARN">WARN</option>
            <option value="ERROR">ERROR</option>
          </select>
          <input id="logSearchFilter" data-i18n-ph="logFilterPh" placeholder="Filter keyword / domain / tag..." style="width:220px;" />
          <label class="chk" style="margin:0;"><input id="logAutoScroll" type="checkbox" checked /><span data-i18n="autoScroll">Auto-scroll</span></label>
          <button id="btnLogPause" data-i18n="pause">Pause</button>
          <button id="btnLogClear" data-i18n="clear">Clear</button>
        </div>
      </div>
      <div id="logTerminal" class="terminal"></div>
    </section>

    <!-- Sites -->
    <section id="tab-sites" class="tab-sec hidden">
      <div class="page-header">
        <h2 data-i18n="navSites">Sites</h2>
        <button id="btnAddSite" class="primary" data-i18n="addSite">+ Add Site</button>
      </div>
      <div class="box" style="overflow-x:auto;">
        <table>
          <thead><tr>
            <th data-i18n="colName">Name</th>
            <th data-i18n="colBaseDomain">Base Domain</th>
            <th data-i18n="colSourceLang">Source</th>
            <th data-i18n="colOrigin">Origin URL</th>
            <th data-i18n="colEnabledLangs">Languages</th>
            <th data-i18n="colOptions">Options</th>
            <th data-i18n="colActions">Actions</th>
          </tr></thead>
          <tbody id="sitesTable"></tbody>
        </table>
      </div>
    </section>

    <!-- Translation -->
    <section id="tab-translation" class="tab-sec hidden">
      <div class="page-header">
        <h2 data-i18n="transTitle">Translation API Settings</h2>
      </div>
      <div id="envOverrideWarn" class="box hidden" style="border-color:var(--yellow);color:#fde047;font-size:12px;"></div>
      <div class="box">
        <form id="transForm">
          <div class="grid-2">
            <div><label data-i18n="lblApiUrl">API URL (OpenAI-compatible)</label><input id="tApiUrl" required placeholder="https://your-llm-api/v1/chat/completions" /></div>
            <div><label data-i18n="lblModel">Model Name</label><input id="tModel" required placeholder="your-model-name" /></div>
            <div><label data-i18n="lblApiKey">API Key (leave blank to keep existing)</label><input id="tApiKey" type="password" /></div>
            <div style="display:flex;align-items:flex-end;padding-bottom:6px;"><label class="chk"><input id="tClearKey" type="checkbox" /><span data-i18n="clearApiKey">Clear API Key (unauthenticated local backend)</span></label></div>
            <div><label data-i18n="lblConcurrency">Concurrency per Page</label><input id="tConcurrency" type="number" min="1" /></div>
            <div><label data-i18n="lblTimeout">Request Timeout (ms)</label><input id="tTimeout" type="number" min="1000" /></div>
            <div><label data-i18n="lblMaxChar">Max Chars per Chunk</label><input id="tMaxChar" type="number" min="100" /></div>
            <div><label data-i18n="lblCtxWin">Context Window (tokens)</label><input id="tCtxWin" type="number" min="1024" /></div>
            <div><label data-i18n="lblTemp">Temperature</label><input id="tTemp" type="number" step="0.1" min="0" max="2" /></div>
            <div><label data-i18n="lblMaxItems">Max Items per Chunk</label><input id="tMaxItems" type="number" min="1" /></div>
          </div>
          <div style="margin-top:12px;"><label data-i18n="lblSysPrompt">System Prompt (optional)</label><textarea id="tSysPrompt" rows="2"></textarea></div>
          <div style="margin-top:12px;"><label data-i18n="lblPromptTpl">Prompt Template ({{targetLanguage}}, {{sourceLanguage}}, {{text}})</label><textarea id="tPromptTpl" rows="3"></textarea></div>
          <div style="margin-top:16px;padding-top:14px;border-top:1px solid var(--border);">
            <div class="row" style="justify-content:space-between;align-items:center;margin-bottom:8px;">
              <div>
                <strong data-i18n="extraEndpointsTitle">Additional Translation Endpoints (Load Balancing &amp; Failover)</strong>
                <div class="muted" style="font-size:12px;" data-i18n="extraEndpointsHint">Optional extra OpenAI-compatible servers. Requests are automatically balanced to the least busy healthy node with automatic failover.</div>
              </div>
              <button type="button" id="btnAddEndpoint" data-i18n="addEndpoint">+ Add Endpoint</button>
            </div>
            <div id="endpointsList" style="display:flex;flex-direction:column;gap:8px;"></div>
          </div>
          <div class="row" style="margin-top:14px;">
            <button type="submit" class="primary" data-i18n="saveHotReload">Save &amp; Hot Reload</button>
          </div>
        </form>
      </div>
      <div class="box">
        <h3 data-i18n="testConnTitle">Test Translation Connectivity</h3>
        <div class="grid-2">
          <div><label data-i18n="lblTestText">Sample Text</label><input id="testText" value="Welcome to our multilingual website!" /></div>
          <div><label data-i18n="lblTargetLang">Target Language</label><select id="testLang"></select></div>
        </div>
        <div class="row" style="margin-top:12px;">
          <button id="btnTestTrans" class="primary" data-i18n="sendTest">Send Test Request</button>
        </div>
        <div id="testResult" class="mono hidden" style="margin-top:12px;padding:10px;background:#0b1220;border:1px solid var(--border);border-radius:6px;"></div>
      </div>
    </section>

    <!-- Corrections -->
    <section id="tab-corrections" class="tab-sec hidden">
      <div class="page-header">
        <h2 data-i18n="glossaryTitle">Manual Glossary Corrections</h2>
        <div class="row">
          <button id="btnToggleCorrJson" data-i18n="toggleJson">Toggle JSON Editor</button>
          <button id="btnSaveCorr" class="primary" data-i18n="saveHotReload">Save &amp; Hot Reload</button>
        </div>
      </div>
      <div id="corrTableWrap">
        <div class="box">
          <h3 data-i18n="addGlossaryEntry">Add Glossary Override</h3>
          <div class="grid-2">
            <div><label data-i18n="lblGlossaryLang">Target Language (e.g. zh / ja / _global)</label><input id="corrLang" value="zh" /></div>
            <div><label data-i18n="lblGlossarySrc">Source Phrase (case-insensitive)</label><input id="corrSrc" data-i18n-ph="phGlossarySrc" placeholder="e.g. Example Brand" /></div>
            <div><label data-i18n="lblGlossaryDst">Fixed Translation</label><input id="corrDst" data-i18n-ph="phGlossaryDst" placeholder="e.g. Custom Brand Name" /></div>
            <div style="display:flex;align-items:flex-end;"><button id="btnAddCorr" class="primary" data-i18n="addToList">Add to List</button></div>
          </div>
        </div>
        <div class="box" style="overflow-x:auto;">
          <table>
            <thead><tr><th data-i18n="colLangCode">Language</th><th data-i18n="colOriginal">Source</th><th data-i18n="colFixedTrans">Translation</th><th data-i18n="colActions">Actions</th></tr></thead>
            <tbody id="corrTable"></tbody>
          </table>
        </div>
      </div>
      <div id="corrJsonWrap" class="box hidden">
        <label>translation_corrections.json</label>
        <textarea id="corrJsonText" rows="16" class="mono"></textarea>
      </div>
    </section>

    <!-- Cache -->
    <section id="tab-cache" class="tab-sec hidden">
      <div class="page-header">
        <h2 data-i18n="cacheTitle">SQLite Cache Inspector</h2>
        <button id="btnSaveCache2" class="primary" data-i18n="saveCacheDisk">Save Cache to Disk</button>
      </div>
      <div class="box">
        <div class="row">
          <select id="cacheLangSel" style="width:180px;"></select>
          <input id="cacheQuery" data-i18n-ph="cacheSearchPh" placeholder="Search source key or translation (top 80 matches)..." style="flex:1;min-width:220px;" />
          <button id="btnSearchCache" class="primary" data-i18n="search">Search</button>
        </div>
        <div id="cacheMeta" style="margin-top:10px;font-size:12px;color:var(--muted);"></div>
      </div>
      <div class="box" style="overflow-x:auto;">
        <table>
          <thead><tr><th style="width:36%;" data-i18n="colSourceKey">Source Key</th><th style="width:44%;" data-i18n="colTranslation">Translation</th><th data-i18n="colHits">Hits</th><th data-i18n="colActions">Actions</th></tr></thead>
          <tbody id="cacheTable"></tbody>
        </table>
      </div>
    </section>

    <!-- System Settings -->
    <section id="tab-settings" class="tab-sec hidden">
      <div class="page-header">
        <h2 data-i18n="settingsTitle">System &amp; Cache Settings</h2>
      </div>
      <div class="box">
        <h3 data-i18n="cacheSettingsTitle">SQLite &amp; Hot LRU Cache Limits</h3>
        <div id="hotCacheEnvWarn" class="box hidden" style="border-color:var(--yellow);color:#fde047;font-size:12px;margin-bottom:12px;"></div>
        <form id="settingsForm">
          <div class="grid-2">
            <div><label data-i18n="lblHotCacheSize">In-Memory Hot LRU Cache Size (entries, &gt;= 1000)</label><input id="setHotCacheSize" type="number" min="1000" required /></div>
            <div><label data-i18n="lblCleanupThreshold">Max Disk Entries per Language (0 = unlimited)</label><input id="setCleanupThreshold" type="number" min="0" required /></div>
            <div><label data-i18n="lblMaxPhraseLen">Max Phrase Length to Cache (chars)</label><input id="setMaxPhraseLen" type="number" min="100" required /></div>
            <div><label data-i18n="lblSaveInterval">WAL &amp; Hit-Count Sync Interval (ms)</label><input id="setSaveInterval" type="number" min="10000" required /></div>
          </div>
          <div style="margin-top:12px;">
            <label class="chk"><input id="setDebug" type="checkbox" /><span data-i18n="lblEnableDebug">Enable Verbose Debug Logs</span></label>
          </div>
          <div class="row" style="margin-top:14px;">
            <button type="submit" class="primary" data-i18n="saveHotReload">Save &amp; Hot Reload</button>
          </div>
        </form>
      </div>
      <div class="box">
        <h3 data-i18n="adminPwdTitle">Admin Password</h3>
        <div id="pwdEnvWarn" class="box hidden" style="border-color:var(--yellow);color:#fde047;font-size:12px;margin-bottom:12px;"></div>
        <form id="pwdForm">
          <div class="grid-2">
            <div><label data-i18n="lblCurPwd">Current Password</label><input id="setCurPwd" type="password" autocomplete="current-password" required /></div>
            <div></div>
            <div><label data-i18n="lblNewPwd">New Password (min 6 chars)</label><input id="setNewPwd" type="password" autocomplete="new-password" minlength="6" required /></div>
            <div><label data-i18n="lblConfirmPwd">Confirm New Password</label><input id="setConfirmPwd" type="password" autocomplete="new-password" minlength="6" required /></div>
          </div>
          <div class="row" style="margin-top:14px;">
            <button type="submit" class="primary" id="btnSavePwd" data-i18n="updatePwdBtn">Update Admin Password</button>
          </div>
        </form>
      </div>
    </section>
  </main>
</div>

<!-- Site Edit Modal -->
<div id="siteModal" class="modal-bg hidden">
  <div class="modal">
    <div class="page-header" style="margin-bottom:12px;">
      <h2 id="siteModalTitle">Edit Site</h2>
      <button id="btnCloseSiteModal" data-i18n="close">Close</button>
    </div>
    <form id="siteForm">
      <input type="hidden" id="sIdx" />
      <div class="grid-2">
        <div><label data-i18n="lblSiteName">Site Name</label><input id="sName" placeholder="My Website" /></div>
        <div><label data-i18n="lblBaseDomain">Base Domain (baseDomain) *</label><input id="sBaseDomain" required placeholder="yourdomain.com" /></div>
        <div><label data-i18n="lblPrimaryHost">Primary Host (primaryHost)</label><input id="sPrimaryHost" placeholder="www.yourdomain.com" /></div>
        <div><label data-i18n="lblSourceUrl">Origin URL (sourceUrl) *</label><input id="sSourceUrl" required placeholder="https://www.yourdomain.com" /></div>
        <div><label data-i18n="lblSourceLang">Source Language (sourceLang)</label>
          <div style="display:flex;align-items:center;gap:8px;">
            <img id="sSourceLangFlag" class="lang-flag" style="width:24px;height:24px;" src="/images/lang/24/en.png" alt="" onerror="this.hidden=true" />
            <input id="sSourceLang" value="en" />
          </div>
        </div>
        <div><label data-i18n="lblProtocol">Public Protocol</label>
          <select id="sProtocol"><option value="https">https</option><option value="http">http</option><option value="auto">auto</option></select>
        </div>
      </div>
      <div class="grid-2" style="margin-top:10px;">
        <div><label data-i18n="lblRewriteDomains">Rewrite Domains (comma-separated)</label><input id="sRewriteDomains" placeholder="yourdomain.com, www.yourdomain.com" /></div>
        <div><label data-i18n="lblIgnorePaths">Ignore Path Prefixes (comma-separated)</label><input id="sIgnorePaths" placeholder="/admin, /api" /></div>
        <div><label data-i18n="lblSkipTags">Skip HTML Tags (comma-separated)</label><input id="sSkipTags" placeholder="script, style, noscript, textarea, template" /></div>
        <div><label data-i18n="lblAliases">Subdomain Aliases (e.g. cn=zh, tw=zt, jp=ja)</label><input id="sSubdomainAliases" placeholder="cn=zh, tw=zt, jp=ja" /></div>
      </div>
      <div style="margin-top:12px;">
        <div class="lang-toolbar">
          <label style="margin:0;"><span data-i18n="lblEnabledLangs">Enabled Languages</span> <span id="sLangSummary" class="badge b-blue" style="margin-left:6px;"></span></label>
          <div class="row" style="gap:6px;">
            <button type="button" class="mini-btn" id="btnLangAllMode" data-i18n="langAllMode">All Languages (Clear)</button>
            <button type="button" class="mini-btn" id="btnLangSelectAll" data-i18n="selectAll">Select All</button>
            <button type="button" class="mini-btn" id="btnLangInvert" data-i18n="invertSel">Invert</button>
          </div>
        </div>
        <div id="sLangGrid" class="lang-grid"></div>
        <div style="font-size:11px;color:var(--muted);margin-top:4px;" data-i18n="langGridHint">Leave all unchecked to enable all languages; check specific languages to restrict.</div>
      </div>
      <div style="margin-top:10px;">
        <label data-i18n="lblSourceHeaders">Custom Origin Headers (JSON, e.g. {"Host":"www.yourdomain.com"})</label>
        <textarea id="sSourceHeaders" rows="2" class="mono">{}</textarea>
      </div>
      <div class="row" style="margin-top:12px;">
        <label class="chk"><input id="sSeo" type="checkbox" checked /><span data-i18n="optSeo">Auto SEO / hreflang</span></label>
        <label class="chk"><input id="sCookies" type="checkbox" checked /><span data-i18n="optCookies">Forward &amp; Rewrite Cookies</span></label>
        <label class="chk"><input id="sMethods" type="checkbox" checked /><span data-i18n="optMethods">Allow POST / non-GET</span></label>
        <label class="chk"><input id="sRtl" type="checkbox" /><span data-i18n="optRtl">Auto dir="rtl" for RTL</span></label>
      </div>
      <div class="row" style="margin-top:16px;justify-content:flex-end;">
        <button type="button" id="btnCancelSiteModal" data-i18n="cancel">Cancel</button>
        <button type="submit" class="primary" data-i18n="saveSiteBtn">Save Site &amp; Hot Reload</button>
      </div>
    </form>
  </div>
</div>

<div id="toast" class="toast hidden"></div>

<script>
const $ = (id) => document.getElementById(id);

const I18N = {
  en: {
    pageTitle: 'Translation Proxy Admin',
    brandSub: 'Multilingual Proxy Admin',
    loginSubtitle: 'Enter the admin password to continue',
    adminPassword: 'Admin Password',
    loginPlaceholder: 'Enter admin.password or ADMIN_PASSWORD',
    signIn: 'Sign In',
    logout: 'Sign Out',
    navDashboard: 'Dashboard',
    navLogs: 'Live Logs',
    navSites: 'Sites',
    navTranslation: 'Translation API',
    navCorrections: 'Glossary',
    navCache: 'Cache Inspector',
    navSettings: 'System Settings',
    settingsTitle: 'System & Cache Settings',
    cacheSettingsTitle: 'SQLite & Hot LRU Cache Limits',
    lblHotCacheSize: 'In-Memory Hot LRU Cache Size (entries, >= 1000)',
    lblCleanupThreshold: 'Max Disk Entries per Language (0 = unlimited)',
    lblMaxPhraseLen: 'Max Phrase Length to Cache (chars)',
    lblSaveInterval: 'WAL & Hit-Count Sync Interval (ms)',
    lblEnableDebug: 'Enable Verbose Debug Logs',
    adminPwdTitle: 'Admin Password',
    lblCurPwd: 'Current Password',
    lblNewPwd: 'New Password (min 6 chars)',
    lblConfirmPwd: 'Confirm New Password',
    updatePwdBtn: 'Update Admin Password',
    pwdMismatch: 'New password and confirmation do not match',
    settingsSaved: 'System & cache settings saved and hot-reloaded',
    pwdUpdated: 'Admin password updated (other sessions signed out)',
    pwdEnvWarn: 'Notice: ADMIN_PASSWORD environment variable is currently set and overrides config.json. Remove ADMIN_PASSWORD from your container/Portainer env to change the password here.',
    hotCacheEnvWarn: 'Notice: HOT_CACHE_SIZE environment variable is currently set and overrides config.json.',
    toggleDebug: 'Toggle Debug Logs',
    reloadGlossary: 'Reload Glossary',
    saveCacheDisk: 'Checkpoint SQLite',
    refresh: 'Refresh',
    runtimeInfo: 'Runtime Info',
    cacheByLang: 'SQLite Phrase Cache by Language',
    hotLruLabel: 'Hot LRU Cache',
    colLangCode: 'Code',
    colName: 'Name',
    colEntries: 'Entries',
    colStatus: 'Status',
    colBaseDomain: 'Base Domain',
    colSourceLang: 'Source',
    colOrigin: 'Origin URL',
    colEnabledLangs: 'Languages',
    colOptions: 'Options',
    colActions: 'Actions',
    colOriginal: 'Source',
    colFixedTrans: 'Translation',
    colSourceKey: 'Source Key',
    colTranslation: 'Translation',
    colHits: 'Hits',
    levelAll: 'All Levels',
    logFilterPh: 'Filter keyword / domain / tag...',
    autoScroll: 'Auto-scroll',
    pause: 'Pause',
    resume: 'Resume',
    clear: 'Clear',
    addSite: '+ Add Site',
    transTitle: 'Translation API Settings',
    lblApiUrl: 'API URL (OpenAI-compatible)',
    lblModel: 'Model Name',
    lblApiKey: 'API Key (leave blank to keep existing)',
    clearApiKey: 'Clear API Key (unauthenticated local backend)',
    extraEndpointsTitle: 'Additional Translation Endpoints (Load Balancing & Failover)',
    extraEndpointsHint: 'Optional extra OpenAI-compatible servers. Requests are automatically balanced to the least busy healthy node with automatic failover.',
    addEndpoint: '+ Add Endpoint',
    epModelPh: 'Model (blank = inherit default)',
    epKeyPh: 'API Key (blank = keep / inherit)',
    epEnabled: 'Enabled',
    epTest: 'Test',
    epRemove: 'Remove',
    epEmpty: 'No extra endpoints configured (using primary API URL only).',
    lblConcurrency: 'Concurrency per Page',
    lblTimeout: 'Request Timeout (ms)',
    lblMaxChar: 'Max Chars per Chunk',
    lblCtxWin: 'Context Window (tokens)',
    lblTemp: 'Temperature',
    lblMaxItems: 'Max Items per Chunk',
    lblSysPrompt: 'System Prompt (optional)',
    lblPromptTpl: 'Prompt Template ({{targetLanguage}}, {{sourceLanguage}}, {{text}})',
    saveHotReload: 'Save & Hot Reload',
    testConnTitle: 'Test Translation Connectivity',
    lblTestText: 'Sample Text',
    lblTargetLang: 'Target Language',
    sendTest: 'Send Test Request',
    testing: 'Testing...',
    glossaryTitle: 'Manual Glossary Corrections',
    toggleJson: 'Toggle JSON Editor',
    addGlossaryEntry: 'Add Glossary Override',
    lblGlossaryLang: 'Target Language (e.g. zh / ja / _global)',
    lblGlossarySrc: 'Source Phrase (case-insensitive)',
    lblGlossaryDst: 'Fixed Translation',
    phGlossarySrc: 'e.g. Example Brand',
    phGlossaryDst: 'e.g. Custom Brand Name',
    addToList: 'Add to List',
    cacheTitle: 'In-Memory Cache Inspector',
    cacheSearchPh: 'Search source key or translation (top 80 matches)...',
    search: 'Search',
    close: 'Close',
    cancel: 'Cancel',
    edit: 'Edit',
    del: 'Delete',
    updateBtn: 'Update',
    lblSiteName: 'Site Name',
    lblBaseDomain: 'Base Domain (baseDomain) *',
    lblPrimaryHost: 'Primary Host (primaryHost)',
    lblSourceUrl: 'Origin URL (sourceUrl) *',
    lblSourceLang: 'Source Language (sourceLang)',
    lblProtocol: 'Public Protocol',
    lblRewriteDomains: 'Rewrite Domains (comma-separated)',
    lblIgnorePaths: 'Ignore Path Prefixes (comma-separated)',
    lblSkipTags: 'Skip HTML Tags (comma-separated)',
    lblAliases: 'Subdomain Aliases (e.g. cn=zh, tw=zt, jp=ja)',
    lblEnabledLangs: 'Enabled Languages',
    langAllMode: 'All Languages (Clear)',
    selectAll: 'Select All',
    invertSel: 'Invert',
    langGridHint: 'Leave all unchecked to enable all languages; check specific languages to restrict.',
    lblSourceHeaders: 'Custom Origin Headers (JSON, e.g. {"Host":"www.yourdomain.com"})',
    optSeo: 'Auto SEO / hreflang',
    optCookies: 'Forward & Rewrite Cookies',
    optMethods: 'Allow POST / non-GET',
    optRtl: 'Auto dir="rtl" for RTL',
    saveSiteBtn: 'Save Site & Hot Reload',
    statUptime: 'Uptime',
    statPorts: 'Proxy :{p} / Admin :{a}',
    statRequests: 'Total Requests',
    statTranslatedPages: 'Translated pages: {n}',
    statHitRate: 'Cache Hit Rate',
    statHitSub: 'Hits {h} / API {a}',
    statTotalPhrases: 'Cached Phrases',
    statCacheSub: '{l} languages, {d} unsaved',
    statMem: 'Memory (RSS)',
    statErrors: 'Errors',
    statErrSub: 'API {a} / Origin {p}',
    cfgFile: 'Config file',
    transModel: 'Model',
    modelUnset: 'Not configured — set in Translation API tab',
    debugLogs: 'Debug logs',
    on: 'ON',
    off: 'OFF',
    lastSave: 'Last disk save',
    neverSaved: 'Not saved since startup',
    dirtyBadge: 'Unsaved changes',
    syncedBadge: 'Synced',
    noCacheData: 'No cached phrases yet',
    noSites: 'No sites configured yet. Click "+ Add Site" to get started.',
    allLangsBadge: 'All Languages',
    allLangsUnrestricted: 'All Languages (unrestricted)',
    selectedCount: 'Selected {c} / {t}',
    primaryPrefix: 'Primary',
    aliasPrefix: 'Aliases',
    aliasTag: 'alias',
    addSiteTitle: 'Add Site',
    editSiteTitle: 'Edit Site: {name}',
    siteSaved: 'Site configuration saved and hot-reloaded',
    siteDeleted: 'Site deleted and hot-reloaded',
    confirmDeleteSite: 'Delete site {domain}?',
    aliasFormatErr: 'Invalid alias "{item}". Use format like cn=zh, tw=zt',
    apiKeyConfigured: 'Configured: {masked} (leave blank to keep)',
    apiKeyEmpty: 'No API key configured',
    envWarn: 'Note: Environment variables {list} are set and take precedence at runtime.',
    transSaved: 'Translation settings saved and hot-reloaded',
    testOk: 'Success ({ms}ms | {model})\\nTranslated: {out}',
    noGlossary: 'No glossary entries',
    fillGlossaryWarn: 'Please enter both source phrase and translation',
    addedGlossaryHint: 'Added to list — click "Save & Hot Reload" to apply',
    glossarySaved: 'Glossary saved and hot-reloaded',
    cacheMeta: '[{lang}] {total} total entries, {matched} matched (showing {shown})',
    cacheUnsaved: ' · unsaved changes',
    noMatches: 'No matching entries',
    cacheUpdated: 'Updated in memory (click "Save Cache to Disk" to persist)',
    confirmDeleteCache: 'Delete this cached entry?',
    cacheDeleted: 'Removed from memory',
    logConnecting: 'Connecting...',
    logConnected: 'Live',
    logReconnecting: 'Disconnected, reconnecting...',
    logDisconnected: 'Disconnected',
    debugToggled: 'Debug logging {state}',
    sessionExpired: 'Session expired, please sign in again',
    reqFailed: 'Request failed ({code})'
  },
  zh: {
    pageTitle: 'Translation Proxy 管理后台',
    brandSub: '多语言反代管理后台',
    loginSubtitle: '请输入管理后台密码以继续',
    adminPassword: '管理员密码',
    loginPlaceholder: '输入 admin.password 或 ADMIN_PASSWORD',
    signIn: '登录',
    logout: '退出登录',
    navDashboard: '状态总览',
    navLogs: '实时日志',
    navSites: '站点管理',
    navTranslation: '翻译服务',
    navCorrections: '人工纠错',
    navCache: '缓存管理',
    navSettings: '系统设置',
    settingsTitle: '系统与缓存设置',
    cacheSettingsTitle: 'SQLite 磁盘缓存与内存 LRU 热缓存上限',
    lblHotCacheSize: '有界内存 LRU 热缓存上限（条数，>= 1000）',
    lblCleanupThreshold: '单语种磁盘缓存条数上限（0 = 不限制）',
    lblMaxPhraseLen: '单条允许缓存的最大字符数',
    lblSaveInterval: '统计计数与 WAL 自动同步间隔（ms）',
    lblEnableDebug: '开启详细调试日志 (debug)',
    adminPwdTitle: '修改管理员密码',
    lblCurPwd: '当前密码',
    lblNewPwd: '新密码（至少 6 位）',
    lblConfirmPwd: '确认新密码',
    updatePwdBtn: '更新管理员密码',
    pwdMismatch: '两次输入的新密码不一致',
    settingsSaved: '系统与缓存设置已保存并热生效',
    pwdUpdated: '管理员密码已更新（其他设备登录态已失效）',
    pwdEnvWarn: '提示：当前容器设置了 ADMIN_PASSWORD 环境变量，它会覆盖 config.json 中的密码。如需在后台直接改密码，请先在 Portainer Stack 中删掉 ADMIN_PASSWORD 环境变量。',
    hotCacheEnvWarn: '提示：当前容器设置了 HOT_CACHE_SIZE 环境变量，它会覆盖 config.json 中的设置。',
    toggleDebug: '切换调试日志',
    reloadGlossary: '重载纠错字典',
    saveCacheDisk: '同步统计并合并 WAL',
    refresh: '刷新',
    runtimeInfo: '运行信息',
    cacheByLang: '各语种 SQLite 缓存分布',
    hotLruLabel: '内存 LRU 热缓存',
    colLangCode: '语言代码',
    colName: '名称',
    colEntries: '词条数',
    colStatus: '状态',
    colBaseDomain: '根域名',
    colSourceLang: '源语言',
    colOrigin: '回源地址',
    colEnabledLangs: '启用语种',
    colOptions: '选项',
    colActions: '操作',
    colOriginal: '原文',
    colFixedTrans: '指定译文',
    colSourceKey: '原文 Key',
    colTranslation: '当前译文',
    colHits: '命中次数',
    levelAll: '全部级别',
    logFilterPh: '关键词 / 域名 / 标签过滤...',
    autoScroll: '自动滚动',
    pause: '暂停',
    resume: '继续',
    clear: '清屏',
    addSite: '+ 新增站点',
    transTitle: '翻译服务配置',
    lblApiUrl: 'API 地址 (OpenAI 兼容)',
    lblModel: '模型名称 (model)',
    lblApiKey: 'API Key (留空则保留原密钥)',
    clearApiKey: '清空 API Key（无鉴权本地节点如 Ollama）',
    extraEndpointsTitle: '额外翻译服务器节点（负载均衡与故障转移）',
    extraEndpointsHint: '可选添加多个 OpenAI 兼容翻译节点。系统会自动将请求分配给最空闲的健康节点，节点异常时自动切换重试。',
    addEndpoint: '+ 新增节点',
    epModelPh: '模型名（留空则继承默认）',
    epKeyPh: 'API Key（留空保留原密钥/继承默认）',
    epEnabled: '启用',
    epTest: '测试',
    epRemove: '移除',
    epEmpty: '暂未配置额外节点（当前仅使用上方主 API 地址）。',
    lblConcurrency: '单页并发数 (concurrency)',
    lblTimeout: '单次请求超时 ms (timeoutMs)',
    lblMaxChar: '单块最大字符 (maxCharChunk)',
    lblCtxWin: '上下文长度 (contextWindow)',
    lblTemp: '采样温度 (temperature)',
    lblMaxItems: '单块条数 (maxItemsChunk)',
    lblSysPrompt: 'System Prompt（可选）',
    lblPromptTpl: 'Prompt 模板（支持 {{targetLanguage}} / {{sourceLanguage}} / {{text}}）',
    saveHotReload: '保存并热生效',
    testConnTitle: '一键测试翻译连通性',
    lblTestText: '测试原文',
    lblTargetLang: '目标语言',
    sendTest: '发送测试请求',
    testing: '测试中...',
    glossaryTitle: '人工纠错字典',
    toggleJson: '切换 JSON 编辑',
    addGlossaryEntry: '新增纠错词条',
    lblGlossaryLang: '目标语言代码（如 zh / ja / _global）',
    lblGlossarySrc: '原文（忽略大小写）',
    lblGlossaryDst: '指定译文',
    phGlossarySrc: '例如：Example Brand',
    phGlossaryDst: '例如：示例品牌',
    addToList: '添加到列表',
    cacheTitle: '内存缓存查改删',
    cacheSearchPh: '输入原文或译文关键词检索（最多返回前 80 条）...',
    search: '搜索',
    close: '关闭',
    cancel: '取消',
    edit: '编辑',
    del: '删除',
    updateBtn: '修改',
    lblSiteName: '站点名称',
    lblBaseDomain: '根域名 (baseDomain) *',
    lblPrimaryHost: '主站域名 (primaryHost)',
    lblSourceUrl: '回源地址 (sourceUrl) *',
    lblSourceLang: '源站语言 (sourceLang)',
    lblProtocol: '公开协议 (publicProtocol)',
    lblRewriteDomains: '需重写域名 (rewriteDomains，逗号分隔)',
    lblIgnorePaths: '忽略路径前缀 (ignorePaths，逗号分隔)',
    lblSkipTags: '跳过标签 (skipTags，逗号分隔)',
    lblAliases: '子域名别名 (subdomainAliases，如 cn=zh, tw=zt, jp=ja)',
    lblEnabledLangs: '启用语种 (enabledLanguages)',
    langAllMode: '全部语种（清空勾选）',
    selectAll: '全选',
    invertSel: '反选',
    langGridHint: '不勾选任何语种 = 启用全部语种；勾选指定语种 = 仅启用所选语种。',
    lblSourceHeaders: '自定义回源请求头 (sourceHeaders JSON，例如 {"Host":"www.yourdomain.com"})',
    optSeo: '自动注入 SEO/hreflang',
    optCookies: '透传与重写 Cookie',
    optMethods: '允许 POST 等非 GET 请求',
    optRtl: 'RTL 语种自动设 dir="rtl"',
    saveSiteBtn: '保存站点并热生效',
    statUptime: '运行时长',
    statPorts: '代理端口 :{p} / 后台 :{a}',
    statRequests: '代理请求总数',
    statTranslatedPages: '已翻译页面: {n}',
    statHitRate: '短语缓存命中率',
    statHitSub: '命中 {h} / API {a}',
    statTotalPhrases: '内存缓存总词条',
    statCacheSub: '{l} 种语言，待落盘 {d} 种',
    statMem: '进程内存 (RSS)',
    statErrors: '异常计数',
    statErrSub: 'API 失败 {a} / 回源失败 {p}',
    cfgFile: '配置文件',
    transModel: '翻译模型',
    modelUnset: '尚未配置，请前往「翻译服务」填写',
    debugLogs: '调试日志',
    on: '开启',
    off: '关闭',
    lastSave: '上次落盘',
    neverSaved: '本次启动后尚未落盘',
    dirtyBadge: '有新增未落盘',
    syncedBadge: '已同步',
    noCacheData: '暂无缓存数据',
    noSites: '尚未配置任何站点，请点击右上角「+ 新增站点」开始配置。',
    allLangsBadge: '全部语种',
    allLangsUnrestricted: '全部语种 (未限制)',
    selectedCount: '已选 {c} / {t} 种',
    primaryPrefix: '主站',
    aliasPrefix: '别名',
    aliasTag: '别名',
    addSiteTitle: '新增站点',
    editSiteTitle: '编辑站点: {name}',
    siteSaved: '站点配置已保存并热生效',
    siteDeleted: '站点已删除并热生效',
    confirmDeleteSite: '确定删除站点 {domain} ？',
    aliasFormatErr: '子域名别名格式错误: "{item}"，请使用如 cn=zh, tw=zt 的格式',
    apiKeyConfigured: '当前已配置: {masked}（留空不修改）',
    apiKeyEmpty: '当前未配置 API Key',
    envWarn: '提示：当前容器设置了环境变量 {list}，这些字段运行时会优先取环境变量值。',
    transSaved: '翻译服务配置已保存并热生效',
    testOk: '测试成功 ({ms}ms | {model})\\n译文: {out}',
    noGlossary: '暂无纠错词条',
    fillGlossaryWarn: '请填写原文和指定译文',
    addedGlossaryHint: '已加入列表，请点击右上角「保存并热生效」',
    glossarySaved: '人工纠错字典已保存并热生效',
    cacheMeta: '语言 [{lang}] 共 {total} 条缓存，当前匹配 {matched} 条（展示前 {shown} 条）',
    cacheUnsaved: ' · 有未落盘变更',
    noMatches: '无匹配词条',
    cacheUpdated: '已更新内存缓存（可点击右上角立即落盘）',
    confirmDeleteCache: '确定删除该条缓存？',
    cacheDeleted: '已从内存删除',
    logConnecting: '连接中...',
    logConnected: '实时连接中',
    logReconnecting: '断开，正在重连...',
    logDisconnected: '已断开',
    debugToggled: '调试日志已{state}',
    sessionExpired: '会话已过期，请重新登录',
    reqFailed: '请求失败 ({code})'
  }
};

function detectUiLang() {
  try {
    const saved = localStorage.getItem('mtp_admin_lang');
    if (saved === 'en' || saved === 'zh') return saved;
  } catch {}
  return ((navigator.language || '').toLowerCase().startsWith('zh')) ? 'zh' : 'en';
}

let uiLang = detectUiLang();
let state = { activeTab: 'dashboard', sites: [], languages: {}, lastTrans: null, lastEnv: null, corrections: {}, corrRows: [], cacheItems: [], corrJsonMode: false, logSource: null, logPaused: false, logStateKey: 'logDisconnected', logConnected: false, logs: [] };

function t(key, vars) {
  let str = (I18N[uiLang] && I18N[uiLang][key]) || I18N.en[key] || key;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      str = str.split('{' + k + '}').join(String(v));
    }
  }
  return str;
}

function applyUiLanguage() {
  document.documentElement.lang = uiLang === 'zh' ? 'zh-CN' : 'en';
  document.title = t('pageTitle');
  document.querySelectorAll('[data-i18n]').forEach(el => { el.textContent = t(el.dataset.i18n); });
  document.querySelectorAll('[data-i18n-ph]').forEach(el => { el.placeholder = t(el.dataset.i18nPh); });
  document.querySelectorAll('.lang-switch-btn').forEach(btn => {
    btn.textContent = uiLang === 'zh' ? 'Switch to English' : '切换中文';
  });
  $('btnLogPause').textContent = state.logPaused ? t('resume') : t('pause');
  setLogStatus(state.logConnected, t(state.logStateKey));
  if (!$('appView').classList.contains('hidden')) {
    if (state.activeTab === 'dashboard') loadDashboard();
    if (state.sites) renderSitesTable();
    if (state.lastTrans) fillTranslationForm(state.lastTrans, state.lastEnv);
    if (state.activeTab === 'corrections') renderCorrections();
    if (state.activeTab === 'cache') searchCache();
    updateLangSummary();
  }
}

document.querySelectorAll('.lang-switch-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    uiLang = uiLang === 'zh' ? 'en' : 'zh';
    try { localStorage.setItem('mtp_admin_lang', uiLang); } catch {}
    applyUiLanguage();
  });
});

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
  if (!badge) return;
  if (checkedCount === 0) {
    badge.className = 'badge b-green';
    badge.textContent = t('allLangsUnrestricted');
  } else {
    badge.className = 'badge b-blue';
    badge.textContent = t('selectedCount', { c: checkedCount, t: chks.length });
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
      entries.push({ code, name: mapped ? (baseName + ' (' + t('aliasTag') + ')') : code, iconCode });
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
  if (uiLang === 'zh') return (d ? d + '天 ' : '') + h + '时 ' + m + '分 ' + sec + '秒';
  return (d ? d + 'd ' : '') + h + 'h ' + m + 'm ' + sec + 's';
}

async function api(url, opts = {}) {
  const r = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined
  });
  if (r.status === 401 && url !== '/api/login') {
    showLogin();
    throw new Error(t('sessionExpired'));
  }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || t('reqFailed', { code: r.status }));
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

document.querySelectorAll('.nav-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    const tab = btn.dataset.tab;
    state.activeTab = tab;
    document.querySelectorAll('.nav-btn').forEach(b => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.tab-sec').forEach(sec => sec.classList.toggle('hidden', sec.id !== 'tab-' + tab));
    if (tab === 'dashboard') loadDashboard();
    if (tab === 'logs') startLogStream(); else stopLogStream();
    if (tab === 'sites' || tab === 'translation') loadConfig();
    if (tab === 'corrections') loadCorrections();
    if (tab === 'cache') initCacheTab();
  });
});

async function loadDashboard() {
  try {
    const d = await api('/api/status');
    $('dashCards').innerHTML = [
      [t('statUptime'), fmtUptime(d.uptimeMs), t('statPorts', { p: d.server.proxyPort, a: d.server.adminPort })],
      [t('statRequests'), d.stats.totalRequests.toLocaleString(), t('statTranslatedPages', { n: d.stats.translatedPages.toLocaleString() })],
      [t('statHitRate'), d.stats.hitRate + '%', t('statHitSub', { h: (d.stats.phraseCacheHits + d.stats.phraseCorrectionHits).toLocaleString(), a: d.stats.phraseApiCalls.toLocaleString() })],
      [t('statTotalPhrases'), d.stats.totalPhrases.toLocaleString(), t('statCacheSub', { l: d.stats.cachedLanguages, d: d.stats.dirtyLanguages.length })],
      [t('statMem'), d.memory.rssMb + ' MB', 'Heap: ' + d.memory.heapUsedMb + ' / ' + d.memory.heapTotalMb + ' MB'],
      [t('statErrors'), (d.stats.apiErrors + d.stats.proxyErrors), t('statErrSub', { a: d.stats.apiErrors, p: d.stats.proxyErrors })]
    ].map(([k, v, sub]) => '<div class="card"><div class="k">' + esc(k) + '</div><div class="v">' + esc(v) + '</div><div class="sub">' + esc(sub) + '</div></div>').join('');

    $('dashMeta').innerHTML =
      esc(t('cfgFile')) + ': ' + esc(d.server.configPath) + '<br>' +
      esc(t('transModel')) + ': ' + (d.server.model ? (esc(d.server.model) + ' (' + esc(d.server.apiUrl) + ')') : '<span class="badge b-yellow">' + esc(t('modelUnset')) + '</span>') + '<br>' +
      esc(t('debugLogs')) + ': ' + (d.server.debug ? '<span class="badge b-green">' + esc(t('on')) + '</span>' : '<span class="badge b-blue">' + esc(t('off')) + '</span>') +
      ' &nbsp;|&nbsp; ' + esc(t('hotLruLabel')) + ': ' + (d.stats.hotCacheSize || 0).toLocaleString() + ' / ' + (d.stats.hotCacheMax || 0).toLocaleString() +
      ' &nbsp;|&nbsp; ' + esc(t('lastSave')) + ': ' + (d.stats.lastCacheSaveAt ? new Date(d.stats.lastCacheSaveAt).toLocaleString() : esc(t('neverSaved')));

    $('dashLangTable').innerHTML = d.langStats.length
      ? d.langStats.map(x => '<tr><td class="mono"><span class="lang-inline">' + langIconHtml(x.lang, 18) + esc(x.lang) + '</span></td><td>' + esc(x.name) + '</td><td>' + x.count.toLocaleString() + '</td><td>' + (x.dirty ? '<span class="badge b-yellow">' + esc(t('dirtyBadge')) + '</span>' : '<span class="badge b-green">' + esc(t('syncedBadge')) + '</span>') + '</td></tr>').join('')
      : '<tr><td colspan="4" style="color:var(--muted);">' + esc(t('noCacheData')) + '</td></tr>';
  } catch (err) { toast(err.message, true); }
}

async function doSaveCache() {
  try {
    const r = await api('/api/actions/save-cache', { method: 'POST' });
    toast(r.message || 'OK');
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
  try {
    const r = await api('/api/actions/toggle-debug', { method: 'POST', body: {} });
    toast(t('debugToggled', { state: r.debug ? t('on') : t('off') }));
    loadDashboard();
  } catch (err) { toast(err.message, true); }
});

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
  state.logConnected = connected;
  $('logStatus').innerHTML = '<span class="dot ' + (connected ? 'dot-on' : 'dot-off') + '"></span>' + esc(text);
}
function startLogStream() {
  if (state.logSource) return;
  state.logStateKey = 'logConnecting';
  setLogStatus(false, t('logConnecting'));
  const es = new EventSource('/api/logs/stream?history=250');
  state.logSource = es;
  es.addEventListener('init', (e) => {
    state.logStateKey = 'logConnected';
    setLogStatus(true, t('logConnected'));
    state.logs = JSON.parse(e.data || '[]');
    renderAllLogs();
  });
  es.onmessage = (e) => {
    state.logStateKey = 'logConnected';
    setLogStatus(true, t('logConnected'));
    try { appendLogEntry(JSON.parse(e.data)); } catch {}
  };
  es.onerror = () => { state.logStateKey = 'logReconnecting'; setLogStatus(false, t('logReconnecting')); };
}
function stopLogStream() {
  if (state.logSource) {
    state.logSource.close();
    state.logSource = null;
    state.logStateKey = 'logDisconnected';
    setLogStatus(false, t('logDisconnected'));
  }
}
$('logLevelFilter').addEventListener('change', renderAllLogs);
$('logSearchFilter').addEventListener('input', renderAllLogs);
$('btnLogPause').addEventListener('click', () => {
  state.logPaused = !state.logPaused;
  $('btnLogPause').textContent = state.logPaused ? t('resume') : t('pause');
  if (!state.logPaused) renderAllLogs();
});
$('btnLogClear').addEventListener('click', () => { state.logs = []; $('logTerminal').innerHTML = ''; });

async function loadConfig() {
  try {
    const d = await api('/api/config');
    state.sites = d.sites || [];
    state.languages = d.languages || {};
    state.lastTrans = d.translation;
    state.lastEnv = d.envOverrides;
    renderSitesTable();
    fillTranslationForm(d.translation, d.envOverrides);
    fillSettingsForm(d.cache, d.server, d.envOverrides);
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
    $('sitesTable').innerHTML = '<tr><td colspan="7" style="color:var(--muted);text-align:center;padding:24px;">' + esc(t('noSites')) + '</td></tr>';
    return;
  }
  $('sitesTable').innerHTML = state.sites.map((s, idx) => {
    const aliases = (s.subdomainAliases && typeof s.subdomainAliases === 'object') ? s.subdomainAliases : {};
    let langsHtml = '<span class="badge b-green">' + esc(t('allLangsBadge')) + '</span>';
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
      '<td class="mono">' + esc(s.baseDomain) + '<div style="font-size:11px;color:var(--muted);">' + esc(t('primaryPrefix')) + ': ' + esc(s.primaryHost || 'www.' + s.baseDomain) + '</div></td>' +
      '<td class="mono"><span class="lang-inline">' + langIconHtml(s.sourceLang || 'en', 16) + esc(s.sourceLang || 'en') + '</span></td>' +
      '<td class="mono">' + esc(s.sourceUrl) + '</td>' +
      '<td style="font-size:12px;">' + langsHtml + (aliasText ? '<div class="mono" style="font-size:11px;color:#93c5fd;margin-top:4px;">' + esc(t('aliasPrefix')) + ': ' + esc(aliasText) + '</div>' : '') + '</td>' +
      '<td>' + flags + '</td>' +
      '<td><div class="row"><button onclick="openSiteModal(' + idx + ')">' + esc(t('edit')) + '</button><button class="danger" onclick="deleteSite(' + idx + ')">' + esc(t('del')) + '</button></div></td>' +
      '</tr>';
  }).join('');
}

window.openSiteModal = function(idx) {
  const isNew = idx === -1;
  const s = isNew ? { sourceLang: 'en', publicProtocol: 'https', seo: true, forwardCookies: true, allowProxyMethods: true, skipTags: ['script','style','noscript','textarea','template'] } : state.sites[idx];
  $('siteModalTitle').textContent = isNew ? t('addSiteTitle') : t('editSiteTitle', { name: s.name || s.baseDomain });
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
    if (!m) throw new Error(t('aliasFormatErr', { item }));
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
    toast(t('siteSaved'));
  } catch (err) { toast(err.message, true); }
});

window.deleteSite = async function(idx) {
  if (!confirm(t('confirmDeleteSite', { domain: state.sites[idx].baseDomain }))) return;
  try {
    const nextSites = state.sites.filter((_, i) => i !== idx);
    const r = await api('/api/sites', { method: 'PUT', body: { sites: nextSites } });
    state.sites = r.sites;
    renderSitesTable();
    toast(t('siteDeleted'));
  } catch (err) { toast(err.message, true); }
};

function renderEndpointsList(endpoints) {
  const wrap = $('endpointsList');
  wrap.innerHTML = '';
  const list = Array.isArray(endpoints) ? endpoints : [];
  if (!list.length) {
    wrap.innerHTML = '<div class="muted" style="font-size:12px;">' + esc(t('epEmpty')) + '</div>';
    return;
  }
  list.forEach((ep, idx) => {
    const row = document.createElement('div');
    row.className = 'ep-row';
    row.style.cssText = 'display:grid;grid-template-columns:2fr 1.1fr 1.1fr auto;gap:8px;align-items:center;padding:8px;background:#0b1220;border:1px solid var(--border);border-radius:6px;';
    const keyPh = ep.hasApiKey ? t('apiKeyConfigured', { masked: ep.apiKeyMasked }) : t('epKeyPh');
    row.innerHTML =
      '<input class="ep-url" placeholder="https://node2/v1/chat/completions" value="' + esc(ep.apiUrl || '') + '" />' +
      '<input class="ep-model" placeholder="' + esc(t('epModelPh')) + '" value="' + esc(ep.model || '') + '" />' +
      '<input class="ep-key" type="password" placeholder="' + esc(keyPh) + '" value="" />' +
      '<div class="row" style="gap:6px;flex-wrap:nowrap;">' +
        '<label class="chk" style="margin:0;white-space:nowrap;"><input class="ep-enabled" type="checkbox" ' + (ep.enabled !== false ? 'checked' : '') + ' /><span>' + esc(t('epEnabled')) + '</span></label>' +
        '<button type="button" class="ep-test-btn" data-idx="' + idx + '">' + esc(t('epTest')) + '</button>' +
        '<button type="button" class="danger ep-del-btn" data-idx="' + idx + '">' + esc(t('epRemove')) + '</button>' +
      '</div>';
    row.querySelector('.ep-del-btn').addEventListener('click', () => {
      row.remove();
      if (!$('endpointsList').querySelector('.ep-row')) {
        renderEndpointsList([]);
      }
    });
    row.querySelector('.ep-test-btn').addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      const epUrl = row.querySelector('.ep-url').value.trim();
      const epModel = row.querySelector('.ep-model').value.trim() || $('tModel').value.trim();
      const epKey = row.querySelector('.ep-key').value;
      if (!epUrl) { toast('API URL is required', true); return; }
      btn.disabled = true; btn.textContent = t('testing');
      try {
        const r = await api('/api/translation/test', {
          method: 'POST',
          body: {
            text: $('testText').value,
            targetLang: $('testLang').value,
            apiUrl: epUrl,
            model: epModel,
            apiKey: epKey,
            endpointIndex: idx,
            systemPrompt: $('tSysPrompt').value,
            promptTemplate: $('tPromptTpl').value,
            temperature: Number($('tTemp').value)
          }
        });
        toast(epUrl + ' OK (' + r.latencyMs + 'ms)');
      } catch (err) {
        toast(err.message, true);
      } finally {
        btn.disabled = false; btn.textContent = t('epTest');
      }
    });
    wrap.appendChild(row);
  });
}

function collectEndpointsFromForm() {
  const rows = Array.from($('endpointsList').querySelectorAll('.ep-row'));
  return rows.map(row => ({
    apiUrl: row.querySelector('.ep-url').value.trim(),
    model: row.querySelector('.ep-model').value.trim(),
    apiKey: row.querySelector('.ep-key').value,
    enabled: row.querySelector('.ep-enabled').checked
  })).filter(ep => ep.apiUrl);
}

$('btnAddEndpoint').addEventListener('click', () => {
  const existing = collectEndpointsFromForm();
  existing.push({ apiUrl: '', model: '', apiKey: '', enabled: true });
  renderEndpointsList(existing);
});

function fillTranslationForm(tr, envOverrides) {
  $('tApiUrl').value = tr.apiUrl || '';
  $('tModel').value = tr.model || '';
  $('tApiKey').value = '';
  $('tApiKey').placeholder = tr.hasApiKey ? t('apiKeyConfigured', { masked: tr.apiKeyMasked }) : t('apiKeyEmpty');
  $('tClearKey').checked = false;
  $('tConcurrency').value = tr.concurrency ?? 12;
  $('tTimeout').value = tr.timeoutMs ?? 90000;
  $('tMaxChar').value = tr.maxCharChunk ?? 1000;
  $('tMaxItems').value = tr.maxItemsChunk ?? 1;
  $('tCtxWin').value = tr.contextWindow ?? 4096;
  $('tTemp').value = tr.temperature ?? 0;
  $('tSysPrompt').value = tr.systemPrompt || '';
  $('tPromptTpl').value = tr.promptTemplate || '';
  renderEndpointsList(tr.endpoints || []);

  const envList = [];
  if (envOverrides?.apiUrl) envList.push('TRANSLATION_API_URL');
  if (envOverrides?.apiKey) envList.push('TRANSLATION_API_KEY/TOKEN');
  if (envOverrides?.model) envList.push('TRANSLATION_MODEL');
  if (envList.length) {
    $('envOverrideWarn').textContent = t('envWarn', { list: envList.join(', ') });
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
        promptTemplate: $('tPromptTpl').value,
        endpoints: collectEndpointsFromForm()
      }
    });
    $('tApiKey').value = '';
    $('tClearKey').checked = false;
    $('tApiKey').placeholder = r.hasApiKey ? t('apiKeyConfigured', { masked: r.apiKeyMasked }) : t('apiKeyEmpty');
    if (Array.isArray(r.endpoints)) renderEndpointsList(r.endpoints);
    toast(t('transSaved'));
  } catch (err) { toast(err.message, true); }
});

$('btnTestTrans').addEventListener('click', async () => {
  const btn = $('btnTestTrans');
  btn.disabled = true; btn.textContent = t('testing');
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
    $('testResult').textContent = t('testOk', { ms: r.latencyMs, model: r.model, out: r.translated });
    $('testResult').classList.remove('hidden');
  } catch (err) {
    $('testResult').style.color = '#fca5a5';
    $('testResult').textContent = err.message;
    $('testResult').classList.remove('hidden');
  } finally {
    btn.disabled = false; btn.textContent = t('sendTest');
  }
});

function fillSettingsForm(cacheCfg, serverCfg, envOverrides) {
  if (!cacheCfg) return;
  $('setHotCacheSize').value = cacheCfg.hotCacheSize ?? 100000;
  $('setCleanupThreshold').value = cacheCfg.cleanupThreshold ?? 0;
  $('setMaxPhraseLen').value = cacheCfg.maxPhraseLength ?? 3000;
  $('setSaveInterval').value = cacheCfg.saveIntervalMs ?? 300000;
  $('setDebug').checked = Boolean(serverCfg && serverCfg.debug);

  if (envOverrides && envOverrides.hotCacheSize) {
    $('hotCacheEnvWarn').textContent = t('hotCacheEnvWarn');
    $('hotCacheEnvWarn').classList.remove('hidden');
  } else {
    $('hotCacheEnvWarn').classList.add('hidden');
  }

  if (envOverrides && envOverrides.adminPassword) {
    $('pwdEnvWarn').textContent = t('pwdEnvWarn');
    $('pwdEnvWarn').classList.remove('hidden');
    $('btnSavePwd').disabled = true;
  } else {
    $('pwdEnvWarn').classList.add('hidden');
    $('btnSavePwd').disabled = false;
  }
}

$('settingsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/settings', {
      method: 'PUT',
      body: {
        hotCacheSize: Number($('setHotCacheSize').value),
        cleanupThreshold: Number($('setCleanupThreshold').value),
        maxPhraseLength: Number($('setMaxPhraseLen').value),
        saveIntervalMs: Number($('setSaveInterval').value),
        debug: $('setDebug').checked
      }
    });
    toast(t('settingsSaved'));
    loadDashboard();
  } catch (err) { toast(err.message, true); }
});

$('pwdForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const cur = $('setCurPwd').value;
  const np = $('setNewPwd').value;
  const cp = $('setConfirmPwd').value;
  if (np !== cp) { toast(t('pwdMismatch'), true); return; }
  try {
    await api('/api/settings', {
      method: 'PUT',
      body: { currentPassword: cur, newPassword: np }
    });
    $('setCurPwd').value = '';
    $('setNewPwd').value = '';
    $('setConfirmPwd').value = '';
    toast(t('pwdUpdated'));
  } catch (err) { toast(err.message, true); }
});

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
    ? rows.map((r, i) => '<tr><td class="mono">' + esc(r.lang) + '</td><td>' + esc(r.src) + '</td><td>' + esc(r.dst) + '</td><td><button class="danger" onclick="removeCorr(' + i + ')">' + esc(t('del')) + '</button></td></tr>').join('')
    : '<tr><td colspan="4" style="color:var(--muted);">' + esc(t('noGlossary')) + '</td></tr>';
}

$('btnAddCorr').addEventListener('click', () => {
  const lang = $('corrLang').value.trim() || 'zh';
  const src = $('corrSrc').value.trim();
  const dst = $('corrDst').value.trim();
  if (!src || !dst) return toast(t('fillGlossaryWarn'), true);
  if (lang === '_global') {
    state.corrections[src] = dst;
  } else {
    if (!state.corrections[lang] || typeof state.corrections[lang] !== 'object') state.corrections[lang] = {};
    state.corrections[lang][src] = dst;
  }
  $('corrSrc').value = ''; $('corrDst').value = '';
  renderCorrections();
  toast(t('addedGlossaryHint'));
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
    toast(t('glossarySaved'));
  } catch (err) { toast(err.message, true); }
});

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
    $('cacheMeta').textContent = t('cacheMeta', {
      lang: d.lang,
      total: d.totalInLang.toLocaleString(),
      matched: d.matchedCount.toLocaleString(),
      shown: d.items.length
    }) + (d.dirty ? t('cacheUnsaved') : '');
    $('cacheTable').innerHTML = d.items.length
      ? d.items.map((it, idx) => '<tr>' +
          '<td class="mono" style="word-break:break-word;">' + esc(it.key) + '</td>' +
          '<td><input id="ce-' + idx + '" value="' + esc(it.translation) + '" /></td>' +
          '<td>' + esc(it.hits) + '</td>' +
          '<td><div class="row"><button class="primary" onclick="saveCacheItem(' + idx + ')">' + esc(t('updateBtn')) + '</button><button class="danger" onclick="delCacheItem(' + idx + ')">' + esc(t('del')) + '</button></div></td>' +
          '</tr>').join('')
      : '<tr><td colspan="4" style="color:var(--muted);">' + esc(t('noMatches')) + '</td></tr>';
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
    toast(t('cacheUpdated'));
  } catch (err) { toast(err.message, true); }
};
window.delCacheItem = async function(idx) {
  const item = state.cacheItems[idx];
  if (!item) return;
  const lang = $('cacheLangSel').value;
  if (!confirm(t('confirmDeleteCache'))) return;
  try {
    await api('/api/cache/entry', { method: 'DELETE', body: { lang, key: item.key } });
    toast(t('cacheDeleted'));
    searchCache();
  } catch (err) { toast(err.message, true); }
};

// Boot
applyUiLanguage();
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
        if (cacheStore && cacheStore.hasPendingWrites()) {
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
        logInfo('SYS', `Multilingual Translation Proxy listening on http://0.0.0.0:${CONFIG.server.port}`);
        logInfo('SYS', `Config file: ${CONFIG.configPath}`);
        if (CONFIG.translation.apiUrl && CONFIG.translation.model) {
            logInfo('SYS', `Translation model: ${CONFIG.translation.model} (${CONFIG.translation.apiUrl})`);
        } else {
            logWarn('SYS', 'Translation backend (translation.apiUrl / translation.model) is not configured yet.');
        }
        if (CONFIG.sites.length > 0) {
            logInfo('SYS', `Loaded sites (${CONFIG.sites.length}): ${CONFIG.sites.map(s => `${s.baseDomain} -> ${s.sourceUrl}`).join(', ')}`);
        } else {
            logWarn('SYS', 'No sites configured yet. Add a site in config.json or the Admin Panel.');
        }
    });

    if (CONFIG.admin.enabled) {
        if (!CONFIG.admin.password) {
            logWarn('ADMIN', 'admin.password (or ADMIN_PASSWORD env) is empty; admin panel disabled for security.');
        } else {
            const adminApp = createAdminApp();
            adminApp.listen(CONFIG.admin.port, CONFIG.admin.host, () => {
                logInfo('ADMIN', `Admin panel listening on http://${CONFIG.admin.host}:${CONFIG.admin.port}`);
            });
        }
    }
}

bootstrap().catch((err) => {
    logError('SYS', `Startup failed: ${err.message}`);
    process.exit(1);
});
