// 动态局域网白名单、本机免密判定、持久化访问口令、30 天签名 Cookie 与一次性扫码票据
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ACCESS_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const SESSION_COOKIE_NAME = "wb_session";
const SESSION_TTL_SEC = 30 * 24 * 60 * 60;
const SESSION_TTL_MS = SESSION_TTL_SEC * 1000;
const QR_TICKET_TTL_MS = 5 * 60 * 1000;
const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_MAX_FAILS = 8;
const HOSTNAME_CACHE_MS = 30 * 1000;

let cachedHostnames = null;
let cachedHostnamesAt = 0;

export function parseHostname(raw = "") {
  let val = String(raw || "").trim();
  if (!val) return "";
  if (val.startsWith("[")) {
    const closeIdx = val.indexOf("]");
    if (closeIdx === -1) return "";
    val = val.slice(1, closeIdx);
  } else {
    // 仅在单个冒号（host:port）时剥离端口，保留裸 IPv6 地址
    const firstColon = val.indexOf(":");
    if (firstColon !== -1 && val.indexOf(":", firstColon + 1) === -1) {
      val = val.slice(0, firstColon);
    }
  }
  const zoneIdx = val.indexOf("%");
  if (zoneIdx !== -1) val = val.slice(0, zoneIdx);
  return val.toLowerCase();
}

function parseOriginHostname(origin = "") {
  if (!origin) return "";
  try {
    const u = new URL(origin);
    return parseHostname(u.hostname);
  } catch {
    return "";
  }
}

export function isLoopbackHost(host = "") {
  const h = parseHostname(host);
  return h === "127.0.0.1" || h === "::1" || h === "::ffff:127.0.0.1";
}

function isLoopbackHostHeaderName(host = "") {
  const h = parseHostname(host);
  return h === "127.0.0.1" || h === "localhost" || h === "::1";
}

function isFakeIpRange(ip = "") {
  return ip.startsWith("198.18.") || ip.startsWith("198.19.");
}

function isVirtualInterface(iface = "") {
  return /^(utun|tun|tap|ppp|awdl|llw|gif|stf)/i.test(iface);
}

function ipv4PriorityScore(ip) {
  if (ip.startsWith("169.254.")) return 4;
  if (ip.startsWith("192.168.")) return 0;
  const parts = String(ip).split(".").map(Number);
  if (parts.length === 4 && parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return 1;
  if (ip.startsWith("10.")) return 2;
  return 3;
}

export function getLocalInterfaceAddresses() {
  const allSet = new Set();
  const ipv4List = [];
  const ifaces = os.networkInterfaces();
  for (const [iface, items] of Object.entries(ifaces)) {
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      if (!item?.address) continue;
      const addr = parseHostname(item.address);
      if (!addr) continue;
      if (!isFakeIpRange(addr)) allSet.add(addr);
      if (item.family === "IPv4" && !item.internal) {
        // 过滤代理虚拟隧道网卡与 198.18.0.0/15 Fake-IP 网段，避免向外部设备展示不可达地址
        if (isVirtualInterface(iface) || isFakeIpRange(addr)) continue;
        const linkLocal = addr.startsWith("169.254.");
        ipv4List.push({
          iface,
          address: addr,
          linkLocal,
        });
      }
    }
  }
  // 常规路由器局域网（192.168 > 172.16-31 > 10）优先，链路本地地址排在最后
  ipv4List.sort((a, b) => {
    const diff = ipv4PriorityScore(a.address) - ipv4PriorityScore(b.address);
    if (diff !== 0) return diff;
    return a.iface.localeCompare(b.iface) || a.address.localeCompare(b.address);
  });
  return { allSet, ipv4List };
}

