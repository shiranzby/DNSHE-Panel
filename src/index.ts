import { Hono } from "hono";
import type { Context } from "hono";
import { cors } from "hono/cors";
import { DatabaseManager, timingSafeEqual, QUOTA_CACHE_KEY } from "./db";
import type { DBDomain } from "./db";
import { DNSHEClient, DNSHEApiError } from "./dnshe";
import type { ApiKeyInfo, CreateDnsRecordParams, DnsRecordInfo, UpdateDnsRecordParams } from "./dnshe";
import { CloudflareClient, CF_READ_BUDGET_EXHAUSTED, mapZoneToUpstream, zoneIdToNumericId, assertNotProtectedCfEmail, setBlockedCfEmails, type CfAuthMode } from "./cloudflare";
import type { CfZoneInfo } from "./cloudflare";
import { deployWorkerFromGithub } from "./cf-ext";
import { collectAccountUsage, createUsageLimiter, CF_FREE_LIMITS } from "./cfusage";
import { parseCfUsageSnapshot, refreshCfUsageOnce, retainCfUsageOnFailure } from "./cfusage-cache";
import type { CfUsagePayload, CfUsageSnapshot } from "./cfusage-cache";
import { runDailySyncAndRenewal, fetchAllSubdomainsFromClient, syncOneAccountDomains, sendTelegramNotification, sendWebhookNotification, sendSmtpMail, SYNC_SUBREQUEST_BUDGET, readRenewedExpiry } from "./cron";
import type { WebhookType } from "./cron";
import { computeDnsState } from "./dns-provider";
import type { DnsState } from "./dns-provider";
import { toASCII } from "./punycode";

/**
 * 统一成功响应封装 — 将 payload 扁平化后附加 success: true，
 * 与前端 data.success / data.accounts / data.message 等取值约定保持一致
 */
function successRes(payload: Record<string, unknown> = {}) {
  return { success: true, ...payload };
}

/**
 * 统一失败响应封装 — 附加 success: false、错误消息与可选错误码 (error_code)
 */
function errorRes(message: string, errorCode?: string) {
  const res: Record<string, unknown> = { success: false, message };
  if (errorCode) {
    res.error_code = errorCode;
  }
  return res;
}

/** 绑定/换密钥的上游故障与面板会话鉴权分开；不把上游 401 透传成面板退出。 */
function accountBindingFailure(error: unknown): { message: string; code?: string; status: 400 | 502 | 504 } {
  const message = error instanceof Error ? error.message : "未知错误";
  if (!(error instanceof DNSHEApiError)) return { message, status: 400 };
  const status = error.code === "dnshe_timeout" ? 504
    : error.status === 0 || error.status >= 500 || error.code === "dnshe_invalid_response" ? 502 : 400;
  return { message, code: error.code, status };
}

type Bindings = {
  DB: D1Database;
  AES_KEY?: string;
  WEBHOOK_URL?: string;
  WEBHOOK_TYPE?: string;
  CRON_TOKEN?: string;
  ADMIN_TOKEN?: string;
  ALLOWED_ORIGIN?: string;
  DEFAULT_API_KEY?: string;
  DEFAULT_API_SECRET?: string;
  DEFAULT_API_ALIAS?: string;
  /** 候选实例保护：共享生产 D1/KV 时禁止业务写入。 */
  PREVIEW_READ_ONLY?: string;
  /** 可选：禁止绑定/写入的受保护 Cloudflare 邮箱（逗号分隔） */
  BLOCKED_CF_EMAILS?: string;
  /** 域名助力快照缓存（并入自 dnshe-assist） */
  ASSIST_KV?: KVNamespace;
};

/** 绑定记录里的 Cloudflare Account ID（不是面板本地 accounts.id）。 */
function readCloudflareAccountId(apiKey: unknown): string | null {
  const match = /^cf:([a-f\d]{32})$/i.exec(String(apiKey ?? "").trim());
  return match ? match[1].toLowerCase() : null;
}

// NOTE: 深度同步 Cloudflare 账号的 zone 列表。zones 拉取成功即视为权威结论——
// 上游删掉的 zone 会由 syncAccountDomains 的差集清理逻辑移除，包括 0 个 zone 的情况。
// zone → 上游行 的映射复用 cloudflare.ts 的 mapZoneToUpstream。
// 关键约束：必须按当前绑定的真实 Account ID 过滤，不能把同一 Token 可见的其它账号
// zone 混进当前面板账号；否则同名 zone 会让域名委派看起来写到了错误账号。
async function syncCloudflareZones(dbManager: DatabaseManager, accountId: number, client: CloudflareClient): Promise<number> {
  const account = (await dbManager.getAccounts("cloudflare")).find((item) => item.id === accountId);
  const cloudflareAccountId = readCloudflareAccountId(account?.api_key);
  if (!cloudflareAccountId) throw new Error("Cloudflare 绑定缺少真实 Account ID，已停止同步以避免串入其它账号的 zone");
  const zones = await client.listZones(cloudflareAccountId);
  await dbManager.syncAccountDomains(accountId, zones.map(mapZoneToUpstream));
  return zones.length;
}

// NOTE: 深度同步单个 DNSHE 账号的域名缓存 — 逐个拉取每个域名的 DNS 记录，自动分类（已委派/已解析/未解析）
// 与 cron.ts 中 "同步所有域名" 的逻辑保持一致，供绑定/批量/修改换 Key 后调用
async function deepSyncAccountDomains(dbManager: DatabaseManager, accountId: number, client: DNSHEClient): Promise<number> {
  const subdomains = await fetchAllSubdomainsFromClient(client);

  // 并发拉取每个子域名的 DNS 记录，自动计算真实状态
  const enriched = await Promise.all(
    subdomains.map(async (sub) => {
      try {
        const recordsRes = await client.listDnsRecords(sub.id);
        const records = recordsRes.records || [];

        // 深度同步拿到的真实解析记录一并回填缓存，后续打开 DNS 面板直接命中、零上游调用
        await dbManager.setCache(`api_cache:dns:${sub.id}`, JSON.stringify(records));

        return { ...sub, ...computeDnsState(records) };
      } catch (e: unknown) {
        console.error(`listDnsRecords failed for subdomain ${sub.id}:`, e);
        // 上游临时失败时不带 dns_state_known，缓存中已识别出的三态与托管商保持不变。
        return { ...sub };
      }
    })
  );

  if (enriched.length > 0) {
    await dbManager.syncAccountDomains(accountId, enriched);
  }
  return subdomains.length;
}

// NOTE: 账号绑定/换 Key 后逐个账号深度同步域名，并刷新该账号的配额缓存
//       （间隔 1.2s 规避 DNSHE 速率限制）
async function resyncAccountsInBackground(dbManager: DatabaseManager, accountIds: number[]) {
  for (const id of accountIds) {
    try {
      const { client, alias, provider } = await dbManager.getClientForAccount(id);
      // 先刷配额缓存再同步域名：前端是以「该账号的域名已落库」作为后台任务完成的信号，
      // 放在后面做会让配额缓存慢于这个信号，用户切到配额页仍是旧数据
      await dbManager.refreshAccountQuotaCache(id, alias, provider);
      const synced = client instanceof CloudflareClient
        ? await syncCloudflareZones(dbManager, id, client)
        : client instanceof DNSHEClient
          ? await deepSyncAccountDomains(dbManager, id, client)
          : 0;
      console.log(`Deep sync finished for account ${id}: ${synced} domains`);
    } catch (e: unknown) {
      console.error(`Background account resync failed for account ${id}:`, e);
    }
    await sleep(1200);
  }
}

// NOTE: 简易异步等待工具
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 有界并发映射：保留输入顺序，避免账号数量增加时把 keys/list 串行放大成几十秒，
 * 同时不把所有账号一次性打到上游。每个 worker 的异常由调用方自行转换为行级错误。
 */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const run = async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  };
  const workers = Math.min(Math.max(1, limit), items.length);
  await Promise.all(Array.from({ length: workers }, () => run()));
  return results;
}

/**
 * 注册成功后，只把新增的这一个域名写入 domains_cache。
 *
 * NOTE: 这里刻意不走 syncAccountDomains —— 它会按账号全量覆盖，而 subdomains/list
 * 不返回解析记录，结果是同账号下所有「已委派」域名被刷成「已解析 + 系统默认」。
 * 单条 upsert 既不碰其他行，也不需要为整个账号重新拉一遍 DNS 记录。
 */
async function cacheNewlyRegisteredDomain(
  dbManager: DatabaseManager,
  client: DNSHEClient,
  accountId: number,
  subdomainId: number | undefined,
  fullDomain: string
): Promise<"synced" | "pending"> {
  // 注册接口成功后，上游列表可能有短暂最终一致性延迟。有限重试避免立即读取旧快照。
  for (let attempt = 0; attempt < 3; attempt++) {
    const subdomains = await fetchAllSubdomainsFromClient(client);
    const created = subdomains.find(
      (sub) => (subdomainId !== undefined && Number(sub.id) === Number(subdomainId)) ||
        String(sub.full_domain || "").toLowerCase() === fullDomain.toLowerCase()
    );
    if (!created) {
      if (attempt < 2) {
        await sleep(800 * (attempt + 1));
        continue;
      }
      console.warn(`注册后上游列表仍未出现新域名，将由后台重试缓存同步: ${fullDomain}`);
      return "pending";
    }

    // 新域名理论上是「未解析」，但上游可能自动创建默认记录，仍以真实记录为准
    let dnsState: Partial<DnsState> = {
      status: "未解析",
      has_dns: 1,
      dns_provider: "system"
    };
    try {
      const recordsRes = await client.listDnsRecords(created.id);
      const records = recordsRes.records || [];
      await dbManager.setCache(`api_cache:dns:${created.id}`, JSON.stringify(records));
      dnsState = computeDnsState(records);
    } catch (e) {
      // 拉取失败时按新域名的默认三态入库；不带 dns_state_known，避免覆盖历史行的已有状态
      console.error(`注册后拉取新域名解析记录失败 [${created.id}]:`, e);
    }

    await dbManager.upsertDomain(accountId, { ...created, ...dnsState });
    return "synced";
  }
  return "pending";
}

// NOTE: 辅助函数 - 如果在环境变量中配置了 DEFAULT_API_KEY 和 DEFAULT_API_SECRET，自动进行初始化绑定
async function ensureDefaultAccount(c: any, dbManager: DatabaseManager) {
  const apiKey = c.env.DEFAULT_API_KEY;
  const apiSecret = c.env.DEFAULT_API_SECRET;
  const alias = c.env.DEFAULT_API_ALIAS || "默认账号 (环境变量)";

  if (apiKey && apiSecret) {
    try {
      const existingAccounts = await dbManager.getAccounts();
      const exists = existingAccounts.some(acc => acc.api_key === apiKey);
      if (!exists) {
        const newAcc = await dbManager.addAccount(alias, apiKey, apiSecret);
        // 深度同步一次域名，保证自动分类（已委派/已解析/未解析）
        try {
          const { client } = await dbManager.getClientForAccount(newAcc.id);
          if (client instanceof DNSHEClient) {
            await deepSyncAccountDomains(dbManager, newAcc.id, client);
          }
        } catch (syncErr) {
          console.error("Default account auto-sync failed:", syncErr);
        }
      }
    } catch (e) {
      console.error("Auto registration of default account failed:", e);
    }
  }
}

// NOTE: 扩展 Hono 上下文变量，使中间件注入的 dbManager 可在路由中安全访问
type Variables = {
  db: DatabaseManager;
};

// ===== 登录失败限流常量 =====

/** 同一「用户名@IP」或「IP」维度在窗口期内允许的连续失败次数，超限即锁定 */
const LOGIN_MAX_FAILURES = 5;

/** 限流窗口 / 锁定持续时长：15 分钟 */
const LOGIN_LOCK_WINDOW_SECONDS = 15 * 60;

const LOGIN_LOCKED_MESSAGE = "登录失败次数过多，账号已临时锁定，请 15 分钟后再试";

// ===== 安全响应头 =====

/**
 * 统一的 Content-Security-Policy
 *
 * NOTE: 刻意不设 default-src —— 以免把 connect-src 收紧到 'self' 后，
 * 设置页「后端地址覆盖」指向跨域 Worker 的功能失效。这里只收紧真正的注入面：
 * 脚本只允许本站（内联脚本一律禁止，主题初始化因此移到外部 theme-init.js）、
 * frame 一律禁嵌套（防点击劫持）、object/base 收紧。
 */
const CSP_VALUE = [
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https:",
  "font-src 'self' data:",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join("; ");

const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy": CSP_VALUE,
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
};

/** 给任意 Response 追加安全响应头（不修改原有 body / 状态） */
function withSecurityHeaders(res: Response): Response {
  const headers = new Headers(res.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    headers.set(name, value);
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

/**
 * 提取客户端 IP（供登录限流分维度计数）
 *
 * Cloudflare 上优先取 cf-connecting-ip（由 CF 注入、不可伪造）；
 * 自建版 / 反代场景回退到 x-real-ip / x-forwarded-for 的首个值。
 */
function getClientIp(c: Context<{ Bindings: Bindings; Variables: Variables }>): string {
  const ip = (
    c.req.header("cf-connecting-ip") ||
    c.req.header("x-real-ip") ||
    (c.req.header("x-forwarded-for") || "").split(",")[0] ||
    "unknown"
  ).trim();
  return ip.slice(0, 64) || "unknown";
}

/**
 * 把用户可控字符串截断到固定上限
 *
 * NOTE: 登录接口的 username 来自请求体、无长度约束，写日志与拼限流 key 前
 * 必须截断，否则攻击者可用超长用户名刷爆 logs 表或撑大 cache 表。
 */
function capText(s: unknown, max = 64): string {
  const v = String(s ?? "");
  return v.length > max ? v.slice(0, max) : v;
}

const app = new Hono<{ Bindings: Bindings; Variables: Variables }>();

/**
 * CORS 中间件 — 默认仅允许同源访问，生产环境通过 ALLOWED_ORIGIN 环境变量配置
 *
 * ALLOWED_ORIGIN 支持逗号分隔的多个来源，便于前端同时挂在
 * xxx.pages.dev 与自定义域名上（例："https://a.pages.dev,https://dnshe.example.com"）。
 *
 * NOTE: 预检与真实响应必须使用同一套判定逻辑，否则会出现「预检通过、真实请求被浏览器拦掉」
 *       的 Failed to fetch 假故障。
 */
app.use(
  "/api/*",
  async (c, next) => {
    const requestOrigin = c.req.header("Origin") || "";

    // 白名单为空 => 不限制来源（回显请求方 Origin）；非空 => 仅放行命中白名单的来源
    const allowList = (c.env.ALLOWED_ORIGIN || "")
      .split(",")
      .map((o) => o.trim().replace(/\/$/, ""))
      .filter(Boolean);
    const allowOrigin =
      allowList.length === 0
        ? requestOrigin || "*"
        : allowList.includes(requestOrigin)
        ? requestOrigin
        : "";

    // 强制直接响应 CORS OPTIONS 预检请求，避免跨域报错
    if (c.req.method === "OPTIONS") {
      const headers: Record<string, string> = {
        "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
        "Access-Control-Max-Age": "86400",
        Vary: "Origin",
      };
      // 来源不在白名单时不下发 Allow-Origin，让浏览器按跨域拦截处理
      if (allowOrigin) {
        headers["Access-Control-Allow-Origin"] = allowOrigin;
      }
      return new Response(null, { status: 204, headers });
    }

    const corsMiddleware = cors({
      origin: allowList.length > 0 ? allowList : requestOrigin || "*",
      allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
      allowHeaders: ["Content-Type", "Authorization"],
      maxAge: 86400,
    });
    return corsMiddleware(c, next);
  }
);

/**
 * 标准 Base32 解码辅助函数
 */
function base32ToUint8Array(base32: string): Uint8Array {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const clean = base32.toUpperCase().replace(/=+$/, "");
  let bits = 0;
  let value = 0;
  const output = new Uint8Array(Math.floor((clean.length * 5) / 8));
  let index = 0;

  for (let i = 0; i < clean.length; i++) {
    const idx = alphabet.indexOf(clean[i]);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      output[index++] = (value >>> (bits - 8)) & 255;
      bits -= 8;
    }
  }
  return output.slice(0, index);
}

/**
 * 生成随机 Base32 编码的 TOTP 密钥（默认 20 字节 = 160 位，符合 RFC 4226 建议）
 */
function generateBase32Secret(byteLength = 20): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  let bits = 0;
  let value = 0;
  let output = "";
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      output += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += alphabet[(value << (5 - bits)) & 31];
  }
  return output;
}

/**
 * 构建标准 otpauth:// URI，供前端生成二维码，导入 Google / Microsoft Authenticator
 */
function buildOtpAuthUri(secret: string, account: string, issuer = "DNSHE Manager"): string {
  const label = encodeURIComponent(`${issuer}:${account}`);
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: "SHA1",
    digits: "6",
    period: "30",
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

/**
 * 校验 6 位 TOTP (2FA 动态口令) 是否有效
 * 自动识别 Base32 编码密钥，支持 ±60 秒 (±2 时间步长) 的系统时钟倾斜容差
 */
/**
 * 校验 6 位 TOTP (2FA 动态口令) 是否有效
 * 自动识别 Base32 编码密钥，支持 ±60 秒 (±2 时间步长) 的系统时钟倾斜容差
 */
async function verifyTOTP(token?: string, secretStr?: string): Promise<boolean> {
  if (!token || !secretStr) return false;

  const cleanToken = String(token).trim();
  if (!/^\d{6}$/.test(cleanToken)) return false;

  const cleanSecret = String(secretStr).trim();
  if (!cleanSecret) return false;

  // 构建两种秘钥尝试 (1: Base32 解码秘钥; 2: UTF-8 原始文本秘钥)
  const keyCandidates: Uint8Array[] = [];

  if (/^[A-Z2-7=]+$/i.test(cleanSecret)) {
    keyCandidates.push(base32ToUint8Array(cleanSecret));
  }
  keyCandidates.push(new TextEncoder().encode(cleanSecret));

  const nowSec = Math.floor(Date.now() / 1000);
  const timeStep = 30;
  const currentT = Math.floor(nowSec / timeStep);

  for (const keyData of keyCandidates) {
    if (keyData.length === 0) continue;
    try {
      const cryptoKey = await crypto.subtle.importKey(
        "raw",
        keyData,
        { name: "HMAC", hash: "SHA-1" },
        false,
        ["sign"]
      );

      // 容忍 ±1 窗口 (±30秒)，精准标准时间步容差
      for (let i = -1; i <= 1; i++) {
        const t = currentT + i;
        const buffer = new ArrayBuffer(8);
        const view = new DataView(buffer);
        view.setBigUint64(0, BigInt(t), false);

        const signature = await crypto.subtle.sign("HMAC", cryptoKey, buffer);
        const hmacBytes = new Uint8Array(signature);

        const offset = hmacBytes[hmacBytes.length - 1] & 0x0f;
        const binary =
          ((hmacBytes[offset] & 0x7f) << 24) |
          ((hmacBytes[offset + 1] & 0xff) << 16) |
          ((hmacBytes[offset + 2] & 0xff) << 8) |
          (hmacBytes[offset + 3] & 0xff);

        const otp = (binary % 1000000).toString().padStart(6, "0");
        if (otp === cleanToken) {
          return true;
        }
      }
    } catch (e) {
      console.error("TOTP verification attempt error:", e);
    }
  }

  return false;
}

/**
 * 表结构自举 — 每个 isolate 只执行一次
 *
 * NOTE: 这里原先是每个 /api/* 请求都 await dbManager.ensureTables()，
 *       而 ensureTables 的成本是「5 条 CREATE TABLE 的 batch（写事务）+ 1 条 PRAGMA table_info」，
 *       两次串行 D1 往返，实测给每个请求固定加上约 0.5s。
 *       同一个部署内表结构不会变化，因此用模块级 Promise 缓存收敛为每 isolate 一次。
 *       自举失败时不缓存，留给下一个请求重试，避免把一次偶发失败固化成永久跳过。
 */
let schemaReady: Promise<boolean> | null = null;

function ensureSchemaOnce(dbManager: DatabaseManager): Promise<boolean> {
  if (!schemaReady) {
    schemaReady = dbManager
      .ensureTables()
      .then((ok) => {
        if (!ok) schemaReady = null;
        return ok;
      })
      .catch((e) => {
        schemaReady = null;
        console.error("ensureSchemaOnce failed:", e);
        return false;
      });
  }
  return schemaReady;
}

/**
 * DatabaseManager 实例化中间件 — 注入 dbManager 到 context
 */
app.use("/api/*", async (c, next) => {
  const dbManager = new DatabaseManager(c.env.DB, c.env.AES_KEY);
  // 自举失败不阻塞请求：与改造前行为一致，交由后续真实查询暴露具体错误
  await ensureSchemaOnce(dbManager);
  c.set("db", dbManager);
  return next();
});

/**
 * 0-a. 鉴权状态查询接口 — 供前端登录页判断是否需要首次设置密码 / 是否要求 2FA (公开接口)
 */
app.get("/api/auth/status", async (c) => {
  const dbManager = c.get("db");
  try {
    const cfg = await dbManager.getAuthConfig();
    return c.json(successRes({
      initialized: cfg.initialized,      // 是否已完成首次密码设置
      two_fa_enabled: cfg.twoFaEnabled,  // 登录是否需要 2FA 动态码
    }));
  } catch (e: any) {
    return c.json(errorRes(`读取鉴权状态失败: ${e?.message || "服务端内部错误"}`), 500);
  }
});

/**
 * 0-b. 首次初始化接口 — 系统未设置过密码时，允许自行设定管理员用户名与密码 (公开接口，仅在未初始化时可用)
 */
app.post("/api/auth/setup", async (c) => {
  const dbManager = c.get("db");
  try {
    const cfg = await dbManager.getAuthConfig();
    if (cfg.initialized) {
      return c.json(errorRes("系统已完成初始化，无法再次通过此接口设置密码", "already_initialized"), 403);
    }

    const body = await c.req.json().catch(() => ({}));
    const username = String(body.username || "").trim();
    const password = String(body.password || "");

    if (!username || username.length < 3) {
      return c.json(errorRes("用户名至少需要 3 个字符", "bad_request"), 400);
    }
    if (password.length < 8) {
      return c.json(errorRes("密码至少需要 8 个字符", "bad_request"), 400);
    }

    await dbManager.setPassword(username, password);
    await dbManager.writeLog("success", "auth", `系统完成首次初始化，已创建管理员账户 [${username}]`);

    // 初始化后直接签发 Session，免去再登录一次
    const sessionToken = await dbManager.createSession();

    return c.json(successRes({
      session_token: sessionToken,
      message: "🎉 初始化成功！管理员账户已创建并自动登录",
    }));
  } catch (e: any) {
    console.error("Setup process error:", e);
    return c.json(errorRes(`初始化失败: ${e?.message || "服务端内部错误"}`), 500);
  }
});

/**
 * 0-c. 登录接口 — 用户名 + 密码为主，若开启 2FA 则额外校验 6 位动态码，成功后换取 Session Token (公开接口)
 */
app.post("/api/auth/login", async (c) => {
  const dbManager = c.get("db");
  const emergencyToken = c.env.ADMIN_TOKEN || "";

  try {
    const cfg = await dbManager.getAuthConfig();
    const body = await c.req.json().catch(() => ({}));
    const username = String(body.username || "").trim();
    const password = String(body.password || "");
    const totpToken = String(body.token || "").trim();

    // 登录失败限流：按「用户名@IP」与「纯 IP」两个维度计数，任一超限即整体锁定，
    // 防止对密码与 6 位 TOTP 的在线爆破（IP 维度顺带拦住轮换用户名/应急令牌的情况）。
    const clientIp = getClientIp(c);
    const userScope = `u:${capText(username)}@${clientIp}`;
    const ipScope = `ip:${clientIp}`;
    const isLocked = async (): Promise<boolean> =>
      (await dbManager.countLoginFailures(userScope)) >= LOGIN_MAX_FAILURES ||
      (await dbManager.countLoginFailures(ipScope)) >= LOGIN_MAX_FAILURES;
    const noteFailure = async (): Promise<void> => {
      await dbManager.recordLoginFailure(userScope, LOGIN_LOCK_WINDOW_SECONDS);
      await dbManager.recordLoginFailure(ipScope, LOGIN_LOCK_WINDOW_SECONDS);
    };
    const noteSuccess = async (): Promise<void> => {
      await dbManager.clearLoginFailures(userScope);
      await dbManager.clearLoginFailures(ipScope);
    };

    // 尚未初始化：引导前端走首次设置流程
    if (!cfg.initialized) {
      return c.json(errorRes("系统尚未初始化，请先设置管理员账户与密码", "not_initialized"), 409);
    }

    if (await isLocked()) {
      return c.json(errorRes(LOGIN_LOCKED_MESSAGE, "too_many_attempts"), 429);
    }

    // 应急令牌通道：单独用 ADMIN_TOKEN（静态或其 TOTP）直接登录，用于忘记密码时找回
    if (emergencyToken && !username && (totpToken || password)) {
      const candidate = totpToken || password;
      const emgTotpValid = await verifyTOTP(candidate, emergencyToken);
      if (emgTotpValid || timingSafeEqual(candidate, emergencyToken)) {
        const sessionToken = await dbManager.createSession();
        await dbManager.writeLog("warning", "auth", "管理员通过应急令牌 (ADMIN_TOKEN) 登录");
        return c.json(successRes({
          session_token: sessionToken,
          message: "已通过应急令牌登录，建议尽快在设置中重置密码",
        }));
      }
      // 应急令牌校验失败同样计入限流，避免对静态令牌 / 其 TOTP 的在线爆破
      await noteFailure();
    }

    if (!username || !password) {
      return c.json(errorRes("请输入用户名与密码", "bad_request"), 400);
    }

    // 1. 校验用户名 + 密码
    const userMatch = timingSafeEqual(username, cfg.username);
    const passMatch = await dbManager.verifyPassword(password);
    if (!userMatch || !passMatch) {
      await dbManager.writeLog("warning", "auth", `管理员登录失败：用户名或密码错误 (输入用户名: ${capText(username)})`);
      await noteFailure();
      return c.json(errorRes("用户名或密码错误", "invalid_credentials"), 401);
    }

    // 2. 若开启 2FA，则要求校验动态码
    if (cfg.twoFaEnabled) {
      if (!totpToken) {
        // 密码正确但缺少动态码：提示前端补充 2FA 输入
        return c.json(errorRes("请输入 6 位动态验证码", "need_2fa"), 401);
      }
      const totpValid = await verifyTOTP(totpToken, cfg.twoFaSecret);
      if (!totpValid) {
        await dbManager.writeLog("warning", "auth", "管理员登录失败：2FA 动态验证码错误或已过期");
        await noteFailure();
        return c.json(errorRes("2FA 动态验证码错误或已过期", "invalid_2fa"), 401);
      }
    }

    // 3. 全部通过，签发 Session Token（有效期见 DatabaseManager.SESSION_TTL_SECONDS）
    const sessionToken = await dbManager.createSession();
    await noteSuccess();
    await dbManager.writeLog("success", "auth", `管理员 [${capText(username)}] 登录成功${cfg.twoFaEnabled ? "（含 2FA 校验）" : ""}`);

    return c.json(successRes({
      session_token: sessionToken,
      /*
       * 第23轮B「去 AI 味」：去掉 🎉。skill 的判据是「克制装饰」——
       * 登录结果由状态色与文字表达就够了，emoji 是 AI 生成 UI 的典型气味。
       * ⚠️ 这是后端字段，改完要等下一次部署才对线上生效；前端 fallback 也已同步去掉。
       */
      message: "登录成功",
    }));
  } catch (e: any) {
    console.error("Login process error:", e);
    return c.json(errorRes(`登录鉴权失败: ${e?.message || "服务端内部错误"}`), 500);
  }
});

/**
 * 0-d. 登出接口 — 服务端立即使当前 Bearer 会话失效（需已登录，走鉴权中间件）
 */
app.post("/api/auth/logout", async (c) => {
  const dbManager = c.get("db");
  try {
    const authHeader = c.req.header("Authorization") || "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.substring(7).trim() : "";
    if (token) {
      await dbManager.revokeSession(token);
      await dbManager.writeLog("info", "auth", "管理员注销了当前登录会话");
    }
    return c.json(successRes({ message: "已退出登录" }));
  } catch (e: any) {
    console.error("Logout error:", e);
    return c.json(errorRes(`注销失败: ${e?.message || "服务端内部错误"}`), 500);
  }
});

const overviewMemo = new WeakMap<D1Database, { at: number; data: Record<string, unknown> }>();
const OVERVIEW_MEMO_MS = 15_000;

/**
 * 鉴权中间件 — 验证受保护 API 的 Session 会话 Token
 *
 * NOTE: 公开接口（登录 / 初始化 / 状态查询）显式放行；
 * 其余接口一律要求携带登录成功后签发的 Session Token（或应急令牌）。
 */
app.use("/api/*", async (c, next) => {
  const publicPaths = ["/api/auth/login", "/api/auth/setup", "/api/auth/status"];
  if (publicPaths.includes(c.req.path)) {
    return next();
  }

  // 候选域名可以复用生产 D1/KV 以保持数据一致，但不能把测试操作写回生产。
  // 登录／登出保留；Secret 回显虽然使用 POST 避免 URL 泄漏，但仅做已认证读取。
  // 其余业务写路由一律在鉴权后明确拒绝；不能按 /api/keys 前缀笼统放行。
  const previewWrite = c.env.PREVIEW_READ_ONLY === "1"
    && !["GET", "HEAD", "OPTIONS"].includes(c.req.method)
    && !(c.req.method === "POST" && c.req.path === "/api/keys/reveal")
    && c.req.path !== "/api/auth/logout";

  const authHeader = c.req.header("Authorization");
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return c.json(errorRes("未提供有效的 Authorization 头部，格式应为: Bearer <session_token>", "unauthorized"), 401);
  }

  const token = authHeader.substring(7).trim();
  const dbManager = c.get("db");
  const emergencyToken = c.env.ADMIN_TOKEN || "";

  // 1. 校验登录成功后签发的 Session Token（不存在或已过期均视为失效）
  if (token.startsWith(DatabaseManager.SESSION_PREFIX)) {
    try {
      if (await dbManager.validateSession(token)) {
        if (previewWrite) return c.json(errorRes("候选实例为只读预览，业务写入已阻断；请回到日用实例执行此操作", "preview_read_only"), 403);
        if (!["GET", "HEAD", "OPTIONS"].includes(c.req.method)) overviewMemo.delete(c.env.DB);
        return next();
      }
    } catch (e) {}
  }

  // 2. 应急令牌通道：允许直接用 ADMIN_TOKEN（静态或其 TOTP）访问，用于登录系统异常时的兜底
  if (emergencyToken) {
    if (timingSafeEqual(token, emergencyToken) || await verifyTOTP(token, emergencyToken)) {
      if (previewWrite) return c.json(errorRes("候选实例为只读预览，业务写入已阻断；请回到日用实例执行此操作", "preview_read_only"), 403);
      if (!["GET", "HEAD", "OPTIONS"].includes(c.req.method)) overviewMemo.delete(c.env.DB);
      return next();
    }
  }

  // 3. 全部失效。若请求带的是「非会话形状」的凭据（扫描器乱填 / 针对 ADMIN_TOKEN
  //    的静态值或 TOTP 爆破），按 IP 计数并限流，避免应急通道成为无限尝试的旁路。
  //    正常登录拿到的会话 token 都带 dnshe_sess_ 前缀，不受此维度影响。
  if (!token.startsWith(DatabaseManager.SESSION_PREFIX)) {
    const ipScope = `ip:${getClientIp(c)}`;
    if ((await dbManager.countLoginFailures(ipScope)) >= LOGIN_MAX_FAILURES) {
      return c.json(errorRes(LOGIN_LOCKED_MESSAGE, "too_many_attempts"), 429);
    }
    await dbManager.recordLoginFailure(ipScope, LOGIN_LOCK_WINDOW_SECONDS);
  }

  return c.json(errorRes("认证失败：会话凭据已失效，请重新登录", "forbidden"), 403);
});

/**
 * 账户安全 API — 修改密码与 2FA 开关（均需已登录）
 */

