/** 离线域名转赠 & 永久升级助力解耦回归：真实 Worker 路由、内存 SQLite、合成凭据。 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bundle = await build({
  stdin: { contents: `export {default as worker} from './src/index'; export {createD1FromSqlite} from './server/d1-sqlite'; export {DatabaseManager,encryptText} from './src/db';`, resolveDir: repo },
  bundle: true, write: false, platform: 'node', target: 'node22', format: 'esm', external: ['cloudflare:sockets'],
});
const source = `${bundle.outputFiles[0].text}\n//# sourceURL=synthetic-gifts-regression.bundle.mjs`;
const { worker, createD1FromSqlite, DatabaseManager, encryptText } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);

const originalFetch = globalThis.fetch;
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const results = [];

async function test(name, run) {
  try { await run(); results.push({ name, passed: true }); console.log(`PASS ${name}`); }
  catch (error) { results.push({ name, passed: false, error: error.message }); console.error(`FAIL ${name}: ${error.message}`); }
  finally { globalThis.fetch = originalFetch; }
}

class MemoryKV {
  constructor() { this.map = new Map(); }
  async get(k) { return this.map.has(k) ? this.map.get(k) : null; }
  async put(k, v) { this.map.set(k, String(v)); }
  async delete(k) { this.map.delete(k); }
}

async function fixture(options = {}, run) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(path.join(repo, 'schema.sql'), 'utf8'));
  const DB = createD1FromSqlite(sqlite);
  const ASSIST_KV = new MemoryKV();
  const env = {
    DB,
    ASSIST_KV,
    AES_KEY: 'synthetic-gift-aes-only',
    ADMIN_TOKEN: 'synthetic-gift-admin-only',
    ...(options.previewReadOnly ? { PREVIEW_READ_ONLY: '1' } : {}),
  };
  const manager = new DatabaseManager(DB, env.AES_KEY);
  await manager.ensureTables();
  const insertAccount = sqlite.prepare('INSERT INTO accounts(id,alias,api_key,api_secret,provider) VALUES(?,?,?,?,?)');
  insertAccount.run(1, 'Source Account', 'key-source', await encryptText('sec-source', env.AES_KEY), 'dnshe');
  insertAccount.run(2, 'Target Account', 'key-target', await encryptText('sec-target', env.AES_KEY), 'dnshe');
  sqlite.prepare('INSERT INTO domains_cache(id,account_id,subdomain,rootdomain,full_domain,status,expires_at) VALUES(?,?,?,?,?,?,?)')
    .run(501, 1, 'demo', 'cc.cd', 'demo.cc.cd', '已解析', '2027-08-01');

  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    const headers = new Headers(init.headers);
    const apiKey = headers.get('X-API-Key');
    const query = Object.fromEntries(url.searchParams);
    calls.push({ method, apiKey, endpoint: query.endpoint, action: query.action, query, body });

    if (url.hostname !== 'api005.dnshe.com') throw new Error(`Unexpected host: ${url.hostname}`);

    // Permanent upgrade endpoints (must never be routed to gifts)
    if (query.endpoint === 'permanent_upgrade') {
      if (query.action === 'list') return json({ success: true, state: { helper_assist_remaining: 5, requests: [], assist_logs: [] } });
      if (query.action === 'create') return json({ success: true, data: { assist_code: 'UPG12345' } });
      if (query.action === 'assist') return json({ success: true, message: 'assisted' });
      if (query.action === 'cancel') return json({ success: true, message: 'upgrade cancelled' });
    }

    if (query.endpoint === 'quota') {
      if (apiKey === 'key-target') {
        const available = options.targetAvailable ?? 3;
        return json({ success: true, quota: { used: 5 - available, base: 5, invite_bonus: 0, total: 5, available } });
      }
      return json({ success: true, quota: { used: 1, base: 5, invite_bonus: 0, total: 5, available: 4 } });
    }

    if (query.endpoint === 'subdomains' && query.action === 'list') {
      if (apiKey === 'key-target') {
        return json({
          success: true,
          subdomains: options.targetMissingAfterTransfer ? [] : [
            { id: options.newSubdomainId ?? 501, subdomain: 'demo', rootdomain: 'cc.cd', full_domain: 'demo.cc.cd', status: 'active', expires_at: '2027-08-01' },
          ],
        });
      }
      return json({ success: true, subdomains: [] });
    }

    if (query.endpoint === 'dns_records' && query.action === 'list') {
      return json({ success: true, records: [{ id: 1, type: 'A', name: '@', content: '192.0.2.1', ttl: 600 }] });
    }

    if (query.endpoint === 'gifts') {
      if (query.action === 'list') {
        if (options.targetListError && apiKey === 'key-target') {
          return json({ success: false, message: 'upstream target error' }, 502);
        }
        return json({
          success: true,
          count: apiKey === 'key-source' ? 1 : 0,
          gifts: apiKey === 'key-source'
            ? [{ id: 88, code: 'GIFT88CODE123456', full_domain: 'demo.cc.cd', status: 'pending', expires_at: '2026-12-20 00:00:00' }]
            : [],
        });
      }
      if (query.action === 'initiate') {
        assert.equal(apiKey, 'key-source');
        return json({
          success: true,
          data: { gift_id: 901, subdomain_id: 501, full_domain: 'demo.cc.cd', code: 'CODE901ABCDEFGHI', expires_at: '2026-12-20 12:00:00' },
        });
      }
      if (query.action === 'accept') {
        assert.equal(apiKey, 'key-target');
        if (options.acceptFailure) {
          return json({ success: false, error_code: 'quota_exceeded', message: 'target limit reached' }, 429);
        }
        return json({
          success: true,
          data: { gift_id: 901, subdomain_id: options.newSubdomainId ?? 501, full_domain: 'demo.cc.cd', from_userid: 1001 },
        });
      }
      if (query.action === 'cancel') {
        return json({ success: true, data: { gift_id: body.gift_id, subdomain_id: 501, full_domain: 'demo.cc.cd' } });
      }
    }

    throw new Error(`Unexpected call: ${query.endpoint}/${query.action}`);
  };

  async function api(pathname, method = 'GET', body) {
    const response = await worker.fetch(new Request(`https://synthetic.invalid${pathname}`, {
      method,
      headers: { Authorization: `Bearer ${env.ADMIN_TOKEN}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }), env, { waitUntil() {}, passThroughOnException() {} });
    return { status: response.status, data: await response.json() };
  }

  try { await run({ sqlite, calls, api }); }
  finally { globalThis.fetch = originalFetch; sqlite.close(); }
}

await test('permanent upgrade assist endpoints never invoke domain gifts endpoints', () => fixture({}, async ({ calls, api }) => {
  await api('/api/assist/create', 'POST', { account_id: 1, subdomain_id: 501 });
  await api('/api/assist/assist', 'POST', { assist_code: 'UPG12345' });
  await api('/api/assist/cancel', 'POST', { account_id: 1, gift_id: 77 });
  assert.equal(calls.filter(c => c.endpoint === 'gifts').length, 0, 'assist must never hit gifts/*');
  assert(calls.some(c => c.endpoint === 'permanent_upgrade' && c.action === 'create'));
  assert(calls.some(c => c.endpoint === 'permanent_upgrade' && c.action === 'assist'));
  assert(calls.some(c => c.endpoint === 'permanent_upgrade' && c.action === 'cancel'));
}));

await test('GET /api/gifts isolates per-account failures', () => fixture({ targetListError: true }, async ({ api }) => {
  const res = await api('/api/gifts');
  assert.equal(res.status, 200);
  assert.equal(res.data.accounts.length, 2);
  assert.equal(res.data.accounts[0].gifts.length, 1);
  assert.match(res.data.accounts[1].error, /502|gifts\/list|upstream target error/);
}));

await test('POST /api/domains/:id/gift-initiate generates a gift code', () => fixture({}, async ({ api }) => {
  const res = await api('/api/domains/501/gift-initiate', 'POST');
  assert.equal(res.status, 200);
  assert.equal(res.data.code, 'CODE901ABCDEFGHI');
  assert.equal(res.data.gift_id, 901);
}));

await test('gift-transfer rejects same-account and exhausted target before initiating gift', () => fixture({ targetAvailable: 0 }, async ({ calls, api }) => {
  const same = await api('/api/domains/501/gift-transfer', 'POST', { target_account_id: 1 });
  assert.equal(same.status, 400);
  const exhausted = await api('/api/domains/501/gift-transfer', 'POST', { target_account_id: 2 });
  assert.equal(exhausted.status, 400);
  assert.equal(exhausted.data.error_code, 'quota_exceeded');
  assert.equal(calls.filter(c => c.endpoint === 'gifts' && c.action === 'initiate').length, 0);
}));

await test('gift-transfer completes transfer and moves cached domain ownership to target account', () => fixture({ newSubdomainId: 777 }, async ({ sqlite, api }) => {
  const res = await api('/api/domains/501/gift-transfer', 'POST', { target_account_id: 2 });
  assert.equal(res.status, 200);
  assert.equal(res.data.transfer_completed, true);
  assert.equal(res.data.to_account_id, 2);
  const oldRow = sqlite.prepare('SELECT * FROM domains_cache WHERE id = 501').get();
  const newRow = sqlite.prepare('SELECT * FROM domains_cache WHERE id = 777').get();
  assert.equal(oldRow, undefined);
  assert.equal(newRow.account_id, 2);
  assert.equal(newRow.full_domain, 'demo.cc.cd');
}));

await test('gift-transfer preserves generated code and gift_id when accept fails', () => fixture({ acceptFailure: true }, async ({ sqlite, api }) => {
  const res = await api('/api/domains/501/gift-transfer', 'POST', { target_account_id: 2 });
  assert.equal(res.status, 400);
  assert.equal(res.data.partial_created, true);
  assert.equal(res.data.code, 'CODE901ABCDEFGHI');
  assert.equal(res.data.gift_id, 901);
  assert.equal(sqlite.prepare('SELECT account_id FROM domains_cache WHERE id = 501').get().account_id, 1);
}));

await test('accept gift moves local domain ownership and cancel gift succeeds', () => fixture({ newSubdomainId: 888 }, async ({ sqlite, api }) => {
  const acc = await api('/api/gifts/accept', 'POST', { account_id: 2, code: 'code901abcdefghi' });
  assert.equal(acc.status, 200);
  assert.equal(sqlite.prepare('SELECT * FROM domains_cache WHERE id = 501').get(), undefined);
  assert.equal(sqlite.prepare('SELECT account_id FROM domains_cache WHERE id = 888').get().account_id, 2);

  const can = await api('/api/gifts/cancel', 'POST', { account_id: 1, gift_id: 88 });
  assert.equal(can.status, 200);
}));

await test('PREVIEW_READ_ONLY blocks all gift write routes', () => fixture({ previewReadOnly: true }, async ({ calls, api }) => {
  for (const [p, b] of [
    ['/api/domains/501/gift-initiate', undefined],
    ['/api/domains/501/gift-transfer', { target_account_id: 2 }],
    ['/api/gifts/accept', { account_id: 2, code: 'CODE901ABCDEFGHI' }],
    ['/api/gifts/cancel', { account_id: 1, gift_id: 88 }],
  ]) {
    const res = await api(p, 'POST', b);
    assert.equal(res.status, 403);
    assert.equal(res.data.error_code, 'preview_read_only');
  }
  assert.equal(calls.length, 0);
}));

const failed = results.filter(r => !r.passed);
console.log(JSON.stringify({ passed: results.length - failed.length, failed: failed.length, total: results.length, failures: failed }, null, 2));
if (failed.length) process.exitCode = 1;
