/** 离线回归：Cloudflare 增强（双鉴权 / 邮箱保护策略 / Workers / Routes / GitHub / Upsert A）。 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bundle = await build({
  stdin: {
    contents: `export {default as worker} from './src/index'; export {createD1FromSqlite} from './server/d1-sqlite'; export {DatabaseManager} from './src/db';`,
    resolveDir: repo,
  },
  bundle: true,
  write: false,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  external: ['cloudflare:sockets'],
});
const source = `${bundle.outputFiles[0].text}\n//# sourceURL=synthetic-cf-ext-monitors.bundle.mjs`;
const { worker, createD1FromSqlite, DatabaseManager } = await import(
  `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
);

const originalFetch = globalThis.fetch;
const originalProbe = globalThis.__DNSHE_NODE_TLS_PROBE__;
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function makeUstarTarGz(files) {
  const blocks = [];
  for (const { name, content } of files) {
    const data = Buffer.from(content, 'utf8');
    const hdr = Buffer.alloc(512, 0);
    hdr.write(name, 0, Math.min(name.length, 100), 'utf8');
    hdr.write('0000644\0', 100, 8, 'ascii');
    hdr.write('0000000\0', 108, 8, 'ascii');
    hdr.write('0000000\0', 116, 8, 'ascii');
    hdr.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
    hdr.write('00000000000\0', 136, 12, 'ascii');
    hdr.fill(0x20, 148, 156); // checksum placeholder
    hdr.write('0', 156, 1, 'ascii');
    hdr.write('ustar\0', 257, 6, 'ascii');
    hdr.write('00', 263, 2, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += hdr[i];
    hdr.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
    blocks.push(hdr);
    const padLen = Math.ceil(data.length / 512) * 512;
    const body = Buffer.alloc(padLen, 0);
    data.copy(body, 0);
    blocks.push(body);
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

const results = [];
async function test(name, run) {
  try {
    await run();
    results.push({ name, passed: true });
    console.log(`PASS ${name}`);
  } catch (err) {
    results.push({ name, passed: false, error: err.message });
    console.error(`FAIL ${name}: ${err.message}`);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.__DNSHE_NODE_TLS_PROBE__ = originalProbe;
  }
}

async function fixture(run) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(path.join(repo, 'schema.sql'), 'utf8'));
  const DB = createD1FromSqlite(sqlite);
  const env = {
    DB,
    AES_KEY: 'synthetic-cf-ext-aes',
    ADMIN_TOKEN: 'synthetic-cf-ext-admin',
    WEBHOOK_URL: 'https://hooks.invalid/notify',
    WEBHOOK_TYPE: 'custom',
    BLOCKED_CF_EMAILS: 'blocked@example.test',
  };
  const manager = new DatabaseManager(DB, env.AES_KEY);
  await manager.ensureTables();

  const cfAccountId = '1'.repeat(32);
  const zoneId = '2'.repeat(32);
  const state = {
    records: [],
    workers: new Map([['existing-worker', 'export default { fetch() { return new Response("ok"); } };']]),
    routes: [{ id: 'rt-1', pattern: 'api.example.test/*', script: 'existing-worker' }],
    notifications: [],
    cfCalls: [],
  };

  globalThis.__DNSHE_NODE_TLS_PROBE__ = async (host, port) => {
    if (host.includes('bad-ssl')) {
      return { ok: false, port, expires: null, days_left: null, issuer: '', error: 'TLS 连接超时' };
    }
    const exp = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
    return { ok: true, port, expires: exp, days_left: 5, issuer: 'Synthetic CA', error: '' };
  };

  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method || 'GET';
    const headers = new Headers(init.headers);

    if (url.hostname === 'hooks.invalid') {
      state.notifications.push(JSON.parse(String(init.body || '{}')));
      return json({ ok: true });
    }

    if (url.hostname === 'rdap.org') {
      const dom = decodeURIComponent(url.pathname.split('/').pop() || '');
      if (dom.endsWith('.cc.cd')) return json({ title: 'Not Found' }, 404);
      const exp = new Date(Date.now() + 120 * 86_400_000).toISOString();
      return json({
        events: [{ eventAction: 'expiration', eventDate: exp }],
        entities: [{ roles: ['registrar'], vcardArray: ['vcard', [['fn', {}, 'text', 'Synthetic Registrar']]] }],
      });
    }

    if (url.hostname === 'codeload.github.com') {
      const gz = makeUstarTarGz([
        { name: 'repo-main/wrangler.toml', content: 'name = "edge"\nmain = "src/edge.js"\n' },
        { name: 'repo-main/src/edge.js', content: 'export default { async fetch() { return new Response("gh"); } };\n' },
      ]);
      return new Response(gz, { status: 200, headers: { 'Content-Type': 'application/gzip' } });
    }

    if (url.hostname === 'api.cloudflare.com') {
      state.cfCalls.push({
        method,
        path: url.pathname,
        email: headers.get('X-Auth-Email'),
        authKey: headers.get('X-Auth-Key'),
        bearer: headers.get('Authorization'),
      });
      if (url.pathname === '/client/v4/user') {
        return json({ success: true, result: { id: 'u1', email: 'owner@example.test' } });
      }
      if (url.pathname === '/client/v4/accounts') {
        return json({ success: true, result: [{ id: cfAccountId, name: 'My CF Account' }] });
      }
      if (url.pathname === '/client/v4/zones') {
        return json({
          success: true,
          result: [{ id: zoneId, name: 'example.test', status: 'active', account: { id: cfAccountId, name: 'My CF Account' } }],
        });
      }
      if (url.pathname === `/client/v4/zones/${zoneId}`) {
        return json({ success: true, result: { id: zoneId, name: 'example.test', status: 'active' } });
      }
      if (url.pathname === `/client/v4/zones/${zoneId}/dns_records`) {
        if (method === 'GET') return json({ success: true, result: state.records });
        if (method === 'POST') {
          const b = JSON.parse(String(init.body));
          const rec = { id: `rec-${state.records.length + 1}`, ...b };
          state.records.push(rec);
          return json({ success: true, result: rec });
        }
      }
      if (url.pathname.startsWith(`/client/v4/zones/${zoneId}/dns_records/`) && method === 'PUT') {
        const rid = url.pathname.split('/').pop();
        const b = JSON.parse(String(init.body));
        const idx = state.records.findIndex((r) => r.id === rid);
        state.records[idx] = { id: rid, ...b };
        return json({ success: true, result: state.records[idx] });
      }
      if (url.pathname === `/client/v4/accounts/${cfAccountId}/workers/subdomain`) {
        return json({ success: true, result: { subdomain: 'my-sub' } });
      }
      if (url.pathname === `/client/v4/accounts/${cfAccountId}/workers/scripts`) {
        return json({
          success: true,
          result: Array.from(state.workers.keys()).map((id) => ({
            id,
            created_on: '2026-10-01T00:00:00Z',
            modified_on: '2026-12-10T00:00:00Z',
            etag: 'e1',
            usage_model: 'standard',
          })),
        });
      }
      if (url.pathname.startsWith(`/client/v4/accounts/${cfAccountId}/workers/scripts/`)) {
        const name = decodeURIComponent(url.pathname.split('/').pop() || '');
        if (method === 'GET') {
          return new Response(state.workers.get(name) || '', { status: 200, headers: { 'Content-Type': 'application/javascript' } });
        }
        if (method === 'PUT') {
          state.workers.set(name, 'updated');
          return json({ success: true, result: { id: name } });
        }
        if (method === 'DELETE') {
          state.workers.delete(name);
          return json({ success: true, result: null });
        }
      }
      if (url.pathname === `/client/v4/zones/${zoneId}/workers/routes`) {
        if (method === 'GET') return json({ success: true, result: state.routes });
        if (method === 'POST') {
          const b = JSON.parse(String(init.body));
          const created = { id: `rt-${state.routes.length + 1}`, pattern: b.pattern, script: b.script };
          state.routes.push(created);
          return json({ success: true, result: created });
        }
      }
      if (url.pathname.startsWith(`/client/v4/zones/${zoneId}/workers/routes/`) && method === 'DELETE') {
        const rid = url.pathname.split('/').pop();
        state.routes = state.routes.filter((r) => r.id !== rid);
        return json({ success: true, result: null });
      }
    }

    throw new Error(`Unexpected fetch: ${method} ${url.href}`);
  };

  async function api(pathname, method = 'GET', body) {
    const response = await worker.fetch(
      new Request(`https://synthetic.invalid${pathname}`, {
        method,
        headers: {
          Authorization: `Bearer ${env.ADMIN_TOKEN}`,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
      env,
      { waitUntil() {}, passThroughOnException() {} }
    );
    return { status: response.status, data: await response.json() };
  }

  try {
    await run({ api, state, sqlite, cfAccountId, zoneId });
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.__DNSHE_NODE_TLS_PROBE__ = originalProbe;
    sqlite.close();
  }
}

await test('blocks BLOCKED_CF_EMAILS account and supports Global API Key auth', () =>
  fixture(async ({ api, state }) => {
    const blocked = await api('/api/accounts', 'POST', {
      provider: 'cloudflare',
      auth_mode: 'global_key',
      email: 'blocked@example.test',
      api_token: 'synthetic_blocked_key',
    });
    assert.equal(blocked.status, 400);
    assert.match(blocked.data.message, /受保护账号/);

    const ok = await api('/api/accounts', 'POST', {
      provider: 'cloudflare',
      auth_mode: 'global_key',
      email: 'owner@example.test',
      api_token: 'synthetic_owner_global_key',
      alias: 'Owner Global',
    });
    assert.equal(ok.status, 200);
    const userCall = state.cfCalls.find((c) => c.path === '/client/v4/user');
    assert.equal(userCall.email, 'owner@example.test');
    assert.equal(userCall.authKey, 'synthetic_owner_global_key');
    assert.equal(userCall.bearer, null);

    const verify = await api(`/api/cf/accounts/${ok.data.account.id}/verify`, 'POST');
    assert.equal(verify.status, 200);
    assert.equal(verify.data.valid, true);
    assert.equal(verify.data.auth_mode, 'global_key');
    assert.equal(verify.data.zone_count, 1);
  }));

await test('Workers CRUD, Routes CRUD, GitHub tarball deploy & upsert_a_record work end-to-end', () =>
  fixture(async ({ api, zoneId }) => {
    const bound = await api('/api/accounts', 'POST', {
      provider: 'cloudflare',
      auth_mode: 'global_key',
      email: 'owner@example.test',
      api_token: 'synthetic_owner_global_key',
      alias: 'CF Main',
    });
    const acctId = bound.data.account.id;

    const listW = await api(`/api/cf/workers?account_id=${acctId}`);
    assert.equal(listW.status, 200);
    assert.equal(listW.data.subdomain, 'my-sub');
    assert.equal(listW.data.items[0].id, 'existing-worker');

    const getScript = await api(`/api/cf/workers/script?account_id=${acctId}&script_name=existing-worker`);
    assert.equal(getScript.status, 200);
    assert.match(getScript.data.code, /export default/);

    const putScript = await api('/api/cf/workers/script', 'PUT', {
      account_id: acctId,
      script_name: 'new-edge',
      code: 'export default { fetch() { return new Response("new"); } };',
    });
    assert.equal(putScript.status, 200);
    assert.equal(putScript.data.format, 'esm');

    const ghDeploy = await api('/api/cf/workers/deploy-github', 'POST', {
      account_id: acctId,
      repo_url: 'shiranzby/edge-demo',
      branch: 'main',
      worker_name: 'gh-edge',
    });
    assert.equal(ghDeploy.status, 200);
    assert.equal(ghDeploy.data.id, 'gh-edge');
    assert.equal(ghDeploy.data.entry, 'src/edge.js');

    const routesRes = await api(`/api/cf/routes?account_id=${acctId}&zone_id=${zoneId}`);
    assert.equal(routesRes.data.items.length, 1);
    const createdRoute = await api('/api/cf/routes', 'POST', {
      account_id: acctId,
      zone_id: zoneId,
      pattern: 'edge.example.test/*',
      script_name: 'gh-edge',
    });
    assert.equal(createdRoute.status, 200);
    const delRoute = await api(
      `/api/cf/routes?account_id=${acctId}&zone_id=${zoneId}&route_id=${createdRoute.data.route.id}`,
      'DELETE'
    );
    assert.equal(delRoute.status, 200);

    const createdA = await api('/api/cf/dns/upsert-a', 'POST', {
      zone: 'example.test',
      record_name: 'oregon',
      ip: '34.4.111.40',
      proxied: false,
    });
    assert.equal(createdA.status, 200);
    assert.equal(createdA.data.action, 'created');
    assert.equal(createdA.data.name, 'oregon.example.test');

    const updatedA = await api('/api/cf/dns/upsert-a', 'POST', {
      zone: 'example.test',
      record_name: 'oregon',
      ip: '35.5.5.5',
      proxied: false,
    });
    assert.equal(updatedA.status, 200);
    assert.equal(updatedA.data.action, 'updated');
    assert.equal(updatedA.data.old_ip, '34.4.111.40');
    assert.equal(updatedA.data.ip, '35.5.5.5');
  }));

const failed = results.filter((r) => !r.passed);
console.log(JSON.stringify({ passed: results.length - failed.length, failed: failed.length, total: results.length, failures: failed }, null, 2));
if (failed.length) process.exitCode = 1;
