const fs = require('fs');
const path = require('path');
const { SqliteCacheStore } = require('./cache_store');

const FG_GREEN = '\x1b[32m';
const FG_YELLOW = '\x1b[33m';
const FG_CYAN = '\x1b[36m';
const RESET = '\x1b[0m';

function logInfo(msg) { console.log(`${FG_GREEN}[INFO]${RESET} ${msg}`); }
function logWarn(msg) { console.warn(`${FG_YELLOW}[WARN]${RESET} ${msg}`); }
function logCyan(msg) { console.log(`${FG_CYAN}[SYS]${RESET} ${msg}`); }

function resolveCacheDir() {
    if (process.env.CACHE_DIR) {
        return path.resolve(process.env.CACHE_DIR);
    }

    const dataDir = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : null;
    const configPath = process.env.CONFIG_PATH
        ? path.resolve(process.env.CONFIG_PATH)
        : (dataDir ? path.join(dataDir, 'config.json') : path.join(__dirname, 'config.json'));

    if (fs.existsSync(configPath) && fs.statSync(configPath).isFile()) {
        try {
            const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
            if (raw.cache && raw.cache.dir) {
                const configDir = path.dirname(configPath);
                return path.isAbsolute(raw.cache.dir)
                    ? raw.cache.dir
                    : path.resolve(configDir, raw.cache.dir);
            }
        } catch (e) {
            logWarn(`Failed to read ${configPath}, falling back to default cache dir: ${e.message}`);
        }
    }

    if (dataDir) {
        return path.join(dataDir, 'cache');
    }

    return path.join(__dirname, 'cache');
}

const CACHE_DIR = resolveCacheDir();

function cleanCache() {
    try {
        logCyan(`Checking SQLite cache (${CACHE_DIR})...`);
        const store = new SqliteCacheStore({
            cacheDir: CACHE_DIR,
            hotCacheSize: 1000,
            logger: { info: logInfo, warn: logWarn, error: logWarn }
        }).init();

        const removed = process.env.CLEAN_SQLITE === 'true' ? store.cleanInvalid() : 0;
        const stats = store.getLangStats();
        let total = 0;
        for (const s of stats) total += s.entries;
        store.close();

        logCyan(`SQLite cache ready. Languages: ${stats.length}, Total entries: ${total}` + (removed > 0 ? `, Invalid removed: ${removed}` : ''));
    } catch (error) {
        logWarn('Cache cleanup error: ' + error.message);
    }
}

cleanCache();
