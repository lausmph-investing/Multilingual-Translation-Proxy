const fs = require('fs/promises');
const fsSync = require('fs');
const path = require('path');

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

    if (fsSync.existsSync(configPath) && fsSync.statSync(configPath).isFile()) {
        try {
            const raw = JSON.parse(fsSync.readFileSync(configPath, 'utf-8'));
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

async function cleanCache() {
    try {
        logCyan(`Scanning cache directory (${CACHE_DIR}) for empty, identical, or corrupted entries...`);

        await fs.mkdir(CACHE_DIR, { recursive: true });
        const files = await fs.readdir(CACHE_DIR);
        let totalRemovedCount = 0;

        for (const file of files) {
            if (!file.endsWith('.json')) continue;

            const filePath = path.join(CACHE_DIR, file);
            const lang = file.slice(0, -5);

            const rawData = await fs.readFile(filePath, 'utf-8');
            let cache;
            try {
                cache = JSON.parse(rawData);
            } catch (e) {
                logWarn(`File ${file} is corrupted JSON, skipping.`);
                continue;
            }

            const originalKeys = Object.keys(cache);
            let removedInFile = 0;
            const cleanCacheData = {};

            for (const key of originalKeys) {
                const entry = cache[key];

                // Support both legacy string entries and object entries ({ t, c })
                let translatedText = typeof entry === 'string' ? entry : (entry ? entry.t : '');
                translatedText = String(translatedText ?? '').trim();

                const isObjectError = translatedText.includes('[object Object]');
                const isSameAsOriginal = key.trim().toLowerCase() === translatedText.toLowerCase();
                const isEmpty = !translatedText;

                if (isEmpty || isObjectError || isSameAsOriginal) {
                    removedInFile++;
                } else {
                    cleanCacheData[key] = entry;
                }
            }

            if (removedInFile > 0) {
                const tmpPath = `${filePath}.tmp`;
                await fs.writeFile(tmpPath, JSON.stringify(cleanCacheData, null, 2), 'utf-8');
                await fs.rename(tmpPath, filePath);
                logInfo(`[${lang}] Cleaned: original=${originalKeys.length}, removed=${removedInFile}, remaining=${Object.keys(cleanCacheData).length}`);
                totalRemovedCount += removedInFile;
            } else {
                logInfo(`[${lang}] Clean (${originalKeys.length} entries)`);
            }
        }

        logCyan(`Cache cleanup completed. Total invalid entries removed: ${totalRemovedCount}`);
    } catch (error) {
        logWarn('Cache cleanup error: ' + error.message);
    }
}

cleanCache();