// A1. 读取当前账户安全状态（用户名 + 2FA 是否开启）
app.get("/api/auth/account", async (c) => {
  const dbManager = c.get("db");
  try {
    const cfg = await dbManager.getAuthConfig();
    return c.json(successRes({
      username: cfg.username,
      two_fa_enabled: cfg.twoFaEnabled,
    }));
  } catch (e: any) {
    return c.json(errorRes(`读取账户信息失败: ${e?.message || "服务端内部错误"}`), 500);
  }
});

// A2. 修改密码（需校验旧密码）
app.post("/api/auth/change-password", async (c) => {
  const dbManager = c.get("db");
  try {
    const body = await c.req.json().catch(() => ({}));
    const oldPassword = String(body.old_password || "");
    const newPassword = String(body.new_password || "");
    const newUsername = body.username !== undefined ? String(body.username).trim() : undefined;

    const cfg = await dbManager.getAuthConfig();

    const oldValid = await dbManager.verifyPassword(oldPassword);
    if (!oldValid) {
      await dbManager.writeLog("warning", "auth", "修改密码失败：原密码校验不通过");
      return c.json(errorRes("原密码错误", "invalid_credentials"), 401);
    }
    if (newPassword.length < 8) {
      return c.json(errorRes("新密码至少需要 8 个字符", "bad_request"), 400);
    }
    if (newUsername !== undefined && newUsername.length > 0 && newUsername.length < 3) {
      return c.json(errorRes("用户名至少需要 3 个字符", "bad_request"), 400);
    }

    const finalUsername = (newUsername && newUsername.length >= 3) ? newUsername : cfg.username;
    await dbManager.setPassword(finalUsername, newPassword);
    await dbManager.writeLog("success", "auth", `管理员 [${finalUsername}] 修改了登录密码`);

    return c.json(successRes({ message: "密码修改成功，请使用新密码重新登录" }));
  } catch (e: any) {
    console.error("Change password error:", e);
    return c.json(errorRes(`修改密码失败: ${e?.message || "服务端内部错误"}`), 500);
  }
});

// A3. 生成待启用的 2FA 密钥与二维码 URI（不立即开启，需下一步验证）
app.post("/api/auth/2fa/setup", async (c) => {
  const dbManager = c.get("db");
  try {
    const cfg = await dbManager.getAuthConfig();
    const secret = generateBase32Secret();
    // 暂存待启用密钥（加密），开启前不置 enabled 标志
    await dbManager.setTwoFaSecret(secret);
    const otpauthUri = buildOtpAuthUri(secret, cfg.username);
    return c.json(successRes({
      secret,
      otpauth_uri: otpauthUri,
      message: "请用身份验证器扫码或手动录入密钥，然后输入动态码完成开启",
    }));
  } catch (e: any) {
    console.error("2FA setup error:", e);
    return c.json(errorRes(`生成 2FA 密钥失败: ${e?.message || "服务端内部错误"}`), 500);
  }
});

// A4. 用一次动态码验证后正式开启 2FA
app.post("/api/auth/2fa/enable", async (c) => {
  const dbManager = c.get("db");
  try {
    const body = await c.req.json().catch(() => ({}));
    const token = String(body.token || "").trim();
    if (!token) {
      return c.json(errorRes("请输入身份验证器上的 6 位动态码", "bad_request"), 400);
    }

    const cfg = await dbManager.getAuthConfig();
    if (!cfg.twoFaSecret) {
      return c.json(errorRes("尚未生成 2FA 密钥，请先执行密钥生成步骤", "bad_request"), 400);
    }

    const valid = await verifyTOTP(token, cfg.twoFaSecret);
    if (!valid) {
      return c.json(errorRes("动态码校验失败，请确认时间同步后重试", "invalid_2fa"), 401);
    }

    await dbManager.setTwoFaEnabled(true);
    await dbManager.writeLog("success", "auth", "管理员已开启两步验证 (2FA)");
    return c.json(successRes({ message: "🎉 两步验证已开启，下次登录需输入动态码" }));
  } catch (e: any) {
    console.error("2FA enable error:", e);
    return c.json(errorRes(`开启 2FA 失败: ${e?.message || "服务端内部错误"}`), 500);
  }
});

// A5. 关闭 2FA（需校验当前动态码）
app.post("/api/auth/2fa/disable", async (c) => {
  const dbManager = c.get("db");
  try {
    const body = await c.req.json().catch(() => ({}));
    const token = String(body.token || "").trim();
    if (!token) {
      return c.json(errorRes("请输入身份验证器上的 6 位动态码", "bad_request"), 400);
    }

    const cfg = await dbManager.getAuthConfig();
    if (!cfg.twoFaEnabled || !cfg.twoFaSecret) {
      return c.json(errorRes("两步验证当前未开启", "bad_request"), 400);
    }

    const totpValid = await verifyTOTP(token, cfg.twoFaSecret);
    if (!totpValid) {
      await dbManager.writeLog("warning", "auth", "关闭 2FA 失败：动态验证码错误或已过期");
      return c.json(errorRes("动态验证码错误或已过期，无法关闭 2FA", "invalid_2fa"), 401);
    }

    await dbManager.setTwoFaEnabled(false);
    await dbManager.writeLog("warning", "auth", "管理员已关闭两步验证 (2FA)");
    return c.json(successRes({ message: "两步验证已关闭" }));
  } catch (e: any) {
    console.error("2FA disable error:", e);
    return c.json(errorRes(`关闭 2FA 失败: ${e?.message || "服务端内部错误"}`), 500);
  }
});

/**
 * 账号管理 API
 */

// 1. 列出所有绑定的账号
app.get("/api/accounts", async (c) => {
  const dbManager = c.get("db");
  try {
    await ensureDefaultAccount(c, dbManager);
    const accounts = await dbManager.getAccounts();
    return c.json(successRes({ accounts }));
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "未知错误";
    return c.json(errorRes(message), 500);
  }
});

// 2. 绑定新账号（DNSHE：API Key + Secret；Cloudflare：API Token。alias 可选，留空时自动解析）
app.post("/api/accounts", async (c) => {
  const dbManager = c.get("db");
  try {
    const body = await c.req.json();
    const provider = body.provider === "cloudflare" ? "cloudflare" : "dnshe";
    const { alias, api_key, api_secret, api_token } = body;
    const cfAuthMode: CfAuthMode = body.auth_mode === "global_key" ? "global_key" : "token";
    const cfEmail = String(body.email || "").trim();

    let newAccount;
    if (provider === "cloudflare") {
      assertNotProtectedCfEmail(cfEmail);
      const cfSecret = String(api_token ?? api_key ?? api_secret ?? "").trim();
      if (!cfSecret) {
        return c.json(errorRes(
          cfAuthMode === "global_key"
            ? "参数缺失：Global API Key 与邮箱为必填项"
            : "参数缺失：api_token 为必填项（Cloudflare API Token，alias 可选，留空将自动解析）",
          "bad_request"
        ), 400);
      }
      // 绑定过程会先校验凭据（Token 走 /user/tokens/verify，Global Key 走 /user），无效直接报错不入库
      newAccount = await dbManager.addAccount(
        String(alias || "").trim(),
        "",
        cfSecret,
        "cloudflare",
        { authMode: cfAuthMode, email: cfEmail }
      );
    } else {
      if (!api_key || !api_secret) {
        return c.json(errorRes("参数缺失：api_key, api_secret 为必填项（alias 可选，留空将自动解析）", "bad_request"), 400);
      }
      newAccount = await dbManager.addAccount(String(alias || "").trim(), String(api_key), String(api_secret));
    }

    // 绑定成功后，后台深度同步该账号域名（逐个拉取 DNS 记录自动分类），不阻塞响应
    if (newAccount && newAccount.id) {
      c.executionCtx.waitUntil(resyncAccountsInBackground(dbManager, [newAccount.id]));
    }

    return c.json(successRes({ account: newAccount }));
  } catch (e: unknown) {
    const failure = accountBindingFailure(e);
    return c.json(errorRes(failure.message, failure.code), failure.status);
  }
});

// 3. 批量绑定新账号（DNSHE：Key+Secret 每行一组；Cloudflare：api_token 每行一个）
app.post("/api/accounts/batch", async (c) => {
  const dbManager = c.get("db");
  try {
    const body = await c.req.json().catch(() => ({}));
    const provider = body.provider === "cloudflare" ? "cloudflare" : "dnshe";
    const items = Array.isArray(body.accounts) ? body.accounts : [];
    if (items.length === 0) {
      return c.json(errorRes(
        provider === "cloudflare"
          ? "请至少提供一条账号信息（api_token）"
          : "请至少提供一条账号信息（api_key + api_secret）",
        "bad_request"
      ), 400);
    }
    if (items.length > 50) {
      return c.json(errorRes("单次最多批量绑定 50 个账号", "bad_request"), 400);
    }

    const results: Array<{ api_key: string; alias?: string; success: boolean; message: string }> = [];
    const newAccountIds: number[] = [];
    let successCount = 0;
    let failCount = 0;

    // 串行处理每个账号，间隔 800ms 以规避上游 API 速率限制
    for (const item of items) {
      const alias = String(item?.alias || "").trim();

      if (provider === "cloudflare") {
        const apiToken = String(item?.api_token || "").trim();
        if (!apiToken) {
          failCount++;
          results.push({ api_key: "(未填写)", success: false, message: "缺少 Cloudflare API Token" });
          continue;
        }

        try {
          const newAccount = await dbManager.addAccount(alias, "", apiToken, "cloudflare");
          newAccountIds.push(newAccount.id);
          successCount++;
          results.push({ api_key: `${apiToken.slice(0, 4)}***`, alias: newAccount.alias, success: true, message: "绑定成功" });
        } catch (e: unknown) {
          failCount++;
          const message = e instanceof Error ? e.message : "未知错误";
          results.push({ api_key: `${apiToken.slice(0, 4)}***`, success: false, message });
        }
        await sleep(800);
        continue;
      }

      const apiKey = String(item?.api_key || "").trim();
      const apiSecret = String(item?.api_secret || "").trim();

      if (!apiKey || !apiSecret) {
        failCount++;
        results.push({ api_key: apiKey || "(未填写)", success: false, message: "缺少 API Key 或 API Secret" });
        continue;
      }

      try {
        const newAccount = await dbManager.addAccount(alias, apiKey, apiSecret);
        newAccountIds.push(newAccount.id);
        successCount++;
        results.push({ api_key: apiKey, alias: newAccount.alias, success: true, message: "绑定成功" });
      } catch (e: unknown) {
        failCount++;
        const message = e instanceof Error ? e.message : "未知错误";
        results.push({ api_key: apiKey, success: false, message });
      }

      await sleep(800);
    }

    // 绑定完成后在后台逐个同步域名（间隔 1.2s 限频），不阻塞 HTTP 响应
    if (newAccountIds.length > 0) {
      c.executionCtx.waitUntil(resyncAccountsInBackground(dbManager, newAccountIds));
    }

    return c.json(successRes({
      success_count: successCount,
      fail_count: failCount,
      results,
      // 前端据此轮询等待后台域名同步落库，绑定完不必手动刷新页面
      account_ids: newAccountIds,
      message: `批量绑定完成：成功 ${successCount} 个，失败 ${failCount} 个，域名同步已在后台进行中`,
    }));
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "未知错误";
    return c.json(errorRes(`批量绑定失败: ${message}`), 400);
  }
});

// 4. 修改账号信息（可仅改别名；DNSHE 可换 Key/Secret 对，Cloudflare 可换 Token）
app.put("/api/accounts/:id", async (c) => {
  const dbManager = c.get("db");
  const id = parseInt(c.req.param("id"), 10);
  try {
    const body = await c.req.json().catch(() => ({}));
    const alias = String(body.alias || "");
    const apiKey = body.api_key !== undefined ? String(body.api_key) : undefined;
    // Cloudflare 的 Token / Global Key 走 api_token 字段，与 DNSHE 的 api_secret 区分开
    const apiToken = body.api_token !== undefined ? String(body.api_token).trim() : undefined;
    const apiSecret = body.api_secret !== undefined ? String(body.api_secret) : undefined;
    const cfAuthMode: CfAuthMode = body.auth_mode === "global_key" ? "global_key" : "token";
    const cfEmail = body.email !== undefined ? String(body.email).trim() : undefined;
    assertNotProtectedCfEmail(cfEmail);

    const updatedAccount = await dbManager.updateAccount(
      id,
      alias,
      apiKey,
      apiToken ?? apiSecret,
      cfAuthMode === "global_key" ? { authMode: "global_key", email: cfEmail } : undefined
    );

    // 若更换了凭据，则后台深度重新同步该账号的域名缓存；仅改别名时只需就地改掉配额缓存里的别名
    const credentialsChanged = Boolean(apiToken) || Boolean(apiKey && apiSecret);
    if (credentialsChanged) {
      c.executionCtx.waitUntil(resyncAccountsInBackground(dbManager, [updatedAccount.id]));
    } else {
      await dbManager.renameAccountInQuotaCache(updatedAccount.id, updatedAccount.alias);
    }

    return c.json(successRes({ account: updatedAccount, message: "账号信息已更新" }));
  } catch (e: unknown) {
    const failure = accountBindingFailure(e);
    return c.json(errorRes(failure.message, failure.code), failure.status);
  }
});

// 5. 解绑账号
app.delete("/api/accounts/:id", async (c) => {
  const dbManager = c.get("db");
  const id = parseInt(c.req.param("id"), 10);
  try {
    // 先摘掉配额缓存里的条目，否则「账户配额」页会一直列着已解绑的账号，
    // 直到用户手动点「刷新」强制回源为止
    await dbManager.removeAccountFromQuotaCache(id);
    await dbManager.deleteAccount(id);
    return c.json(successRes({ message: "账户解绑成功" }));
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "未知错误";
    return c.json(errorRes(message), 400);
  }
});

/**
 * 域名管理 API
 */

// 1. 跨账号列出所有域名
//
// NOTE: provider 查询参数 —— 传 "cloudflare" 时只返回 Cloudflare 账号的 zone（独立的
// Cloudflare 标签页使用）；缺省时排除这些行，DNSHE 域名页的数据结构保持不变。
app.get("/api/domains", async (c) => {
  const dbManager = c.get("db");
  const search = c.req.query("search") || "";
  const status = c.req.query("status") || "";
  const accountIdStr = c.req.query("account_id");
  const accountId = accountIdStr ? parseInt(accountIdStr, 10) : undefined;
  const providerParam = c.req.query("provider");
  const provider = providerParam === "cloudflare" || providerParam === "dnshe" ? providerParam : undefined;

  try {
    const domains = await dbManager.getDomains(search, status, accountId, provider);
    // 顺手带上「这份快照有多新」—— 域名列表读的是本地缓存，不给时间戳用户无法判断数据是否过期
    const lastSync = await dbManager.getLastSyncInfo();
    return c.json(successRes({ domains, last_sync: lastSync }));
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "未知错误";
    return c.json(errorRes(message), 500);
  }
});

// 2. 立即全量同步所有账号的域名
/**
 * 立即同步域名（增量 + 预算分批）
 *
 * 🔴 不再一次性同步全部账号：每个域名要单独查一次 DNS 记录，整包同步会撞上
 *    Workers 免费版「单次调用 50 个子请求」的上限，超限后**后续账号被静默跳过**
 *    （现象：某些账号在域名列表里凭空消失，日志里却什么都没有）。
 *
 * 现在的契约：
 *   POST { account_ids?: number[] }
 *     - 不传 → 从全部账号开始，尽量多同步；
 *     - 传 remaining → 接着上一批未完成的部分继续。
 *   响应 { synced: [...], failed: [...], remaining: [...], pending, done, budget }
 *   前端在 remaining 非空时继续调用，直到清空。
 *
 * 🔴 两层收敛：① 增量 —— 上游 updated_at 没变过的域名不再重复查解析记录，
 *    稳态下一个账号只花 1 次子请求；② 预算 —— 单个账号域名再多也只查预算内的那些
 *    （变过的优先、最久没查的靠前），剩下的进 remaining 下次继续，
 *    于是「一个账号 200 个域名」也不会再撞天花板。
 */
const SYNC_BUDGET = SYNC_SUBREQUEST_BUDGET;
/** 预算之下还给每个账号留一次列表请求的余量，避免最后一个账号连列表都拉不到 */
const SYNC_MIN_ACCOUNT_COST = 1;

app.post("/api/domains/sync", async (c) => {
  const dbManager = c.get("db");
  let body: Record<string, unknown> = {};
  try {
    body = await c.req.json();
  } catch {
    body = {};
  }

  try {
    const allAccounts = await dbManager.getAccounts();
    const requested = Array.isArray(body.account_ids)
      ? (body.account_ids as unknown[]).map((x) => parseInt(String(x), 10)).filter((n) => Number.isFinite(n))
      : null;

    const queue = requested
      ? allAccounts.filter((a) => requested.includes(a.id))
      : [...allAccounts];

    const synced: Array<{
      id: number; alias: string; count: number; checked: number; pending: number; rateLimited: boolean;
    }> = [];
    const failed: Array<{ id: number; alias: string; error: string }> = [];
    const remaining: number[] = [];
    const limitedAliases: string[] = [];
    let pendingDomains = 0;
    let budget = SYNC_BUDGET;

    for (let i = 0; i < queue.length; i++) {
      const acc = queue[i];
      // 连「拉一次列表」的预算都没有了就交回前端；首个账号无论如何放行，避免饿死
      if (synced.length + failed.length > 0 && budget < SYNC_MIN_ACCOUNT_COST) {
        remaining.push(...queue.slice(i).map((a) => a.id));
        break;
      }
      try {
        const r = await syncOneAccountDomains(dbManager, acc.id, { budget });
        budget -= r.used;
        synced.push({
          id: acc.id,
          alias: r.alias,
          count: r.count,
          checked: r.checked,
          pending: r.pending,
          rateLimited: r.rateLimited,
        });
        if (r.rateLimited) limitedAliases.push(r.alias);

        // 还有没复核完的域名 → 这个账号要再来一轮。
        // 但只有「本轮确实推进了」才排进 remaining：否则限流/持续失败会让前端无限空转。
        if (r.pending > 0) {
          pendingDomains += r.pending;
          // 因预算被截断的域名下一轮必然能推进 -> 继续接力；
          // 纯失败（限流/网络抖动）不接力，否则前端会无限空转。
          if (r.pending > r.failedChecks) remaining.push(acc.id);
        }
      } catch (e: unknown) {
        failed.push({ id: acc.id, alias: acc.alias, error: e instanceof Error ? e.message : "同步失败" });
      }
    }

    // 出错就记日志（以前这里被吞掉了，导致「账号消失」无迹可查）
    if (failed.length > 0) {
      await dbManager.writeLog(
        "error",
        "sync",
        `域名同步有 ${failed.length} 个账号失败：${failed.map((f) => `${f.alias}（${f.error}）`).join("、")}`
      );
    }
    if (limitedAliases.length > 0) {
      await dbManager.writeLog(
        "warning",
        "sync",
        `以下账号的解析记录复核被上游限流拦截，已保留旧三态并会在下一轮重试：${limitedAliases.join("、")}`
      );
    }
    if (synced.length > 0) {
      const checkedTotal = synced.reduce((s, x) => s + x.checked, 0);
      const domainTotal = synced.reduce((s, x) => s + x.count, 0);
      await dbManager.writeLog(
        "success",
        "sync",
        `域名同步完成 ${synced.length} 个账号，共 ${domainTotal} 个域名（其中 ${checkedTotal} 个触发了增量复核）` +
          (remaining.length > 0 ? `；还有 ${remaining.length} 个账号待继续` : "")
      );
    }

    return c.json(successRes({
      synced,
      failed,
      remaining,
      /** 还需上网复核的域名总数，前端据此显示真实进度 */
      pending: pendingDomains,
      done: remaining.length === 0 && pendingDomains === 0,
      budget: { limit: SYNC_BUDGET, used: SYNC_BUDGET - budget },
    }));
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "未知错误";
    return c.json(errorRes(message), 500);
  }
});

// 3. 手动续期子域名
app.post("/api/domains/:id/renew", async (c) => {
  const dbManager = c.get("db");
  const domainId = parseInt(c.req.param("id"), 10);

  try {
    // NOTE: 使用 getDomainById 按主键索引查询单条记录，取代原先全表 getDomains() + Array.find()
    const domainInfo = await dbManager.getDomainById(domainId);
    if (!domainInfo) {
      return c.json(errorRes("未在缓存中找到该域名的记录，请先同步数据", "not_found"), 404);
    }

    const { client, alias } = await dbManager.getClientForAccount(domainInfo.account_id);
    // Cloudflare 域名的有效期由注册商管理，不存在 DNSHE 式续期
    if (!(client instanceof DNSHEClient)) {
      return c.json(errorRes("Cloudflare 域名不通过 DNSHE 续期，请在 Cloudflare 或对应注册商平台管理有效期", "not_supported"), 400);
    }

    const res = await client.renewSubdomain(domainId);
    if (res && res.success) {
      const newExpiresAt = readRenewedExpiry(res);
      if (!newExpiresAt) {
        await dbManager.writeLog("error", "renew", `域名 [${domainInfo.full_domain}] 续期响应缺少新到期时间，本地未覆盖旧值`);
        return c.json(errorRes("上游返回续期成功但缺少新的到期时间，本地未覆盖旧值", "renewal_result_incomplete"), 502);
      }
      await dbManager.markDomainRenewed(domainId, newExpiresAt);

      const msg = `域名 [${domainInfo.full_domain}] (账户: ${alias}) 手动续期成功！新有效期至: ${newExpiresAt}`;
      await dbManager.writeLog("success", "api", msg, res);
      // 续期可能影响配额，回源刷新配额缓存，保证后续读操作命中最新数据
      try {
        const { accounts, quotas } = await fetchAllQuotas(dbManager);
        if (accounts.length > 0) {
          await dbManager.setCache(QUOTA_CACHE_KEY, JSON.stringify(quotas));
        }
      } catch (e) {
        console.error("续期后刷新配额缓存失败:", e);
      }
      
      return c.json(successRes({ message: "续期成功", new_expires_at: newExpiresAt }));
    } else {
      throw new Error(res.message || "续期请求失败");
    }
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "未知错误";
    return c.json(errorRes(message), 400);
  }
});

/**
 * 3.5 删除子域名 (代理接口)
 *
 * ⚠️ 上游对删除有硬限制，以下情形一律拒绝，且限制不可绕过：
 *   1. 域名存在 DNS 解析记录历史；
 *   2. 域名处于「转赠 / ServerHold / PendingDelete」等特殊状态。
 *
 * 因此这里做两道防线：
 *   - 事前拦截：先查状态与解析记录，命中限制直接返回可读原因，不浪费上游调用；
 *   - 事后兜底：上游仍拒绝时，把它的英文错误翻译成中文原因回传前端。
 *
 * 需前端传入 confirm_domain（完整域名）二次确认，防止误删。
 */

/** 不允许删除的域名状态 → 中文原因 */
const UNDELETABLE_STATUS: Record<string, string> = {
  serverhold: "域名处于 ServerHold（服务器暂停）状态",
  pendingdelete: "域名处于 PendingDelete（等待删除）状态",
  transferring: "域名处于转赠 / 转移中状态",
  transfer: "域名处于转赠 / 转移中状态",
  gifting: "域名处于转赠中状态",
  pendingtransfer: "域名处于等待转赠状态",
};

/** 把上游返回的英文限制原因翻译为中文（未知原因原样透传） */
function translateDeleteError(raw: string): string {
  const s = (raw || "").toLowerCase();
  if (s.includes("dns") && (s.includes("record") || s.includes("history"))) {
    return "该域名存在 DNS 解析记录历史，上游不允许删除";
  }
  if (s.includes("serverhold")) return "域名处于 ServerHold 状态，不支持删除";
  if (s.includes("pendingdelete") || s.includes("pending delete")) {
    return "域名处于 PendingDelete 状态，不支持删除";
  }
  if (s.includes("transfer") || s.includes("gift")) {
    return "域名处于转赠 / 转移状态，不支持删除";
  }
  return raw || "上游拒绝了删除请求";
}

app.post("/api/domains/:id/delete", async (c) => {
  const dbManager = c.get("db");
  const domainId = parseInt(c.req.param("id"), 10);

  if (!Number.isInteger(domainId) || domainId <= 0) {
    return c.json(errorRes("无效的域名 ID", "bad_request"), 400);
  }

  try {
    let confirmDomain = "";
    try {
      const body = await c.req.json();
      confirmDomain = String(body?.confirm_domain || "").trim();
    } catch {
      // 允许空 body，下方统一按"未确认"处理
    }

    const domainInfo = await dbManager.getDomainById(domainId);
    if (!domainInfo) {
      return c.json(errorRes("未在缓存中找到该域名的记录，请先同步数据", "not_found"), 404);
    }

    // 二次确认：必须回填完整域名，避免误删（中文域名两种写法都接受）
    const expected = domainInfo.full_domain.toLowerCase();
    const got = toASCII(confirmDomain).toLowerCase();
    if (!got || (got !== expected && confirmDomain.toLowerCase() !== expected)) {
      return c.json(
        errorRes("删除前必须输入完整域名进行确认", "confirm_required"),
        400
      );
    }

    // ── 防线一：状态检查 ──
    const statusKey = String(domainInfo.status || "").toLowerCase().replace(/[\s_-]/g, "");
    for (const [bad, reason] of Object.entries(UNDELETABLE_STATUS)) {
      if (statusKey.includes(bad)) {
        return c.json(errorRes(`${reason}，不支持删除操作`, "delete_forbidden"), 409);
      }
    }

    const { client, alias } = await dbManager.getClientForAccount(domainInfo.account_id);

    // Cloudflare zone 不在本面板删除（危险操作，请前往 Cloudflare 控制台）
    if (!(client instanceof DNSHEClient)) {
      return c.json(errorRes("Cloudflare 域名不支持在本面板删除，请前往 Cloudflare 控制台操作", "delete_forbidden"), 409);
    }

    // ── 防线二：解析记录历史检查 ──
    // 只要当前仍存在解析记录就直接拦截；"历史"记录无法从 API 读取，
    // 交由上游判定（失败时走 translateDeleteError 翻译）。
    try {
      const dnsRes = await client.listDnsRecords(domainId);
      const records = dnsRes?.records || [];
      if (records.length > 0) {
        return c.json(
          errorRes(
            `该域名存在 ${records.length} 条 DNS 解析记录，存在解析记录历史的域名不支持删除。请先删除全部解析记录后重试（若仍失败则说明上游保留了历史记录，无法删除）`,
            "delete_forbidden"
          ),
          409
        );
      }
    } catch (e) {
      // 解析记录查询失败不阻断，交由上游最终裁决
      console.error("删除前检查 DNS 记录失败，转由上游裁决:", e);
    }

    const res = await client.deleteSubdomain(domainId);
    if (res && res.success) {
      // 上游删除成功：同步清理本地缓存，避免列表残留
      await dbManager.deleteDomainFromCache(domainId);
      await dbManager.deleteCache(`api_cache:dns:${domainId}`);

      const msg = `域名 [${domainInfo.full_domain}] (账户: ${alias}) 已删除`;
      await dbManager.writeLog("warning", "operation", msg, res);

      // 删除会释放配额，回源刷新配额缓存
      try {
        const { accounts, quotas } = await fetchAllQuotas(dbManager);
        if (accounts.length > 0) {
          await dbManager.setCache(QUOTA_CACHE_KEY, JSON.stringify(quotas));
        }
      } catch (e) {
        console.error("删除后刷新配额缓存失败:", e);
      }

      return c.json(successRes({ message: "域名删除成功", full_domain: domainInfo.full_domain }));
    }

    const reason = translateDeleteError(res?.message || "");
    await dbManager.writeLog(
      "error",
      "operation",
      `域名 [${domainInfo.full_domain}] 删除失败：${reason}`,
      res
    );
    return c.json(errorRes(reason, "delete_forbidden"), 409);
  } catch (e: unknown) {
    const raw = e instanceof Error ? e.message : "未知错误";
    return c.json(errorRes(translateDeleteError(raw)), 400);
  }
});

// ────────────────────────── 3.9 一键委派到 Cloudflare ──────────────────────────

/**
 * 可一键委派到 Cloudflare 的根域名白名单
 *
 * 🔴 准入判据是 **Public Suffix List**，不是「域名有几个点」。Cloudflare 用 PSL
 *    区分「可注册根域」与「子域」：`x.<root>` 只有 `<root>` 本身是 public suffix
 *    时才被 CF 当成根域，免费版才能建 full setup zone 并把 NS 委派过去；否则 CF
 *    视为子域，Free/Pro 直接拒绝（真委派要 Enterprise）。
 *
 * 实测以下 7 个根已由 DNSHE 提交进 PSL 的 PRIVATE 段（标注 `DNSHE : https://www.dnshe.com`）：
 *    us.ci / cc.cd / de5.net / ccwu.cc / l.cd / bot.cd / bbroot.com
 * 未在 DNSHE PSL 提交的根（如 cn.mt / ddns.ge）不在白名单内 ⇒ 不可委派。
 * 复核脚本：`dnshe-deploy/.apitmp/psl-check.py`（每次重拉 PSL，不信任本地副本）。
 *
 * ⚠️ 前端 `frontend/src/App.tsx` 的 `CF_DELEGATABLE_ROOTS` 是本表的镜像，只用于
 *    「菜单项禁用 + 给出原因」的渲染；**准入判定以后端为准**（前端被绕过也进不来）。
 *    两处必须同步，回归测试会直接比对两个源文件中的列表。
 */
const CF_DELEGATABLE_ROOTS = ["us.ci", "cc.cd", "de5.net", "ccwu.cc", "l.cd", "bot.cd", "bbroot.com"];

/** 判断一个 DNSHE 域名的根是否在白名单内（命中则返回命中的那个根） */
function findDelegatableRoot(fullDomain: string, rootdomain: string): string | null {
  const root = String(rootdomain || "").trim().toLowerCase();
  const full = String(fullDomain || "").trim().toLowerCase();
  // 用「等值 or 后缀」两条路判断：上游 rootdomain 实测是单级，但白名单以后可能
  // 出现多级根（如 a.b.ci），后缀匹配对两种情况都成立。
  return CF_DELEGATABLE_ROOTS.find((r) => root === r || full === r || full.endsWith(`.${r}`)) || null;
}

/**
 * 一键把 DNSHE 域名委派到 Cloudflare
 *
 * 顺序是**刻意**的（用户 2026-10-02 定稿「先委派、把记录列出来让人确认」）：
 *   ① 根域准入（PSL 白名单）→ ② 选 CF 账号 → ③ **只读**快照现有解析记录
 *   → ④ 建 zone（幂等）→ ⑤ 清 apex 上的非 NS 冲突记录 → ⑥ 串行写 CF 的两台 NS
 *   → ⑦ 把新 zone 登记进本地库 → ⑧ 返回「待迁移记录清单」让人确认
 *
 * 🔴 **本路由不会把任何一条解析记录写进 Cloudflare**。记录迁移由用户在弹窗里
 *    勾选确认后，走现成的 `POST /api/domains/:zoneNumericId/dns/batch` 完成。
 *    理由：CF 新建 zone 时若 `jump_start` 自动扫解析，结果不可预期；委派后原解析
 *    会立即失效，**必须让用户看清「哪些记录即将被重建」再落笔**。
 */
