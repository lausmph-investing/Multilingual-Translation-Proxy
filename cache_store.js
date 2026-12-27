const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

class SqliteCacheStore {
    constructor(options = {}) {
        this.cacheDir = options.cacheDir || path.join(__dirname, 'cache');
        this.dbPath = path.join(this.cacheDir, 'translations.db');
        this.hotCacheMax = Math.max(1000, Number(options.hotCacheSize || 100000));
        this.cleanupThreshold = Number(options.cleanupThreshold || 0); // 0 = unlimited in SQLite
        this.logger = options.logger || {
            info: (m) => console.log(`[CACHE] ${m}`),
            warn: (m) => console.warn(`[CACHE] ${m}`),
            error: (m) => console.error(`[CACHE] ${m}`)
        };

        this.db = null;
        this.hot = new Map(); // `${lang}\0${k}` -> { t, c }
        this.pendingHits = new Map(); // `${lang}\0${k}` -> delta
        this.langCounts = new Map(); // lang -> entry count (avoids full-table scans!)
        this.stmts = {};
    }

    init() {
        fs.mkdirSync(this.cacheDir, { recursive: true });
        this.db = new Database(this.dbPath);
        this.db.pragma('journal_mode = WAL');
        this.db.pragma('synchronous = NORMAL');
        this.db.pragma('temp_store = MEMORY');
        this.db.pragma('cache_size = -64000'); // ~64MB SQLite page cache

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS translations (
                lang TEXT NOT NULL,
                k    TEXT NOT NULL,
                t    TEXT NOT NULL,
                c    INTEGER NOT NULL DEFAULT 1,
                PRIMARY KEY (lang, k)
            ) WITHOUT ROWID;
            CREATE TABLE IF NOT EXISTS lang_stats (
                lang    TEXT PRIMARY KEY,
                entries INTEGER NOT NULL DEFAULT 0
            ) WITHOUT ROWID;
        `);

        this.stmts.get = this.db.prepare('SELECT t, c FROM translations WHERE lang = ? AND k = ?');
        this.stmts.insertIgnore = this.db.prepare(
            'INSERT OR IGNORE INTO translations (lang, k, t, c) VALUES (?, ?, ?, ?)'
        );
        this.stmts.updateExisting = this.db.prepare(
            'UPDATE translations SET t = ?, c = ? WHERE lang = ? AND k = ?'
        );
        this.stmts.incHit = this.db.prepare(
            'UPDATE translations SET c = c + ? WHERE lang = ? AND k = ?'
        );
        this.stmts.del = this.db.prepare('DELETE FROM translations WHERE lang = ? AND k = ?');
        this.stmts.getLangStatsTable = this.db.prepare('SELECT lang, entries FROM lang_stats');
        this.stmts.upsertLangStat = this.db.prepare(
            'INSERT INTO lang_stats (lang, entries) VALUES (?, ?) ' +
            'ON CONFLICT(lang) DO UPDATE SET entries = excluded.entries'
        );
        this.stmts.delLangStat = this.db.prepare('DELETE FROM lang_stats WHERE lang = ?');
        this.stmts.searchAll = this.db.prepare(
            'SELECT k, t, c FROM translations WHERE lang = ? LIMIT ?'
        );
        this.stmts.searchLike = this.db.prepare(
            'SELECT k, t, c FROM translations WHERE lang = ? AND (k LIKE ? OR t LIKE ?) LIMIT ?'
        );
        this.stmts.evictLowest = this.db.prepare(
            'DELETE FROM translations WHERE lang = ? AND k IN (' +
            '  SELECT k FROM translations WHERE lang = ? ORDER BY c ASC LIMIT ?' +
            ')'
        );

        this._loadOrInitLangStats();
        this.migrateLegacyJsonFiles();
        return this;
    }

    _loadOrInitLangStats() {
        const rows = this.stmts.getLangStatsTable.all();
        if (rows.length > 0) {
            for (const r of rows) {
                this.langCounts.set(r.lang, Number(r.entries || 0));
            }
            return;
        }
        // One-time bootstrap for existing DBs created before lang_stats table existed
        const anyRow = this.db.prepare('SELECT 1 FROM translations LIMIT 1').get();
        if (!anyRow) return;
        this.logger.info('Building one-time language count summary table...');
        const computed = this.db.prepare('SELECT lang, COUNT(*) AS entries FROM translations GROUP BY lang').all();
        const saveStats = this.db.transaction((items) => {
            for (const r of items) {
                const cnt = Number(r.entries || 0);
                this.langCounts.set(r.lang, cnt);
                this.stmts.upsertLangStat.run(r.lang, cnt);
            }
        });
        saveStats(computed);
    }

    _adjustLangCount(lang, delta) {
        if (!delta) return;
        const next = Math.max(0, (this.langCounts.get(lang) || 0) + delta);
        if (next === 0) {
            this.langCounts.delete(lang);
            this.stmts.delLangStat.run(lang);
        } else {
            this.langCounts.set(lang, next);
            this.stmts.upsertLangStat.run(lang, next);
        }
    }

    migrateLegacyJsonFiles() {
        let files = [];
        try {
            files = fs.readdirSync(this.cacheDir).filter(f => f.endsWith('.json')).sort();
        } catch (e) {
            return;
        }
        if (files.length === 0) return;

        this.logger.info(`Detected ${files.length} legacy JSON cache file(s); migrating to SQLite (${this.dbPath}) one by one...`);
        const insertBatch = this.db.transaction((lang, entries) => {
            let inserted = 0;
            for (let i = 0; i < entries.length; i++) {
                const [k, t, c] = entries[i];
                const info = this.stmts.insertIgnore.run(lang, k, t, c);
                if (info.changes > 0) inserted++;
            }
            return inserted;
        });

        for (const file of files) {
            const fullPath = path.join(this.cacheDir, file);
            const lang = file.slice(0, -5);
            try {
                const raw = fs.readFileSync(fullPath, 'utf-8');
                const parsed = JSON.parse(raw);
                const keys = Object.keys(parsed);
                let totalInserted = 0;
                let batch = [];

                for (let i = 0; i < keys.length; i++) {
                    const k = keys[i];
                    const v = parsed[k];
                    const t = String(typeof v === 'string' ? v : (v && v.t ? v.t : '')).trim();
                    const c = (v && typeof v === 'object' && Number.isFinite(Number(v.c))) ? Math.max(1, Number(v.c)) : 1;

                    if (!t || t.includes('[object Object]') || k.trim().toLowerCase() === t.toLowerCase()) {
                        continue;
                    }
                    batch.push([k, t, c]);
                    if (batch.length >= 10000) {
                        totalInserted += insertBatch(lang, batch);
                        batch = [];
                    }
                }
                if (batch.length > 0) {
                    totalInserted += insertBatch(lang, batch);
                }
                if (totalInserted > 0) {
                    this._adjustLangCount(lang, totalInserted);
                }

                fs.renameSync(fullPath, `${fullPath}.migrated`);
                this.logger.info(`Migrated [${lang}]: ${totalInserted} entries -> SQLite (archived ${file}.migrated)`);
            } catch (e) {
                this.logger.warn(`Failed to migrate ${file}: ${e.message}`);
            }
        }
    }

    _hotKey(lang, k) {
        return `${lang}\0${k}`;
    }

    _hotPut(lang, k, entry) {
        const hk = this._hotKey(lang, k);
        if (this.hot.has(hk)) {
            this.hot.delete(hk);
        } else if (this.hot.size >= this.hotCacheMax) {
            const oldestKey = this.hot.keys().next().value;
            if (oldestKey !== undefined) this.hot.delete(oldestKey);
        }
        this.hot.set(hk, entry);
    }

    updateLimits({ hotCacheSize, cleanupThreshold } = {}) {
        if (hotCacheSize !== undefined) {
            this.hotCacheMax = Math.max(1000, Number(hotCacheSize || 100000));
            while (this.hot.size > this.hotCacheMax) {
                const oldestKey = this.hot.keys().next().value;
                if (oldestKey === undefined) break;
                this.hot.delete(oldestKey);
            }
        }
        if (cleanupThreshold !== undefined) {
            this.cleanupThreshold = Math.max(0, Number(cleanupThreshold || 0));
        }
    }

    get(lang, k) {
        const hk = this._hotKey(lang, k);
        const cached = this.hot.get(hk);
        if (cached !== undefined) {
            // Bump to MRU
            this.hot.delete(hk);
            this.hot.set(hk, cached);
            cached.c = (cached.c || 0) + 1;
            this.pendingHits.set(hk, (this.pendingHits.get(hk) || 0) + 1);
            return cached;
        }

        const row = this.stmts.get.get(lang, k);
        if (!row) return null;

        const entry = { t: row.t, c: (row.c || 0) + 1 };
        this._hotPut(lang, k, entry);
        this.pendingHits.set(hk, (this.pendingHits.get(hk) || 0) + 1);
        return entry;
    }

    set(lang, k, t, c = 1) {
        const count = Math.max(1, Number(c || 1));
        const ins = this.stmts.insertIgnore.run(lang, k, t, count);
        if (ins.changes > 0) {
            this._adjustLangCount(lang, 1);
        } else {
            this.stmts.updateExisting.run(t, count, lang, k);
        }
        this._hotPut(lang, k, { t, c: count });
    }

    delete(lang, k) {
        const hk = this._hotKey(lang, k);
        this.hot.delete(hk);
        this.pendingHits.delete(hk);
        const info = this.stmts.del.run(lang, k);
        if (info.changes > 0) {
            this._adjustLangCount(lang, -info.changes);
        }
        return info.changes > 0;
    }

    hasPendingWrites() {
        return this.pendingHits.size > 0;
    }

    flush(options = {}) {
        if (!this.db) return { flushedHits: 0, evicted: 0 };
        let flushedHits = 0;

        if (this.pendingHits.size > 0) {
            const snapshot = Array.from(this.pendingHits.entries());
            this.pendingHits.clear();
            const runHits = this.db.transaction((items) => {
                for (let i = 0; i < items.length; i++) {
                    const [hk, delta] = items[i];
                    const sep = hk.indexOf('\0');
                    if (sep <= 0) continue;
                    const lang = hk.slice(0, sep);
                    const k = hk.slice(sep + 1);
                    this.stmts.incHit.run(delta, lang, k);
                }
            });
            runHits(snapshot);
            flushedHits = snapshot.length;
        }

        let evicted = 0;
        const threshold = options.cleanupThreshold !== undefined ? Number(options.cleanupThreshold) : this.cleanupThreshold;
        if (threshold > 0) {
            for (const [lang, entries] of Array.from(this.langCounts.entries())) {
                if (entries > threshold) {
                    const toDrop = Math.floor(entries * 0.2);
                    const info = this.stmts.evictLowest.run(lang, lang, toDrop);
                    if (info.changes > 0) {
                        evicted += info.changes;
                        this._adjustLangCount(lang, -info.changes);
                    }
                }
            }
            if (evicted > 0) {
                this.hot.clear();
            }
        }

        try {
            this.db.pragma('wal_checkpoint(PASSIVE)');
        } catch (e) {
            // Non-fatal
        }

        return { flushedHits, evicted };
    }

    getLangStats() {
        if (!this.db) return [];
        const res = [];
        for (const [lang, entries] of this.langCounts.entries()) {
            res.push({ lang, entries, dirty: false });
        }
        return res;
    }

    getLanguageCount() {
        return this.langCounts.size;
    }

    search(lang, query = '', limit = 80) {
        if (!this.db || !lang) return { total: 0, items: [] };
        const safeLimit = Math.min(200, Math.max(1, Number(limit || 80)));
        const total = this.langCounts.get(lang) || 0;
        if (total === 0) return { total: 0, items: [] };

        const q = String(query || '').trim();
        const rows = q
            ? this.stmts.searchLike.all(lang, `%${q}%`, `%${q}%`, safeLimit)
            : this.stmts.searchAll.all(lang, safeLimit);

        return {
            total,
            items: rows.map(r => ({ key: r.k, translation: r.t, hits: Number(r.c || 0) }))
        };
    }

    cleanInvalid() {
        if (!this.db) return 0;
        const info = this.db.prepare(
            "DELETE FROM translations WHERE trim(t) = '' OR t LIKE '%[object Object]%' OR lower(trim(k)) = lower(trim(t))"
        ).run();
        if (info.changes > 0) {
            this.hot.clear();
            this.db.exec('DELETE FROM lang_stats');
            this.langCounts.clear();
            this._loadOrInitLangStats();
        }
        return info.changes;
    }

    close() {
        if (this.db) {
            try { this.flush(); } catch (e) {}
            this.db.close();
            this.db = null;
        }
    }
}

module.exports = { SqliteCacheStore };
