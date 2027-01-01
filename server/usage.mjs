import fs from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import { DatabaseSync } from "node:sqlite";

const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const valid = n => Number.isSafeInteger(n) && n >= 0;
const iso = ms => valid(ms) && ms > 0 && ms < 8640000000000000 ? new Date(ms).toISOString() : null;

function readDb(file, fn) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA query_only=ON");
    return fn(db);
  } finally {
    db.close();
  }
}

// 只取本机已核对的 protobuf 数值字段，不解码提示词、工具内容和响应。
function integer(buf, pos) {
  let n = 0;
  for (let i = 0; i < 10 && pos.i < buf.length; i++) {
    const byte = buf[pos.i++];
    n += (byte & 127) * 2 ** (7 * i);
    if (!(byte & 128)) return n;
  }
  throw Error("元数据整数截断");
}

function fields(buf) {
  const out = new Map();
  const pos = { i: 0 };
  while (pos.i < buf?.length) {
    const tag = integer(buf, pos);
    const key = tag >>> 3;
    const type = tag & 7;
    if (!key || ![0, 1, 2, 5].includes(type)) throw Error("未知元数据格式");
    if (!type) out.set(key, integer(buf, pos));
    else {
      const size = type === 2 ? integer(buf, pos) : type === 1 ? 8 : 4;
      if (pos.i + size > buf.length) throw Error("元数据长度异常");
      if (type === 2) out.set(key, buf.subarray(pos.i, pos.i + size));
      pos.i += size;
    }
  }
  return out;
}

function readAgy(file, cursor) {
  return readDb(file, db => {
    const max = db.prepare("SELECT max(idx) n FROM gen_metadata").get().n;
    if (max == null) return [];
    if (max < cursor.idx) cursor.rows.clear();
    const step = db.prepare("SELECT metadata FROM steps WHERE idx=?");
    // 最新一条可能尚在写入，按主键覆盖，工具步骤不再另计一次。
    for (const { idx, data } of db.prepare("SELECT idx,data FROM gen_metadata WHERE idx>=? ORDER BY idx").iterate(max < cursor.idx ? 0 : cursor.idx)) {
      const row = {};
      try {
        const gen = fields(data);
        const stats = fields(fields(gen.get(1)).get(4));
        if (valid(stats.get(1)) && valid(stats.get(2)) && valid(stats.get(3))) {
          row.input = stats.get(2);
          row.output = stats.get(3);
          row.cache = stats.get(5) ?? 0;
        }
        const packed = gen.get(2);
        const meta = fields(step.get(integer(packed, { i: 0 }))?.metadata);
        const stamp = fields(meta.get(1));
        row.at = iso(stamp.get(1) * 1000 + Math.floor((stamp.get(2) || 0) / 1e6));
      } catch { row.partial = true; }
      cursor.rows.set(idx, row);
      cursor.idx = idx;
    }
    return [...cursor.rows.values()];
  });
}

function readCodex(file, cursor) {
  const fd = fs.openSync(file, "r");
  try {
    const { ino, size } = fs.fstatSync(fd);
    if (cursor.ino !== ino || size < cursor.idx) {
      cursor.rows.clear();
      cursor.idx = 0;
      cursor.ino = ino;
    }
    const buf = Buffer.alloc(65536);
    let tail = "", offset = cursor.idx;
    while (offset < size) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, size - offset), offset);
      if (!n) break;
      offset += n;
      const lines = (tail + buf.toString("latin1", 0, n)).split("\n");
      tail = lines.pop();
      for (const line of lines) {
        if (!line.includes('"token_count"')) continue;
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        const p = event.payload;
        if (event.type !== "event_msg" || p?.type !== "token_count") continue;
        const last = p.info?.last_token_usage;
        const total = p.info?.total_token_usage?.total_tokens;
        if (!valid(total) || cursor.rows.has(total)) continue;
        if (!last) {
          cursor.rows.set(total, { partial: true, at: iso(Date.parse(event.timestamp)) });
          continue;
        }
        const cache = last.cached_input_tokens;
        const input = valid(last.input_tokens) && valid(cache) ? last.input_tokens - cache : null;
        cursor.rows.set(total, { input, cache, output: last.output_tokens, partial: ![input, cache, last.output_tokens].every(valid), at: iso(Date.parse(event.timestamp)) });
      }
      cursor.idx = offset - tail.length;
    }
    return [...cursor.rows.values()];
  } finally { fs.closeSync(fd); }
}

export function summarize(rows) {
  const sum = key => rows.some(r => valid(r[key])) ? rows.reduce((s, r) => s + (valid(r[key]) ? r[key] : 0), 0) : null;
  const input = sum("input"), cache = sum("cache"), output = sum("output");
  return {
    calls: rows.length || null, input, cache, output,
    large: input == null ? null : rows.filter(r => r.input >= 50000).length,
    zeroPairs: cache == null ? null : rows.filter((r, i) => r.cache === 0 && rows[i - 1]?.cache === 0).length,
    usageAt: rows.at(-1)?.at ?? null,
  };
}