export function getLocalHostnames() {
  const now = Date.now();
  if (cachedHostnames && now - cachedHostnamesAt < HOSTNAME_CACHE_MS) {
    return cachedHostnames;
  }
  const names = new Set();
  let preferredMdns = "";

  const addHost = (raw) => {
    const clean = String(raw || "").trim().toLowerCase().replace(/\.$/, "");
    if (!clean) return;
    names.add(clean);
    const base = clean.endsWith(".local") ? clean.slice(0, -6) : clean.split(".")[0];
    if (base) {
      names.add(base);
      names.add(`${base}.local`);
    }
  };

  try {
    const osHost = os.hostname();
    addHost(osHost);
    const osBase = String(osHost || "").trim().toLowerCase().replace(/\.local\.?$/, "").split(".")[0];
    if (osBase) preferredMdns = `${osBase}.local`;
  } catch {
    // 忽略主机名读取异常
  }

  if (process.platform === "darwin") {
    try {
      const localName = execFileSync("scutil", ["--get", "LocalHostName"], {
        encoding: "utf8",
        timeout: 1000,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (localName) {
        addHost(localName);
        preferredMdns = `${localName.toLowerCase().replace(/\.local\.?$/, "")}.local`;
      }
    } catch {
      // 忽略 scutil 不可用或超时
    }
  }

  cachedHostnames = { names, preferredMdns };
  cachedHostnamesAt = now;
  return cachedHostnames;
}

function parseExtraAllowedHosts() {
  const raw = String(process.env.WORKBENCH_ALLOWED_HOSTS || "");
  const out = new Set();
  for (const part of raw.split(",")) {
    const h = parseHostname(part);
    if (h) out.add(h);
  }
  return out;
}

export function isValidListenHost(host) {
  const h = parseHostname(host);
  if (!h) return false;
  if (h === "127.0.0.1" || h === "::1" || h === "0.0.0.0" || h === "::") return true;
  const { allSet } = getLocalInterfaceAddresses();
  return allSet.has(h);
}

export function isAllowedHostAndOrigin(req, { lanEnabled = false, allowSandboxNullOrigin = false } = {}) {
  const rawHost = String(req.headers.host || "").trim();
  const hostName = parseHostname(rawHost);
  const origin = String(req.headers.origin || "").trim();

  const allowed = new Set(["127.0.0.1", "localhost", "::1"]);
  if (lanEnabled) {
    // 实时读取活动网卡 IP，换网段或 DHCP 变更无需重启立即放行
    const { allSet } = getLocalInterfaceAddresses();
    for (const ip of allSet) allowed.add(ip);
    const { names } = getLocalHostnames();
    for (const n of names) allowed.add(n);
    for (const extra of parseExtraAllowedHosts()) allowed.add(extra);
  }

  if (hostName && !allowed.has(hostName)) return false;
  if (!hostName && rawHost) return false;

  if (origin && !(allowSandboxNullOrigin && origin === "null")) {
    const originHost = parseOriginHostname(origin);
    if (!originHost || !allowed.has(originHost)) return false;
  }
  return true;
}

export function isDirectLoopbackRequest(req) {
  const remote = parseHostname(req.socket?.remoteAddress || "");
  if (!isLoopbackHost(remote)) return false;

  const rawHost = String(req.headers.host || "").trim();
  const hostName = parseHostname(rawHost);
  if (rawHost && !isLoopbackHostHeaderName(hostName)) return false;
  if (!rawHost) return false;

  if (req.headers["x-forwarded-for"] || req.headers.forwarded) return false;
  return true;
}

export function buildLanEndpoints(port) {
  const endpoints = [];
  const { ipv4List } = getLocalInterfaceAddresses();
  const { preferredMdns } = getLocalHostnames();

  if (preferredMdns) {
    endpoints.push({
      kind: "mdns",
      label: "固定主机名（换网段不变）",
      url: `http://${preferredMdns}:${port}`,
    });
  }
  for (const item of ipv4List) {
    endpoints.push({
      kind: "ipv4",
      iface: item.iface,
      linkLocal: item.linkLocal,
      label: item.linkLocal ? `链路本地地址 (${item.iface})` : `当前局域网地址 (${item.iface})`,
      url: `http://${item.address}:${port}`,
    });
  }
  return endpoints;
}

export function resolveSafeBaseUrl(requestedBase, endpoints) {
  if (!Array.isArray(endpoints) || endpoints.length === 0) return null;
  if (requestedBase) {
    try {
      const normalized = new URL(String(requestedBase)).origin;
      const matched = endpoints.find((ep) => {
        try {
          return new URL(ep.url).origin === normalized;
        } catch {
          return false;
        }
      });
      if (matched) return matched.url;
    } catch {
      // 忽略非法 base 参数并回退至默认本机地址
    }
  }
  const preferredIpv4 = endpoints.find((ep) => ep.kind === "ipv4" && !ep.linkLocal);
  if (preferredIpv4) return preferredIpv4.url;
  return endpoints[0].url;
}

function generateAccessCode() {
  const chars = [];
  for (let i = 0; i < 12; i++) {
    chars.push(ACCESS_CODE_ALPHABET[crypto.randomInt(ACCESS_CODE_ALPHABET.length)]);
  }
  return `${chars.slice(0, 4).join("")}-${chars.slice(4, 8).join("")}-${chars.slice(8, 12).join("")}`;
}

export function normalizeAccessCode(raw = "") {
  return String(raw || "")
    .toUpperCase()
    .replace(/[\s\-_]+/g, "");
}

function parseCookies(cookieHeader = "") {
  const result = Object.create(null);
  const raw = String(cookieHeader || "");
  if (!raw) return result;
  for (const part of raw.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key) result[key] = val;
  }
  return result;
}

function timingSafeHexEqual(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function persistAuthConfig(filePath, config) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(config, null, 2), { mode: 0o600 });
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, filePath);
  fs.chmodSync(filePath, 0o600);
}