app.post("/api/domains/:id/delegate-cloudflare", async (c) => {
  const dbManager = c.get("db");
  const domainId = parseInt(c.req.param("id"), 10);
  let body: Record<string, unknown> = {};
  try {
    body = await c.req.json();
  } catch {
    body = {};
  }

  if (!Number.isInteger(domainId) || domainId <= 0) {
    return c.json(errorRes("无效的域名 ID", "bad_request"), 400);
  }

  const domainInfo = await dbManager.getDomainById(domainId);
  if (!domainInfo) {
    return c.json(errorRes("未找到域名记录", "not_found"), 404);
  }

  // ① 根域准入：未列入 PSL 白名单的根 CF 建不了 zone。挡在这里而不是"发出去再看 403" ——
  //    省一次必然失败的上游往返，也给前端一个能直接展示的原因。
  const matchedRoot = findDelegatableRoot(domainInfo.full_domain, domainInfo.rootdomain);
  if (!matchedRoot) {
    return c.json(
      errorRes(
        `根域名 ${domainInfo.rootdomain} 不支持委派到 Cloudflare：它不在 Public Suffix List 里，` +
          `Cloudflare 会把 ${domainInfo.full_domain} 判为子域名，免费/Pro 版不允许为其创建 zone（需 Enterprise）。`,
        "root_not_delegatable"
      ),
      400
    );
  }

  // 目标是 DNSHE 域名才谈得上「委派出去」；CF zone 行本身已经在 Cloudflare 上了
  const { client: dnsheClient } = await dbManager.getClientForAccount(domainInfo.account_id);
  if (!(dnsheClient instanceof DNSHEClient)) {
    return c.json(errorRes("该域名已经是 Cloudflare 上的 zone，无需再次委派", "already_on_cloudflare"), 400);
  }

  // ② 选目标 CF 账号：显式指定 > 只有唯一一个 > 让前端选
  const cfAccounts = (await dbManager.getAccounts()).filter((a) => a.provider === "cloudflare");
  const rawCfId = body.cf_account_id;
  const requestedCfId =
    rawCfId === undefined || rawCfId === null || rawCfId === "" ? null : parseInt(String(rawCfId), 10);
  let cfAccount = requestedCfId ? cfAccounts.find((a) => a.id === requestedCfId) : undefined;
  if (!cfAccount && requestedCfId === null && cfAccounts.length === 1) {
    cfAccount = cfAccounts[0];
  }
  if (!cfAccount) {
    return c.json(
      errorRes(
        cfAccounts.length === 0
          ? "还没有绑定任何 Cloudflare 账号。请先到「账号管理」绑定一个 API Token（需 Zone:Read + Zone DNS:Edit 权限）。"
          : "请选择要把该域名委派到哪个 Cloudflare 账号。",
        cfAccounts.length === 0 ? "cf_account_missing" : "cf_account_required"
      ),
      400
    );
  }
  // 本地主键仅用于查找绑定；上游建 zone 必须使用绑定保存的真实 Cloudflare account tag。
  const cloudflareAccountId = /^cf:([a-f\d]{32})$/i.exec(String(cfAccount.api_key || "").trim())?.[1].toLowerCase();
  if (!cloudflareAccountId) {
    return c.json(
      errorRes("未能确认所选 Cloudflare 账号的 Account ID，请重新绑定该账号后重试（DNSHE 侧记录未改动）", "cf_account_identifier_missing"),
      400
    );
  }
  const { client: cfClient } = await dbManager.getClientForAccount(cfAccount.id);
  if (!(cfClient instanceof CloudflareClient)) {
    return c.json(errorRes("选中的账号不是 Cloudflare 账号", "cf_account_required"), 400);
  }

  // ③ 只读快照。放在任何写操作之前：一旦后面失败，用户手里还有完整的记录底稿。
  //    读失败直接中止（改动量为 0），不要在"不知道自己有什么"的状态下动 DNS。
  let snapshot: DnsRecordInfo[] = [];
  try {
    const dnsRes = await dnsheClient.listDnsRecords(domainId);
    if (!dnsRes?.success || !Array.isArray(dnsRes.records)) {
      throw new Error("解析记录响应不完整，无法确认现有记录");
    }
    snapshot = dnsRes.records;
  } catch (e) {
    const msg = e instanceof Error ? e.message : "未知错误";
    return c.json(
      errorRes(`读取 ${domainInfo.full_domain} 的现有解析记录失败，为避免误删，本次未做任何改动：${msg}`, "snapshot_failed"),
      400
    );
  }

  // ④ 建 zone。放在删记录**之前** —— 建失败时 DNSHE 侧一个字节都没动。
  //    同名 zone 已存在（CF code 1061）不算失败：直接找回来复用，
  //    否则用户只要在 CF 侧手动建过一次，就永远走不通这个流程。
  let zone: { id: string; name: string; status: string; name_servers: string[] };
  let zoneReused = false;
  try {
    zone = await cfClient.createZone(domainInfo.full_domain, cloudflareAccountId);
  } catch (e) {
    const msg = e instanceof Error ? e.message : "创建 zone 失败";
    let existing: CfZoneInfo | undefined;
    if (/already exists|1061/i.test(msg)) {
      try {
        const matches = (await cfClient.listZones(cloudflareAccountId)).filter((z) =>
          String(z.name || "").toLowerCase() === domainInfo.full_domain.toLowerCase() &&
          String(z.account?.id || "").trim().toLowerCase() === cloudflareAccountId
        );
        if (matches.length === 1) existing = matches[0];
      } catch {
        // 无法读取或确认唯一归属时不复用，保持 DNSHE 零修改并返回受控失败。
      }
    }
    if (!existing) {
      return c.json(
        errorRes(`在 Cloudflare 创建 zone 失败（DNSHE 侧记录未改动）：${msg}`, "zone_create_failed"),
        400
      );
    }
    zone = {
      id: existing.id,
      name: existing.name,
      status: existing.status || "pending",
      name_servers: (existing.name_servers || []).map((h) => String(h)),
    };
    zoneReused = true;
  }

  // 拿不到 NS 就别往下走（此时仍未删任何记录）
  const nsHosts = zone.name_servers.slice(0, 2);
  if (nsHosts.length === 0) {
    return c.json(
      errorRes("Cloudflare 未返回该 zone 的名称服务器，无法完成委派。请稍后重试。", "no_name_servers"),
      400
    );
  }

  // ⑤ 清掉 apex 上的非 NS 记录：NS 落在 `@` 上，与同名的 A/CNAME/TXT 冲突，
  //    上游会直接拒绝写入。**只动 apex** —— 非 apex 记录原样留在 DNSHE，
  //    它们从委派生效起不再被解析，但作为"万一要退回"的底稿比删掉安全得多。
  const apexConflicts = snapshot.filter((r) => {
    const type = String(r.type || "").toUpperCase();
    if (type === "NS") return false;
    const name = String(r.name || "").trim().toLowerCase().replace(/\.$/, "");
    return name === "" || name === "@" || name === domainInfo.full_domain.toLowerCase();
  });
  const removed: string[] = [];
  const removeFailed: string[] = [];
  for (const rec of apexConflicts) {
      const label = `${rec.type} ${rec.name}：${rec.content}`;
    try {
      const res = await dnsheClient.deleteDnsRecord(domainId, rec.id ?? rec.record_id ?? "");
      if (res && res.success) removed.push(label);
      else removeFailed.push(label);
    } catch {
      removeFailed.push(label);
    }
  }
  if (removeFailed.length > 0) {
    // 删不掉就停手：带着冲突记录写 NS 必然失败，继续做只会顺手把记录删一半。
    return c.json(
      errorRes(
        `apex 上有 ${removeFailed.length} 条记录删除失败，已停止委派（避免只删一半）：${removeFailed.join("；")}`,
        "conflict_remove_failed"
      ),
      400
    );
  }

  // ⑥ 串行写 NS。上游一次只收一条且有限频，逐条提交、单条失败不中断，
  //    最后统一汇报 —— 避免"写了一条却什么都没说"。
  const nsWritten: string[] = [];
  const nsFailed: Array<{ ns: string; msg: string }> = [];
  let nsDisabled = false;
  for (const ns of nsHosts) {
    try {
      const res = await dnsheClient.createDnsRecord({
        subdomain_id: domainId,
        type: "NS",
        name: "@",
        content: ns,
        ttl: 86400,
      });
      if (res && res.success) nsWritten.push(ns);
      else nsFailed.push({ ns, msg: res?.message || "写入失败" });
    } catch (e) {
      const raw = e instanceof Error ? e.message : "请求异常";
      const { message, errorCode } = translateDnsWriteError(raw, "NS", e instanceof Error ? (e as { code?: string }).code : undefined);
      if (errorCode === "ns_management_disabled") nsDisabled = true;
      nsFailed.push({ ns, msg: message });
    }
    await sleep(DNS_BATCH_INTERVAL);
  }

  // ⑦ 把新 zone 登记进 domains_cache，让「记录迁移」那一步能复用现成的
  //    POST /api/domains/:id/dns/batch（它按账号 provider 自动分发到 CF 客户端）。
  //    ⚠️ 必须走 syncCloudflareZones（整账号列表）而非只 upsert 这一条：
  //    syncAccountDomains 会删除「本次列表里没有」的缓存行，只喂一条会把该账号
  //    其它 zone 全部抹掉。
  if (nsWritten.length > 0) {
    try {
      await syncCloudflareZones(dbManager, cfAccount.id, cfClient);
    } catch (e) {
      console.error("委派后登记 CF zone 失败:", e);
    }
  }

  // ⑧ 待迁移清单：跳过 NS / SOA —— CF 新 zone 自带这两类，重复写必然冲突
  const migratable = snapshot.filter((r) => !["NS", "SOA"].includes(String(r.type || "").toUpperCase()));

  await dbManager.writeLog(
    nsFailed.length === 0 ? "success" : "warning",
    "operation",
    `域名 [${domainInfo.full_domain}] 委派到 Cloudflare（账号 ${cfAccount.alias}）` +
      `${zoneReused ? "复用已有 zone" : "新建 zone"} ${zone.id}：写入 NS ${nsWritten.length}/${nsHosts.length} 条，` +
      `清理 apex 冲突 ${removed.length} 条，待迁移记录 ${migratable.length} 条`,
    { removed, nsWritten, nsFailed }
  );

  return c.json(
    successRes({
      zone_id: zone.id,
      zone_numeric_id: zoneIdToNumericId(zone.id),
      zone_status: zone.status,
      zone_reused: zoneReused,
      name_servers: nsHosts,
      ns_written: nsWritten,
      ns_failed: nsFailed,
      ns_management_disabled: nsDisabled,
      removed_records: removed,
      records: migratable,
      cf_account_id: cfAccount.id,
      cf_account_alias: cfAccount.alias,
    })
  );
});

/**
 * 取消 Cloudflare 委派：恢复 DNSHE 默认 NS，并删除已确认归属的 Cloudflare zone。
 *
 * 顺序刻意是「先恢复权威 NS，再删 zone」：Cloudflare 删除失败时，域名仍能继续由
 * DNSHE 解析；反过来先删 zone 会留下指向不存在权威服务器的 DNS 空窗。
 * DNSHE 的默认 NS 是注册商侧状态，不需要再写两条 `ns1/ns2.dnshe.com` 记录；删除
 * 外部 NS 记录后由上游恢复默认状态，响应中明确返回默认 NS 供前端展示。
 */
app.post("/api/domains/:id/undelegate-cloudflare", async (c) => {
  const dbManager = c.get("db");
  const domainId = parseInt(c.req.param("id"), 10);
  let body: Record<string, unknown> = {};
  try { body = await c.req.json(); } catch { body = {}; }
  if (!Number.isInteger(domainId) || domainId <= 0) {
    return c.json(errorRes("无效的域名 ID", "bad_request"), 400);
  }

  const domainInfo = await dbManager.getDomainById(domainId);
  if (!domainInfo) return c.json(errorRes("未找到域名记录", "not_found"), 404);
  const { client: dnsheClient, alias: dnsheAlias } = await dbManager.getClientForAccount(domainInfo.account_id);
  if (!(dnsheClient instanceof DNSHEClient)) {
    return c.json(errorRes("该域名不是 DNSHE 账号下的域名，不能从此处取消 Cloudflare 委派", "not_dnshe_domain"), 400);
  }

  const cfAccounts = await dbManager.getAccounts("cloudflare");
  const requestedCfId = body.cf_account_id === undefined || body.cf_account_id === null || body.cf_account_id === ""
    ? null : parseInt(String(body.cf_account_id), 10);
  const cfAccount = requestedCfId
    ? cfAccounts.find((account) => account.id === requestedCfId)
    : cfAccounts.length === 1 ? cfAccounts[0] : undefined;
  if (!cfAccount) {
    return c.json(errorRes(
      cfAccounts.length === 0 ? "还没有绑定 Cloudflare 账号，无法确认要删除的 zone" : "请选择当前域名所属的 Cloudflare 账号后再取消委派",
      cfAccounts.length === 0 ? "cf_account_missing" : "cf_account_required"
    ), 400);
  }
  const cloudflareAccountId = readCloudflareAccountId(cfAccount.api_key);
  if (!cloudflareAccountId) {
    return c.json(errorRes("所选 Cloudflare 账号缺少真实 Account ID，未执行任何删除", "cf_account_identifier_missing"), 400);
  }
  const { client: cfClient } = await dbManager.getClientForAccount(cfAccount.id);
  if (!(cfClient instanceof CloudflareClient)) {
    return c.json(errorRes("所选账号不是 Cloudflare 账号", "cf_account_required"), 400);
  }

  let sourceRecords: DnsRecordInfo[];
  try {
    const result = await dnsheClient.listDnsRecords(domainId);
    if (!result?.success || !Array.isArray(result.records)) throw new Error("解析记录响应不完整");
    sourceRecords = result.records;
  } catch (e) {
    return c.json(errorRes(`读取 ${domainInfo.full_domain} 的当前 NS 失败，未执行取消委派：${e instanceof Error ? e.message : "请求异常"}`, "snapshot_failed"), 400);
  }
  const nsRecords = sourceRecords.filter((record) => String(record.type || "").toUpperCase() === "NS");
  const cfNsRecords = nsRecords.filter((record) => /(^|\.)ns\.cloudflare\.com\.?$/i.test(String(record.content || "").trim()));
  if (cfNsRecords.length === 0) {
    return c.json(errorRes(
      nsRecords.length === 0 ? `域名 [${domainInfo.full_domain}] 当前没有外部 NS，已处于 DNSHE 默认状态` : `域名 [${domainInfo.full_domain}] 的 NS 并非 Cloudflare，未执行删除`,
      nsRecords.length === 0 ? "already_default" : "not_cloudflare_delegated"
    ), nsRecords.length === 0 ? 200 : 409);
  }

  // 先按真实账号拉取并精确匹配 zone；不能按域名模糊删，也不能复用其它账号同名 zone。
  let matchingZones: CfZoneInfo[];
  try {
    const requestedZoneId = String(body.zone_id || "").trim();
    matchingZones = (await cfClient.listZones(cloudflareAccountId)).filter((zone) =>
      String(zone.name || "").trim().toLowerCase() === String(domainInfo.full_domain || "").trim().toLowerCase() &&
      (!requestedZoneId || String(zone.id) === requestedZoneId) &&
      (!zone.account?.id || String(zone.account.id).trim().toLowerCase() === cloudflareAccountId)
    );
  } catch (e) {
    return c.json(errorRes(`读取 Cloudflare zone 失败，未删除 DNSHE NS：${e instanceof Error ? e.message : "请求异常"}`, "zone_lookup_failed"), 502);
  }
  if (matchingZones.length > 1) {
    return c.json(errorRes(`Cloudflare 账号 ${cfAccount.alias} 下存在多个同名 zone，已停止以避免误删`, "zone_not_unique"), 409);
  }
  const zone = matchingZones[0];

  const failedNs: Array<{ record: string; message: string }> = [];
  for (const record of cfNsRecords) {
    try {
      const result = await dnsheClient.deleteDnsRecord(domainId, record.id ?? record.record_id ?? "");
      if (!result?.success) failedNs.push({ record: String(record.content || record.id), message: result?.message || "删除失败" });
    } catch (e) {
      failedNs.push({ record: String(record.content || record.id), message: e instanceof Error ? e.message : "请求异常" });
    }
    await sleep(DNS_BATCH_INTERVAL);
  }
  if (failedNs.length > 0) {
    return c.json(errorRes(`恢复 DNSHE 默认 NS 失败，Cloudflare zone 保留未删除：${failedNs.map((item) => `${item.record}（${item.message}）`).join("；")}`, "ns_restore_failed"), 400);
  }

  let zoneDeleted = false;
  if (zone) {
    try {
      await cfClient.deleteZone(zone.id);
      zoneDeleted = true;
    } catch (e) {
      await dbManager.writeLog("warning", "operation", `域名 [${domainInfo.full_domain}] 已恢复 DNSHE 默认 NS，但删除 Cloudflare zone 失败：${e instanceof Error ? e.message : "请求异常"}`);
      return c.json(errorRes(`DNSHE 默认 NS 已恢复，但 Cloudflare zone 删除失败，请在账号 ${cfAccount.alias} 中手动确认并删除该 zone：${e instanceof Error ? e.message : "请求异常"}`, "zone_delete_failed"), 502);
    }
  }

  // 回读真实 DNSHE 状态并更新缓存，不用本地猜测三态。
  try {
    const refreshed = await dnsheClient.listDnsRecords(domainId);
    const records = refreshed.records || [];
    await dbManager.setCache(`api_cache:dns:${domainId}`, JSON.stringify(records));
    const dnsState = computeDnsState(records);
    await dbManager.updateDomainStatusAndDns(domainId, dnsState.status, Number(dnsState.has_dns), dnsState.dns_provider);
  } catch (e) {
    console.error(`取消委派后刷新域名状态失败 [${domainId}]:`, e);
  }

  const message = zone
    ? `域名 [${domainInfo.full_domain}] 已恢复 DNSHE 默认 NS，并删除 Cloudflare zone`
    : `域名 [${domainInfo.full_domain}] 已恢复 DNSHE 默认 NS（未找到可确认归属的 Cloudflare zone）`;
  await dbManager.writeLog("warning", "operation", `${message}（DNSHE 账号 ${dnsheAlias}，Cloudflare 账号 ${cfAccount.alias}）`);
  return c.json(successRes({
    message,
    full_domain: domainInfo.full_domain,
    default_nameservers: ["ns1.dnshe.com", "ns2.dnshe.com"],
    zone_id: zone?.id || null,
    zone_deleted: zoneDeleted,
    ns_restored: true,
  }));
});

// 4. 获取子域名下所有的 DNS 解析记录 (代理接口)
app.get("/api/domains/:id/dns", async (c) => {
  const dbManager = c.get("db");
  const domainId = parseInt(c.req.param("id"), 10);
  const cacheKey = `api_cache:dns:${domainId}`;
  const forceRefresh = c.req.query("refresh") === "1";

  try {
    // NOTE: 使用主键查询替代全表扫描
    const domainInfo = await dbManager.getDomainById(domainId);
    if (!domainInfo) {
      return c.json(errorRes("未找到域名记录", "not_found"), 404);
    }

    // 读操作默认只命中缓存，不调用上游 API（除非显式强制刷新）
    if (!forceRefresh) {
      const cached = await dbManager.getCache(cacheKey);
      if (cached) {
        return c.json(successRes({ records: JSON.parse(cached) }));
      }
    }

    const { client } = await dbManager.getClientForAccount(domainInfo.account_id);
    // DNSHE 行的 remote_id 为空，直接用主键 subdomain_id；Cloudflare 行用 zone id
    const remoteId = client instanceof CloudflareClient ? String(domainInfo.remote_id || "") : domainId;
    const res = await client.listDnsRecords(remoteId);

    if (res && res.success) {
      const records = res.records || [];
      await dbManager.setCache(cacheKey, JSON.stringify(records));
      await dbManager.writeLog("success", "api", `查看了域名 [${domainInfo.full_domain}] 的 DNS 解析记录 (${records.length} 条)`);
      return c.json(successRes({ records }));
    } else {
      throw new Error(res.message || "获取DNS记录失败");
    }
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "未知错误";
    return c.json(errorRes(message), 400);
  }
});

/**
 * 把主机记录规范化为上游要求的相对名
 *
 * NOTE: dns_records/list 读出来的 name 是**完整域名**（`ipv6.1.cd`），而写接口只接受
 * `@` 或相对名，原样回填提交会被上游拒绝：
 *   "record name must be @ or a relative record name; full domain names are not accepted"
 * 所有写路径（创建 / 修改 / 批量创建）都过这里，前端传完整域名、带尾点、中文都能接住。
 * 统一转成 ASCII 小写，与「中文域名统一转 xn-- 后送往上游」的既有约定一致。
 */
function normalizeDnsRecordName(rawName: string, fullDomain: string): string {
  const trimmed = String(rawName || "").trim().replace(/\.+$/, "");
  if (!trimmed || trimmed === "@") {
    return "@";
  }

  const name = toASCII(trimmed).toLowerCase();
  const base = toASCII(String(fullDomain || "").trim()).toLowerCase().replace(/\.+$/, "");
  if (!base) {
    return name;
  }
  if (name === base) {
    return "@";
  }
  if (name.endsWith(`.${base}`)) {
    return name.slice(0, -(base.length + 1)) || "@";
  }
  return name;
}

/**
 * DNS 写操作错误翻译
 *
 * NOTE: DNSHE 上游 API 在 disable_ns_management 开关禁用时，会直接拒绝 NS 类型
 * 记录的写入并返回 403，此处翻译为更友好的中文提示。创建 / 修改 / 批量创建共用。
 */
function translateDnsWriteError(raw: string, type?: unknown, code?: string): { message: string; errorCode: string } {
  const isNsType = String(type || "").toUpperCase() === "NS";
  const is403 = raw.includes("403") || raw.includes("Forbidden");
  if (isNsType && is403) {
    return {
      message: "DNSHE 上游平台已禁用 NS 管理功能 (disable_ns_management)，无法通过 API 修改 NS 记录。请前往 DNSHE 官网后台手动设置。",
      errorCode: "ns_management_disabled",
    };
  }
  return { ...translateUpstreamError(raw, code) };
}

/**
 * 官方错误码 → 人话（第24轮E）
 *
 * 依据官方 `docs/api-reference.json` 的 errors 段。此前只有 quota_exceeded 被前端零星
 * 处理，其余 4 个码原样透传英文，用户看到 "Invalid API key" / "rate limit" 这类句子，
 * 根本不知道该改什么。
 *
 * 🔴 匹配顺序：**先按 error_code 精确匹配，再退回 message 模糊匹配**。
 *    官方错误的真实形态是 `{"message":"IP not allowed","error_code":"auth_ip_not_allowed"}`
 *    —— message 里并不含错误码，只匹配 message 的话整张表都是死代码（第24轮E 实测踩到）。
 * 🔴 只翻译，不吞原始信息：message 里保留上游原文，方便贴出来排查。
 */
function translateUpstreamError(raw: string, code?: string): { message: string; errorCode: string } {
  const c = String(code || "");
  const hit = (k: string) => c === k || raw.includes(k);
  if (hit("auth_ip_not_allowed")) {
    return {
      message: "API 密钥的 IP 白名单挡住了本次请求（" + raw + "）。请确认面板出口 IP 已加入该密钥白名单，或先去掉白名单再试。",
      errorCode: "auth_ip_not_allowed",
    };
  }
  if (hit("api_access_disabled")) {
    return {
      message: "该 API 密钥的访问权限已被停用（" + raw + "）。请到 DNSHE 控制台重新启用。",
      errorCode: "api_access_disabled",
    };
  }
  if (hit("rate_limit_exceeded")) {
    return {
      message: "触发上游限流（" + raw + "）。请稍后重试，避免连续快速操作。",
      errorCode: "rate_limit_exceeded",
    };
  }
  if (hit("quota_exceeded")) {
    return {
      message: "额度不足（" + raw + "）。注册新域名与助力都消耗额度，请到账户配额页查看剩余。",
      errorCode: "quota_exceeded",
    };
  }
  if (hit("renewal_not_yet_available")) {
    return {
      message: "还没到可续期的时间（" + raw + "）。DNSHE 免费域名需在到期前特定窗口内续期，过早会返回这个码。",
      errorCode: "renewal_not_yet_available",
    };
  }
  if (hit("provider_operation_failed")) {
    return {
      message: "上游 DNS 提供商处理失败（" + raw + "）。多为记录值格式不被接受，请逐字核对。",
      errorCode: "provider_operation_failed",
    };
  }
  /*
   * 以下是 2026-10-16 实测出来的高频失败（无 error_code，只能按 message 匹配）：
   *   · `invalid type` —— 记录类型不在 DNSHE 支持的 8 种里
   *   · `Domain is delegated to external nameservers...` —— 域名已委派到外部 DNS，
   *     却仍在 DNSHE 侧改解析。这是最容易被用户忽略的一条，原文是长英文。
   */
  if (/invalid type|unsupported type/i.test(raw)) {
    return {
      message: "记录类型不被支持（" + raw + "）。DNSHE 仅支持 A / AAAA / CNAME / TXT / MX / NS / CAA / SRV。",
      errorCode: "invalid_type",
    };
  }
  if (/delegated to external nameservers/i.test(raw)) {
    return {
      message: "该域名已委派到外部 DNS（" + raw + "），不能通过 DNSHE 改解析。请先切回平台 NS，或前往 Cloudflare 管理。",
      errorCode: "external_ns",
    };
  }
  return { message: raw, errorCode: "internal_error" };
}

// 辅助函数：DNS 记录变更后，自动重新计算并同步更新域名的三态 (已委派 / 已解析 / 未解析)
async function syncDomainStatusAfterDnsChange(dbManager: DatabaseManager, client: DNSHEClient | CloudflareClient, domainInfo: DBDomain) {
  try {
    const remoteId = client instanceof CloudflareClient ? String(domainInfo.remote_id || "") : domainInfo.id;
    const dnsRes = await client.listDnsRecords(remoteId);
    const records = (dnsRes && dnsRes.success && Array.isArray(dnsRes.records)) ? dnsRes.records : [];

    // 写操作回源后，将最新记录回填到缓存，后续读操作直接命中
    await dbManager.setCache(`api_cache:dns:${domainInfo.id}`, JSON.stringify(records));

    if (client instanceof CloudflareClient) {
      // Cloudflare 托管的 zone：apex NS 记录必然指向 *.ns.cloudflare.com，computeDnsState
      // 会把它误判成「已委派」。这些行由绑定的 CF 账号直接管理，固定写「已解析」。
      await dbManager.updateDomainStatusAndDns(domainInfo.id, "已解析", 1, "Cloudflare");
    } else {
      const { status, has_dns, dns_provider } = computeDnsState(records);
      await dbManager.updateDomainStatusAndDns(domainInfo.id, status, has_dns, dns_provider);
    }
  } catch (e) {
    console.error(`域名状态实时更新异常 [domain_id: ${domainInfo.id}]:`, e);
  }
}

// 5. 新建 DNS 解析记录 (代理接口)
app.post("/api/domains/:id/dns", async (c) => {
  const dbManager = c.get("db");
  const domainId = parseInt(c.req.param("id"), 10);
  // NOTE: body 声明在 try 外层，以便 catch 块能访问已解析的请求体
  let body: Record<string, unknown> = {};

  try {
    body = await c.req.json();
    // NOTE: 使用主键查询替代全表扫描
    const domainInfo = await dbManager.getDomainById(domainId);
    if (!domainInfo) {
      return c.json(errorRes("未找到域名记录", "not_found"), 404);
    }

    const { client } = await dbManager.getClientForAccount(domainInfo.account_id);
    // NOTE: 保留 ...body 透传（weight / port / target 等上游可选字段），只覆盖需要
    // 规范化的主机记录；前端把列表里读到的完整域名填回来时也不会被上游拒绝。
    const recordName = normalizeDnsRecordName(String(body.name ?? ""), domainInfo.full_domain);
    let res;
    if (client instanceof CloudflareClient) {
      res = await client.createDnsRecord({
        zone_id: String(domainInfo.remote_id || ""),
        zone_name: domainInfo.full_domain,
        type: String(body.type || ""),
        name: recordName,
        content: String(body.content ?? ""),
        ttl: Number(body.ttl) > 0 ? Number(body.ttl) : undefined,
        priority: Number.isFinite(Number(body.priority)) ? Number(body.priority) : undefined,
        proxied: body.proxied === true || body.proxied === "true",
      });
    } else {
      res = await client.createDnsRecord({
        subdomain_id: domainId,
        ...body,
        name: recordName
      } as CreateDnsRecordParams);
    }

    if (res && res.success) {
      await dbManager.writeLog("success", "api", `在域名 [${domainInfo.full_domain}] 下创建了 [${body.type}] 记录: ${recordName} -> ${body.content}`);
      await syncDomainStatusAfterDnsChange(dbManager, client, domainInfo);
      return c.json(successRes({ message: "创建DNS记录成功", record: res.record }));
    } else {
      throw new Error(res.message || "创建DNS记录失败");
    }
  } catch (e: unknown) {
    const rawMsg = e instanceof Error ? e.message : "未知错误";
    const { message, errorCode } = translateDnsWriteError(rawMsg, body.type, e instanceof Error ? (e as { code?: string }).code : undefined);
    return c.json(errorRes(message, errorCode), 400);
  }
});

/** 批量写入 DNS 记录的单次上限（与上游 30-60 请求/分钟的限频折中） */
const DNS_BATCH_LIMIT = 50;

/** 批量写操作之间的间隔（毫秒），规避 DNSHE 上游限频 */
const DNS_BATCH_INTERVAL = 300;

/** 批量操作的单条结果 */
interface DnsBatchItemResult {
  label: string;
  success: boolean;
  message: string;
}

/**
 * 把批量请求里的单条 item 规范化为提供商中立的上游写参数
 *
 * 类型统一大写、主机记录转相对名、优先级只对 MX / SRV 下发、线路留空则不带上。
 * NOTE: 不再携带 subdomain_id / zone_id —— 调用方按账号提供商补齐各自的路由字段
 * （DNSHE 加 subdomain_id，Cloudflare 加 zone_id + zone_name）。type / content 为空时
 * 由调用方拒绝该条。
 */
function buildBatchDnsParams(
  item: Record<string, unknown> | null | undefined,
  fullDomain: string
): { type: string; name: string; content: string; ttl: number; priority?: number; proxied?: boolean; params: Record<string, unknown> } {
  const type = String(item?.type || "").trim().toUpperCase();
  const name = normalizeDnsRecordName(String(item?.name ?? ""), fullDomain);
  const content = String(item?.content || "").trim();

  const ttl = Number(item?.ttl) > 0 ? Number(item?.ttl) : 600;
  const params: Record<string, unknown> = {
    type,
    name,
    content,
    ttl,
  };
  let priority: number | undefined;
  if ((type === "MX" || type === "SRV") && Number.isFinite(Number(item?.priority))) {
    priority = Number(item?.priority);
    params.priority = priority;
  }
  const line = String(item?.line || "").trim();
  if (line) {
    params.line = line;
  }
  // 橙色云代理开关（仅 Cloudflare 生效；DNSHE 上游会忽略未知字段）
  const proxied = item?.proxied === true || item?.proxied === "true" ? true : undefined;
  if (proxied) {
    params.proxied = proxied;
  }

  return { type, name, content, ttl, priority, proxied, params };
}

// 5.1 批量新建 DNS 解析记录（串行提交，逐条返回结果，最后统一回源同步一次三态）
app.post("/api/domains/:id/dns/batch", async (c) => {
  const dbManager = c.get("db");
  const domainId = parseInt(c.req.param("id"), 10);

  if (!Number.isInteger(domainId) || domainId <= 0) {
    return c.json(errorRes("无效的域名 ID", "bad_request"), 400);
  }

  try {
    const body = await c.req.json().catch(() => ({}));
    const items = Array.isArray(body.records) ? body.records : [];
    if (items.length === 0) {
      return c.json(errorRes("请至少提供一条解析记录", "bad_request"), 400);
    }
    if (items.length > DNS_BATCH_LIMIT) {
      return c.json(errorRes(`单次最多批量添加 ${DNS_BATCH_LIMIT} 条解析记录`, "bad_request"), 400);
    }

    const domainInfo = await dbManager.getDomainById(domainId);
    if (!domainInfo) {
      return c.json(errorRes("未找到域名记录", "not_found"), 404);
    }

    const { client } = await dbManager.getClientForAccount(domainInfo.account_id);
    const cfZoneId = String(domainInfo.remote_id || "");

    const results: DnsBatchItemResult[] = [];
    let successCount = 0;
    let failCount = 0;
    let nsDisabled = false;
    let changed = false;

    for (const item of items) {
      const { type, name, content, ttl, priority, proxied, params } = buildBatchDnsParams(item, domainInfo.full_domain);
      const label = `${type || "?"} ${name}：${content || "(空)"}`;

      if (!type || !content) {
        failCount++;
        results.push({ label, success: false, message: "记录类型与记录值均不能为空" });
        continue;
      }

      try {
        let res;
        if (client instanceof CloudflareClient) {
          res = await client.createDnsRecord({ zone_id: cfZoneId, zone_name: domainInfo.full_domain, type, name, content, ttl, priority, proxied });
        } else {
          res = await client.createDnsRecord({ ...params, subdomain_id: domainId } as unknown as CreateDnsRecordParams);
        }
        if (res && res.success) {
          successCount++;
          changed = true;
          results.push({ label, success: true, message: "创建成功" });
        } else {
          throw new Error(res?.message || "创建DNS记录失败");
        }
      } catch (e: unknown) {
        failCount++;
        const rawMsg = e instanceof Error ? e.message : "未知错误";
        const { message, errorCode } = translateDnsWriteError(rawMsg, type, e instanceof Error ? (e as { code?: string }).code : undefined);
        if (errorCode === "ns_management_disabled") {
          nsDisabled = true;
        }
        results.push({ label, success: false, message });
      }

      await sleep(DNS_BATCH_INTERVAL);
    }

    // 只要有记录真的写进去了，就回源刷新缓存与三态（整批失败时不必多跑一次上游）
    if (changed) {
      await syncDomainStatusAfterDnsChange(dbManager, client, domainInfo);
    }

    await dbManager.writeLog(
      failCount === 0 ? "success" : "warning",
      "api",
      `批量添加域名 [${domainInfo.full_domain}] 的解析记录完成：成功 ${successCount} 条，失败 ${failCount} 条`,
      results
    );

    return c.json(successRes({
      success_count: successCount,
      fail_count: failCount,
      results,
      error_code: nsDisabled ? "ns_management_disabled" : undefined,
      message: `批量添加完成：成功 ${successCount} 条，失败 ${failCount} 条`,
    }));
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "未知错误";
    return c.json(errorRes(`批量添加解析记录失败: ${message}`), 400);
  }
});