export function createUsageReader({
  root = path.join(homedir(), "Library/Application Support/Orca"),
  codex = path.join(homedir(), ".codex"),
} = {}) {
  const cursors = new Map();
  const locations = new Map();
  function locate(provider, id, suffix) {
    if (!uuid.test(id)) return;
    if (provider === "codex") {
      if (!/^\d{4}\/\d{2}\/\d{2}\/rollout-[\dT:-]+[a-f\d-]+\.jsonl$/i.test(suffix) || !suffix.endsWith(id + ".jsonl")) return;
      return [path.join(codex, "sessions", suffix), path.join(codex, "archived_sessions", path.basename(suffix))].find(f => fs.existsSync(f));
    }
    if (provider !== "antigravity") return;
    if (locations.has(id) && fs.existsSync(locations.get(id))) return locations.get(id);
    const base = path.join(root, "agy-sessions");
    const matches = fs.readdirSync(base, { withFileTypes: true }).filter(d => d.isDirectory())
      .map(d => path.join(base, d.name, "conversations", id + ".db")).filter(f => fs.existsSync(f));
    if (matches.length === 1) {
      locations.set(id, matches[0]);
      return matches[0];
    }
  }

  return (sessionId, checkEmpty = false) => {
    const id = String(sessionId).replace(/^orca_session_id:/, "");
    const empty = { ...summarize([]), context: null, contextAt: null, rounds: null, source: null, partial: true };
    if (!uuid.test(id)) return empty;
    try {
      const { record, turn, visible, links } = readDb(path.join(root, "agent-session-domain.db"), db => {
        const record = db.prepare(`SELECT json_extract(record_json,'$.provider') provider,
          json_extract(record_json,'$.location.workspaceId') workspaceId,
          json_extract(record_json,'$.location.executionHostId') executionHostId,
          json_type(record_json,'$.botContextKeys') botContextType,
          json_extract(record_json,'$.options.model') modelId,json_extract(record_json,'$.options.effort') effort
          FROM agent_session_records WHERE session_id=?`).get(id);
        if (checkEmpty && record) {
          record.emptyChat = !db.prepare(`SELECT EXISTS(SELECT 1 FROM journal_items WHERE session_id=?)
            OR EXISTS(SELECT 1 FROM journal_queue_cards WHERE session_id=?)
            OR EXISTS(SELECT 1 FROM journal_send_receipts WHERE session_id=?) occupied`).get(id,id,id).occupied;
        }
        const links = db.prepare(`SELECT DISTINCT coalesce(json_extract(j.value,'$.handle.nativeId'),json_extract(j.value,'$.handle.threadId')) native,
          json_extract(j.value,'$.codexRolloutSuffix') suffix FROM agent_session_records a,
          json_each(a.record_json,'$.providerHandleChain') j WHERE a.session_id=?`).all(id);
        const filter = `FROM journal_items i JOIN journal_chat_state s USING(session_id,epoch)
          WHERE i.session_id=? AND i.hidden=0 AND i.root=1 AND i.kind='turn' AND i.context_clear=0`;
        const visible = db.prepare("SELECT count(*) n " + filter).get(id).n;
        const turn = db.prepare(`SELECT json_extract(i.payload_json,'$.body.contextUsage.used') used,
          i.lifecycle_state state, i.turn_completed_at ended ${filter} ORDER BY i.ordinal DESC LIMIT 1`).get(id);
        return { record, turn, visible, links };
      });
      const used = JSON.parse(turn?.used || "null");
      const u = used?.usage;
      const tokens = used?.usedTokens ?? (u && [u.inputTokens, u.cacheReadInputTokens, u.cacheCreationInputTokens, u.outputTokens].every(valid)
        ? u.inputTokens + u.cacheReadInputTokens + u.cacheCreationInputTokens + u.outputTokens : null);
      const rows = [], seen = new Set();
      let partial = !links.length;
      for (const { native, suffix } of links) {
        if (seen.has(native)) continue;
        try {
          const file = locate(record?.provider, native, suffix);
          if (!file || fs.lstatSync(file).isSymbolicLink()) { partial = true; continue; }
          const cur = cursors.get(file) || { idx: 0, rows: new Map() };
          const source = record.provider === "codex" ? readCodex(file, cur) : readAgy(file, cur);
          cursors.set(file, cur);
          seen.add(native);
          rows.push(...source);
          if (!source.length || source.some(r => r.partial || !r.at)) partial = true;
        } catch { partial = true; }
      }
      const stats = summarize(rows);
      return {
        ...stats, ...record, state: turn?.state, ended: turn?.ended,
        context: valid(tokens) ? tokens : null, contextAt: iso(used?.capturedAt),
        estimated: used?.kind !== "report", rounds: Math.max(stats.calls || 0, visible) || null,
        visibleOnly: !stats.calls || visible > stats.calls, partial: partial || stats.input == null || stats.cache == null || stats.output == null,
        source: !stats.calls ? null : record.provider === "codex" ? "Codex token_count" : "Antigravity gen_metadata（估算）",
      };
    } catch { return empty; }
  };
}
