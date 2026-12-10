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

    const configPath = process.env.CONFIG_PATH
        ? path.resolve(process.env.CONFIG_PATH)
        : path.join(__dirname, 'config.json');

    if (fsSync.existsSync(configPath)) {
        try {
            const raw = JSON.parse(fsSync.readFileSync(configPath, 'utf-8'));
            if (raw.cache && raw.cache.dir) {
                const configDir = path.dirname(configPath);
                return path.isAbsolute(raw.cache.dir)
                    ? raw.cache.dir
                    : path.resolve(configDir, raw.cache.dir);
            }
        } catch (e) {
            logWarn(`读取配置 ${configPath} 失败，使用默认缓存目录 ./cache: ${e.message}`);
        }
    }

    return path.join(__dirname, 'cache');
}

const CACHE_DIR = resolveCacheDir();

async function cleanCache() {
    try {
        logCyan(`开始扫描缓存目录 (${CACHE_DIR})，清理原文等于译文及 [object Object] 脏数据...`);

        await fs.mkdir(CACHE_DIR, { recursive: true });
        const files = await fs.readdir(CACHE_DIR);
        let totalRemovedCount = 0;

        for (const file of files) {
            if (!file.endsWith('.json')) continue;

            const filePath = path.join(CACHE_DIR, file);
            const lang = file.replace('.json', '');

            const rawData = await fs.readFile(filePath, 'utf-8');
            let cache;
            try {
                cache = JSON.parse(rawData);
            } catch (e) {
                logWarn(`文件 ${file} 格式损坏，跳过处理。`);
                continue;
            }

            const originalKeys = Object.keys(cache);
            let removedInFile = 0;
            const cleanCacheData = {};

            for (const key of originalKeys) {
                const entry = cache[key];

                // 兼容老格式（纯字符串）与新格式（{ t: '译文', c: 1 }）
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
                logInfo(`[${lang}] 清理完成: 原始条目 ${originalKeys.length}，删除了 ${removedInFile} 条无效/损坏条目，剩余 ${Object.keys(cleanCacheData).length} 条。`);
                totalRemovedCount += removedInFile;
            } else {
                logInfo(`[${lang}] 文件很干净，无需清理 (共 ${originalKeys.length} 条)。`);
            }
        }

        logCyan(`\n--- 缓存清理完毕！共剔除无效数据 ${totalRemovedCount} 条 ---`);
    } catch (error) {
        logWarn('清理过程中发生错误: ' + error.message);
    }
}

cleanCache();
