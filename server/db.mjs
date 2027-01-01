import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * 本地 SQLite 缓存与映射库（基于 Node.js 24 原生 node:sqlite，零外部依赖）。
 * 保存自定义监控根、外置盘离线项目快照、项目与 Orca 会话映射及探针状态。
 */
export function openWorkbenchDb(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, "workbench.db");
  const db = new DatabaseSync(dbPath);

  // 开启 WAL 与外键/忙等待，保证本地读多写少场景稳定
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 3000;

    CREATE TABLE IF NOT EXISTS roots (
      path TEXT PRIMARY KEY,
      kind TEXT NOT NULL DEFAULT 'video',
      label TEXT,
      added_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS projects_cache (
      slug TEXT PRIMARY KEY,
      source_root TEXT,
      external INTEGER NOT NULL DEFAULT 0,
      summary_json TEXT NOT NULL,
      detail_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      slug TEXT PRIMARY KEY,
      mode TEXT NOT NULL DEFAULT 'pm',
      session_id TEXT,
      chat_id TEXT,
      item_id INTEGER,
      host_id TEXT,
      model_id TEXT,
      effort TEXT,
      project_path TEXT,
      skill TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS kv (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  const stmtListRoots = db.prepare(`SELECT path, kind, label, added_at AS addedAt FROM roots ORDER BY added_at ASC`);
  const stmtUpsertRoot = db.prepare(`
    INSERT INTO roots (path, kind, label, added_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(path) DO UPDATE SET kind = excluded.kind, label = excluded.label
  `);
  const stmtDeleteRoot = db.prepare(`DELETE FROM roots WHERE path = ?`);

  const stmtUpsertCache = db.prepare(`
    INSERT INTO projects_cache (slug, source_root, external, summary_json, detail_json, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(slug) DO UPDATE SET
      source_root = excluded.source_root,
      external = excluded.external,
      summary_json = excluded.summary_json,
      detail_json = excluded.detail_json,
      updated_at = excluded.updated_at
  `);
  const stmtListCache = db.prepare(`SELECT slug, source_root AS sourceRoot, external, summary_json AS summaryJson, detail_json AS detailJson, updated_at AS updatedAt FROM projects_cache`);
  const stmtGetCache = db.prepare(`SELECT slug, source_root AS sourceRoot, external, summary_json AS summaryJson, detail_json AS detailJson, updated_at AS updatedAt FROM projects_cache WHERE slug = ?`);

  const stmtUpsertSession = db.prepare(`
    INSERT INTO sessions (slug, mode, session_id, chat_id, item_id, host_id, model_id, effort, project_path, skill, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(slug) DO UPDATE SET
      mode = excluded.mode,
      session_id = excluded.session_id,
      chat_id = excluded.chat_id,
      item_id = excluded.item_id,
      host_id = excluded.host_id,
      model_id = excluded.model_id,
      effort = excluded.effort,
      project_path = excluded.project_path,
      skill = excluded.skill,
      updated_at = excluded.updated_at
  `);
  const stmtGetSession = db.prepare(`
    SELECT slug, mode, session_id AS sessionId, chat_id AS chatId, item_id AS itemId,
           host_id AS hostId, model_id AS modelId, effort, project_path AS projectPath,
           skill, updated_at AS updatedAt
    FROM sessions WHERE slug = ?
  `);
  const stmtListSessions = db.prepare(`
    SELECT slug, mode, session_id AS sessionId, chat_id AS chatId, item_id AS itemId,
           host_id AS hostId, model_id AS modelId, effort, project_path AS projectPath,
           skill, updated_at AS updatedAt
    FROM sessions
  `);

  const stmtSetKv = db.prepare(`
    INSERT INTO kv (key, value_json, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
  `);
  const stmtGetKv = db.prepare(`SELECT value_json AS valueJson FROM kv WHERE key = ?`);

  return {
    dbPath,
    close() {
      db.close();
    },
    listCustomRoots() {
      return stmtListRoots.all();
    },
    addCustomRoot(rootPath, kind = "video", label = null) {
      stmtUpsertRoot.run(rootPath, kind, label || path.basename(rootPath), new Date().toISOString());
      return this.listCustomRoots();
    },
    removeCustomRoot(rootPath) {
      stmtDeleteRoot.run(rootPath);
      return this.listCustomRoots();
    },
    saveProjectSnapshot(detail, sourceRoot = "", isExternal = false) {
      const {
        designTokens, profiles, steps, pendingGates, agents, remote, budgets,
        ttsCompliance, cabinets, decisions, handoff, messages,
        ...summary
      } = detail;
      const now = new Date().toISOString();
      stmtUpsertCache.run(
        detail.slug,
        sourceRoot,
        isExternal ? 1 : 0,
        JSON.stringify(summary),
        JSON.stringify(detail),
        now,
      );
    },
    getCachedProjects() {
      return stmtListCache.all().map((row) => ({
        slug: row.slug,
        sourceRoot: row.sourceRoot,
        external: Boolean(row.external),
        summary: JSON.parse(row.summaryJson),
        detail: JSON.parse(row.detailJson),
        updatedAt: row.updatedAt,
      }));
    },
    getCachedProject(slug) {
      const row = stmtGetCache.get(slug);
      if (!row) return null;
      return {
        slug: row.slug,
        sourceRoot: row.sourceRoot,
        external: Boolean(row.external),
        summary: JSON.parse(row.summaryJson),
        detail: JSON.parse(row.detailJson),
        updatedAt: row.updatedAt,
      };
    },
    upsertSession(entry) {
      stmtUpsertSession.run(
        entry.slug,
        entry.mode || "pm",
        entry.sessionId ?? null,
        entry.chatId ?? null,
        entry.itemId ?? null,
        entry.hostId ?? null,
        entry.modelId ?? null,
        entry.effort ?? null,
        entry.projectPath ?? null,
        entry.skill ?? null,
        entry.updatedAt || new Date().toISOString(),
      );
      return this.getSession(entry.slug);
    },
    getSession(slug) {
      return stmtGetSession.get(slug) || null;
    },
    listSessions() {
      return stmtListSessions.all();
    },
    updateLedger(change) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const row = stmtGetKv.get("dispatch_ledger");
        const ledger = row ? JSON.parse(row.valueJson) : { jobs: [], stops: {}, events: {} };
        const result = change(ledger);
        const json = JSON.stringify(ledger);
        if (json !== row?.valueJson) stmtSetKv.run("dispatch_ledger", json, new Date().toISOString());
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    setKv(key, value) {
      stmtSetKv.run(key, JSON.stringify(value), new Date().toISOString());
    },
    getKv(key, fallback = null) {
      const row = stmtGetKv.get(key);
      if (!row) return fallback;
      try {
        return JSON.parse(row.valueJson);
      } catch {
        return fallback;
      }
    },
  };
}