// 5.2 批量修改 DNS 解析记录（串行提交，逐条返回结果，最后统一回源同步一次三态）
//
// NOTE: 每条记录的字段由前端合并后整条送来（要改的字段用新值，不改的字段沿用原值），
// 上游 update 接口本身也是整条覆盖语义，这里不做「部分字段」的猜测。
app.post("/api/domains/:id/dns/batch-update", async (c) => {
  const dbManager = c.get("db");
  const domainId = parseInt(c.req.param("id"), 10);

  if (!Number.isInteger(domainId) || domainId <= 0) {
    return c.json(errorRes("无效的域名 ID", "bad_request"), 400);
  }

  try {
    const body = await c.req.json().catch(() => ({}));
    const items = Array.isArray(body.records) ? body.records : [];
    if (items.length === 0) {
      return c.json(errorRes("请至少选择一条要修改的解析记录", "bad_request"), 400);
    }
    if (items.length > DNS_BATCH_LIMIT) {
      return c.json(errorRes(`单次最多批量修改 ${DNS_BATCH_LIMIT} 条解析记录`, "bad_request"), 400);
    }

    const domainInfo = await dbManager.getDomainById(domainId);
    if (!domainInfo) {
      return c.json(errorRes("未找到域名记录", "not_found"), 404);
    }

    const { client } = await dbManager.getClientForAccount(domainInfo.account_id);
    const cfZoneId = String(domainInfo.remote_id || "");

    const results: DnsBatchItemResult[] = [];
    let successCount = 0;
    let failCount = 0;
    let nsDisabled = false;
    let changed = false;

    for (const item of items) {
      const { type, name, content, ttl, priority, proxied, params } = buildBatchDnsParams(item, domainInfo.full_domain);
      const recordId = String(item?.record_id ?? item?.id ?? "").trim();
      const label = String(item?.label || "").trim() || `${type || "?"} ${name}：${content || "(空)"}`;

      if (!recordId) {
        failCount++;
        results.push({ label, success: false, message: "缺少记录 ID，无法定位要修改的记录" });
        continue;
      }
      if (!type || !content) {
        failCount++;
        results.push({ label, success: false, message: "记录类型与记录值均不能为空" });
        continue;
      }

      try {
        let res;
        if (client instanceof CloudflareClient) {
          res = await client.updateDnsRecord({ zone_id: cfZoneId, zone_name: domainInfo.full_domain, record_id: recordId, type, name, content, ttl, priority, proxied });
        } else {
          res = await client.updateDnsRecord({
            ...params,
            record_id: recordId,
          } as unknown as UpdateDnsRecordParams);
        }
        if (res && res.success) {
          successCount++;
          changed = true;
          results.push({ label, success: true, message: "修改成功" });
        } else {
          throw new Error(res?.message || "更新DNS记录失败");
        }
      } catch (e: unknown) {
        failCount++;
        const rawMsg = e instanceof Error ? e.message : "未知错误";
        const { message, errorCode } = translateDnsWriteError(rawMsg, type, e instanceof Error ? (e as { code?: string }).code : undefined);
        if (errorCode === "ns_management_disabled") {
          nsDisabled = true;
        }
        results.push({ label, success: false, message });
      }

      await sleep(DNS_BATCH_INTERVAL);
    }

    if (changed) {
      await syncDomainStatusAfterDnsChange(dbManager, client, domainInfo);
    }

    await dbManager.writeLog(
      failCount === 0 ? "success" : "warning",
      "api",
      `批量修改域名 [${domainInfo.full_domain}] 的解析记录完成：成功 ${successCount} 条，失败 ${failCount} 条`,
      results
    );

    return c.json(successRes({
      success_count: successCount,
      fail_count: failCount,
      results,
      error_code: nsDisabled ? "ns_management_disabled" : undefined,
      message: `批量修改完成：成功 ${successCount} 条，失败 ${failCount} 条`,
    }));
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "未知错误";
    return c.json(errorRes(`批量修改解析记录失败: ${message}`), 400);
  }
});

// 5.3 批量删除 DNS 解析记录（串行提交，逐条返回结果，最后统一回源同步一次三态）
app.post("/api/domains/:id/dns/batch-delete", async (c) => {
  const dbManager = c.get("db");
  const domainId = parseInt(c.req.param("id"), 10);

  if (!Number.isInteger(domainId) || domainId <= 0) {
    return c.json(errorRes("无效的域名 ID", "bad_request"), 400);
  }

  try {
    const body = await c.req.json().catch(() => ({}));
    const rawItems = Array.isArray(body.records) ? body.records : [];
    // 兼容只传 ID 数组的调用：records 支持 [{record_id, label}] 或 ["123", 456]
    const items = rawItems.map((it: unknown) => {
      if (it !== null && typeof it === "object") {
        const obj = it as Record<string, unknown>;
        return {
          recordId: String(obj.record_id ?? obj.id ?? "").trim(),
          label: String(obj.label ?? obj.record_id ?? obj.id ?? "").trim(),
        };
      }
      return { recordId: String(it ?? "").trim(), label: String(it ?? "").trim() };
    }).filter((it: { recordId: string }) => it.recordId);

    if (items.length === 0) {
      return c.json(errorRes("请至少选择一条要删除的解析记录", "bad_request"), 400);
    }
    if (items.length > DNS_BATCH_LIMIT) {
      return c.json(errorRes(`单次最多批量删除 ${DNS_BATCH_LIMIT} 条解析记录`, "bad_request"), 400);
    }

    const domainInfo = await dbManager.getDomainById(domainId);
    if (!domainInfo) {
      return c.json(errorRes("未找到域名记录", "not_found"), 404);
    }

    const { client } = await dbManager.getClientForAccount(domainInfo.account_id);
    const remoteId = client instanceof CloudflareClient ? String(domainInfo.remote_id || "") : domainId;

    const results: DnsBatchItemResult[] = [];
    let successCount = 0;
    let failCount = 0;
    let nsDisabled = false;
    let changed = false;

    for (const item of items) {
      const label = item.label || item.recordId;
      try {
        const res = await client.deleteDnsRecord(remoteId, item.recordId);
        if (res && res.success) {
          successCount++;
          changed = true;
          results.push({ label, success: true, message: "删除成功" });
        } else {
          throw new Error(res?.message || "删除DNS记录失败");
        }
      } catch (e: unknown) {
        failCount++;
        const rawMsg = e instanceof Error ? e.message : "未知错误";
        // 批量删除时无从得知记录类型，统一按 NS 判定 403（NS 被禁用是唯一会 403 的场景）
        const { message, errorCode } = translateDnsWriteError(rawMsg, "NS", e instanceof Error ? (e as { code?: string }).code : undefined);
        if (errorCode === "ns_management_disabled") {
          nsDisabled = true;
        }
        results.push({ label, success: false, message });
      }

      await sleep(DNS_BATCH_INTERVAL);
    }

    if (changed) {
      await syncDomainStatusAfterDnsChange(dbManager, client, domainInfo);
    }

    await dbManager.writeLog(
      failCount === 0 ? "success" : "warning",
      "api",
      `批量删除域名 [${domainInfo.full_domain}] 的解析记录完成：成功 ${successCount} 条，失败 ${failCount} 条`,
      results
    );

    return c.json(successRes({
      success_count: successCount,
      fail_count: failCount,
      results,
      error_code: nsDisabled ? "ns_management_disabled" : undefined,
      message: `批量删除完成：成功 ${successCount} 条，失败 ${failCount} 条`,
    }));
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "未知错误";
    return c.json(errorRes(`批量删除解析记录失败: ${message}`), 400);
  }
});

// 6. 修改 DNS 解析记录 (代理接口)
app.put("/api/domains/:id/dns/:record_id", async (c) => {
  const dbManager = c.get("db");
  const domainId = parseInt(c.req.param("id"), 10);
  const recordId = c.req.param("record_id");
  // NOTE: body 声明在 try 外层，以便 catch 块能访问已解析的请求体
  let body: Record<string, unknown> = {};

  try {
    body = await c.req.json();
    // NOTE: 使用主键查询替代全表扫描
    const domainInfo = await dbManager.getDomainById(domainId);
    if (!domainInfo) {
      return c.json(errorRes("未找到域名记录", "not_found"), 404);
    }

    // 规范化提交字段：类型统一大写、主机记录转相对名、优先级只对 MX / SRV 下发
    const type = String(body.type || "").trim().toUpperCase();
    const content = String(body.content ?? "").trim();
    if (!type || !content) {
      return c.json(errorRes("记录类型与记录值均不能为空", "bad_request"), 400);
    }

    // NOTE: 先摊平 body 以透传 weight / port / target 等上游可选字段，再覆盖需要
    // 规范化的字段；优先级与线路在不适用时显式删掉，避免把 A 记录的 priority 传上去。
    const params: Record<string, unknown> = {
      ...body,
      record_id: recordId,
      subdomain_id: domainId,
      type,
      name: normalizeDnsRecordName(String(body.name ?? ""), domainInfo.full_domain),
      content,
      ttl: Number(body.ttl) > 0 ? Number(body.ttl) : 600,
    };
    if ((type === "MX" || type === "SRV") && Number.isFinite(Number(body.priority))) {
      params.priority = Number(body.priority);
    } else {
      delete params.priority;
    }
    const line = String(body.line || "").trim();
    if (line) {
      params.line = line;
    } else {
      delete params.line;
    }

    const { client } = await dbManager.getClientForAccount(domainInfo.account_id);
    let res;
    if (client instanceof CloudflareClient) {
      res = await client.updateDnsRecord({
        zone_id: String(domainInfo.remote_id || ""),
        zone_name: domainInfo.full_domain,
        record_id: recordId,
        type,
        name: String(params.name),
        content,
        ttl: Number(params.ttl),
        priority: Number.isFinite(Number(params.priority)) ? Number(params.priority) : undefined,
        proxied: body.proxied === true || body.proxied === "true",
      });
    } else {
      res = await client.updateDnsRecord(params as unknown as UpdateDnsRecordParams);
    }

    if (res && res.success) {
      await dbManager.writeLog("success", "api", `修改了域名 [${domainInfo.full_domain}] 下的记录 (ID: ${recordId}): ${params.type} ${params.name} -> ${params.content}`);
      await syncDomainStatusAfterDnsChange(dbManager, client, domainInfo);
      return c.json(successRes({ message: "更新DNS记录成功" }));
    } else {
      throw new Error(res.message || "更新DNS记录失败");
    }
  } catch (e: unknown) {
    const rawMsg = e instanceof Error ? e.message : "未知错误";
    const { message, errorCode } = translateDnsWriteError(rawMsg, body.type, e instanceof Error ? (e as { code?: string }).code : undefined);
    return c.json(errorRes(message, errorCode), 400);
  }
});

// 7. 删除 DNS 解析记录 (代理接口)
app.delete("/api/domains/:id/dns/:record_id", async (c) => {
  const dbManager = c.get("db");
  const domainId = parseInt(c.req.param("id"), 10);
  const recordId = c.req.param("record_id");

  try {
    // NOTE: 使用主键查询替代全表扫描
    const domainInfo = await dbManager.getDomainById(domainId);
    if (!domainInfo) {
      return c.json(errorRes("未找到域名记录", "not_found"), 404);
    }

    const { client } = await dbManager.getClientForAccount(domainInfo.account_id);
    const remoteId = client instanceof CloudflareClient ? String(domainInfo.remote_id || "") : domainId;
    const res = await client.deleteDnsRecord(remoteId, recordId);

    if (res && res.success) {
      await dbManager.writeLog("success", "api", `删除了域名 [${domainInfo.full_domain}] 下的 DNS 记录 (ID: ${recordId})`);
      await syncDomainStatusAfterDnsChange(dbManager, client, domainInfo);
      return c.json(successRes({ message: "删除DNS记录成功" }));
    } else {
      throw new Error(res.message || "删除DNS记录失败");
    }
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "未知错误";
    return c.json(errorRes(message), 400);
  }
});

/**
 * 额度配额接口 — 使用 Promise.allSettled 并发查询所有账号配额
 * 
 * NOTE: 原先使用 for...of 串行查询，5 个账号总延迟为 5x 单次请求延迟。
 * 改为并发后总延迟降至单次请求耗时。
 */
/**
 * 辅助函数：并发拉取所有账号的配额并返回（不含缓存逻辑，供接口与写操作回填复用）
 */
async function fetchAllQuotas(dbManager: DatabaseManager): Promise<{ accounts: Array<{ id: number; alias: string }>; quotas: any[] }> {
  const allAccounts = await dbManager.getAccounts();
  // Cloudflare 账号没有 DNSHE 式配额概念，跳过查询避免无意义的上游报错
  const accounts = allAccounts.filter((acc) => acc.provider !== "cloudflare");

  // 并发发起所有账号的配额查询请求
  const quotaPromises = accounts.map(async (acc) => {
    const { client } = await dbManager.getClientForAccount(acc.id);
    if (!(client instanceof DNSHEClient)) {
      throw new Error("该账号不支持配额查询");
    }
    const qRes = await client.getQuota(8000);
    if (qRes && qRes.success) {
      return {
        account_id: acc.id,
        alias: acc.alias,
        ...qRes.quota,
        fetched_at: Date.now(),
      };
    }
    throw new Error(qRes.message || "获取额度失败");
  });

  const results = await Promise.allSettled(quotaPromises);

  const quotas = results.map((result, idx) => {
    if (result.status === "fulfilled") {
      return result.value;
    }
    return {
      account_id: accounts[idx].id,
      alias: accounts[idx].alias,
      error: result.reason?.message || "获取额度失败",
      fetched_at: Date.now(),
    };
  });

  return { accounts, quotas };
}

app.get("/api/quota", async (c) => {
  const dbManager = c.get("db");
  const cacheKey = QUOTA_CACHE_KEY;
  const forceRefresh = c.req.query("refresh") === "1";

  try {
    // 配额是注册资格，旧版长寿命缓存不能无限期作为当前余额。
    if (!forceRefresh) {
      const cached = await dbManager.getCache(cacheKey);
      if (cached) {
        let quotas;
        try { quotas = JSON.parse(cached); } catch { quotas = null; }
        const accounts = (await dbManager.getAccounts()).filter((a) => a.provider !== "cloudflare");
        if (Array.isArray(quotas) && quotas.length === accounts.length && accounts.every((a) =>
          quotas.some((q) => Number(q.account_id) === a.id && !q.error
            && Number.isFinite(q.fetched_at) && Date.now() >= q.fetched_at && Date.now() - q.fetched_at < 60_000)
        )) return c.json(successRes({ quotas }));
      }
    }

    const { accounts, quotas } = await fetchAllQuotas(dbManager);

    if (accounts.length > 0) {
      await dbManager.writeLog("success", "api", `查询了 ${accounts.length} 个账号的账户配额`);
      await dbManager.setCache(cacheKey, JSON.stringify(quotas));
    }

    return c.json(successRes({ quotas }));
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "未知错误";
    return c.json(errorRes(message), 500);
  }
});

/**
 * 系统运行日志 API
 */

// 1. 获取日志列表
app.get("/api/logs", async (c) => {
  const dbManager = c.get("db");
  try {
    const logs = await dbManager.getLogs(100);
    return c.json(successRes({ logs }));
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "未知错误";
    return c.json(errorRes(message), 500);
  }
});

// 2. 清空运行日志
app.post("/api/logs/clear", async (c) => {
  const dbManager = c.get("db");
  try {
    await dbManager.clearLogs();
    return c.json(successRes({ message: "日志已清空" }));
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "未知错误";
    return c.json(errorRes(message), 500);
  }
});

/**
 * 应用设置 API
 */

// 敏感字段打码：仅保留后 4 位
function maskSecret(v: string): string {
  if (!v) return "";
  if (v.length <= 4) return "****";
  return "****" + v.slice(-4);
}

// 1. 读取所有应用配置（敏感值打码）
app.get("/api/settings", async (c) => {
  const dbManager = c.get("db");
  try {
    const cfg = await dbManager.getAllAppSettings();
    // 敏感字段打码后再返回
    const masked = { ...cfg };
    if (masked.tg_token) masked.tg_token = maskSecret(cfg.tg_token);
    if (masked.webhook_url) masked.webhook_url = maskSecret(cfg.webhook_url);
    if (masked.smtp_pass) masked.smtp_pass = maskSecret(cfg.smtp_pass);
    // 标记哪些敏感字段已配置（前端用于占位提示）
    const configured = {
      tg_token: !!cfg.tg_token,
      webhook_url: !!cfg.webhook_url,
      smtp_pass: !!cfg.smtp_pass,
    };
    return c.json(successRes({ settings: masked, configured }));
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "未知错误";
    return c.json(errorRes(message), 500);
  }
});

// 2. 保存应用配置（空值/打码值表示不修改）
app.post("/api/settings", async (c) => {
  const dbManager = c.get("db");
  try {
    const body = await c.req.json().catch(() => ({}));
    // 允许写入的配置键
    const allowedKeys = [
      "webhook_url", "webhook_type", "tg_token", "tg_chat_id",
      "renew_threshold_days", "auto_renew",
      // 邮箱（SMTP）通知渠道
      "smtp_host", "smtp_port", "smtp_user", "smtp_pass", "smtp_from", "smtp_to"
    ];
    // 敏感字段：若值为空或仍是打码值（以 **** 开头），则跳过不覆盖
    const sensitiveKeys = ["tg_token", "webhook_url", "smtp_pass"];

    for (const key of allowedKeys) {
      if (!(key in body)) continue;
      const val = String(body[key] ?? "");
      if (sensitiveKeys.includes(key)) {
        if (val === "" || val.startsWith("****")) continue; // 不覆盖已有敏感值
      }
      await dbManager.setAppSetting(key, val);
    }

    await dbManager.writeLog("success", "operation", "管理员更新了系统设置配置");
    return c.json(successRes({ message: "设置已保存" }));
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "未知错误";
    return c.json(errorRes(message), 400);
  }
});


// 4. 测试 Webhook 推送
app.post("/api/settings/test-webhook", async (c) => {
  const dbManager = c.get("db");
  try {
    const body = await c.req.json().catch(() => ({}));
    const cfg = await dbManager.getAllAppSettings();
    // 优先用请求体里传入的新值（用户可能还没保存），否则用库里已存的。
    // webhook_url 是加密存储、读回前端时打了码，因此 **** 开头的值一律视为「沿用旧值」。
    const url = (body.webhook_url && !String(body.webhook_url).startsWith("****"))
      ? String(body.webhook_url).trim()
      : String(cfg.webhook_url || "");
    const type = String(body.webhook_type || cfg.webhook_type || "custom") as WebhookType;

    // 邮箱渠道走 SMTP，与 Webhook 是两个互斥的出口：不校验 webhook 地址，改校验 SMTP 参数
    if (type === "email") {
      /** 优先用请求体里的新值；打码值（****）表示沿用库里已存的 */
      const pick = (k: string) => {
        const v = body[k];
        return v && !String(v).startsWith("****") ? String(v).trim() : String(cfg[k] || "");
      };
      const result = await sendSmtpMail(
        {
          host: pick("smtp_host"),
          port: parseInt(pick("smtp_port") || "465", 10) || 465,
          user: pick("smtp_user"),
          pass: pick("smtp_pass"),
          from: pick("smtp_from"),
          to: pick("smtp_to"),
        },
        "DNSHE 集控台 测试邮件",
        "这是一封来自 DNSHE 集控台的测试邮件。\n收到它说明「邮箱 (SMTP)」通知渠道配置成功。"
      );
      if (!result.ok) return c.json(errorRes(result.detail || "邮件发送失败"), 400);
      return c.json(successRes({ message: "测试邮件已发送，请查收（也看一下垃圾箱）" }));
    }

    // Telegram 自 2026-09-30 起也是「被选中的一个渠道」（不再是无条件补发的那一份），
    // 因此和 email 一样只校验自己的参数，不要求填 webhook 地址。
    if (type === "telegram") {
      const pick = (k: string) => {
        const v = body[k];
        return v && !String(v).startsWith("****") ? String(v).trim() : String(cfg[k] || "");
      };
      const token = pick("tg_token");
      const chatId = pick("tg_chat_id");
      if (!token || !chatId) {
        return c.json(errorRes("请先填写 Telegram Bot Token 与 Chat ID", "bad_request"), 400);
      }
      await sendTelegramNotification(token, chatId, "🎉 DNSHE 集控台 测试推送：Telegram 通知渠道配置成功！");
      return c.json(successRes({ message: "测试消息已发送，请检查 Telegram" }));
    }

    if (!url) {
      return c.json(errorRes(type === "serverchan" ? "请先填写 SendKey" : "请先填写 Webhook 地址", "bad_request"), 400);
    }
    // Server酱 允许只填 SendKey（由 normalizeServerChanEndpoint 补全），其余平台必须是完整地址
    if (type !== "serverchan" && !/^https?:\/\//i.test(url)) {
      return c.json(errorRes("Webhook 地址必须以 http:// 或 https:// 开头", "bad_request"), 400);
    }

    const result = await sendWebhookNotification(
      url,
      "🎉 DNSHE Manager 测试推送：Webhook 通知配置成功！",
      type
    );

    if (!result.ok) {
      // 把平台返回的原因透传给前端 —— 钉钉/飞书/企微的 token 失效都是 HTTP 200
      // 里带错误码，不给出原文用户根本无从判断是 URL 错了还是类型选错了
      let detail = result.detail || `推送失败（HTTP ${result.status ?? "?"}）`;

      // NOTE: Server酱 最容易填错的是把控制台的「快速创建入口链接」当成推送地址
      //（那是给用户创建 AppKey 的网页，POST 上去只会回一段 MethodNotAllowed XML）。
      // 只填 SendKey 会被自动补全，所以这里只针对「填了 http 地址但不是推送端点」提示。
      if (type === "serverchan" && /^https?:\/\//i.test(url) && !/\.send(\?|$)/i.test(url)) {
        detail = `这个地址不像 Server酱 的推送端点（应以 .send 结尾）。直接把 SendKey 填进来即可，不要填控制台的「快速创建入口链接」。原始返回：${detail}`;
      }
      return c.json(errorRes(detail), 400);
    }
    return c.json(successRes({ message: "测试消息已发送，请检查对应的群/服务" }));
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "未知错误";
    return c.json(errorRes(message), 400);
  }
});

/**
 * 8. WHOIS 查询域名可注册性 (代理接口)
 */app.get("/api/whois", async (c) => {
  const domain = c.req.query("domain");
  const accountIdParam = c.req.query("account_id");
  if (!domain) {
    return c.json(errorRes("必须提供完整的域名参数 (例如 test.us.ci)", "bad_request"), 400);
  }

  const dbManager = c.get("db");
  try {
    let client: DNSHEClient;
    if (accountIdParam) {
      const auth = await dbManager.getClientForAccount(Number(accountIdParam));
      if (!(auth.client instanceof DNSHEClient)) {
        return c.json(errorRes("仅 DNSHE 账号支持 WHOIS 查重", "not_supported"), 400);
      }
      client = auth.client;
    } else {
      const accounts = await dbManager.getAccounts();
      // 优先取第一个 DNSHE 账号；Cloudflare 账号没有 WHOIS 代理能力
      const dnsheAccount = accounts.find((acc) => acc.provider !== "cloudflare");
      if (dnsheAccount) {
        const auth = await dbManager.getClientForAccount(dnsheAccount.id);
        if (!(auth.client instanceof DNSHEClient)) {
          return c.json(errorRes("仅 DNSHE 账号支持 WHOIS 查重", "not_supported"), 400);
        }
        client = auth.client;
      } else {
        client = new DNSHEClient("public", "public");
      }
    }

    const asciiDomain = toASCII(domain.trim());
    const res = await client.whois(asciiDomain);

    // 查重池回填：确认已注册的域名写入池子（7 天 TTL），供后续批量扫描直接跳过
    if (res && res.registered === true) {
      await dbManager.addToWhoisPool(asciiDomain);
    }

    // 批量扫描（batch=1）单轮可达数万次查询，逐条写日志会让 logs 表爆炸式增长
    // 并拖慢整库，这里按 1/50 采样；单次手动查询仍然全量记录。
    const isBatch = c.req.query("batch") === "1";
    if (!isBatch) {
      await dbManager.writeLog("success", "api", `WHOIS 查询域名 [${asciiDomain}]`);
    } else if (Math.random() < 0.02) {
      await dbManager.writeLog("info", "api", `批量查重采样：WHOIS 查询域名 [${asciiDomain}]（每 50 次采样记录 1 条）`);
    }
    return c.json(successRes({ whois: res }));
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "WHOIS 查询异常";
    return c.json(errorRes(message), 400);
  }
});

/**
 * 8.5 批量查询查重池 —— 返回其中已确认「已注册」且未过期的域名
 *
 * 供前端批量扫描在发起 WHOIS 前先行过滤，避免重复消耗上游 API 配额。
 *
 * 提供 POST（推荐，域名走请求体，不受 URL 长度限制）与 GET（兼容旧前端）两种入口。
 * 入参域名非 ASCII 会统一转 Punycode 后匹配。
 */
async function queryWhoisPool(
  c: Context<{ Bindings: Bindings; Variables: Variables }>,
  rawDomains: string[]
) {
  const dbManager = c.get("db");
  try {
    const domains = rawDomains
      .map(d => toASCII(String(d || "").trim()))
      .filter(Boolean);

    if (domains.length === 0) {
      return c.json(successRes({ registered: [] }));
    }
    // 单次查询上限（服务端内部会再按语句长度自动分批）
    if (domains.length > 500) {
      return c.json(errorRes("单次最多查询 500 个域名", "bad_request"), 400);
    }

    const registered = await dbManager.getWhoisPool(domains);
    return c.json(successRes({ registered }));
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "查重池查询异常";
    return c.json(errorRes(message), 400);
  }
}

app.post("/api/whois/pool", async (c) => {
  let body: { domains?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json(errorRes("请求体必须为 JSON", "bad_request"), 400);
  }
  if (!Array.isArray(body.domains)) {
    return c.json(errorRes("必须提供 domains 数组", "bad_request"), 400);
  }
  return queryWhoisPool(c, body.domains as string[]);
});

app.get("/api/whois/pool", async (c) => {
  const domainsParam = c.req.query("domains");
  if (!domainsParam) {
    return c.json(errorRes("必须提供 domains 参数（逗号分隔）", "bad_request"), 400);
  }
  return queryWhoisPool(c, domainsParam.split(","));
});

/**
 * 8.6 查询根域名的 NS 记录（DoH 代理 + D1 缓存）
 *
 * 用途：判断「该根域下的子域名是否支持按线路（运营商/地域）解析」。上游 API 没有
 * 任何线路能力字段，但根域的 NS 记录暴露了它实际托管在谁家 DNS 上 —— 挂阿里云
 * (vip*.alidns.com) 的支持线路，挂 DNSHE 自建 NS (*.ns/nic.dnshe.org) 的不支持。
 * 前端据此对照一份可编辑的 NS 后缀名单做判定（见 DNSHE_LINE_NS_SUFFIXES）。
 *
 * NOTE: 放在后端而不是前端直连 DoH，有三个理由：结论可进 D1 让所有设备共享；
 * 不依赖用户本地网络能否访问 DoH 域名（大陆网络常被干扰）；与本项目「出站一律
 * 走 Worker，结果落 D1 缓存」的既有模型一致。
 */

/**
 * 公共 DoH 解析器（JSON API），按顺序尝试；三家返回同一 JSON 形状
 *
 * NOTE: 前两家在 Cloudflare 上必通，但自建（Docker）版跑在用户自己的网络里，
 * 大陆环境下 cloudflare-dns.com 与 dns.google 基本不可用，因此补一个国内可达的
 * 兜底解析器。顺序不变 —— Worker 上第一家就命中，第三家永远不会被访问到。
 */
const DOH_ENDPOINTS = [
  "https://cloudflare-dns.com/dns-query",
  "https://dns.google/resolve",
  "https://dns.alidns.com/resolve"
];

/**
 * 单次 DoH 查询超时
 *
 * NOTE: 被墙的解析器多数表现为「连上不回包」而不是立刻拒绝，没有超时的话
 * 请求会一直挂着、根本走不到下一家。结论会缓存 30 天，这点等待只付一次。
 */
const DOH_TIMEOUT_MS = 5000;

/** NS 结论缓存 30 天 —— NS 极少变动，但仍给一个到期时间以便厂商换 DNS 后能自愈 */
const NS_CACHE_TTL = 30 * 24 * 3600;

/** 单次请求最多查询的根域数（每个最坏 2 次子请求，Workers 单请求 50 subrequest 上限） */
const NS_MAX_ROOTS = 20;

/** DoH JSON 响应（RFC 8427 风格，Cloudflare / Google 通用） */
interface DohResponse {
  Status?: number;
  Answer?: Array<{ name?: string; type?: number; data?: string }>;
  Authority?: Array<{ name?: string; type?: number; data?: string }>;
}

/**
 * 向公共 DoH 查询单个域名的 NS 记录
 *
 * @returns NS 主机名数组（已去尾点/转小写/去重/排序）；查询失败或无 NS 时返回 null，
 *          调用方据此区分「不支持线路」与「未知」——后者不写缓存，下次再试。
 */
async function resolveNsViaDoh(name: string): Promise<string[] | null> {
  for (const endpoint of DOH_ENDPOINTS) {
    try {
      const res = await fetch(`${endpoint}?name=${encodeURIComponent(name)}&type=NS`, {
        headers: { accept: "application/dns-json" },
        signal: AbortSignal.timeout(DOH_TIMEOUT_MS)
      });
      if (!res.ok) continue;

      const data = (await res.json()) as DohResponse;
      // NOTE: 权威区自己应答时 NS 在 Answer；若该名字是从父区委派下来的，
      //       记录会出现在 Authority 段，两处都要看。type 2 = NS。
      const sections = [data.Answer, data.Authority];
      for (const section of sections) {
        const hosts = (section || [])
          .filter((r) => r.type === 2 && r.data)
          .map((r) => String(r.data).trim().toLowerCase().replace(/\.$/, ""))
          .filter(Boolean);
        if (hosts.length > 0) {
          return Array.from(new Set(hosts)).sort();
        }
      }
      // 该解析器答成功但没给 NS（NXDOMAIN 等），换下一家没有意义
      if (data.Status === 0 || data.Status === 3) return null;
    } catch (e: unknown) {
      // NOTE: 自建版在大陆网络下前两家必然失败（重置或超时），是预期路径而非故障。
      // 这里只记一行原因，不打整个堆栈，否则 docker compose logs 会被刷得没法看。
      const reason = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
      console.error(`DoH NS 查询失败 [${endpoint}] [${name}]: ${reason}`);
    }
  }
  return null;
}