export function createLanAuthManager({ dataDir, envAccessCode = process.env.WORKBENCH_ACCESS_CODE } = {}) {
  const authPath = path.join(dataDir, "lan-auth.json");
  const trimmedEnvCode = String(envAccessCode || "").trim();

  let state = null;
  try {
    if (fs.existsSync(authPath)) {
      const parsed = JSON.parse(fs.readFileSync(authPath, "utf8"));
      if (parsed && typeof parsed.accessCode === "string" && /^[0-9a-f]{64}$/.test(parsed.cookieSecret || "")) {
        state = parsed;
      }
    }
  } catch {
    state = null;
  }

  if (!state) {
    state = {
      accessCode: generateAccessCode(),
      cookieSecret: crypto.randomBytes(32).toString("hex"),
      rotatedAt: new Date().toISOString(),
    };
    try {
      persistAuthConfig(authPath, state);
    } catch {
      // 文件系统异常时退回内存状态
    }
  }

  const qrTickets = new Map();
  const loginFailures = new Map();

  function getAccessCode() {
    return trimmedEnvCode || state.accessCode;
  }

  function isEnvLocked() {
    return Boolean(trimmedEnvCode);
  }

  function computeSessionSig(expiresMs, nonce) {
    const codeNorm = normalizeAccessCode(getAccessCode());
    return crypto
      .createHmac("sha256", state.cookieSecret)
      .update(`v1.${expiresMs}.${nonce}.${codeNorm}`)
      .digest("hex");
  }

  function issueSessionCookieHeader() {
    const expiresMs = Date.now() + SESSION_TTL_MS;
    const nonce = crypto.randomBytes(12).toString("hex");
    const sig = computeSessionSig(expiresMs, nonce);
    const value = `v1.${expiresMs}.${nonce}.${sig}`;
    return `${SESSION_COOKIE_NAME}=${value}; Path=/; Max-Age=${SESSION_TTL_SEC}; HttpOnly; SameSite=Lax`;
  }

  function clearSessionCookieHeader() {
    return `${SESSION_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`;
  }

  function verifySessionCookie(req) {
    const cookies = parseCookies(req.headers.cookie);
    const raw = cookies[SESSION_COOKIE_NAME];
    if (!raw) return false;
    const parts = raw.split(".");
    if (parts.length !== 4 || parts[0] !== "v1") return false;
    const expiresMs = Number(parts[1]);
    const nonce = parts[2];
    const sig = parts[3];
    if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) return false;
    if (!/^[0-9a-f]{24}$/.test(nonce) || !/^[0-9a-f]{64}$/.test(sig)) return false;
    const expected = computeSessionSig(expiresMs, nonce);
    return timingSafeHexEqual(sig, expected);
  }

  function verifyAccessCode(candidate) {
    const expectedHash = crypto.createHash("sha256").update(normalizeAccessCode(getAccessCode())).digest();
    const actualHash = crypto.createHash("sha256").update(normalizeAccessCode(candidate)).digest();
    return crypto.timingSafeEqual(expectedHash, actualHash);
  }

  function isRequestAuthenticated(req, { lanEnabled = false } = {}) {
    if (!lanEnabled) return true;
    if (isDirectLoopbackRequest(req)) return true;
    return verifySessionCookie(req);
  }

  function cleanupExpiredTickets() {
    const now = Date.now();
    for (const [k, v] of qrTickets.entries()) {
      if (!v || v.expiresAt <= now) qrTickets.delete(k);
    }
  }

  function issueQrTicket() {
    cleanupExpiredTickets();
    const ticket = crypto.randomBytes(24).toString("hex");
    qrTickets.set(ticket, { expiresAt: Date.now() + QR_TICKET_TTL_MS });
    return ticket;
  }

  function consumeQrTicket(ticket) {
    cleanupExpiredTickets();
    const key = String(ticket || "").trim();
    if (!/^[0-9a-f]{48}$/.test(key)) return false;
    const entry = qrTickets.get(key);
    if (!entry) return false;
    // 单次消费即刻销毁，防止重放攻击
    qrTickets.delete(key);
    return entry.expiresAt > Date.now();
  }

  function checkLoginRateLimit(clientIp) {
    const ip = parseHostname(clientIp || "") || "unknown";
    const now = Date.now();
    const rec = loginFailures.get(ip);
    if (!rec) return { allowed: true };
    if (rec.lockedUntil && now < rec.lockedUntil) {
      return { allowed: false, retryAfterSec: Math.ceil((rec.lockedUntil - now) / 1000) };
    }
    if (now - rec.firstFailAt > LOGIN_WINDOW_MS) {
      loginFailures.delete(ip);
      return { allowed: true };
    }
    if (rec.count >= LOGIN_MAX_FAILS) {
      rec.lockedUntil = now + LOGIN_WINDOW_MS;
      return { allowed: false, retryAfterSec: Math.ceil(LOGIN_WINDOW_MS / 1000) };
    }
    return { allowed: true };
  }

  function recordLoginFailure(clientIp) {
    const ip = parseHostname(clientIp || "") || "unknown";
    const now = Date.now();
    const rec = loginFailures.get(ip);
    if (!rec || now - rec.firstFailAt > LOGIN_WINDOW_MS) {
      loginFailures.set(ip, { count: 1, firstFailAt: now, lockedUntil: 0 });
      return 1;
    }
    rec.count += 1;
    if (rec.count >= LOGIN_MAX_FAILS) {
      rec.lockedUntil = now + LOGIN_WINDOW_MS;
    }
    return rec.count;
  }

  function clearLoginFailures(clientIp) {
    const ip = parseHostname(clientIp || "") || "unknown";
    loginFailures.delete(ip);
  }

  function rotateAccessCode() {
    if (isEnvLocked()) {
      return {
        ok: false,
        error: "env_access_code_locked",
        message: "当前口令由环境变量 WORKBENCH_ACCESS_CODE 固定指定，请移除或更新该环境变量后重启服务",
      };
    }
    state = {
      accessCode: generateAccessCode(),
      cookieSecret: state.cookieSecret,
      rotatedAt: new Date().toISOString(),
    };
    persistAuthConfig(authPath, state);
    // 重置后清空所有未使用的扫码票据，且旧设备 Cookie 因 HMAC 绑定 accessCode 自动失效
    qrTickets.clear();
    return { ok: true, accessCode: state.accessCode, rotatedAt: state.rotatedAt };
  }

  return {
    getAccessCode,
    isEnvLocked,
    issueSessionCookieHeader,
    clearSessionCookieHeader,
    verifySessionCookie,
    verifyAccessCode,
    isRequestAuthenticated,
    issueQrTicket,
    consumeQrTicket,
    checkLoginRateLimit,
    recordLoginFailure,
    clearLoginFailures,
    rotateAccessCode,
    qrTicketTtlSec: Math.round(QR_TICKET_TTL_MS / 1000),
  };
}
