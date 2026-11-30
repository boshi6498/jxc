import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { test } from 'node:test';

test('采购成本加权计算、报损审核及不可变性', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'jxc-stock-loss-'));
  const socket = net.createServer();
  await new Promise((resolve) => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port;
  await new Promise((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));
  const server = spawn(process.execPath, ['server.js'], {
    env: { ...process.env, DATA_DIR: directory, PORT: String(port), APP_SECRET: 'test-secret-that-is-at-least-32-characters', APP_PASSWORD: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  server.stdout.on('data', (data) => { output += data; });
  server.stderr.on('data', (data) => { output += data; });
  const base = `http://127.0.0.1:${port}`;
  let cookie = '';
  async function request(url, method = 'GET', body, expected = 200) {
    const response = await fetch(`${base}${url}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (response.headers.get('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
    const result = response.status === 204 ? null : await response.json();
    assert.equal(response.status, expected, JSON.stringify(result));
    return result;
  }
  try {
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (server.exitCode !== null) throw new Error(`Server exited: ${output}`);
      try { if ((await fetch(`${base}/api/health`)).ok) { ready = true; break; } } catch {}
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(ready, `Server did not start: ${output}`);
    await request('/api/register', 'POST', { username: 'testuser', password: 'Test1234' }, 201);
    const init = await request('/api/init');
    const product = await request('/api/products', 'POST', { name: '商品', sku: 'P001', unit: '个', category_id: init.categories[0].id, stock: 10, cost: 2, price: 5 }, 201);
    await request(`/api/products/${product.id}`, 'PUT', { ...product, sku: 'p001' });
    const duplicate = await request(`/api/products/${product.id}`, 'PUT', { ...product, sku: 'NEW' });
    assert.equal(duplicate.sku, 'NEW');
    const other = await request('/api/products', 'POST', { name: '其他商品', sku: 'P002', unit: '个', category_id: init.categories[0].id, stock: 0, cost: 0, price: 1 }, 201);
    assert.equal((await request(`/api/products/${other.id}`, 'PUT', { ...other, sku: 'NEW' }, 400)).error, '该商品已存在');
    const supplier = await request('/api/suppliers', 'POST', { name: '供应商' }, 201);
    const purchase = await request('/api/orders', 'POST', { type: 'purchase', date: '2026-02-01', partyId: supplier.id, items: [{ productId: product.id, quantity: 10, unitPrice: 4 }] }, 201);
    await request(`/api/orders/${purchase.id}/audit`, 'POST');
    let current = (await request('/api/init')).products.find((item) => item.id === product.id);
    assert.equal(current.stock, 20);
    assert.equal(current.cost, 3);
    await request(`/api/orders/${purchase.id}/reverse`, 'POST');
    current = (await request('/api/init')).products.find((item) => item.id === product.id);
    assert.equal(current.stock, 10);
    assert.equal(current.cost, 2);
    await request(`/api/orders/${purchase.id}`, 'PUT', { type: 'purchase', date: '2026-02-01', partyId: supplier.id, items: [{ productId: product.id, quantity: 10, unitPrice: 4 }] });
    assert.equal((await request('/api/init')).products.find((item) => item.id === product.id).cost, 3);

    const roundingProduct = await request('/api/products', 'POST', { name: '分成本商品', sku: 'ROUND', unit: '个', category_id: init.categories[0].id, stock: 1, cost: 0, price: 1 }, 201);
    const earlierLoss = await request('/api/stock-losses', 'POST', { date: '2026-02-02', note: '采购前报损', items: [{ productId: roundingProduct.id, quantity: 1 }], voucher: { fileName: 'broken-before.png', dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' } }, 201);
    await request(`/api/stock-losses/${earlierLoss.id}/audit`, 'POST');
    const roundingPurchase = await request('/api/orders', 'POST', { type: 'purchase', date: '2026-02-02', partyId: supplier.id, items: [{ productId: roundingProduct.id, quantity: 1, unitPrice: 0.01 }] }, 201);
    await request(`/api/orders/${roundingPurchase.id}/audit`, 'POST');
    await request(`/api/orders/${roundingPurchase.id}/reverse`, 'POST');
    current = (await request('/api/init')).products.find((item) => item.id === roundingProduct.id);
    assert.equal(current.stock, 0);
    assert.equal(current.cost, 0);

    const lossBody = { date: '2026-02-02', note: '破损', items: [{ productId: product.id, quantity: 2 }] };
    assert.match((await request('/api/stock-losses', 'POST', lossBody, 400)).error, /图片/);
    const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const loss = await request('/api/stock-losses', 'POST', { ...lossBody, voucher: { fileName: 'broken.png', dataUrl: image } }, 201);
    assert.equal((await request('/api/init')).products.find((item) => item.id === product.id).stock, 20);
    const updated = await request(`/api/stock-losses/${loss.id}`, 'PUT', { ...lossBody, items: [{ productId: product.id, quantity: 3 }] });
    assert.equal(updated.total, 9);
    await request(`/api/stock-losses/${loss.id}/audit`, 'POST');
    current = (await request('/api/init')).products.find((item) => item.id === product.id);
    assert.equal(current.stock, 17);
    assert.equal(current.cost, 3);
    assert.match((await request(`/api/stock-losses/${loss.id}`, 'PUT', lossBody, 409)).error, /不可编辑/);
    assert.match((await request(`/api/stock-losses/${loss.id}`, 'DELETE', undefined, 409)).error, /不可删除/);
    const backup = await request('/api/backup');
    assert.equal(backup.data.stock_losses.length, 2);
    assert.equal(backup.data.stock_loss_vouchers.length, 2);
  } finally {
    if (server.exitCode === null) {
      const exited = once(server, 'exit');
      server.kill();
      await exited;
    }
    await rm(directory, { recursive: true, force: true });
  }
});
