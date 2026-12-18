import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

// This suite only starts a disposable, loopback PB. It never uses .env or a
// configured external backend, and removes both its database and test accounts.
test('seller API and PocketBase rules against disposable real backend', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'meinhaben-seller-'));
  const version = (await readFile('pocketbase/version', 'utf8')).trim();
  const binary = resolve(`pocketbase/.bin/${version}/pocketbase`);
  const args = [`--dir=${directory}`, `--migrationsDir=${resolve('pocketbase/pb_migrations')}`, `--hooksDir=${resolve('pocketbase/pb_hooks')}`];
  const password = randomBytes(24).toString('hex');
  for (const command of [['migrate', 'up'], ['superuser', 'upsert', 'local-test@example.invalid', password]]) {
    const result = spawnSync(binary, [...args, ...command], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr + result.stdout);
  }
  const socket = createServer(); await new Promise<void>(r => socket.listen(0, '127.0.0.1', r));
  const port = (socket.address() as { port: number }).port; await new Promise<void>(r => socket.close(() => r()));
  const url = `http://127.0.0.1:${port}`;
  const child = spawn(binary, [...args, 'serve', `--http=127.0.0.1:${port}`], { stdio: 'ignore' });
  const oldURL = process.env.POCKETBASE_URL, oldInternal = process.env.POCKETBASE_INTERNAL_URL;
  process.env.POCKETBASE_URL = process.env.POCKETBASE_INTERNAL_URL = url;
  try {
    for (let attempt = 0; ; attempt++) {
      try { if ((await fetch(`${url}/api/health`)).ok) break; } catch {}
      if (attempt > 100) throw new Error('Local test PB failed to start');
      await new Promise(r => setTimeout(r, 50));
    }
    const raw = async (path: string, token = '', method = 'GET', data?: any) => {
      const response = await fetch(`${url}/api/${path}`, { method, headers: { Authorization: token, ...(data && !(data instanceof FormData) ? { 'Content-Type': 'application/json' } : {}) }, body: data instanceof FormData ? data : data ? JSON.stringify(data) : undefined });
      return { status: response.status, body: response.status === 204 ? null : await response.json() };
    };
    const admin = (await raw('collections/_superusers/auth-with-password', '', 'POST', { identity: 'local-test@example.invalid', password })).body.token;
    const create = async (collection: string, data: any) => {
      const result = await raw(`collections/${collection}/records`, admin, 'POST', data); assert.equal(result.status, 200, JSON.stringify(result.body)); return result.body;
    };
    const seller = await create('sellers', { email: 'seller@example.invalid', password, passwordConfirm: password, enabled: true });
    const other = await create('sellers', { email: 'other@example.invalid', password, passwordConfirm: password, enabled: true });
    const disabled = await create('sellers', { email: 'disabled@example.invalid', password, passwordConfirm: password, enabled: false });
    const category = await create('categories', { name: 'Technik', slug: 'technik', icon: 'tech', sort_order: 0 });
    async function connect(email: string) {
      const client = new Client({ name: 'integration', version: '1' });
      await client.connect(new StdioClientTransport({
        command: process.execPath, args: ['--import', 'tsx', 'src/seller/mcp.ts'],
        env: { POCKETBASE_URL: url, POCKETBASE_INTERNAL_URL: url, SELLER_EMAIL: email, SELLER_PASSWORD: password },
      }));
      t.after(() => client.close());
      return client;
    }
    const client = await connect(seller.email);
    const second = await connect(other.email);
    const blocked = await connect(disabled.email);
    const call = async (name: string, args = {}, who = client, fail = false) => {
      const result = await who.callTool({ name, arguments: args });
      const first = result.content[0];
      assert.equal(first.type, 'text');
      assert.equal(Boolean(result.isError), fail, first.text);
      return fail ? null : JSON.parse(first.text);
    };
    assert.equal((await client.listTools()).tools.length, 8);
    assert.equal((await call('list_categories'))[0].id, category.id);
    await call('list_categories', {}, blocked, true);
    const token = (await raw('collections/sellers/auth-with-password', '', 'POST', { identity: seller.email, password })).body.token;
    assert.equal((await raw('collections/sellers/records', '', 'POST', { email: 'signup@example.invalid', password, passwordConfirm: password, enabled: true })).status, 403);
    assert.equal((await raw(`collections/sellers/records/${seller.id}`, token, 'PATCH', { enabled: false })).status, 403);
    const id = 'sellerlisting01';
    const draft = { id, title: 'Testfund', description: 'Ein schöner Fund.', category: category.id, price_cents: 1000, condition: 'good', details: [] };
    await call('create_listing', { ...draft, owner: other.id, published: true }, client, true);
    const saved = await call('create_listing', draft);
    assert.equal(saved.owner, seller.id);
    assert.equal(saved.published, false);
    assert.equal((await call('create_listing', draft)).id, id);
    assert.equal((await call('list_listings')).length, 1);
    assert.equal((await raw('collections/listings/records')).body.totalItems, 0);
    assert.equal((await raw(`collections/listings/records/${id}`, token, 'PATCH', { owner: other.id })).status, 404);
    await call('get_listing', { id }, second, true);
    await call('set_publication', { id, published: true }, client, true);
    const imageIds = ['sellerphoto0001', 'sellerphoto0002'];
    const base64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
    for (const photo_id of imageIds) {
      for (let retry = 0; retry < 2; retry++) {
        const photo = await call('upload_photo', { id, photo_id, base64, mime: 'image/png', alt: 'Test' });
        assert.equal((await fetch(photo.url)).status, 200);
      }
    }
    assert.equal((await raw('collections/listing_images/records')).body.totalItems, 0);
    await call('arrange_photos', { id, order: [imageIds[1]] });
    assert.deepEqual((await call('get_listing', { id })).photos.map((p: any) => p.id), [...imageIds].reverse());
    await call('set_publication', { id, published: true });
    assert.deepEqual(await call('list_listings', {}, second), []);
    await call('update_listing', { id, status: 'sold' }, second, true);
    await call('arrange_photos', { id, order: [], remove: [imageIds[0]] });
    await call('arrange_photos', { id, order: [], remove: [imageIds[1]] }, client, true);
    assert.equal((await raw(`collections/listing_images/records/${imageIds[1]}`, token, 'DELETE')).status, 400);
    await call('update_listing', { id, title: 'Sofort sichtbar', status: 'sold' });
    assert.equal((await raw(`collections/listings/records/${id}`)).body.status, 'sold');
    if (process.env.SELLER_TEST_SSR === '1') await t.test('removed seller UI and live MCP edits', async () => {
      const reservation = createServer(); await new Promise<void>(r => reservation.listen(0, '127.0.0.1', r));
      const appPort = (reservation.address() as { port: number }).port; await new Promise<void>(r => reservation.close(() => r()));
      const origin = `http://127.0.0.1:${appPort}`;
      const runtime = spawn(process.execPath, ['dist/server/entry.mjs'], { env: { ...process.env, HOST: '127.0.0.1', PORT: String(appPort) }, stdio: 'ignore' });
      try {
        for (let attempt = 0; ; attempt++) {
          try { if ((await fetch(`${origin}/healthz`)).ok) break; } catch {}
          if (attempt > 100) throw new Error('Built runtime failed to start');
          await new Promise(r => setTimeout(r, 50));
        }
        assert.equal((await fetch(`${origin}/verkaufen/`)).status, 404);
        assert.equal((await fetch(`${origin}/verkaufen/api/login`, { method: 'POST' })).status, 404);
        const publicPage = await fetch(`${origin}/inserat/artikel-${id}/`);
        assert.equal(publicPage.status, 200); assert.match(await publicPage.text(), /Sofort sichtbar/);
      } finally { runtime.kill('SIGTERM'); await new Promise(r => runtime.once('exit', r)); }
    });
    await call('set_publication', { id, published: false });
    assert.equal((await raw(`collections/listings/records/${id}`)).status, 404);
    await raw(`collections/sellers/records/${seller.id}`, admin, 'PATCH', { enabled: false });
    await call('list_listings', {}, client, true);
  } finally {
    if (oldURL === undefined) delete process.env.POCKETBASE_URL; else process.env.POCKETBASE_URL = oldURL;
    if (oldInternal === undefined) delete process.env.POCKETBASE_INTERNAL_URL; else process.env.POCKETBASE_INTERNAL_URL = oldInternal;
    child.kill('SIGTERM'); await new Promise(r => child.once('exit', r));
    await rm(directory, { recursive: true, force: true });
  }
});