app.get("/api/dns/ns", async (c) => {
  const dbManager = c.get("db");
  const rootsParam = c.req.query("roots");
  const forceRefresh = c.req.query("refresh") === "1";

  if (!rootsParam) {
    return c.json(errorRes("必须提供 roots 参数（逗号分隔的根域名）", "bad_request"), 400);
  }

  // 去重后截断到上限：超出部分静默丢弃，前端本来就分批请求
  const roots = Array.from(
    new Set(
      rootsParam
        .split(",")
        .map((r) => toASCII(String(r || "").trim().toLowerCase()))
        .filter(Boolean)
    )
  ).slice(0, NS_MAX_ROOTS);

  if (roots.length === 0) {
    return c.json(successRes({ ns: {} }));
  }

  const ns: Record<string, string[] | null> = {};
  let queried = 0;
  let failed = 0;

  await Promise.all(
    roots.map(async (root) => {
      const cacheKey = `ns:${root}`;
      if (!forceRefresh) {
        const cached = await dbManager.getCache(cacheKey);
        if (cached) {
          try {
            const parsed = JSON.parse(cached);
            if (Array.isArray(parsed) && parsed.length > 0) {
              ns[root] = parsed.map((h: unknown) => String(h));
              return;
            }
          } catch (e) {
            // 缓存脏了当未命中处理，下面回源覆盖
          }
        }
      }

      queried++;
      const hosts = await resolveNsViaDoh(root);
      ns[root] = hosts;
      if (hosts && hosts.length > 0) {
        // 只缓存有效结论：查询失败不落库，避免把一次网络抖动固化成 30 天的「未知」
        await dbManager.setCache(cacheKey, JSON.stringify(hosts), NS_CACHE_TTL);
      } else {
        failed++;
      }
    })
  );

  // 回源的全军覆没才值得留痕（通常是 Worker 出站被墙或两家 DoH 同时故障）；
  // 个别根域查不到只体现在响应里，不刷日志。
  if (queried > 0 && failed === queried) {
    await dbManager.writeLog(
      "warning",
      "system",
      `根域 NS 查询全部失败（${queried} 个），线路支持判定将回退到 provider_account_id`,
      { roots, endpoints: DOH_ENDPOINTS }
    );
  }

  return c.json(successRes({ ns }));
});

/**
 * RDAP 查询域名在注册商侧的到期时间
 *
 * NOTE: Cloudflare 的 zone 对象没有到期字段（有效期登记在注册商处）。rdap.org 是
 * IANA 的公共 RDAP 重定向入口，按 TLD 302 到对应注册局的 RDAP 服务，无需任何凭据。
 * 结果写入 D1 缓存 7 天：到期时间以年为单位变化，没有更细粒度拉取的意义；
 * 查不到（404，常见于 zone 是别人根域的子域）同样落缓存避免反复打上游，查询失败不落。
 */
const RDAP_CACHE_TTL = 7 * 24 * 3600;

interface RdapEvent {
  eventAction?: string;
  eventDate?: string;
}

interface RdapExpiryResult {
  found: boolean;
  expires_at?: string;
  registered_at?: string;
  error?: string;
}

async function fetchExpiryViaRdap(domain: string): Promise<RdapExpiryResult> {
  const res = await fetch(`https://rdap.org/domain/${encodeURIComponent(domain)}`, {
    headers: { accept: "application/rdap+json" }
  });
  // 404 = 该名字不是可注册域名（多为子域 zone）或注册局无此记录
  if (res.status === 404) {
    return { found: false };
  }
  if (!res.ok) {
    throw new Error(`RDAP HTTP ${res.status}`);
  }
  const data = (await res.json()) as { events?: RdapEvent[] };
  const eventDate = (action: string) =>
    (data.events || []).find((e) => e.eventAction === action)?.eventDate || "";
  return {
    found: true,
    expires_at: eventDate("expiration") || undefined,
    registered_at: eventDate("registration") || undefined
  };
}

// GET /api/expiry?domains=a.com,b.com — 批量查询域名注册商侧到期时间（RDAP，7 天缓存）
app.get("/api/expiry", async (c) => {
  const dbManager = c.get("db");
  const domains = Array.from(
    new Set(
      (c.req.query("domains") || "")
        .split(",")
        .map((d) => toASCII(String(d || "").trim().toLowerCase()))
        .filter(Boolean)
    )
  ).slice(0, 50);

  if (domains.length === 0) {
    return c.json(successRes({ expiry: {} }));
  }

  const expiry: Record<string, RdapExpiryResult> = {};
  const toQuery: string[] = [];

  // 1. 先命中 D1 缓存
  for (const d of domains) {
    const cached = await dbManager.getCache(`rdap:${d}`);
    if (cached) {
      try {
        expiry[d] = JSON.parse(cached) as RdapExpiryResult;
        continue;
      } catch {
        // 缓存脏了按未命中处理
      }
    }
    toQuery.push(d);
  }

  // 2. 未命中的并发回源（不同 TLD 落在不同注册局的 RDAP 服务，压力天然分散）。
  //    错误在任务内部就地捕获：查询失败不落缓存（下次请求重试），其余结果（含 404）落 7 天缓存。
  const settled = await Promise.allSettled(
    toQuery.map((d) =>
      fetchExpiryViaRdap(d)
        .then(async (result) => {
          await dbManager.setCache(`rdap:${d}`, JSON.stringify(result), RDAP_CACHE_TTL);
          return { d, result };
        })
        .catch((err: unknown) => ({
          d,
          result: {
            found: false,
            error: err instanceof Error ? err.message : "查询失败"
          } as RdapExpiryResult
        }))
    )
  );
  for (const item of settled) {
    if (item.status === "fulfilled") {
      expiry[item.value.d] = item.value.result;
    }
  }

  return c.json(successRes({ expiry }));
});

/**
 * 9. 在线注册新子域名 (代理接口)
 */
app.post("/api/domains/register", async (c) => {
  const dbManager = c.get("db");
  let target = "";
  let targetAccount = "";
  let registrationRoot = "";
  let registrationAccountId: number | null = null;
  let registrationAlias = "";
  let createAttempted = false;

  try {
    const { account_id, subdomain, rootdomain } = await c.req.json();
    target = capText(`${subdomain || ""}.${rootdomain || ""}`, 253);
    targetAccount = capText(account_id, 20);
    if (!account_id || !subdomain || !rootdomain) {
      return c.json(errorRes("必须提供 account_id, subdomain 及 rootdomain", "bad_request"), 400);
    }

    const { client, alias } = await dbManager.getClientForAccount(account_id);
    // 在线注册是 DNSHE 免费子域名专属能力
    if (!(client instanceof DNSHEClient)) {
      return c.json(errorRes("仅 DNSHE 账号支持在线注册子域名", "not_supported"), 400);
    }
    // 中文等非 ASCII 域名统一转 Punycode (xn--) 后再送往上游 DNSHE API
    const asciiSub = toASCII(String(subdomain).trim());
    const asciiRoot = toASCII(String(rootdomain).trim());
    registrationRoot = asciiRoot.toLowerCase();
    registrationAccountId = Number(account_id);
    registrationAlias = alias;
    // 提交前只核实目标账号，不能相信浏览器或本地快照中的旧余额。
    const quotaRes = await client.getQuota(8000);
    const quota = quotaRes.quota;
    const amount = (value: unknown) => (typeof value === "number" || (typeof value === "string" && value.trim()))
      && Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : null;
    const used = amount(quota?.used);
    const total = amount(quota?.total);
    const available = amount(quota?.available) ?? (used !== null && total !== null ? Math.max(0, total - used) : null);
    if (!quotaRes.success || available === null) {
      await dbManager.saveAccountQuota(registrationAccountId, alias, { error: "配额响应不完整" });
      return c.json(errorRes("暂时无法确认该账号的注册配额，请刷新后重试。", "quota_unavailable"), 502);
    }
    await dbManager.saveAccountQuota(registrationAccountId, alias, { ...quota });
    if (available <= 0) {
      return c.json(errorRes("该账号配额已用尽，请选择其他账号或前往 DNSHE 获取更多配额。", "quota_exceeded"), 400);
    }
    createAttempted = true;
    const res = await client.registerSubdomain(asciiSub, asciiRoot);

    if (res && res.success) {
      const fullDomain = res.full_domain || `${asciiSub}.${asciiRoot}`;
      await dbManager.writeLog("success", "api", `成功在账号 [ID: ${account_id}] 下注册了免费域名: [${fullDomain}]`);
      // 注册会消耗配额，回源刷新配额缓存，保证后续读操作命中最新数据
      try {
        await dbManager.refreshAccountQuotaCache(registrationAccountId, alias);
      } catch (e) {
        console.error("注册后刷新配额缓存失败:", e);
      }
      
      // 只把新注册的这一个域名拉入 domains_cache
      // NOTE: 不能在这里做账号级别的全量同步 —— subdomains/list 不返回解析记录，
      // 会把该账号下所有域名的三态刷成「已解析 + 系统默认」，必须重新「同步所有账号」才能恢复。
      let cacheSync: "synced" | "pending" = "pending";
      try {
        cacheSync = await cacheNewlyRegisteredDomain(dbManager, client, account_id, res.subdomain_id, fullDomain);
      } catch (e) {
        console.error("注册后同步错误:", e);
      }
      if (cacheSync === "pending") {
        // waitUntil 继续做一次有界重试；HTTP 成功不再意味着前端必须永远等旧缓存。
        c.executionCtx.waitUntil(
          cacheNewlyRegisteredDomain(dbManager, client, account_id, res.subdomain_id, fullDomain)
            .catch((e) => console.error("后台重试注册缓存同步失败:", e))
        );
      }

      return c.json(successRes({
        message: `域名 [${fullDomain}] 注册成功！`,
        subdomain_id: res.subdomain_id,
        full_domain: fullDomain,
        cache_sync: cacheSync,
      }));
    } else {
      throw new Error(res.message || "注册子域名失败");
    }
  } catch (e: unknown) {
    // 配额可能在校验与创建之间耗尽；失败后也回填目标账号，绝不重放创建。
    let exhaustedAfterFailure = false;
    if (registrationAccountId !== null && createAttempted) {
      const refreshed = await dbManager.refreshAccountQuotaCache(registrationAccountId, registrationAlias);
      exhaustedAfterFailure = Boolean(refreshed && !refreshed.error
        && (typeof refreshed.available === "number" || (typeof refreshed.available === "string" && refreshed.available.trim() !== ""))
        && Number.isFinite(Number(refreshed.available)) && Number(refreshed.available) <= 0);
    } else if (registrationAccountId !== null) {
      await dbManager.saveAccountQuota(registrationAccountId, registrationAlias, { error: e instanceof Error ? e.message : "配额读取失败" });
    }
    if (e instanceof DNSHEApiError) {
      const taskRequired = createAttempted && e.status === 403
        && ["l.cd", "us.ci", "bot.cd", "new.tg"].includes(registrationRoot)
        && ["dnshe_upstream_forbidden", "registration_tasks_required"].includes(e.code);
      const translated = exhaustedAfterFailure && (e.code === "dnshe_upstream_forbidden" || e.code === "quota_exceeded")
        ? { message: "该账号配额已用尽，请选择其他账号或前往 DNSHE 获取更多配额。", errorCode: "quota_exceeded" }
        : taskRequired
        ? { message: "请先前往 DNSHE 奖励中心，完成该后缀要求的任务后再注册。", errorCode: "registration_tasks_required" }
        : translateUpstreamError(e.message, e.code);
      const code = translated.errorCode === "internal_error" ? e.code : translated.errorCode;
      await dbManager.writeLog("warning", "api", `域名注册失败 [${target}]（账号 ${targetAccount}）：${translated.message}`, { error_code: code, ...(e.diagnostic ? { upstream: e.diagnostic } : {}) });
      const failure = accountBindingFailure(e);
      return c.json({ ...errorRes(translated.message, code), ...(e.diagnostic ? { upstream: e.diagnostic } : {}) }, failure.status);
    }
    const message = e instanceof Error ? e.message : "注册子域名发生错误";
    return c.json(errorRes(message), 400);
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// 以下三组路由属于完整后端版本，静态演示不会请求：
//   1. API 密钥管理      —— 并入自 aloneio/DNSHE-Panel，并补上 Secret 持久化
//   2. 域名助力          —— 并入自 rabbiecn-bot/dnshe-assist
//   3. 概览聚合统计      —— 供概览页新卡片使用
// ═══════════════════════════════════════════════════════════════════════════

const ASSIST_SNAPSHOT_KEY = "assist:snapshot";
const ASSIST_HISTORY_KEY = "assist:history";
const ASSIST_CACHE_TTL_SECONDS = 365 * 24 * 3600;

/**
 * 助力快照/历史存储：统一落 D1 `cache` 表，实现零 KV 写入（避免消耗 1,000 次/日 KV 免费写额度）。
 * 首次读取 D1 为空时自动从旧 ASSIST_KV 回读一次并迁入 D1，向后兼容不丢历史数据。
 */
async function readAssistBlob(
  dbManager: DatabaseManager,
  legacyKv: KVNamespace | undefined,
  key: string
): Promise<string | null> {
  const fromD1 = await dbManager.getCache(key);
  if (fromD1 !== null) return fromD1;
  if (!legacyKv) return null;
  try {
    const fromKv = await legacyKv.get(key);
    if (fromKv) {
      await dbManager.setCache(key, fromKv, ASSIST_CACHE_TTL_SECONDS).catch(() => undefined);
    }
    return fromKv;
  } catch {
    return null;
  }
}

async function writeAssistBlob(
  dbManager: DatabaseManager,
  key: string,
  value: string
): Promise<void> {
  await dbManager.setCache(key, value, ASSIST_CACHE_TTL_SECONDS);
}

/** 取 DNSHE 客户端（用于需要 DNSHEClient 特有方法的场景） */
async function dnsheClientFor(dbManager: DatabaseManager, accountId: number) {
  const { client, alias } = await dbManager.getClientForAccount(accountId);
  if (!(client instanceof DNSHEClient)) {
    throw new Error("仅 DNSHE 账号支持该操作");
  }
  return { client, alias };
}

// ─────────────────────────── 1. API 密钥管理 ───────────────────────────

/**
 * 列出 API 密钥
 * 上游 keys/list 提供实时状态（请求次数/最后使用/创建时间），本地 api_keys 表提供 Secret 是否已保存。
 * 两边按 api_key 合并：上游有、本地没有 → hasSecret=false（历史密钥，Secret 已无法找回）。
 *
 * `account_id` 缺省或传 `all` 时，遍历全部 DNSHE 账号并分组返回 ——
 * 让密钥页默认就能看到「全部账号」视图，而前端只需一次请求。
 */
app.get("/api/keys", async (c) => {
  const dbManager = c.get("db");
  const raw = c.req.query("account_id") || "";
  const wantAll = raw === "" || raw === "all";
  const accountId = wantAll ? NaN : parseInt(raw, 10);
  // source=local ⇒ 只读本地库登记的快照，一个上游请求都不发（1 次 D1 查询/账号）。
  // 用途：打开页面时先把上次刷新记录下来的清单立刻铺上去，再后台补实时状态，避免整屏转圈。
  const localOnly = c.req.query("source") === "local";
  const previewStatus = c.env.PREVIEW_READ_ONLY === "1" ? { preview_read_only: true } : {};

  if (!wantAll && !Number.isFinite(accountId)) {
    return c.json(errorRes("account_id 参数不合法", "bad_request"), 400);
  }

  /** 只读本地登记（0 次上游请求）。字段与上游视图对齐，status/request_count 可能过期。 */
  const collectLocal = async (id: number) =>
    (await dbManager.listStoredApiKeys(id)).map((k) => ({
      key_id: k.keyId,
      key_name: k.keyName,
      api_key: k.apiKey,
      status: k.status,
      request_count: k.requestCount,
      last_used_at: k.lastUsedAt,
      remote_created_at: k.remoteCreatedAt,
      has_secret: k.hasSecret,
    }));

  /** 拉取并合并单个账号的密钥（上游实时状态 + 本地 Secret 登记） */
  const collect = async (id: number) => {
    const { client } = await dnsheClientFor(dbManager, id);
    const local = await dbManager.listStoredApiKeys(id);
    const localByKey = new Map(local.map((k) => [k.apiKey, k]));

    const upstream = await client.listApiKeys();
    // 200 + 缺失 keys 不是“空列表”：上游形状不完整时必须保留本地快照，
    // 否则一次异常响应就会把页面上的真实密钥误清成 0 条。
    if (!upstream.success || !Array.isArray(upstream.keys)) {
      throw new Error(upstream.message || "上游未返回可用的 API 密钥列表");
    }
    const upstreamKeys: ApiKeyInfo[] = upstream.keys;

    // 把上游这份清单登记进本地库：**不带 api_secret**，所以 upsert 只更新状态字段，
    // 不会覆盖已保存的密文。有了它，下次打开页面时的 source=local 快照才是完整清单
    // （否则库里只有「创建/重置过」的那几把，首屏会少密钥）。
    // 候选共享生产数据库：实时 GET 可读取上游，但不能把列表状态回写生产 api_keys。
    for (const k of c.env.PREVIEW_READ_ONLY === "1" ? [] : upstreamKeys) {
      const name = String(k.key_name ?? "").trim();
      if (!name || !k.api_key) continue;
      await dbManager.upsertApiKey({
        accountId: id,
        keyId: k.id ?? null,
        keyName: name,
        apiKey: k.api_key,
        status: k.status ?? null,
        requestCount: k.request_count ?? null,
        lastUsedAt: k.last_used_at ?? null,
        remoteCreatedAt: k.created_at ?? null,
      });
    }

    // 显式标注元素类型：上游字段可能缺省为 null，与本地登记的 number|null 需共存
    const merged: Array<Record<string, unknown>> = upstreamKeys.map((k: ApiKeyInfo) => {
      const stored = localByKey.get(k.api_key);
      return {
        key_id: k.id,
        key_name: k.key_name,
        api_key: k.api_key,
        status: k.status,
        request_count: k.request_count ?? null,
        last_used_at: k.last_used_at ?? null,
        remote_created_at: k.created_at ?? null,
        // Secret 只可能来自本地登记：上游永远不会回传
        has_secret: !!stored?.hasSecret,
      };
    });

    // 本地有、上游没有的（已被别处删除）：保留展示并标记，方便用户清理
    for (const k of local) {
      if (!merged.some((m) => m.api_key === k.apiKey)) {
        merged.push({
          key_id: k.keyId,
          key_name: k.keyName,
          api_key: k.apiKey,
          status: "已在本地面板登记，但上游已不存在",
          request_count: k.requestCount,
          last_used_at: k.lastUsedAt,
          remote_created_at: k.remoteCreatedAt,
          has_secret: k.hasSecret,
        });
      }
    }
    return merged;
  };

  // 取数口径：localOnly 走纯本地库快照，否则走上游实时
  const pick = localOnly ? collectLocal : collect;

  try {
    if (!wantAll) {
      return c.json(successRes({ keys: await pick(accountId), ...previewStatus }));
    }

    // 全部账号视图：有界并发读取。每个账号使用独立凭据，4 路并发可显著降低
    // 多账号等待时间；单账号失败保留该账号的本地快照，不把错误伪装成空列表。
    const accounts = (await dbManager.getAccounts()).filter((a) => a.provider !== "cloudflare");
    const groups: Array<{ account_id: number; alias: string; keys: Array<Record<string, unknown>>; error?: string }> = [];
    const results = await mapWithConcurrency(accounts, 4, async (acc) => {
      try {
        return { account_id: acc.id, alias: acc.alias, keys: await pick(acc.id) };
      } catch (e: unknown) {
        const fallback = await collectLocal(acc.id).catch(() => []);
        return {
          account_id: acc.id,
          alias: acc.alias,
          keys: fallback,
          error: e instanceof Error ? e.message : "拉取失败",
        };
      }
    });
    groups.push(...results);
    return c.json(successRes({ groups, ...previewStatus }));
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "查询密钥失败";
    return c.json(errorRes(message, "upstream_error"), 502);
  }
});

/**
 * 密钥写操作
 *   action=create     新建（需 key_name，可选 ip_whitelist）
 *   action=regenerate 重置指定 key_id 的 Secret（旧 Secret 立即失效）
 *   action=delete     删除指定 key_id
 *
 * create / regenerate 的响应里带 api_secret，**当场加密落库**，之后可随时回显。
 */
app.post("/api/keys", async (c) => {
  const dbManager = c.get("db");
  let body: Record<string, unknown>;
  try {
    body = await c.req.json();
  } catch {
    return c.json(errorRes("请求体不是合法 JSON", "bad_request"), 400);
  }

  const accountId = parseInt(String(body.account_id ?? ""), 10);
  const action = String(body.action || "").trim();
  if (!Number.isFinite(accountId)) {
    return c.json(errorRes("缺少 account_id 参数", "bad_request"), 400);
  }

  try {
    const { client, alias } = await dnsheClientFor(dbManager, accountId);

    if (action === "create") {
      const keyName = String(body.key_name || "").trim();
      if (!keyName) return c.json(errorRes("缺少 key_name 参数", "bad_request"), 400);
      const ipWhitelist = String(body.ip_whitelist || "").trim();
      const res = await client.createApiKey(keyName, ipWhitelist || undefined);
      if (!res.success || !res.api_key) {
        return c.json(errorRes(res.message || "创建密钥失败", "upstream_error"), 502);
      }
      await dbManager.upsertApiKey({
        accountId,
        keyName,
        apiKey: res.api_key,
        apiSecret: res.api_secret || null,
      });
      await dbManager.writeLog("success", "operation", `账号 [${alias}] 新建了 API 密钥 [${keyName}]`);
      return c.json(successRes({
        api_key: res.api_key,
        // 同时回给前端便于立即复制；这已经是最后一次从上游拿到明文
        api_secret: res.api_secret || null,
        key_name: keyName,
        message: res.message || "创建成功",
      }));
    }

    if (action === "regenerate") {
      const keyId = parseInt(String(body.key_id ?? ""), 10);
      if (!Number.isFinite(keyId)) return c.json(errorRes("缺少 key_id 参数", "bad_request"), 400);
      const res = await client.regenerateApiKey(keyId);
      if (!res.success || !res.api_key) {
        return c.json(errorRes(res.message || "重置密钥失败", "upstream_error"), 502);
      }
      // 名称以本地登记为准（上游 regenerate 不回 key_name）
      const known = (await dbManager.listStoredApiKeys(accountId)).find((k) => k.keyId === keyId);
      await dbManager.upsertApiKey({
        accountId,
        keyId,
        keyName: known?.keyName || `key-${keyId}`,
        apiKey: res.api_key,
        apiSecret: res.api_secret || null,
      });

      // 🔴 关键一步：如果被重置的就是本账号的绑定凭据，把新 Secret 回写 accounts 表。
      //    否则面板自己还在用旧 secret 调上游，重置完就整站认证失败。
      const boundSynced = res.api_secret
        ? await dbManager.syncAccountSecretIfBound(accountId, res.api_key, res.api_secret)
        : false;

      await dbManager.writeLog(
        "warning",
        "operation",
        `账号 [${alias}] 重置了 API 密钥 [${known?.keyName || keyId}] 的 Secret（旧值已失效）` +
          (boundSynced ? "，且该密钥正是本账号的绑定凭据，已自动同步回账号配置" : "")
      );
      return c.json(successRes({
        api_key: res.api_key,
        api_secret: res.api_secret || null,
        key_name: known?.keyName || `key-${keyId}`,
        bound_synced: boundSynced,
        message: res.message || "重置成功",
      }));
    }

    // NOTE: DNSHE 上游没有改名接口（keys 只有 list/create/regenerate/delete），
    //       密钥名以 DNSHE 侧为准，本面板不再提供本地改名。

    if (action === "delete") {
      const keyId = parseInt(String(body.key_id ?? ""), 10);
      const apiKey = String(body.api_key || "").trim();
      if (!Number.isFinite(keyId)) return c.json(errorRes("缺少 key_id 参数", "bad_request"), 400);

      // key_id < 0：该密钥在上游已不存在（别处删过），本地登记是孤儿。
      // 这种情况不能再调上游删除（会拿 -1 去删而报错），只清本地即可。
      if (keyId < 0) {
        if (apiKey) await dbManager.forgetApiKey(accountId, apiKey);
        await dbManager.writeLog("info", "operation", `账号 [${alias}] 清理了一条上游已不存在的密钥本地登记`);
        return c.json(successRes({ message: "已清理本地登记" }));
      }

      const res = await client.deleteApiKey(keyId);
      if (!res.success) {
        return c.json(errorRes(res.message || "删除密钥失败", "upstream_error"), 502);
      }
      if (apiKey) await dbManager.forgetApiKey(accountId, apiKey);
      await dbManager.writeLog("warning", "operation", `账号 [${alias}] 删除了 API 密钥 [ID: ${keyId}]`);
      return c.json(successRes({ message: res.message || "删除成功" }));
    }

    return c.json(errorRes(`不支持的 action: ${action}`, "bad_request"), 400);
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "密钥操作失败";
    return c.json(errorRes(message, "upstream_error"), 502);
  }
});

/**
 * 回显某条密钥的 Secret
 *
 * 走 POST 而非 GET：Secret 不应出现在 URL / 访问日志 / referrer 里。
 * 仅当该密钥是在本面板创建或重置过（即本地登记里存了密文）才有值。
 */
app.post("/api/keys/reveal", async (c) => {
  const dbManager = c.get("db");
  let body: Record<string, unknown>;
  try {
    body = await c.req.json();
  } catch {
    return c.json(errorRes("请求体不是合法 JSON", "bad_request"), 400);
  }
  const accountId = parseInt(String(body.account_id ?? ""), 10);
  const apiKey = String(body.api_key || "").trim();
  if (!Number.isFinite(accountId) || !apiKey) {
    return c.json(errorRes("缺少 account_id 或 api_key 参数", "bad_request"), 400);
  }
  try {
    const secret = await dbManager.revealApiKeySecret(accountId, apiKey);
    if (!secret) {
      return c.json(successRes({ api_secret: null, reason: "该密钥未经本面板创建或重置，Secret 无法找回" }));
    }
    return c.json(successRes({ api_secret: secret }));
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "解密失败";
    // 典型场景：AES_KEY 被换过 ⇒ 旧密文解不开
    return c.json(errorRes(`解密失败：${message}（若是更换过 AES_KEY，旧密钥的 Secret 将无法恢复）`, "decrypt_failed"), 500);
  }
});

/**
 * POST /api/keys/backfill —— 把「已绑定账号」的凭据回填进密钥登记表
 *
 * 场景：账号是用既有的 Key/Secret 绑定的，这把密钥在 DNSHE 上真实存在，
 *      但本面板没有它的创建记录 ⇒ 密钥页误标成「未保存」。
 *      其实账号表里就存着能用的 Secret，回填一下即可，不必让用户去重置。
 * 幂等，可重复调用。
 */
app.post("/api/keys/backfill", async (c) => {
  const dbManager = c.get("db");
  try {
    const filled = await dbManager.backfillApiKeysFromAccounts();
    if (filled > 0) {
      await dbManager.writeLog("info", "operation", `已把 ${filled} 条账号绑定凭据回填进密钥登记表`);
    }
    return c.json(successRes({ filled, message: filled > 0 ? `已回填 ${filled} 条` : "无需回填" }));
  } catch (e: unknown) {
    return c.json(errorRes(e instanceof Error ? e.message : "回填失败", "backfill_failed"), 500);
  }
});

// ─────────────────────────── 2. 域名助力 ───────────────────────────
/** 逐个账号抓取「助力额度 + 配额 + 域名」，组装成快照 */
type AccountSnapshot = Record<string, unknown>;

/**
 * 构建单个账号的助力快照（state + quota + 子域名 + 助力日志）。
 *
 * 供三处复用：全量同步（fetchAssistSnapshot）、生成助力码后的单账号合并、
 * 以及「最近助力记录」的数据源（assist_logs，role=assisted 的才是我们帮别人）。
 * 内部每个上游调用各自兜底：单项失败只丢那一项，不拖垮整个账号。
 */
async function buildAccountSnapshot(
  acc: { id: number; alias: string },
  client: DNSHEClient
): Promise<AccountSnapshot> {
  const stateRes = await client.getPermanentUpgradeState();
  const state = (stateRes.state || {}) as Record<string, unknown>;

  let quota: Record<string, unknown> | null = null;
  try {
    const q = await client.getQuota();
    quota = (q.quota as unknown as Record<string, unknown>) || null;
  } catch {
    quota = null;
  }

  let subs: Array<Record<string, unknown>> = [];
  try {
    const sr = await client.listSubdomains(1, 500);
    subs = (sr.subdomains || []) as unknown as Array<Record<string, unknown>>;
  } catch {
    subs = [];
  }

  const reqMap = new Map<string, Record<string, unknown>>();
  for (const r of (state.requests as Array<Record<string, unknown>>) || []) {
    reqMap.set(String(r.domain || r.subdomain || ""), r);
  }

  return {
    account_id: acc.id,
    name: acc.alias,
    assist_required: (state.assist_required as number) ?? 5,
    helper_assist_limit: (state.helper_assist_limit as number) ?? 15,
    helper_assist_count: (state.helper_assist_count as number) ?? 0,
    helper_assist_remaining: (state.helper_assist_remaining as number) ?? 0,
    helper_limit_reached: (state.helper_limit_reached as boolean) ?? false,
    quota,
    domains: subs.map((sub) => {
      const full = String(sub.full_domain || `${sub.subdomain}.${sub.rootdomain}`);
      const req = reqMap.get(full);
      const isUpgraded = sub.never_expires === 1 || sub.status === "永久" || sub.status === "Permanent";
      return {
        id: sub.id,
        domain: full,
        status: isUpgraded ? "upgraded" : req && (req.assist_code || req.status) ? "in_progress" : "eligible",
        never_expires: sub.never_expires ?? 0,
        expires_at: sub.expires_at ?? null,
        assist_code: req ? String(req.assist_code || "") : "",
        assist_count: req ? Number(req.assist_count || 0) : 0,
        target_assists: req ? Number(req.target_assists || 5) : 5,
      };
    }),
    // 「最近助力记录」数据源：role=assisted 才是我们帮别人这条方向
    assist_logs: ((state.assist_logs as Array<Record<string, unknown>>) || [])
      .slice(0, 50)
      .map((l) => ({
        id: l.id,
        role: l.role,
        domain: l.domain,
        assist_code: l.assist_code,
        counterpart: l.counterpart,
        created_at: l.created_at,
      })),
  };
}

async function fetchAssistSnapshot(dbManager: DatabaseManager): Promise<{
  ok: boolean;
  accounts: Array<Record<string, unknown>>;
  updated_at: string;
}> {
  const allAccounts = (await dbManager.getAccounts()).filter((a) => a.provider !== "cloudflare");

  // 并行拉取（每账号 3 个上游请求）。DNSHE 限 30 次/分钟，错开 150ms/账号
  // 把 18 个请求摊开成 ~1s 的窗口，既比旧串行版快 5 倍多，又不至于瞬时打满限额。
  const accounts: Array<Record<string, unknown>> = await Promise.all(
    allAccounts.map(async (acc, i) => {
      if (i > 0) await new Promise((r) => setTimeout(r, i * 150));
      try {
        const { client } = await dnsheClientFor(dbManager, acc.id);
        return await buildAccountSnapshot(acc, client);
      } catch (e: unknown) {
        return {
          account_id: acc.id,
          name: acc.alias,
          error: e instanceof Error ? e.message : "拉取失败",
          domains: [],
        };
      }
    })
  );

  return { ok: true, accounts, updated_at: new Date().toISOString() };
}

/** GET /api/assist/status —— 读 D1 快照（0 次上游请求，0 次 KV 写入） */
app.get("/api/assist/status", async (c) => {
  const dbManager = c.get("db");
  try {
    const raw = await readAssistBlob(dbManager, c.env.ASSIST_KV, ASSIST_SNAPSHOT_KEY);
    if (!raw) {
      return c.json(successRes({ cached: false, accounts: [], updated_at: null, hint: "尚无缓存，请点「同步 DNSHE」" }));
    }
    const snap = JSON.parse(raw);
    const histRaw = await readAssistBlob(dbManager, c.env.ASSIST_KV, ASSIST_HISTORY_KEY);
    return c.json(successRes({
      cached: true,
      accounts: snap.accounts || [],
      updated_at: snap.updated_at || null,
      history: histRaw ? JSON.parse(histRaw) : [],
    }));
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "读取缓存失败";
    return c.json(errorRes(message, "db_error"), 500);
  }
});

/** POST /api/assist/sync —— 从 DNSHE 权威拉全量覆盖快照（写入 D1，零 KV 写入） */
app.post("/api/assist/sync", async (c) => {
  const dbManager = c.get("db");
  try {
    const snap = await fetchAssistSnapshot(dbManager);
    const failed = snap.accounts.filter((a) => a.error);

    // 有账号失败时合并旧快照，避免把好数据一起覆盖掉
    if (failed.length > 0) {
      const oldRaw = await readAssistBlob(dbManager, c.env.ASSIST_KV, ASSIST_SNAPSHOT_KEY);
      if (oldRaw) {
        const old = JSON.parse(oldRaw);
        snap.accounts = snap.accounts.map((a) => {
          if (!a.error) return a;
          const prev = (old.accounts || []).find((o: Record<string, unknown>) => o.name === a.name);
          return prev || a;
        });
      }
    }

    await writeAssistBlob(dbManager, ASSIST_SNAPSHOT_KEY, JSON.stringify(snap));
    await dbManager.writeLog(
      failed.length > 0 ? "warning" : "success",
      "sync",
      `域名助力快照已同步：${snap.accounts.length} 个账号${failed.length > 0 ? `（${failed.length} 个失败，已保留旧数据）` : ""}`
    );
    return c.json(successRes({ cached: false, partial: failed.length > 0, ...snap }));
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "同步失败";
    return c.json(errorRes(message, "upstream_error"), 502);
  }
});

/** POST /api/assist/create —— 为域名生成助力码 */
app.post("/api/assist/create", async (c) => {
  const dbManager = c.get("db");
  let body: Record<string, unknown>;
  try {
    body = await c.req.json();
  } catch {
    return c.json(errorRes("请求体不是合法 JSON", "bad_request"), 400);
  }
  const accountId = parseInt(String(body.account_id ?? ""), 10);
  const subdomainId = parseInt(String(body.subdomain_id ?? ""), 10);
  if (!Number.isFinite(accountId) || !Number.isFinite(subdomainId)) {
    return c.json(errorRes("缺少 account_id 或 subdomain_id 参数", "bad_request"), 400);
  }
  try {
    const { client, alias } = await dnsheClientFor(dbManager, accountId);
    const res = await client.createUpgradeCode(subdomainId);
    if (!res.success) {
      return c.json(errorRes(res.message || "生成助力码失败", "upstream_error"), 502);
    }
    await dbManager.writeLog("success", "operation", `账号 [${alias}] 为子域名 ${subdomainId} 生成了助力码`);

    // 生成后立刻重拉这一个账号（2~3 个请求，秒级）并合并回 D1 快照（零 KV 写入）
    let assistCode = "";
    try {
      const acc = (await dbManager.getAccounts()).find((a) => a.id === accountId);
      if (acc) {
        const fresh = await buildAccountSnapshot(acc, client);
        const rawOld = await readAssistBlob(dbManager, c.env.ASSIST_KV, ASSIST_SNAPSHOT_KEY);
        const snap = rawOld ? JSON.parse(rawOld) : { accounts: [], updated_at: "" };
        const list = (snap.accounts || []) as Array<Record<string, unknown>>;
        const idx = list.findIndex((a) => Number(a.account_id) === Number(fresh.account_id));
        if (idx >= 0) list[idx] = fresh;
        else list.push(fresh);
        snap.accounts = list;
        snap.updated_at = new Date().toISOString();
        await writeAssistBlob(dbManager, ASSIST_SNAPSHOT_KEY, JSON.stringify(snap));
        const full = ((fresh.domains as Array<Record<string, unknown>>) || []).find(
          (d) => Number(d.id) === subdomainId
        );
        assistCode = full ? String(full.assist_code || "") : "";
      }
    } catch (e) {
      console.error("生成助力码后合并快照失败:", e);
    }
    return c.json(successRes({
      message: res.message || "助力码生成成功",
      assist_code: assistCode,
      data: res.data || res.state || {},
    }));
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "生成助力码失败";
    return c.json(errorRes(message, "upstream_error"), 502);
  }
});

/**
 * POST /api/assist/assist —— 用好友助力码触发助力
 *
 * 按剩余额度从高到低取前 max_accounts 个，跳过已助力过该码的账号，
 * 并按 exclude_account_ids 剔除用户在前端确认弹窗里取消勾选的账号
 * （自己的号给自家域名助力必然失败，用户有权先把它划掉）。
 * 成功后写助力记录并从上游刷新快照。
 */
app.post("/api/assist/assist", async (c) => {
  const dbManager = c.get("db");
  let body: Record<string, unknown>;
  try {
    body = await c.req.json();
  } catch {
    return c.json(errorRes("请求体不是合法 JSON", "bad_request"), 400);
  }

  const assistCode = String(body.assist_code || "").trim().toUpperCase();
  if (!/^[A-Z0-9]{6,16}$/.test(assistCode)) {
    return c.json(errorRes("助力码格式不正确（6-16 位字母数字）", "bad_request"), 400);
  }

  // 前端确认弹窗里被取消勾选的账号 —— 必须真的从候选里去掉，
  // 否则弹窗上写着「共消耗 4 次」，后端却仍然去助力了被勾掉的那个账号。
  const excludeIds = new Set(
    (Array.isArray(body.exclude_account_ids) ? body.exclude_account_ids : [])
      .map((x) => parseInt(String(x), 10))
      .filter((n) => Number.isFinite(n))
  );
  const maxAccounts = Math.min(Math.max(parseInt(String(body.max_accounts ?? 5), 10) || 5, 1), 15);

  try {
    const allAccounts = (await dbManager.getAccounts())
      .filter((a) => a.provider !== "cloudflare")
      .filter((a) => !excludeIds.has(a.id));

    // 1. 并行探各账号的助力余额与「是否已助力过该码」（串行 + 300ms 间隔时 6 个账号要 10 秒以上）
    const usable: Array<{ accountId: number; alias: string; client: DNSHEClient; remaining: number; alreadyHelped: boolean }> = [];
    const probes = await Promise.all(
      allAccounts.map(async (acc) => {
        try {
          const { client } = await dnsheClientFor(dbManager, acc.id);
          const st = await client.getPermanentUpgradeState();
          const state = (st.state || {}) as Record<string, unknown>;
          const logs = (state.assist_logs as Array<Record<string, unknown>>) || [];
          return {
            accountId: acc.id,
            alias: acc.alias,
            client,
            remaining: Number(state.helper_assist_remaining ?? 0),
            alreadyHelped: logs.some(
              (l) => l.role === "assisted" && String(l.assist_code || "").toUpperCase() === assistCode
            ),
          };
        } catch {
          return null; // 单个账号探测失败不影响其余账号
        }
      })
    );
    usable.push(...probes.filter((x): x is NonNullable<typeof x> => x !== null));

    if (usable.length === 0) {
      return c.json(errorRes("所有账号查询助力状态失败", "upstream_error"), 502);
    }

    // 2. 按余额从高到低依次助力
    usable.sort((a, b) => b.remaining - a.remaining);
    const results: Array<{ name: string; ok: boolean; message: string }> = [];
    let totalSuccess = 0;

    // 2. 按余额从高到低取前 N 个候选，**并行**助力（每个账号相互独立，串行 5 个要 10 秒+）
    const candidates = usable
      .filter((u) => u.remaining > 0 && !u.alreadyHelped)
      .slice(0, maxAccounts);
    const skipped = usable.filter((u) => u.remaining <= 0 || u.alreadyHelped);
    for (const u of skipped) {
      results.push({
        name: u.alias,
        ok: false,
        message: u.remaining <= 0 ? "助力次数已用完" : "已助力过该助力码",
      });
    }

    const attempts = await Promise.all(
      candidates.map(async (u) => {
        try {
          const res = await u.client.assistByCode(assistCode);
          const ok = !!res.success;
          return {
            name: u.alias,
            ok,
            message: ok ? res.message || "助力成功" : res.message || res.error || "助力失败",
          };
        } catch (e: unknown) {
          return { name: u.alias, ok: false, message: e instanceof Error ? e.message : "助力失败" };
        }
      })
    );
    results.push(...attempts);
    // 结果按「成功在前」展示，成功数按实际计数
    results.sort((a, b) => Number(b.ok) - Number(a.ok));
    totalSuccess = results.filter((r) => r.ok).length;

    // 3. 记一条助力历史（写入 D1，零 KV 写入）
    if (totalSuccess > 0) {
      try {
        const raw = await readAssistBlob(dbManager, c.env.ASSIST_KV, ASSIST_HISTORY_KEY);
        const history: Array<Record<string, unknown>> = raw ? JSON.parse(raw) : [];
        const prev = history.filter((h) => String(h.assist_code || "").toUpperCase() === assistCode);
        const kept = history.filter((h) => String(h.assist_code || "").toUpperCase() !== assistCode);
        kept.push({
          ts: new Date().toISOString(),
          assist_code: assistCode,
          count: prev.reduce((s, h) => s + Number(h.count || 0), 0) + totalSuccess,
          accounts: results.filter((r) => r.ok).map((r) => r.name),
        });
        await writeAssistBlob(dbManager, ASSIST_HISTORY_KEY, JSON.stringify(kept.slice(-200)));
      } catch (e) {
        console.error("写入助力历史失败:", e);
      }
    }

    await dbManager.writeLog(
      totalSuccess > 0 ? "success" : "warning",
      "operation",
      `好友助力码 ${assistCode}：${totalSuccess} 个账号助力成功 / 共尝试 ${results.length} 个`
    );

    return c.json(successRes({ assist_code: assistCode, total_success: totalSuccess, results }));
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "助力失败";
    return c.json(errorRes(message, "upstream_error"), 502);
  }
});

/**
 * POST /api/assist/cancel —— 撤销助力申请（permanent_upgrade/cancel）
 */
app.post("/api/assist/cancel", async (c) => {
  const dbManager = c.get("db");
  let body: Record<string, unknown>;
  try {
    body = await c.req.json();
  } catch {
    return c.json(errorRes("请求体不是合法 JSON", "bad_request"), 400);
  }
  const accountId = parseInt(String(body.account_id ?? ""), 10);
  const giftId = parseInt(String(body.gift_id ?? ""), 10);
  if (!Number.isFinite(accountId) || !Number.isFinite(giftId)) {
    return c.json(errorRes("缺少 account_id 或 gift_id 参数", "bad_request"), 400);
  }
  try {
    const { client, alias } = await dnsheClientFor(dbManager, accountId);
    const res = await client.cancelUpgradeRequest(giftId);
    if (!res.success) {
      // 官方对"非 pending / 非本人发起"会拒绝；把上游原文带回去，别吞成一句失败
      return c.json(errorRes(res.message || "撤销助力码失败", "upstream_error"), 502);
    }
    await dbManager.writeLog("success", "operation", `账号 [${alias}] 撤销了助力码 #${giftId}`);
    return c.json(successRes({ message: res.message || "助力码已撤销" }));
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "撤销助力码失败";
    return c.json(errorRes(message, "upstream_error"), 502);
  }
});

// ─────────────────────────── 2.45 域名转赠（Domain Gifts）───────────────────────────

/** 提取上游 gifts/initiate / accept 返回中的常用字段（兼容 data 包装与平铺格式） */
function pickGiftPayload(res: Record<string, unknown>) {
  const data = (res.data && typeof res.data === "object" ? res.data : res) as Record<string, unknown>;
  const giftIdRaw = data.gift_id ?? res.gift_id ?? data.id;
  const subIdRaw = data.subdomain_id ?? res.subdomain_id;
  return {
    gift_id: giftIdRaw !== undefined && giftIdRaw !== null && Number.isFinite(Number(giftIdRaw)) ? Number(giftIdRaw) : null,
    subdomain_id: subIdRaw !== undefined && subIdRaw !== null && Number.isFinite(Number(subIdRaw)) ? Number(subIdRaw) : null,
    full_domain: String(data.full_domain ?? res.full_domain ?? "").trim(),
    code: String(data.code ?? res.code ?? "").trim(),
    expires_at: String(data.expires_at ?? res.expires_at ?? "").trim(),
  };
}

/** GET /api/gifts —— 列出指定或全部 DNSHE 账号的域名转赠记录 */
app.get("/api/gifts", async (c) => {
  const dbManager = c.get("db");
  const accountIdParam = c.req.query("account_id");
  const allAccounts = (await dbManager.getAccounts()).filter((a) => a.provider !== "cloudflare");
  const targetAccounts = accountIdParam && accountIdParam !== "all"
    ? allAccounts.filter((a) => String(a.id) === String(accountIdParam))
    : allAccounts;

  if (accountIdParam && accountIdParam !== "all" && targetAccounts.length === 0) {
    return c.json(errorRes("未找到对应的 DNSHE 账号", "not_found"), 404);
  }

  const groups = await Promise.all(
    targetAccounts.map(async (acc, i) => {
      if (i > 0) await new Promise((r) => setTimeout(r, i * 120));
      try {
        const { client } = await dnsheClientFor(dbManager, acc.id);
        const res = await client.listGifts();
        const gifts = Array.isArray(res.gifts) ? res.gifts : [];
        return {
          account_id: acc.id,
          alias: acc.alias,
          count: res.count ?? gifts.length,
          gifts,
        };
      } catch (e: unknown) {
        return {
          account_id: acc.id,
          alias: acc.alias,
          count: 0,
          gifts: [],
          error: e instanceof Error ? e.message : "读取转赠记录失败",
        };
      }
    })
  );

  return c.json(successRes({ accounts: groups }));
});

/** POST /api/domains/:id/gift-initiate —— 为自有域名生成转赠接收码 */
app.post("/api/domains/:id/gift-initiate", async (c) => {
  const dbManager = c.get("db");
  const domainId = parseInt(c.req.param("id"), 10);
  if (!Number.isInteger(domainId) || domainId <= 0) {
    return c.json(errorRes("无效的域名 ID", "bad_request"), 400);
  }
  const domainInfo = await dbManager.getDomainById(domainId);
  if (!domainInfo) {
    return c.json(errorRes("未找到域名记录", "not_found"), 404);
  }
  try {
    const { client, alias } = await dbManager.getClientForAccount(domainInfo.account_id);
    if (!(client instanceof DNSHEClient)) {
      return c.json(errorRes("仅 DNSHE 账号域名支持发起转赠", "not_supported"), 400);
    }
    const res = await client.initiateGift(domainId);
    const payload = pickGiftPayload(res as unknown as Record<string, unknown>);
    if (!payload.code) {
      return c.json(errorRes(res.message || "上游未返回转赠接收码", "upstream_error"), 502);
    }
    await dbManager.writeLog(
      "success",
      "operation",
      `账号 [${alias}] 为域名 [${payload.full_domain || domainInfo.full_domain}] 生成了转赠接收码 (gift_id: ${payload.gift_id ?? "未知"})`
    );
    return c.json(successRes({
      message: res.message || "转赠接收码已生成",
      gift_id: payload.gift_id,
      subdomain_id: payload.subdomain_id ?? domainId,
      full_domain: payload.full_domain || domainInfo.full_domain,
      code: payload.code,
      expires_at: payload.expires_at,
      account_id: domainInfo.account_id,
      account_alias: alias,
    }));
  } catch (e: unknown) {
    if (e instanceof DNSHEApiError) {
      const translated = translateUpstreamError(e.message, e.code);
      const failure = accountBindingFailure(e);
      await dbManager.writeLog("warning", "operation", `生成转赠码失败 [${domainInfo.full_domain}]：${translated.message}`, e.diagnostic);
      return c.json({ ...errorRes(translated.message, translated.errorCode), ...(e.diagnostic ? { upstream: e.diagnostic } : {}) }, failure.status);
    }
    return c.json(errorRes(e instanceof Error ? e.message : "生成转赠接收码失败", "upstream_error"), 502);
  }
});

/** POST /api/domains/:id/gift-transfer —— 一键站内转赠（源号生成码 → 目标号接收） */
app.post("/api/domains/:id/gift-transfer", async (c) => {
  const dbManager = c.get("db");
  const domainId = parseInt(c.req.param("id"), 10);
  if (!Number.isInteger(domainId) || domainId <= 0) {
    return c.json(errorRes("无效的域名 ID", "bad_request"), 400);
  }
  let body: Record<string, unknown>;
  try {
    body = await c.req.json();
  } catch {
    return c.json(errorRes("请求体不是合法 JSON", "bad_request"), 400);
  }
  const targetAccountId = parseInt(String(body.target_account_id ?? ""), 10);
  if (!Number.isInteger(targetAccountId) || targetAccountId <= 0) {
    return c.json(errorRes("请选择接收转赠的目标 DNSHE 账号", "bad_request"), 400);
  }

  const domainInfo = await dbManager.getDomainById(domainId);
  if (!domainInfo) {
    return c.json(errorRes("未找到源域名记录", "not_found"), 404);
  }
  if (targetAccountId === domainInfo.account_id) {
    return c.json(errorRes("不能将域名转赠给当前所在账号，请选择其他 DNSHE 账号", "bad_request"), 400);
  }

  let sourceClient: DNSHEClient;
  let sourceAlias: string;
  let targetClient: DNSHEClient;
  let targetAlias: string;
  try {
    const src = await dbManager.getClientForAccount(domainInfo.account_id);
    if (!(src.client instanceof DNSHEClient)) {
      return c.json(errorRes("仅 DNSHE 账号域名支持发起转赠", "not_supported"), 400);
    }
    sourceClient = src.client;
    sourceAlias = src.alias;

    const dst = await dbManager.getClientForAccount(targetAccountId);
    if (!(dst.client instanceof DNSHEClient)) {
      return c.json(errorRes("接收转赠的目标必须是 DNSHE 账号", "not_supported"), 400);
    }
    targetClient = dst.client;
    targetAlias = dst.alias;
  } catch (e: unknown) {
    return c.json(errorRes(e instanceof Error ? e.message : "读取源或目标账号失败", "bad_request"), 400);
  }

  // 1. 接收前先校验目标账号实时配额，用尽时不发起第一步生成码，避免产生无用 pending 转赠单
  try {
    const quotaRes = await targetClient.getQuota(8000);
    const quota = quotaRes.quota;
    const amount = (value: unknown) => (typeof value === "number" || (typeof value === "string" && value.trim()))
      && Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : null;
    const used = amount(quota?.used);
    const total = amount(quota?.total);
    const available = amount(quota?.available) ?? (used !== null && total !== null ? Math.max(0, total - used) : null);
    if (!quotaRes.success || available === null) {
      await dbManager.saveAccountQuota(targetAccountId, targetAlias, { error: "配额响应不完整" });
      return c.json(errorRes("暂时无法确认目标账号配额，请刷新配额后重试，或先单独生成接收码", "quota_unavailable"), 502);
    }
    await dbManager.saveAccountQuota(targetAccountId, targetAlias, { ...quota });
    if (available <= 0) {
      return c.json(errorRes(`目标账号 [${targetAlias}] 配额已用尽，无法接收转赠域名`, "quota_exceeded"), 400);
    }
  } catch (e: unknown) {
    if (e instanceof DNSHEApiError) {
      const failure = accountBindingFailure(e);
      return c.json({ ...errorRes(`核实目标账号配额失败：${translateUpstreamError(e.message, e.code).message}`, e.code), ...(e.diagnostic ? { upstream: e.diagnostic } : {}) }, failure.status);
    }
    return c.json(errorRes("核实目标账号配额失败，请稍后重试", "quota_unavailable"), 502);
  }

  // 2. 第一步：源账号生成接收码
  let giftPayload: ReturnType<typeof pickGiftPayload>;
  try {
    const initRes = await sourceClient.initiateGift(domainId);
    giftPayload = pickGiftPayload(initRes as unknown as Record<string, unknown>);
    if (!giftPayload.code) {
      return c.json(errorRes(initRes.message || "生成转赠接收码失败", "upstream_error"), 502);
    }
  } catch (e: unknown) {
    if (e instanceof DNSHEApiError) {
      const translated = translateUpstreamError(e.message, e.code);
      const failure = accountBindingFailure(e);
      await dbManager.writeLog("warning", "operation", `一键转赠生成码失败 [${domainInfo.full_domain}]：${translated.message}`, e.diagnostic);
      return c.json({ ...errorRes(translated.message, translated.errorCode), ...(e.diagnostic ? { upstream: e.diagnostic } : {}) }, failure.status);
    }
    return c.json(errorRes(e instanceof Error ? e.message : "生成转赠接收码失败", "upstream_error"), 502);
  }

  const fullDomain = giftPayload.full_domain || domainInfo.full_domain;

  // 3. 第二步：目标账号接收转赠（若失败，必须保留并返回第一步的 code 和 gift_id！）
  try {
    const acceptRes = await targetClient.acceptGift(giftPayload.code);
    const accepted = pickGiftPayload(acceptRes as unknown as Record<string, unknown>);
    const targetSubId = accepted.subdomain_id ?? domainId;

    if (targetSubId !== domainId) {
      await dbManager.deleteDomainFromCache(domainId);
    }
    let cacheSync: "synced" | "pending" = "pending";
    try {
      cacheSync = await cacheNewlyRegisteredDomain(dbManager, targetClient, targetAccountId, targetSubId, fullDomain);
    } catch (e) {
      console.error("站内转赠后同步目标域名缓存失败:", e);
    }
    if (cacheSync === "pending") {
      await dbManager.upsertDomain(targetAccountId, {
        id: targetSubId,
        subdomain: domainInfo.subdomain,
        rootdomain: domainInfo.rootdomain,
        full_domain: fullDomain,
        status: domainInfo.status,
        created_at: domainInfo.created_at,
        expires_at: domainInfo.expires_at,
        has_dns: domainInfo.has_dns,
        dns_provider: domainInfo.dns_provider ?? undefined,
        provider_account_id: domainInfo.provider_account_id,
        remote_id: domainInfo.remote_id,
      });
      c.executionCtx.waitUntil(
        cacheNewlyRegisteredDomain(dbManager, targetClient, targetAccountId, targetSubId, fullDomain)
          .catch((err) => console.error("后台重试转赠缓存同步失败:", err))
      );
    }

    await Promise.allSettled([
      dbManager.refreshAccountQuotaCache(domainInfo.account_id, sourceAlias),
      dbManager.refreshAccountQuotaCache(targetAccountId, targetAlias),
    ]);

    await dbManager.writeLog(
      "success",
      "operation",
      `站内一键转赠完成：[${fullDomain}] 已从 [${sourceAlias}] 过户到 [${targetAlias}]`
    );

    return c.json(successRes({
      message: `域名 [${fullDomain}] 已成功转赠至 [${targetAlias}]`,
      transfer_completed: true,
      gift_id: accepted.gift_id ?? giftPayload.gift_id,
      code: giftPayload.code,
      full_domain: fullDomain,
      subdomain_id: targetSubId,
      from_account_id: domainInfo.account_id,
      from_alias: sourceAlias,
      to_account_id: targetAccountId,
      to_alias: targetAlias,
      cache_sync: cacheSync,
    }));
  } catch (e: unknown) {
    const rawMsg = e instanceof DNSHEApiError ? translateUpstreamError(e.message, e.code).message : (e instanceof Error ? e.message : "接收转赠失败");
    await dbManager.writeLog(
      "warning",
      "operation",
      `站内转赠半完成 [${fullDomain}]：源账号 [${sourceAlias}] 已生成接收码，但目标账号 [${targetAlias}] 接收失败：${rawMsg}`
    );
    const statusCode = e instanceof DNSHEApiError ? accountBindingFailure(e).status : 502;
    return c.json({
      ...errorRes(`接收码已生成，但目标账号 [${targetAlias}] 接收失败：${rawMsg}`, "gift_accept_failed"),
      partial_created: true,
      gift_id: giftPayload.gift_id,
      code: giftPayload.code,
      full_domain: fullDomain,
      expires_at: giftPayload.expires_at,
      from_account_id: domainInfo.account_id,
      from_alias: sourceAlias,
      to_account_id: targetAccountId,
      to_alias: targetAlias,
    }, statusCode);
  }
});

/** POST /api/gifts/accept —— 使用接收码认领转赠域名到指定账号 */
app.post("/api/gifts/accept", async (c) => {
  const dbManager = c.get("db");
  let body: Record<string, unknown>;
  try {
    body = await c.req.json();
  } catch {
    return c.json(errorRes("请求体不是合法 JSON", "bad_request"), 400);
  }
  const accountId = parseInt(String(body.account_id ?? ""), 10);
  const code = String(body.code || "").trim().toUpperCase();
  if (!Number.isInteger(accountId) || accountId <= 0) {
    return c.json(errorRes("请选择要接收域名的 DNSHE 账号", "bad_request"), 400);
  }
  if (!/^[A-Z0-9_-]{6,48}$/.test(code)) {
    return c.json(errorRes("转赠接收码格式不正确", "bad_request"), 400);
  }

  try {
    const { client, alias } = await dnsheClientFor(dbManager, accountId);
    const res = await client.acceptGift(code);
    const accepted = pickGiftPayload(res as unknown as Record<string, unknown>);
    const fullDomain = accepted.full_domain;

    // 若该域名原本也在本面板其他 DNSHE 账号缓存里，顺便清理旧归属记录并刷新源号配额
    if (fullDomain) {
      const existing = await dbManager.getDomains(fullDomain, "", undefined, "dnshe");
      const oldRows = existing.filter(
        (d) => d.full_domain.toLowerCase() === fullDomain.toLowerCase()
          && d.account_id !== accountId
      );
      for (const old of oldRows) {
        await dbManager.deleteDomainFromCache(old.id);
        await dbManager.refreshAccountQuotaCache(old.account_id, old.account_alias || String(old.account_id)).catch(() => undefined);
      }
    }

    let cacheSync: "synced" | "pending" = "pending";
    if (fullDomain || accepted.subdomain_id !== null) {
      try {
        cacheSync = await cacheNewlyRegisteredDomain(dbManager, client, accountId, accepted.subdomain_id ?? undefined, fullDomain);
      } catch (e) {
        console.error("接收转赠后缓存新域名失败:", e);
      }
      if (cacheSync === "pending") {
        c.executionCtx.waitUntil(
          cacheNewlyRegisteredDomain(dbManager, client, accountId, accepted.subdomain_id ?? undefined, fullDomain)
            .catch((err) => console.error("后台重试接收转赠缓存同步失败:", err))
        );
      }
    }

    await dbManager.refreshAccountQuotaCache(accountId, alias).catch(() => undefined);
    await dbManager.writeLog("success", "operation", `账号 [${alias}] 接收了转赠域名 [${fullDomain || code}]`);

    return c.json(successRes({
      message: res.message || `已成功接收域名 ${fullDomain || ""}`.trim(),
      gift_id: accepted.gift_id,
      subdomain_id: accepted.subdomain_id,
      full_domain: fullDomain,
      account_id: accountId,
      account_alias: alias,
      cache_sync: cacheSync,
    }));
  } catch (e: unknown) {
    if (e instanceof DNSHEApiError) {
      const translated = translateUpstreamError(e.message, e.code);
      const failure = accountBindingFailure(e);
      await dbManager.writeLog("warning", "operation", `接收转赠失败：${translated.message}`, e.diagnostic);
      return c.json({ ...errorRes(translated.message, translated.errorCode), ...(e.diagnostic ? { upstream: e.diagnostic } : {}) }, failure.status);
    }
    return c.json(errorRes(e instanceof Error ? e.message : "接收转赠失败", "upstream_error"), 502);
  }
});

/** POST /api/gifts/cancel —— 撤销本人发起且仍处于 pending 状态的域名转赠 */
app.post("/api/gifts/cancel", async (c) => {
  const dbManager = c.get("db");
  let body: Record<string, unknown>;
  try {
    body = await c.req.json();
  } catch {
    return c.json(errorRes("请求体不是合法 JSON", "bad_request"), 400);
  }
  const accountId = parseInt(String(body.account_id ?? ""), 10);
  const giftId = parseInt(String(body.gift_id ?? ""), 10);
  if (!Number.isInteger(accountId) || accountId <= 0 || !Number.isInteger(giftId) || giftId <= 0) {
    return c.json(errorRes("缺少有效的 account_id 或 gift_id 参数", "bad_request"), 400);
  }
  try {
    const { client, alias } = await dnsheClientFor(dbManager, accountId);
    const res = await client.cancelGift(giftId);
    const info = pickGiftPayload(res as unknown as Record<string, unknown>);
    await dbManager.writeLog("success", "operation", `账号 [${alias}] 撤销了域名转赠 #${giftId}${info.full_domain ? ` (${info.full_domain})` : ""}`);
    return c.json(successRes({
      message: res.message || "转赠已撤销",
      gift_id: info.gift_id ?? giftId,
      full_domain: info.full_domain,
    }));
  } catch (e: unknown) {
    if (e instanceof DNSHEApiError) {
      const translated = translateUpstreamError(e.message, e.code);
      const failure = accountBindingFailure(e);
      return c.json({ ...errorRes(translated.message, translated.errorCode), ...(e.diagnostic ? { upstream: e.diagnostic } : {}) }, failure.status);
    }
    return c.json(errorRes(e instanceof Error ? e.message : "撤销转赠失败", "upstream_error"), 502);
  }
});

// ─────────────────────────── 2.5 动态 DNS（DDNS） ───────────────────────────

/**
 * DDNS 绑定存储：一个加密的 app setting（`ddns_bindings`）存 JSON 数组。
 *
 * 为什么不用 KV：KV 不加密，而 DDNS 令牌等于"能改这条记录 IP 的钥匙"，
 * 必须和 API Secret 一样加密落库（db.ts 已把 ddns_bindings 加进敏感键）。
 */
const DDNS_BINDINGS_KEY = "ddns_bindings";

interface DdnsBinding {
  id: string;
  account_id: number;
  label: string;        // 用户起的名字，如「家里宽带」
  domain: string;       // 完整域名，如 home.de5.net
  record_type: "A" | "AAAA";
  token: string;        // DNSHE 控制台为这条记录单独签发的 DDNS 令牌
  created_at: string;
  last_ip?: string;
  last_status?: string; // good / nochg / 错误信息
  last_at?: string;
}

async function readDdnsBindings(dbManager: DatabaseManager): Promise<DdnsBinding[]> {
  const cfg = await dbManager.getAllAppSettings();
  const raw = cfg[DDNS_BINDINGS_KEY];
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? (arr as DdnsBinding[]) : [];
  } catch {
    return [];
  }
}

/** 返回给前端的视图：令牌一律脱敏，只回掩码 */
const maskToken = (t: string) => (t.length <= 6 ? "******" : `${t.slice(0, 4)}…${t.slice(-4)}`);

/**
 * GET /api/ddns —— 列出 DDNS 绑定（令牌脱敏）
 */
app.get("/api/ddns", async (c) => {
  const dbManager = c.get("db");
  try {
    const list = await readDdnsBindings(dbManager);
    return c.json(
      successRes({
        bindings: list.map((b) => ({ ...b, token: maskToken(b.token) })),
      })
    );
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "读取 DDNS 绑定失败";
    return c.json(errorRes(message), 400);
  }
});

/**
 * POST /api/ddns —— 新增 DDNS 绑定
 *
 * body: { account_id, label, domain, record_type, token }
 * 令牌由用户在 DNSHE 控制台「域名管理 → DDNS」为某条 A/AAAA 记录单独创建，
 * 粘贴进来后面板只负责代管与触发更新，不替用户生成。
 */
app.post("/api/ddns", async (c) => {
  const dbManager = c.get("db");
  let body: Record<string, unknown>;
  try {
    body = await c.req.json();
  } catch {
    return c.json(errorRes("请求体不是合法 JSON", "bad_request"), 400);
  }
  const accountId = parseInt(String(body.account_id ?? ""), 10);
  const label = String(body.label ?? "").trim();
  const domain = String(body.domain ?? "").trim();
  const recordType = String(body.record_type ?? "A").toUpperCase();
  const token = String(body.token ?? "").trim();
  if (!Number.isFinite(accountId) || !domain || !token) {
    return c.json(errorRes("缺少 account_id / domain / token", "bad_request"), 400);
  }
  if (recordType !== "A" && recordType !== "AAAA") {
    return c.json(errorRes("record_type 只能是 A 或 AAAA", "bad_request"), 400);
  }
  try {
    const list = await readDdnsBindings(dbManager);
    const binding: DdnsBinding = {
      id: `ddns_${Date.now().toString(36)}`,
      account_id: accountId,
      label: label || domain,
      domain,
      record_type: recordType as "A" | "AAAA",
      token,
      created_at: new Date().toISOString(),
    };
    list.push(binding);
    await dbManager.setAppSetting(DDNS_BINDINGS_KEY, JSON.stringify(list));
    await dbManager.writeLog("success", "operation", `新增 DDNS 绑定：${domain}（${recordType}）`);
    return c.json(successRes({ binding: { ...binding, token: maskToken(token) } }));
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "保存 DDNS 绑定失败";
    return c.json(errorRes(message), 400);
  }
});

/**
 * DELETE /api/ddns/:id —— 删除绑定（连带删掉令牌）
 */
app.delete("/api/ddns/:id", async (c) => {
  const dbManager = c.get("db");
  const id = c.req.param("id");
  try {
    const list = await readDdnsBindings(dbManager);
    const target = list.find((b) => b.id === id);
    if (!target) return c.json(errorRes("绑定不存在", "not_found"), 404);
    await dbManager.setAppSetting(
      DDNS_BINDINGS_KEY,
      JSON.stringify(list.filter((b) => b.id !== id))
    );
    await dbManager.writeLog("success", "operation", `删除 DDNS 绑定：${target.domain}`);
    return c.json(successRes({ message: "已删除" }));
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "删除 DDNS 绑定失败";
    return c.json(errorRes(message), 400);
  }
});

/**
 * POST /api/ddns/:id/update —— 立即触发一次更新
 *
 * body 可选 { ip }：不传则用请求来源 IP（上游行为）。
 * 返回上游的 status / changed / ip，前端据此显示「已变更 / 无变化」。
 */
app.post("/api/ddns/:id/update", async (c) => {
  const dbManager = c.get("db");
  const id = c.req.param("id");
  let body: Record<string, unknown> = {};
  try {
    body = await c.req.json().catch(() => ({})) as Record<string, unknown>;
  } catch {
    /* 无 body 也允许 */
  }
  const ip = String(body.ip ?? "").trim();
  try {
    const list = await readDdnsBindings(dbManager);
    const target = list.find((b) => b.id === id);
    if (!target) return c.json(errorRes("绑定不存在", "not_found"), 404);

    // 用该绑定所属账号的 DNSHEClient 发起；鉴权头在客户端内被替换成 DDNS 令牌
    const { client } = await dnsheClientFor(dbManager, target.account_id);
    const res = await client.updateDdns(target.token, ip || undefined);
    const ok = !!res.success;
    target.last_status = ok ? String(res.status || "ok") : res.message || "失败";
    target.last_ip = ok && res.ip ? String(res.ip) : target.last_ip;
    target.last_at = new Date().toISOString();
    await dbManager.setAppSetting(DDNS_BINDINGS_KEY, JSON.stringify(list));

    await dbManager.writeLog(
      ok ? "success" : "warning",
      "operation",
      `DDNS 更新 ${target.domain}：${target.last_status}${target.last_ip ? `，当前 IP ${target.last_ip}` : ""}`
    );
    if (!ok) return c.json(errorRes(res.message || "DDNS 更新失败", "upstream_error"), 502);
    return c.json(
      successRes({
        status: res.status,
        changed: !!res.changed,
        ip: res.ip,
        message: res.status === "good" ? "地址已变更" : "无变化（nochg）",
      })
    );
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "DDNS 更新失败";
    return c.json(errorRes(message, "upstream_error"), 502);
  }
});

/**
 * GET /api/ddns/:id/script?type=curl|powershell|synology|openwrt
 *
 * 「简化前端操作」的关键：用户不用自己拼命令。生成**可直接粘贴**的设备侧脚本，
 * 令牌从服务端注入（脱敏返回给页面，脚本里的真令牌由后端填）。
 */
app.get("/api/ddns/:id/script", async (c) => {
  const dbManager = c.get("db");
  const id = c.req.param("id");
  const type = (c.req.query("type") || "curl").toLowerCase();
  const list = await readDdnsBindings(dbManager);
  const b = list.find((x) => x.id === id);
  if (!b) return c.json(errorRes("绑定不存在", "not_found"), 404);
  const url = "https://api005.dnshe.com/index.php?m=domain_hub&endpoint=ddns&action=update";

  let script = "";
  let filename = `ddns-${b.domain}.sh`;
  if (type === "powershell") {
    filename = `ddns-${b.domain}.ps1`;
    script = [
      "# DDNS 更新：" + b.domain + "（" + b.record_type + "）",
      "# 建议用「任务计划程序」每 5 分钟运行一次；令牌已内嵌，注意保管本文件",
      '$token = "' + b.token + '"',
      'try {',
      '  $r = Invoke-RestMethod -Method Post -Uri "' + url + '" `',
      '    -Headers @{ "X-DDNS-Token" = $token } -ContentType "application/json"',
      '  Write-Host ("DDNS: " + $r.status + " ip=" + $r.ip)',
      '} catch {',
      '  Write-Host ("DDNS 失败: " + $_.Exception.Message)',
      '  exit 1',
      '}',
    ].join("\r\n");
  } else if (type === "openwrt") {
    script = [
      "#!/bin/sh",
      "# DDNS 更新：" + b.domain + "（" + b.record_type + "）",
      "# 放到 /usr/bin/ddns.sh 并 chmod +x；cron 每 5 分钟：*/5 * * * * /usr/bin/ddns.sh",
      'TOKEN="' + b.token + '"',
      'curl -s -m 20 -X POST "' + url + '" \\',
      '  -H "X-DDNS-Token: $TOKEN" -H "Content-Type: application/json" || exit 1',
    ].join("\n");
  } else if (type === "synology") {
    script = [
      "#!/bin/sh",
      "# DDNS 更新：" + b.domain + "（" + b.record_type + "）",
      "# DSM：控制面板 / 任务计划 / 新增 / 用户定义脚本，每 5 分钟运行",
      "# ⚠️ 不要用 DSM 自带的「DDNS 提供商」URL 模板 —— 那会把令牌写进 URL",
      'TOKEN="' + b.token + '"',
      'curl -s -m 20 -X POST "' + url + '" \\',
      '  -H "X-DDNS-Token: $TOKEN" -H "Content-Type: application/json" || exit 1',
    ].join("\n");
  } else {
    script = [
      "#!/bin/sh",
      "# DDNS 更新：" + b.domain + "（" + b.record_type + "）",
      'TOKEN="' + b.token + '"',
      'curl -s -m 20 -X POST "' + url + '" \\',
      '  -H "X-DDNS-Token: $TOKEN" -H "Content-Type: application/json"',
    ].join("\n");
  }
  return c.json(successRes({ script, filename, domain: b.domain, record_type: b.record_type }));
});

// ─────────────────────────── 2.6 DNS 传播检查（DoH） ───────────────────────────

/**
 * GET /api/domains/:id/propagation?name=&type=
 *
 * 从多个公共解析器查同一条记录，回答"我改的记录到底生效了没"。
 * 面板自己改完记录只能确认"上游接受了"，**生效与否要看全球递归**——这一步以前完全没有。
 *
 * 实现要点：
 * - 走 DoH（DNS over HTTPS），Workers 原生能 fetch，不需要额外依赖；
 * - 5 个解析器 = 5 次子请求，远低于免费额度 50；
 * - **不设超时竞争**：单个 fetch 用 AbortSignal.timeout(6s)，某一个挂了不影响其他；
 * - 判定：全部一致 → 已生效；部分一致 → 传播中；全部不一致/查不到 → 未生效或记录不存在。
 */
const DOH_RESOLVERS: Array<{ name: string; url: (n: string, t: string) => string; via?: string }> = [
  { name: "Cloudflare 1.1.1.1", url: (n, t) => `https://cloudflare-dns.com/dns-query?name=${n}&type=${t}`, via: "dns-json" },
  { name: "Google 8.8.8.8", url: (n, t) => `https://dns.google/resolve?name=${n}&type=${t}` },
  { name: "AliDNS 223.5.5.5", url: (n, t) => `https://dns.alidns.com/resolve?name=${n}&type=${t}` },
  { name: "DNSPod 119.29.29.29", url: (n, t) => `https://doh.pub/dns-query?name=${n}&type=${t}`, via: "dns-json" },
  { name: "Quad9 9.9.9.9", url: (n, t) => `https://dns.quad9.net:5053/dns-query?name=${n}&type=${t}`, via: "dns-json" },
];

app.get("/api/domains/:id/propagation", async (c) => {
  const dbManager = c.get("db");
  const domainId = parseInt(c.req.param("id"), 10);
  const qName = (c.req.query("name") || "").trim();
  const qType = (c.req.query("type") || "A").trim().toUpperCase();
  try {
    const domainInfo = await dbManager.getDomainById(domainId);
    if (!domainInfo) return c.json(errorRes("未找到域名记录", "not_found"), 404);

    // 默认查 apex 本身；传了 name 就查那条（前端把列表里读到的完整域名填回来）
    const target = qName || domainInfo.full_domain;
    const type = qType || "A";

    const probes = await Promise.all(
      DOH_RESOLVERS.map(async (r) => {
        const started = Date.now();
        try {
          const headers: Record<string, string> = { accept: "application/dns-json" };
          const res = await fetch(r.url(encodeURIComponent(target), encodeURIComponent(type)), {
            headers,
            signal: AbortSignal.timeout(6000),
          });
          const j = (await res.json()) as {
            Status?: number;
            Answer?: Array<{ data: string; TTL?: number }>;
          };
          const answers = Array.isArray(j.Answer) ? j.Answer.map((a) => a.data) : [];
          return {
            resolver: r.name,
            ok: res.ok,
            rtt: Date.now() - started,
            // Status 0 = NOERROR；3 = NXDOMAIN（记录不存在）
            answers,
            note: j.Status === 3 ? "NXDOMAIN（无此记录）" : answers.length === 0 ? "NOERROR 但无该类型记录" : "",
          };
        } catch (e: unknown) {
          return {
            resolver: r.name,
            ok: false,
            rtt: Date.now() - started,
            answers: [] as string[],
            note: e instanceof Error ? e.message : "查询失败",
          };
        }
      })
    );

    // 判定：把每个解析器的答案集合归一化成字符串，数一数有几种不同结果
    const norm = (a: string[]) => [...a].sort().join(" | ");
    const okProbes = probes.filter((x) => x.ok && x.answers.length > 0);
    const distinct = new Set(okProbes.map((x) => norm(x.answers)));
    const verdict =
      okProbes.length === 0
        ? "unresolved"
        : distinct.size <= 1 && okProbes.length === probes.length
        ? "propagated"
        : distinct.size <= 1
        ? "partial"
        : "inconsistent";

    return c.json(
      successRes({
        domain: domainInfo.full_domain,
        name: target,
        type,
        verdict,
        propagated: verdict === "propagated",
        checked_at: new Date().toISOString(),
        resolvers: probes,
      })
    );
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "传播检查失败";
    return c.json(errorRes(message), 500);
  }
});

// ─────────────────────────── 2.7 Cloudflare 免费额度（第24轮H，K 版重做） ───────────────────────────

/**
 * GET /api/cf/quota —— 每个 CF 账号的**真实用量** + 免费版上限
 *
 * 为什么做这个页面：本面板自己就跑在 Cloudflare 免费额度上（Workers + D1 + KV），
 * 而用户手里还握着多个 CF 账号与几十个 zone。「我离免费额度上限还有多远」以前无从回答。
 *
 * 🔴🔴 第24轮K 纠正了第24轮H 的一个**错误结论**（用户指出）：
 *   上一版这里写着「CF API 不暴露 D1 已用存储 / KV 读写次数 / Workers 当日请求数」，
 *   并据此只采了「数量类」。**这是错的** —— 真实情况是：
 *     · D1 已用存储 = REST `/d1/database` 返回的 `file_size`（上一轮漏看字段）
 *     · Workers 请求数 / D1 行读行写 / KV 四类操作次数 / R2 存取与存储量 / DNS 查询量
 *       = **GraphQL Analytics**（`POST /graphql`），上一轮只探 REST 所以没发现
 *   教训：**判「能不能测」时，GraphQL Analytics 必须作为一等候选。**
 *
 * 上限口径：Cloudflare 官方 Limits / Pricing 页（2026-10 核对），收在 `CF_FREE_LIMITS`。
 * 拿不到的量**返回 null + reason**，绝不当作 0（"没拿到"和"用了 0"是两回事）。
 */
app.get("/api/cf/quota", async (c) => {
  const dbManager = c.get("db");
  // 统一写入 D1 cache 表（零 KV 写入！）；首次 D1 为空时自动只读回迁一次旧 ASSIST_KV 数据。
  const CACHE_KEY = "cfquota:v1";
  const ACC_CACHE_PREFIX = "cfquota:acc:";
  const FRESH_MS = 90_000;
  const legacyKv = c.env.ASSIST_KV;

  const readCache = async () => {
    const fromD1 = await dbManager.getCache(CACHE_KEY);
    if (fromD1 !== null) return fromD1;
    if (!legacyKv) return null;
    try {
      const fromKv = await legacyKv.get(CACHE_KEY, "text");
      if (fromKv) await dbManager.setCache(CACHE_KEY, fromKv, 86_400).catch(() => undefined);
      return fromKv;
    } catch {
      return null;
    }
  };
  const writeCache = (value: string) => dbManager.setCache(CACHE_KEY, value, 86_400);
  const force = c.req.query("force") === "1";

  // 叠加按账号独立存储的最新条目，消除并发分批刷新同时回写 cfquota:v1 时的丢失更新竞态
  const overlayPerAccountCache = async (snapshot?: CfUsageSnapshot): Promise<CfUsageSnapshot | undefined> => {
    if (!snapshot || snapshot.payload.accounts.length === 0) return snapshot;
    const keys = snapshot.payload.accounts.map((a) => `${ACC_CACHE_PREFIX}${a.account_id}`);
    const entries = await dbManager.getCacheMany(keys).catch(() => new Map<string, string>());
    if (entries.size === 0) return snapshot;
    let newestAt = snapshot.at;
    const accounts = snapshot.payload.accounts.map((acc) => {
      const raw = entries.get(`${ACC_CACHE_PREFIX}${acc.account_id}`);
      if (!raw) return acc;
      try {
        const parsed = JSON.parse(raw) as { at?: number; account?: CfUsagePayload["accounts"][number] };
        if (parsed?.account && typeof parsed.at === "number" && parsed.at > snapshot.at) {
          if (parsed.at > newestAt) newestAt = parsed.at;
          return parsed.account;
        }
      } catch {
        // ignore corrupt per-account cache entry
      }
      return acc;
    });
    if (newestAt === snapshot.at) return snapshot;
    return {
      at: newestAt,
      payload: { ...snapshot.payload, accounts, generated_at: new Date(newestAt).toISOString() },
    };
  };

  // 旧快照可能在新增 cf_account_id 字段前生成；用本地绑定记录补齐真实 account tag，
  // 让 Pages／R2／KV 的就近管理入口无需先强刷一次上游。只接受内部的 `cf:<32 hex>` 标记，
  // 不向前端暴露 Token，也不发起任何额外 Cloudflare 请求。
  const hydrateCachedAccountIds = async (snapshot?: CfUsageSnapshot): Promise<CfUsageSnapshot | undefined> => {
    if (!snapshot || snapshot.payload.accounts.every((account) => account.cf_account_id)) return snapshot;
    const rows = await dbManager.getAccounts().catch(() => [] as Array<{ id: number; provider: string; api_key?: string }>);
    const ids = new Map<number, string>();
    rows.filter((row) => row.provider === "cloudflare").forEach((row) => {
      const match = /^cf:([a-f\d]{32})$/i.exec(String(row.api_key || ""));
      if (match) ids.set(row.id, match[1]);
    });
    if (!ids.size) return snapshot;
    return {
      ...snapshot,
      payload: {
        ...snapshot.payload,
        accounts: snapshot.payload.accounts.map((account) => account.cf_account_id || !ids.has(account.account_id)
          ? account
          : { ...account, cf_account_id: ids.get(account.account_id) }),
      },
    };
  };
  const cached = await overlayPerAccountCache(await hydrateCachedAccountIds(parseCfUsageSnapshot(await readCache().catch(() => null))));
  const rawAccountIds = String(c.req.query("account_ids") || "").trim();
  const requestedIds = rawAccountIds
    ? rawAccountIds.split(",").map((s) => parseInt(s.trim(), 10)).filter((n) => Number.isInteger(n) && n > 0)
    : [];
  const batchMode = c.req.query("batch") === "1" || requestedIds.length > 0;
  const batchSize = Math.min(Math.max(parseInt(String(c.req.query("batch_size") || "4"), 10) || 4, 1), 6);

  const isUncollectedPlaceholder = (account?: CfUsagePayload["accounts"][number]): boolean =>
    Boolean(
      account &&
      !account.error &&
      !account.cf_account_name &&
      account.traffic.workers === null &&
      account.traffic.d1 === null &&
      account.traffic.kv === null &&
      account.traffic.r2_ops === null &&
      account.traffic.r2_storage === null &&
      Object.keys(account.traffic.issues ?? {}).length === 0 &&
      Object.keys(account.inventory_issues ?? {}).length === 0
    );

  const buildPlaceholderAccount = (account: { id: number; alias: string; api_key?: string }): CfUsagePayload["accounts"][number] => ({
    account_id: account.id,
    alias: account.alias,
    cf_account_id: /^cf:([a-f\d]{32})$/i.exec(account.api_key ?? "")?.[1],
    cf_account_name: "",
    counts: { zones: 0, d1_databases: 0, kv_namespaces: 0, r2_buckets: 0, worker_scripts: 0, worker_crons: 0, pages_projects: 0, tunnels: 0 },
    storage: { d1_bytes: 0, d1_detail: [] },
    traffic: { workers: null, d1: null, kv: null, r2_ops: null, r2_storage: null },
    d1_names: [],
    kv_names: [],
    r2_names: [],
    pages_names: [],
  });

  const findBudgetTruncatedIds = (payload: CfUsagePayload): number[] =>
    payload.accounts
      .filter(
        (account) =>
          isUncollectedPlaceholder(account) ||
          account.error?.includes(CF_READ_BUDGET_EXHAUSTED) ||
          [...Object.values(account.traffic.issues ?? {}), ...Object.values(account.inventory_issues ?? {})].some(
            (issue) => issue?.message.includes(CF_READ_BUDGET_EXHAUSTED)
          )
      )
      .map((a) => a.account_id);

  const alignPayloadWithCurrentAccounts = async (payload: CfUsagePayload): Promise<CfUsagePayload> => {
    const currentCf = await dbManager.getAccounts("cloudflare").catch(() => null);
    if (!currentCf) return payload;
    const byId = new Map(payload.accounts.map((a) => [a.account_id, a]));
    const aligned = currentCf.map((acc) => {
      const existing = byId.get(acc.id);
      if (!existing) return buildPlaceholderAccount(acc);
      const cfId = existing.cf_account_id || /^cf:([a-f\d]{32})$/i.exec(acc.api_key ?? "")?.[1];
      return existing.alias === acc.alias && existing.cf_account_id === cfId
        ? existing
        : { ...existing, alias: acc.alias, ...(cfId ? { cf_account_id: cfId } : {}) };
    });
    return { ...payload, accounts: aligned };
  };

  const refresh = () => refreshCfUsageOnce(c.env.DB, async () => {
    const fresh = retainCfUsageOnFailure(
      await collectAll(c, dbManager, cached?.payload, batchMode ? { targetAccountIds: requestedIds, batchSize } : undefined),
      cached?.payload
    );
    await writeCache(JSON.stringify({ at: Date.now(), payload: fresh })).catch(() => {});
    return fresh;
  });

  try {
    if (cached && !force && !batchMode) {
      const age = Math.max(0, Date.now() - cached.at);
      const alignedPayload = await alignPayloadWithCurrentAccounts(cached.payload);
      const pendingIds = findBudgetTruncatedIds(alignedPayload);
      if (age < FRESH_MS) {
        return c.json({ success: true, ...alignedPayload, cached: true, age_ms: age, pending_account_ids: pendingIds, done: pendingIds.length === 0 });
      }
      // 超过 3 个 CF 账号时，不要在单次后台 waitUntil 里全量强跑（必然撞 40 次预算并把后几号标成“查询不可用”），
      // 改由前端按 batch=1&batch_size=3 并发分散刷新；≤3 个账号保持后台自动刷新兼容既有行为。
      if (alignedPayload.accounts.length > 3) {
        const allIds = alignedPayload.accounts.map((a) => a.account_id);
        const pendingSet = new Set(pendingIds);
        const orderedIds = [...pendingIds, ...allIds.filter((id) => !pendingSet.has(id))];
        return c.json({
          success: true,
          ...alignedPayload,
          cached: true,
          stale: true,
          stale_refresh_needed: true,
          age_ms: age,
          pending_account_ids: orderedIds,
          done: false,
        });
      }
      c.executionCtx.waitUntil(refresh().catch(() => {}));
      return c.json({ success: true, ...alignedPayload, cached: true, stale: true, age_ms: age, pending_account_ids: pendingIds, done: pendingIds.length === 0 });
    }

    if (batchMode) {
      const allCf = (await dbManager.getAccounts()).filter((a) => a.provider === "cloudflare");
      const allIds = allCf.map((a) => a.id);
      const selectedIds = requestedIds.length > 0
        ? requestedIds.filter((id) => allIds.includes(id)).slice(0, batchSize)
        : allIds.slice(0, batchSize);
      const partial = await collectAll(c, dbManager, cached?.payload, { targetAccountIds: selectedIds, batchSize });
      const nowMs = Date.now();
      const selectedSet = new Set(selectedIds);
      // 1) 先基于本批结果做失败保底，并将本批各账号独立落盘到 cfquota:acc:<id>（彼此完全独立，零写冲突）
      const selectedRetained = retainCfUsageOnFailure(partial, cached?.payload);
      await Promise.all(
        selectedRetained.accounts
          .filter((acc) => selectedSet.has(acc.account_id))
          .map((acc) =>
            dbManager.setCache(`${ACC_CACHE_PREFIX}${acc.account_id}`, JSON.stringify({ at: nowMs, account: acc }), 86_400).catch(() => {})
          )
      );
      // 2) 回读最新快照 + 所有账号独立缓存条目，合并其它并发批次刚落盘的新结果，再更新聚合快照 cfquota:v1
      const latestCached = await overlayPerAccountCache(
        await hydrateCachedAccountIds(parseCfUsageSnapshot(await readCache().catch(() => null)))
      );
      const allPerAcc = await dbManager
        .getCacheMany(allIds.map((id) => `${ACC_CACHE_PREFIX}${id}`))
        .catch(() => new Map<string, string>());
      const basePayload = latestCached?.payload ?? cached?.payload;
      const mergedAccounts = selectedRetained.accounts.map((acc) => {
        if (selectedSet.has(acc.account_id)) return acc;
        const baseEntry = basePayload?.accounts.find((x) => x.account_id === acc.account_id);
        const rawEntry = allPerAcc.get(`${ACC_CACHE_PREFIX}${acc.account_id}`);
        if (rawEntry) {
          try {
            const parsed = JSON.parse(rawEntry) as { at?: number; account?: CfUsagePayload["accounts"][number] };
            if (parsed?.account && (!baseEntry || isUncollectedPlaceholder(baseEntry) || !latestCached || (parsed.at ?? 0) >= latestCached.at)) {
              return parsed.account;
            }
          } catch {
            // ignore
          }
        }
        return baseEntry || acc;
      });
      const merged: CfUsagePayload = {
        ...selectedRetained,
        accounts: mergedAccounts,
        generated_at: new Date(nowMs).toISOString(),
      };
      await writeCache(JSON.stringify({ at: nowMs, payload: merged })).catch(() => {});

      const doneSet = new Set(selectedIds);
      const remaining = requestedIds.length > 0
        ? requestedIds.filter((id) => !doneSet.has(id) && allIds.includes(id))
        : allIds.filter((id) => !doneSet.has(id));
      return c.json({
        success: true,
        ...merged,
        refreshed_account_ids: selectedIds,
        pending_account_ids: remaining,
        done: remaining.length === 0,
      });
    }

    const work = refresh();
    // 冷读/强刷也保住同一任务，客户端断连不应把共享采集留成悬挂Promise。
    c.executionCtx.waitUntil(work.catch(() => {}));
    const result = await work;
    const pendingIds = findBudgetTruncatedIds(result);
    return c.json({ success: true, ...result, pending_account_ids: pendingIds, done: pendingIds.length === 0 });
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "读取 CF 额度失败";
    if (cached) return c.json({ success: true, ...cached.payload, cached: true, stale: true, age_ms: Math.max(0, Date.now() - cached.at), refresh_error: message });
    return c.json(errorRes(message), 500);
  }
});

/**
 * 采集全部或指定批次 CF 账号的用量（/api/cf/quota 的实体，抽出来给缓存复用）。
 * `dbManager` 用结构化类型描述"够用的那部分"，避免引入具体类。
 */
async function collectAll(
  _c: unknown,
  dbManager: {
    getAccounts: () => Promise<Array<{ id: number; alias: string; provider: string; api_key?: string }>>;
    getClientForAccount: (id: number) => Promise<{ client: unknown }>;
  },
  previous?: CfUsagePayload,
  batchOpts?: { targetAccountIds?: number[]; batchSize?: number }
): Promise<{ accounts: Array<Awaited<ReturnType<typeof collectAccountUsage>>>; limits: typeof CF_FREE_LIMITS; generated_at: string }> {
  const accounts = (await dbManager.getAccounts()).filter(
    (a: { provider: string }) => a.provider === "cloudflare"
  );
  const previousById = new Map((previous?.accounts ?? []).map((a) => [a.account_id, a]));
  const out: Array<Awaited<ReturnType<typeof collectAccountUsage>>> = new Array(accounts.length);
  const run = createUsageLimiter(6);
  // 免费Worker最多50次外部子请求；保留10次余量，分页也在真实fetch处扣预算。
  // 背景任务最多续30秒，给缓存写入/收尾留5秒；到期后排队读取不再发网络。
  const readBudget = { remaining: 40, deadline: Date.now() + 25_000 };
  const targetSet = batchOpts?.targetAccountIds && batchOpts.targetAccountIds.length > 0
    ? new Set(batchOpts.targetAccountIds)
    : null;

  const retryFirst = new Set((previous?.accounts ?? []).filter((account) =>
    account.error?.includes(CF_READ_BUDGET_EXHAUSTED) || [...Object.values(account.traffic.issues ?? {}), ...Object.values(account.inventory_issues ?? {})]
      .some((issue) => issue?.message.includes(CF_READ_BUDGET_EXHAUSTED))
  ).map((account) => account.account_id));

  // 非目标批次的账号直接沿用旧缓存，保证响应里的账号集合始终完整、顺序稳定。
  const workItems: Array<{ account: (typeof accounts)[number]; index: number }> = [];
  accounts.forEach((account, index) => {
    if (targetSet && !targetSet.has(account.id)) {
      const old = previousById.get(account.id);
      if (old) {
        out[index] = old;
      } else {
        const cfId = /^cf:([a-f\d]{32})$/i.exec(account.api_key ?? "")?.[1];
        out[index] = {
          account_id: account.id,
          alias: account.alias,
          cf_account_id: cfId,
          cf_account_name: "",
          counts: { zones: 0, d1_databases: 0, kv_namespaces: 0, r2_buckets: 0, worker_scripts: 0, worker_crons: 0, pages_projects: 0, tunnels: 0 },
          storage: { d1_bytes: 0, d1_detail: [] },
          traffic: { workers: null, d1: null, kv: null, r2_ops: null, r2_storage: null },
          d1_names: [],
          kv_names: [],
          r2_names: [],
          pages_names: [],
        };
      }
      return;
    }
    workItems.push({ account, index });
  });

  // 仅调整上次预算失败账号的采集优先级，不改变正常顺序或响应顺序。
  const work = workItems.sort((a, b) => Number(retryFirst.has(b.account.id)) - Number(retryFirst.has(a.account.id)));
  let nextAccount = 0;
  const collectNext = async () => {
    while (nextAccount < work.length) {
      const { index, account: acc } = work[nextAccount++];
      try {
        const { client } = await dbManager.getClientForAccount(acc.id);
        if (client instanceof CloudflareClient) {
          // 绑定时已保存真正accountTag：复用它可省去每次刷新的一次远端账号枚举。
          const cfId = /^cf:([a-f\d]{32})$/i.exec(acc.api_key ?? "")?.[1];
          out[index] = await collectAccountUsage(
            client.withReadBudget(readBudget),
            { id: acc.id, alias: acc.alias, cf_account_id: cfId },
            run,
            { combineGraphql: Boolean(batchOpts?.targetAccountIds?.length) }
          );
        } else throw new Error("Cloudflare 账号客户端类型不匹配");
      } catch (e: unknown) {
        // 单个账号失败不影响其余。
        out[index] = {
          account_id: acc.id,
          alias: acc.alias,
          cf_account_name: "",
          counts: { zones: 0, d1_databases: 0, kv_namespaces: 0, r2_buckets: 0, worker_scripts: 0, worker_crons: 0, pages_projects: 0, tunnels: 0 },
          storage: { d1_bytes: 0, d1_detail: [] },
          traffic: { workers: null, d1: null, kv: null, r2_ops: null, r2_storage: null },
          d1_names: [],
          kv_names: [],
          r2_names: [],
          pages_names: [],
          error: e instanceof Error ? e.message : "查询失败",
        };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(2, work.length) }, collectNext));
  return { accounts: out, limits: CF_FREE_LIMITS, generated_at: new Date().toISOString() };
}

// ─────────────────────────── 2.9 Cloudflare 增强（Workers / Routes / GitHub / Upsert A）───────────────────────────

async function cfClientFor(dbManager: DatabaseManager, accountId: number) {
  const { client, alias, provider } = await dbManager.getClientForAccount(accountId);
  if (provider !== "cloudflare" || !(client instanceof CloudflareClient)) {
    throw new Error("所选账号不是有效的 Cloudflare 账号");
  }
  const accounts = await dbManager.getAccounts("cloudflare");
  const row = accounts.find((a) => a.id === accountId);
  const cachedCfId = /^cf:([a-f\d]{32})$/i.exec(row?.api_key || "")?.[1] || "";
  return { client, alias, cachedCfId };
}

/** POST /api/cf/accounts/:id/verify —— 诊断 Cloudflare 凭据连通性、Account ID 与 Zone 数 */
app.post("/api/cf/accounts/:id/verify", async (c) => {
  const dbManager = c.get("db");
  const accountId = parseInt(c.req.param("id"), 10);
  if (!Number.isInteger(accountId) || accountId <= 0) {
    return c.json(errorRes("无效的账号 ID", "bad_request"), 400);
  }
  try {
    const { client, alias } = await cfClientFor(dbManager, accountId);
    const info: Record<string, unknown> = { alias, auth_mode: client.authMode, valid: false };
    try {
      const v = await client.verifyToken();
      info.status = v.status || "active";
      info.valid = String(info.status).toLowerCase() === "active";
      if (v.email) info.email = v.email;
    } catch (e: unknown) {
      info.error = e instanceof Error ? e.message : "凭据校验失败";
      return c.json(successRes(info));
    }
    try {
      info.accounts = await client.listAccounts();
    } catch (e: unknown) {
      info.accounts_error = e instanceof Error ? e.message : "读取账号列表失败";
    }
    try {
      const zones = await client.listZones();
      info.zone_count = zones.length;
    } catch (e: unknown) {
      info.zones_error = e instanceof Error ? e.message : "读取 Zone 列表失败";
    }
    return c.json(successRes(info));
  } catch (e: unknown) {
    return c.json(errorRes(e instanceof Error ? e.message : "账号诊断失败", "bad_request"), 400);
  }
});

/** GET /api/cf/workers —— 列出 Workers 脚本与 workers.dev 子域（支持 account_id=all 按账号分组） */
app.get("/api/cf/workers", async (c) => {
  const dbManager = c.get("db");
  const rawAcct = String(c.req.query("account_id") || "all").trim();
  const explicitCfId = String(c.req.query("cf_account_id") || "").trim();

  if (rawAcct === "all") {
    const cfAccounts = await dbManager.getAccounts("cloudflare");
    const groups = await Promise.all(
      cfAccounts.map(async (acc) => {
        try {
          const { client, cachedCfId } = await cfClientFor(dbManager, acc.id);
          const cfAccountId = await client.resolveAccountId(cachedCfId);
          const [items, subdomain, customDomains] = await Promise.all([
            client.listWorkersDetail(cfAccountId),
            client.getWorkersSubdomain(cfAccountId),
            client.listWorkerDomains(cfAccountId).catch(() => []),
          ]);
          return {
            account_id: acc.id,
            alias: acc.alias,
            cf_account_id: cfAccountId,
            subdomain,
            items,
            custom_domains: customDomains,
          };
        } catch (e: unknown) {
          return {
            account_id: acc.id,
            alias: acc.alias,
            cf_account_id: /^cf:([a-f\d]{32})$/i.exec(acc.api_key || "")?.[1] || "",
            subdomain: "",
            items: [],
            custom_domains: [],
            error: e instanceof Error ? e.message : "读取 Workers 失败",
          };
        }
      })
    );
    return c.json(successRes({ groups }));
  }

  const accountId = parseInt(rawAcct, 10);
  if (!Number.isInteger(accountId) || accountId <= 0) {
    return c.json(errorRes("请提供有效的 account_id", "bad_request"), 400);
  }
  try {
    const { client, alias, cachedCfId } = await cfClientFor(dbManager, accountId);
    const cfAccountId = await client.resolveAccountId(explicitCfId || cachedCfId);
    const [items, subdomain, customDomains] = await Promise.all([
      client.listWorkersDetail(cfAccountId),
      client.getWorkersSubdomain(cfAccountId),
      client.listWorkerDomains(cfAccountId).catch(() => []),
    ]);
    return c.json(
      successRes({
        cf_account_id: cfAccountId,
        subdomain,
        items,
        custom_domains: customDomains,
        groups: [{ account_id: accountId, alias, cf_account_id: cfAccountId, subdomain, items, custom_domains: customDomains }],
      })
    );
  } catch (e: unknown) {
    return c.json(errorRes(e instanceof Error ? e.message : "读取 Workers 列表失败", "upstream_error"), 502);
  }
});

/** GET /api/cf/workers/domains —— 列出全部或指定账号的 Workers Custom Domains（自定义域绑定） */
app.get("/api/cf/workers/domains", async (c) => {
  const dbManager = c.get("db");
  const rawAcct = String(c.req.query("account_id") || "all").trim();
  const allCf = await dbManager.getAccounts("cloudflare");
  const targets = rawAcct === "all" ? allCf : allCf.filter((a) => String(a.id) === rawAcct);

  const groups = await Promise.all(
    targets.map(async (acc) => {
      try {
        const { client, cachedCfId } = await cfClientFor(dbManager, acc.id);
        const cfAccountId = await client.resolveAccountId(cachedCfId);
        const domains = await client.listWorkerDomains(cfAccountId);
        return {
          account_id: acc.id,
          alias: acc.alias,
          cf_account_id: cfAccountId,
          items: domains.map((d) => ({ ...d, account_id: acc.id, account_alias: acc.alias, cf_account_id: cfAccountId })),
        };
      } catch (e: unknown) {
        return {
          account_id: acc.id,
          alias: acc.alias,
          cf_account_id: /^cf:([a-f\d]{32})$/i.exec(acc.api_key || "")?.[1] || "",
          items: [],
          error: e instanceof Error ? e.message : "读取自定义域绑定失败",
        };
      }
    })
  );
  const items = groups.flatMap((g) => g.items);
  return c.json(successRes({ items, groups }));
});

/** POST /api/cf/workers/domains —— 为 Worker 绑定自定义域名 */
app.post("/api/cf/workers/domains", async (c) => {
  const dbManager = c.get("db");
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  const accountId = parseInt(String(body.account_id ?? ""), 10);
  const explicitCfId = String(body.cf_account_id ?? "").trim();
  const zoneId = String(body.zone_id ?? "").trim();
  const hostname = String(body.hostname ?? "").trim();
  const service = String(body.service ?? body.script_name ?? "").trim();
  const environment = String(body.environment ?? "production").trim() || "production";
  if (!Number.isInteger(accountId) || accountId <= 0 || !zoneId || !hostname || !service) {
    return c.json(errorRes("缺少 account_id、zone_id、hostname 或 service 参数", "bad_request"), 400);
  }
  try {
    const { client, alias, cachedCfId } = await cfClientFor(dbManager, accountId);
    const cfAccountId = await client.resolveAccountId(explicitCfId || cachedCfId);
    const domain = await client.upsertWorkerDomain(cfAccountId, zoneId, hostname, service, environment);
    await dbManager.writeLog("success", "operation", `Cloudflare [${alias}] 绑定 Worker 自定义域 ${domain.hostname} -> ${domain.service}`);
    return c.json(successRes({ domain }));
  } catch (e: unknown) {
    return c.json(errorRes(e instanceof Error ? e.message : "绑定 Worker 自定义域失败", "upstream_error"), 400);
  }
});

/** DELETE /api/cf/workers/domains —— 解绑 Worker 自定义域名 */
app.delete("/api/cf/workers/domains", async (c) => {
  const dbManager = c.get("db");
  const accountId = parseInt(String(c.req.query("account_id") || ""), 10);
  const explicitCfId = String(c.req.query("cf_account_id") || "").trim();
  const domainId = String(c.req.query("domain_id") || "").trim();
  if (!Number.isInteger(accountId) || accountId <= 0 || !domainId) {
    return c.json(errorRes("缺少 account_id 或 domain_id 参数", "bad_request"), 400);
  }
  try {
    const { client, alias, cachedCfId } = await cfClientFor(dbManager, accountId);
    const cfAccountId = await client.resolveAccountId(explicitCfId || cachedCfId);
    await client.deleteWorkerDomain(cfAccountId, domainId);
    await dbManager.writeLog("info", "operation", `Cloudflare [${alias}] 解绑了 Worker 自定义域 #${domainId}`);
    return c.json(successRes({ deleted: domainId }));
  } catch (e: unknown) {
    return c.json(errorRes(e instanceof Error ? e.message : "解绑 Worker 自定义域失败", "upstream_error"), 400);
  }
});

/** GET /api/cf/workers/script —— 读取单个 Worker 源码 */
app.get("/api/cf/workers/script", async (c) => {
  const dbManager = c.get("db");
  const accountId = parseInt(String(c.req.query("account_id") || ""), 10);
  const explicitCfId = String(c.req.query("cf_account_id") || "").trim();
  const scriptName = String(c.req.query("script_name") || "").trim();
  if (!Number.isInteger(accountId) || accountId <= 0 || !scriptName) {
    return c.json(errorRes("缺少 account_id 或 script_name 参数", "bad_request"), 400);
  }
  try {
    const { client, cachedCfId } = await cfClientFor(dbManager, accountId);
    const cfAccountId = await client.resolveAccountId(explicitCfId || cachedCfId);
    const code = await client.getWorkerScript(cfAccountId, scriptName);
    return c.json(successRes({ cf_account_id: cfAccountId, script_name: scriptName, code }));
  } catch (e: unknown) {
    return c.json(errorRes(e instanceof Error ? e.message : "读取 Worker 脚本失败", "upstream_error"), 502);
  }
});

/** PUT /api/cf/workers/script —— 在线保存并部署 Worker 脚本 */
app.put("/api/cf/workers/script", async (c) => {
  const dbManager = c.get("db");
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  const accountId = parseInt(String(body.account_id ?? ""), 10);
  const explicitCfId = String(body.cf_account_id ?? "").trim();
  const scriptName = String(body.script_name ?? "").trim();
  const code = String(body.code ?? "");
  const format = body.module_format === "esm" || body.module_format === "sw" ? body.module_format : "auto";
  if (!Number.isInteger(accountId) || accountId <= 0 || !scriptName || !code.trim()) {
    return c.json(errorRes("缺少 account_id、script_name 或脚本源码 code", "bad_request"), 400);
  }
  try {
    const { client, alias, cachedCfId } = await cfClientFor(dbManager, accountId);
    const cfAccountId = await client.resolveAccountId(explicitCfId || cachedCfId);
    const res = await client.deployWorkerScript(cfAccountId, scriptName, code, format);
    await dbManager.writeLog("success", "operation", `Cloudflare [${alias}] 部署 Worker [${res.id}] (${res.format})`);
    return c.json(successRes({ ...res, cf_account_id: cfAccountId }));
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : "部署 Worker 失败";
    await dbManager.writeLog("warning", "operation", `部署 Worker [${scriptName}] 失败：${msg}`);
    return c.json(errorRes(msg, "upstream_error"), 400);
  }
});

/** DELETE /api/cf/workers/script —— 删除单个 Worker 脚本 */
app.delete("/api/cf/workers/script", async (c) => {
  const dbManager = c.get("db");
  const accountId = parseInt(String(c.req.query("account_id") || ""), 10);
  const explicitCfId = String(c.req.query("cf_account_id") || "").trim();
  const scriptName = String(c.req.query("script_name") || "").trim();
  if (!Number.isInteger(accountId) || accountId <= 0 || !scriptName) {
    return c.json(errorRes("缺少 account_id 或 script_name 参数", "bad_request"), 400);
  }
  try {
    const { client, alias, cachedCfId } = await cfClientFor(dbManager, accountId);
    const cfAccountId = await client.resolveAccountId(explicitCfId || cachedCfId);
    await client.deleteWorkerScript(cfAccountId, scriptName);
    await dbManager.writeLog("warning", "operation", `Cloudflare [${alias}] 删除了 Worker [${scriptName}]`);
    return c.json(successRes({ deleted: scriptName }));
  } catch (e: unknown) {
    return c.json(errorRes(e instanceof Error ? e.message : "删除 Worker 失败", "upstream_error"), 400);
  }
});

/** POST /api/cf/workers/deploy-github —— 从 GitHub 仓库一键拉取并部署 Worker（支持自定义域/路由/环境变量） */
app.post("/api/cf/workers/deploy-github", async (c) => {
  const dbManager = c.get("db");
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  const accountId = parseInt(String(body.account_id ?? ""), 10);
  const explicitCfId = String(body.cf_account_id ?? "").trim();
  const repoUrl = String(body.repo_url ?? "").trim();
  const branch = String(body.branch ?? "main").trim() || "main";
  const workerName = String(body.worker_name ?? "").trim();
  const entryOverride = String(body.entry_override ?? "").trim();
  const githubToken = String(body.github_token ?? "").trim();
  const moduleFormat = body.module_format === "esm" || body.module_format === "sw" ? body.module_format : "auto";
  const compatibilityDate = String(body.compatibility_date ?? "").trim();
  const varsObj: Record<string, string> = {};
  if (body.vars && typeof body.vars === "object" && !Array.isArray(body.vars)) {
    for (const [k, v] of Object.entries(body.vars as Record<string, unknown>)) {
      if (k.trim()) varsObj[k.trim()] = String(v ?? "");
    }
  }
  const customDomainZoneId = String(body.custom_domain_zone_id ?? "").trim();
  const customDomainHostname = String(body.custom_domain_hostname ?? "").trim();
  const routeZoneId = String(body.route_zone_id ?? "").trim();
  const routePattern = String(body.route_pattern ?? "").trim();

  if (!Number.isInteger(accountId) || accountId <= 0 || !repoUrl) {
    return c.json(errorRes("缺少 account_id 或 repo_url 参数", "bad_request"), 400);
  }
  try {
    const { client, alias, cachedCfId } = await cfClientFor(dbManager, accountId);
    const cfAccountId = await client.resolveAccountId(explicitCfId || cachedCfId);
    const result = await deployWorkerFromGithub({
      client,
      cfAccountId,
      repoUrl,
      branch,
      workerName,
      githubToken,
      entryOverride,
      moduleFormat,
      compatibilityDate,
      vars: Object.keys(varsObj).length > 0 ? varsObj : undefined,
      customDomain: customDomainZoneId && customDomainHostname
        ? { zoneId: customDomainZoneId, hostname: customDomainHostname }
        : null,
      route: routeZoneId && routePattern
        ? { zoneId: routeZoneId, pattern: routePattern }
        : null,
    });
    await dbManager.writeLog(
      "success",
      "operation",
      `Cloudflare [${alias}] 从 GitHub (${repoUrl}@${branch}) 部署 Worker [${result.id}]，入口 ${result.entry}` +
        (result.bound_domain ? `，已绑域名 ${result.bound_domain}` : "")
    );
    return c.json(successRes({ ...result, cf_account_id: cfAccountId }));
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : "GitHub 部署 Worker 失败";
    await dbManager.writeLog("warning", "operation", `GitHub 部署 Worker 失败 (${repoUrl})：${msg}`);
    return c.json(errorRes(msg, "upstream_error"), 400);
  }
});

/** GET /api/cf/routes —— 列出指定 Zone 的 Workers Routes */
app.get("/api/cf/routes", async (c) => {
  const dbManager = c.get("db");
  const accountId = parseInt(String(c.req.query("account_id") || ""), 10);
  const zoneId = String(c.req.query("zone_id") || "").trim();
  if (!Number.isInteger(accountId) || accountId <= 0 || !zoneId) {
    return c.json(errorRes("缺少 account_id 或 zone_id 参数", "bad_request"), 400);
  }
  try {
    const { client } = await cfClientFor(dbManager, accountId);
    const items = await client.listWorkerRoutes(zoneId);
    return c.json(successRes({ items }));
  } catch (e: unknown) {
    return c.json(errorRes(e instanceof Error ? e.message : "读取 Workers 路由失败", "upstream_error"), 502);
  }
});

/** POST /api/cf/routes —— 绑定 Zone Worker Route */
app.post("/api/cf/routes", async (c) => {
  const dbManager = c.get("db");
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  const accountId = parseInt(String(body.account_id ?? ""), 10);
  const zoneId = String(body.zone_id ?? "").trim();
  const pattern = String(body.pattern ?? "").trim();
  const scriptName = String(body.script_name ?? "").trim();
  if (!Number.isInteger(accountId) || accountId <= 0 || !zoneId || !pattern || !scriptName) {
    return c.json(errorRes("缺少 account_id、zone_id、pattern 或 script_name", "bad_request"), 400);
  }
  try {
    const { client, alias } = await cfClientFor(dbManager, accountId);
    const route = await client.createWorkerRoute(zoneId, pattern, scriptName);
    await dbManager.writeLog("success", "operation", `Cloudflare [${alias}] 绑定路由 ${pattern} -> ${scriptName}`);
    return c.json(successRes({ route }));
  } catch (e: unknown) {
    return c.json(errorRes(e instanceof Error ? e.message : "绑定 Workers 路由失败", "upstream_error"), 400);
  }
});

/** DELETE /api/cf/routes —— 解绑 Zone Worker Route */
app.delete("/api/cf/routes", async (c) => {
  const dbManager = c.get("db");
  const accountId = parseInt(String(c.req.query("account_id") || ""), 10);
  const zoneId = String(c.req.query("zone_id") || "").trim();
  const routeId = String(c.req.query("route_id") || "").trim();
  if (!Number.isInteger(accountId) || accountId <= 0 || !zoneId || !routeId) {
    return c.json(errorRes("缺少 account_id、zone_id 或 route_id 参数", "bad_request"), 400);
  }
  try {
    const { client, alias } = await cfClientFor(dbManager, accountId);
    await client.deleteWorkerRoute(zoneId, routeId);
    await dbManager.writeLog("info", "operation", `Cloudflare [${alias}] 解绑了路由 #${routeId}`);
    return c.json(successRes({ deleted: routeId }));
  } catch (e: unknown) {
    return c.json(errorRes(e instanceof Error ? e.message : "解绑 Workers 路由失败", "upstream_error"), 400);
  }
});

// ──────────────────── Zone 301 / 302 重定向规则 ────────────────────

function buildRedirectExpression(sourceHost: string, sourcePath: string): string {
  const host = sourceHost.trim().toLowerCase().replace(/^https?:\/\//i, "").replace(/\/.*$/, "").replace(/"/g, "");
  const path = sourcePath.trim().replace(/"/g, "");
  if (!host) throw new Error("源主机名不能为空");
  const hostCond = `(http.host eq "${host}")`;
  if (!path || path === "/" || path === "/*") return hostCond;
  if (path.endsWith("*")) {
    const prefix = path.slice(0, -1);
    return `(${hostCond} and starts_with(http.request.uri.path, "${prefix}"))`;
  }
  return `(${hostCond} and http.request.uri.path eq "${path}")`;
}

/** GET /api/cf/redirects —— 读取指定 Zone 的 301/302 重定向规则 */
app.get("/api/cf/redirects", async (c) => {
  const dbManager = c.get("db");
  const accountId = parseInt(String(c.req.query("account_id") || ""), 10);
  const zoneId = String(c.req.query("zone_id") || "").trim();
  if (!Number.isInteger(accountId) || accountId <= 0 || !zoneId) {
    return c.json(errorRes("缺少 account_id 或 zone_id 参数", "bad_request"), 400);
  }
  try {
    const { client } = await cfClientFor(dbManager, accountId);
    const items = await client.listRedirectRules(zoneId);
    return c.json(successRes({ items }));
  } catch (e: unknown) {
    return c.json(errorRes(e instanceof Error ? e.message : "读取重定向规则失败", "upstream_error"), 502);
  }
});

/** POST /api/cf/redirects —— 新增一条 301/302 重定向规则 */
app.post("/api/cf/redirects", async (c) => {
  const dbManager = c.get("db");
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  const accountId = parseInt(String(body.account_id ?? ""), 10);
  const zoneId = String(body.zone_id ?? "").trim();
  const sourceHost = String(body.source_host ?? "").trim();
  const sourcePath = String(body.source_path ?? "").trim();
  const rawExpr = String(body.expression ?? "").trim();
  const targetUrl = String(body.target_url ?? "").trim();
  const statusCode = Number(body.status_code) === 302 ? 302 : 301;
  const preserveQuery = body.preserve_query_string !== false;
  const description = String(body.description ?? "").trim();

  if (!Number.isInteger(accountId) || accountId <= 0 || !zoneId || !targetUrl) {
    return c.json(errorRes("缺少 account_id、zone_id 或目标跳转 URL", "bad_request"), 400);
  }
  if (!/^https?:\/\//i.test(targetUrl)) {
    return c.json(errorRes("目标 URL 必须以 http:// 或 https:// 开头", "bad_request"), 400);
  }
  try {
    const expression = rawExpr || buildRedirectExpression(sourceHost, sourcePath);
    const { client, alias } = await cfClientFor(dbManager, accountId);
    const existing = await client.listRedirectRules(zoneId);
    const next = [
      ...existing,
      {
        description: description || `${sourceHost || "Rule"}${sourcePath ? sourcePath : ""} -> ${targetUrl} (${statusCode})`,
        expression,
        enabled: true,
        status_code: statusCode,
        target_url: targetUrl,
        is_dynamic: false,
        preserve_query_string: preserveQuery,
      },
    ];
    await client.saveRedirectRules(zoneId, next);
    const items = await client.listRedirectRules(zoneId);
    await dbManager.writeLog("success", "operation", `Cloudflare [${alias}] 新增 ${statusCode} 重定向：${sourceHost || expression} -> ${targetUrl}`);
    return c.json(successRes({ items }));
  } catch (e: unknown) {
    return c.json(errorRes(e instanceof Error ? e.message : "创建重定向规则失败", "upstream_error"), 400);
  }
});

/** PATCH /api/cf/redirects —— 切换单条重定向规则启停状态 */
app.patch("/api/cf/redirects", async (c) => {
  const dbManager = c.get("db");
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  const accountId = parseInt(String(body.account_id ?? ""), 10);
  const zoneId = String(body.zone_id ?? "").trim();
  const ruleId = String(body.rule_id ?? "").trim();
  if (!Number.isInteger(accountId) || accountId <= 0 || !zoneId || !ruleId) {
    return c.json(errorRes("缺少 account_id、zone_id 或 rule_id 参数", "bad_request"), 400);
  }
  try {
    const { client } = await cfClientFor(dbManager, accountId);
    const existing = await client.listRedirectRules(zoneId);
    const next = existing.map((r) => (r.id === ruleId ? { ...r, enabled: Boolean(body.enabled) } : r));
    await client.saveRedirectRules(zoneId, next);
    const items = await client.listRedirectRules(zoneId);
    return c.json(successRes({ items }));
  } catch (e: unknown) {
    return c.json(errorRes(e instanceof Error ? e.message : "更新重定向规则失败", "upstream_error"), 400);
  }
});

/** DELETE /api/cf/redirects —— 删除单条重定向规则 */
app.delete("/api/cf/redirects", async (c) => {
  const dbManager = c.get("db");
  const accountId = parseInt(String(c.req.query("account_id") || ""), 10);
  const zoneId = String(c.req.query("zone_id") || "").trim();
  const ruleId = String(c.req.query("rule_id") || "").trim();
  if (!Number.isInteger(accountId) || accountId <= 0 || !zoneId || !ruleId) {
    return c.json(errorRes("缺少 account_id、zone_id 或 rule_id 参数", "bad_request"), 400);
  }
  try {
    const { client, alias } = await cfClientFor(dbManager, accountId);
    const existing = await client.listRedirectRules(zoneId);
    const next = existing.filter((r) => r.id !== ruleId);
    await client.saveRedirectRules(zoneId, next);
    const items = await client.listRedirectRules(zoneId);
    await dbManager.writeLog("info", "operation", `Cloudflare [${alias}] 删除了重定向规则 #${ruleId}`);
    return c.json(successRes({ items, deleted: ruleId }));
  } catch (e: unknown) {
    return c.json(errorRes(e instanceof Error ? e.message : "删除重定向规则失败", "upstream_error"), 400);
  }
});

/**
 * POST /api/cf/dns/upsert-a —— 换 IP 联动 A/AAAA 记录接口（存在则更新，不存在则创建）
 * 支持传 account_id，也允许省略 account_id（自动在已绑定 CF 账号中按 zone 域名匹配）。
 */
app.post("/api/cf/dns/upsert-a", async (c) => {
  const dbManager = c.get("db");
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  const zone = String(body.zone ?? body.zone_id ?? body.domain ?? "").trim();
  const recordName = String(body.record_name ?? body.name ?? "@").trim() || "@";
  const ip = String(body.ip ?? body.content ?? "").trim();
  const recordType = String(body.type ?? "A").toUpperCase() === "AAAA" ? "AAAA" : "A";
  const proxied = Boolean(body.proxied);
  const ttl = Number(body.ttl) > 0 ? Number(body.ttl) : 300;
  const rawAcctId = body.account_id !== undefined && body.account_id !== "" ? parseInt(String(body.account_id), 10) : null;

  if (!zone || !ip) {
    return c.json(errorRes("缺少目标 zone（域名或 Zone ID）或 ip 参数", "bad_request"), 400);
  }

  try {
    let targetAccountId = rawAcctId;
    if (!targetAccountId) {
      // 未显式传 account_id 时，先查本地 domains_cache 中的 Cloudflare zones 定位所属账号
      const cleanZone = zone.toLowerCase().replace(/\.+$/, "");
      const cachedZones = await dbManager.getDomains("", "", undefined, "cloudflare");
      const hit = cachedZones.find(
        (z) => z.full_domain.toLowerCase() === cleanZone || String(z.remote_id || "").toLowerCase() === cleanZone
      );
      if (hit) {
        targetAccountId = hit.account_id;
      } else {
        const cfAccts = await dbManager.getAccounts("cloudflare");
        for (const acc of cfAccts) {
          try {
            const { client } = await cfClientFor(dbManager, acc.id);
            const zones = await client.listZones();
            if (zones.some((z) => z.name.toLowerCase() === cleanZone || z.id.toLowerCase() === cleanZone)) {
              targetAccountId = acc.id;
              break;
            }
          } catch {
            // ignore
          }
        }
      }
    }

    if (!targetAccountId || !Number.isInteger(targetAccountId)) {
      return c.json(errorRes(`未找到托管 [${zone}] 的 Cloudflare 账号，请传入 account_id 或先同步 Zones`, "not_found"), 404);
    }

    const { client, alias } = await cfClientFor(dbManager, targetAccountId);
    const result = await client.upsertARecord({
      zoneOrId: zone,
      recordName,
      ip,
      proxied,
      ttl,
      recordType,
    });
    await dbManager.writeLog(
      "success",
      "operation",
      `CF 联动记录 [${alias}] ${result.action === "updated" ? "更新" : "创建"} ${result.name} (${result.type}) -> ${result.ip}`
    );
    return c.json(successRes(result));
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : "联动更新 A/AAAA 记录失败";
    await dbManager.writeLog("warning", "operation", `CF 联动记录失败 [${zone} / ${recordName}]：${msg}`);
    return c.json(errorRes(msg, "upstream_error"), 400);
  }
});

// ─────────────────────────── 3. 概览聚合统计 ───────────────────────────

/**
 * GET /api/overview —— 概览页卡片所需的聚合数据
 *
 * 全部读本地（D1 域名缓存 + 配额缓存 + 助力快照），**不打扰上游**。
 * 助力部分依赖 ASSIST_KV 快照，为空时返回 null，前端据此提示「先去助力页同步」。
 */
app.get("/api/overview", async (c) => {
  const dbManager = c.get("db");
  const force = c.req.query("force") === "1";
  const hit = !force ? overviewMemo.get(c.env.DB) : undefined;
  if (hit && Date.now() - hit.at < OVERVIEW_MEMO_MS) {
    return c.json(hit.data);
  }
  try {
    const [accounts, domains] = await Promise.all([
      dbManager.getAccounts(),
      dbManager.getDomains("", "", undefined, undefined),
    ]);

    const now = Date.now();
    let active = 0;
    let expired = 0;
    let expiringSoon = 0;
    // 委派状态统计：已委派 = NS 已指向 DNSHE 之外（如 Cloudflare），未委派 = 仍走 DNSHE 默认解析
    let delegated = 0;
    let notDelegated = 0;
    // 与前端 checkHasDns 保持同一套判定 —— 两边口径不一致的话，「概览数字」和「域名列表分组」会对不上
    const usesDefaultDns = (d: Record<string, unknown>): boolean => {
      if (d.disable_ns_management) return false;
      const ns1 = String(d.ns1 || "");
      const ns2 = String(d.ns2 || "");
      if ((d.ns1 || d.ns2) && !ns1.toLowerCase().includes("dnshe.com") && !ns2.toLowerCase().includes("dnshe.com")) {
        return false;
      }
      if (d.has_dns !== undefined && d.has_dns !== null) return Number(d.has_dns) !== 0;
      return true;
    };
    for (const d of domains) {
      if (usesDefaultDns(d as unknown as Record<string, unknown>)) notDelegated++;
      else delegated++;
      const exp = d.expires_at ? new Date(d.expires_at).getTime() : NaN;
      const isExpired = (!isNaN(exp) && exp < now) || d.status === "已过期";
      if (isExpired) expired++;
      else {
        active++;
        // 30 天内到期视为「即将到期」
        if (!isNaN(exp) && exp - now < 30 * 24 * 3600 * 1000) expiringSoon++;
      }
    }

    // 配额：读缓存，不强制回源
    let quotaTotal = 0;
    let quotaUsed = 0;
    let quotaAvailable = 0;
    let quotaFailed = 0;
    let quotaAccounts: Array<Record<string, unknown>> = [];
    try {
      const cached = await dbManager.getCache(QUOTA_CACHE_KEY);
      if (cached) {
        const quotas = JSON.parse(cached) as Array<Record<string, unknown>>;
        quotaAccounts = quotas.map((q) => ({
          account_id: q.account_id,
          alias: q.alias,
          used: Number(q.used ?? 0),
          base: Number(q.base ?? 0),
          invite_bonus: Number(q.invite_bonus ?? 0),
          total: Number(q.total ?? 0),
          available: Number(q.available ?? 0),
          error: (q.error as string) ?? null,
        }));
        for (const q of quotaAccounts) {
          // ⚠️ 失败的账号带 error（例如瞬时「子请求超预算」），其数值全是 0。
          //    若一并求和，会把「查不到」静默算成「额度为 0」，得出错误的合计。
          //    这里只累计成功的行，并单独暴露失败数供前端提示。
          if (q.error) {
            quotaFailed++;
            continue;
          }
          quotaTotal += Number(q.total || 0);
          quotaUsed += Number(q.used || 0);
          quotaAvailable += Number(q.available || 0);
        }
      }
    } catch (e) {
      console.error("读取配额缓存失败:", e);
    }

    // 助力：读 D1 快照（空时自动回迁旧 KV，零 KV 写入）
    let assist: Record<string, unknown> | null = null;
    try {
      const raw = await readAssistBlob(dbManager, c.env.ASSIST_KV, ASSIST_SNAPSHOT_KEY);
      if (raw) {
        const snap = JSON.parse(raw) as { accounts?: Array<Record<string, unknown>>; updated_at?: string };
        const accs = snap.accounts || [];
        let remain = 0;
        let limit = 0;
        let managed = 0;
        let upgraded = 0;
        let nonUpgraded = 0;
        for (const a of accs) {
          remain += Number(a.helper_assist_remaining || 0);
          limit += Number(a.helper_assist_limit || 0);
          const ds = (a.domains as Array<Record<string, unknown>>) || [];
          managed += ds.length;
          for (const d of ds) {
            if (d.status === "upgraded") upgraded++;
            else nonUpgraded++;
          }
        }
        assist = {
          updated_at: snap.updated_at || null,
          account_count: accs.length,
          assist_remaining: remain,
          assist_limit: limit,
          managed_domains: managed,
          upgraded_domains: upgraded,
          non_upgraded_domains: nonUpgraded,
        };
      }
    } catch (e) {
      console.error("读取助力快照失败:", e);
    }

    const payload = successRes({
      domains: {
        total: domains.length,
        active,
        expired,
        expiring_soon: expiringSoon,
        delegated,
        not_delegated: notDelegated,
      },
      accounts: {
        total: accounts.length,
        dnshe: accounts.filter((a) => a.provider !== "cloudflare").length,
        cloudflare: accounts.filter((a) => a.provider === "cloudflare").length,
      },
      quota: {
        total: quotaTotal,
        used: quotaUsed,
        available: quotaAvailable,
        failed: quotaFailed,
        accounts: quotaAccounts,
      },
      assist,
    });
    overviewMemo.set(c.env.DB, { at: Date.now(), data: payload });
    return c.json(payload);
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "聚合统计失败";
    return c.json(errorRes(message), 500);
  }
});

/**
 * 导出 Worker 入口
 *
 * NOTE: fetch 出口统一包一层 withSecurityHeaders —— API 响应由这里补安全头；
 * 静态资源（HTML/JS/CSS）在 Cloudflare 侧由 assets 的 _headers 下发
 * （见 frontend/public/_headers），在自建版侧由 server/static.ts 下发。
 */
export default {
  async fetch(request: Request, env: Bindings, ctx: ExecutionContext): Promise<Response> {
    setBlockedCfEmails(env.BLOCKED_CF_EMAILS);
    const url = new URL(request.url);
    if (url.pathname === "/internal/cron" && request.method === "POST") {
      const expected = String(env.CRON_TOKEN || "");
      const presented = request.headers.get("X-Cron-Token") || "";
      if (!expected || !presented || expected !== presented) {
        return withSecurityHeaders(new Response("Unauthorized\n", { status: 401 }));
      }
      const dbManager = new DatabaseManager(env.DB, env.AES_KEY);
      const webhookType = (env.WEBHOOK_TYPE || "custom") as WebhookType;
      ctx.waitUntil(runDailySyncAndRenewal(dbManager, env.WEBHOOK_URL, webhookType));
      return withSecurityHeaders(Response.json(
        { accepted: true, task: "dnshe-daily-sync-and-renewal" },
        { status: 202, headers: { "cache-control": "no-store" } },
      ));
    }
    const res = await app.fetch(request, env, ctx);
    return withSecurityHeaders(res);
  },

  // 处理 scheduled 定时任务 (Cron Trigger)
  async scheduled(event: ScheduledEvent, env: Bindings, ctx: ExecutionContext) {
    const dbManager = new DatabaseManager(env.DB, env.AES_KEY);
    const webhookType = (env.WEBHOOK_TYPE || "custom") as WebhookType;
    // 使用 ctx.waitUntil 保证 Worker 不会在异步任务未结束时被回收
    ctx.waitUntil(runDailySyncAndRenewal(dbManager, env.WEBHOOK_URL, webhookType));
  }
};
