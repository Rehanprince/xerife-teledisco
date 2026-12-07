'use strict';
// End-to-end test WITHOUT Telegram: fake storage in local folder,
// real WebDAV server and real mount with rclone + WinFsp (Windows) or macFUSE (macOS).
// Usage: node test/test-drive.js
const fs = require('fs');
const fsp = fs.promises; // on mounted drive use ALWAYS async: same process serves files
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');
const { IndexStore } = require('../src/index-store');
const { DriveServer } = require('../src/webdav');
const { Mounter, freeLetters, freeMountPoints, mountPointExists } = require('../src/mount');

const isWindows = process.platform === 'win32';
const isMac = process.platform === 'darwin';

class FakeStorage {
  constructor(dir) { this.dir = dir; this.n = 1; this.uploads = 0; this.deleted = []; fs.mkdirSync(dir, { recursive: true }); }
  async uploadFile(local, name, caption, onP) { const id = this.n++; fs.copyFileSync(local, path.join(this.dir, String(id))); this.uploads++; onP && onP(1); return { msgId: id, size: fs.statSync(local).size }; }
  novoEnvio() { const ch = []; return { escrever: async (b) => { ch.push(Buffer.from(b)); }, concluir: async () => { const id = this.n++; const d = Buffer.concat(ch); fs.writeFileSync(path.join(this.dir, String(id)), d); this.uploads++; return { msgId: id, size: d.length }; }, cancelar() {} }; }
  async deleteMessages(ids) { for (const id of ids) { fs.rmSync(path.join(this.dir, String(id)), { force: true }); this.deleted.push(id); } }
  async *readRange(pt, s, e) { const id = typeof pt === 'object' ? pt.msgId : pt; const fd = fs.openSync(path.join(this.dir, String(id)), 'r'); try { let pos = s; while (pos <= e) { const len = Math.min(1 << 20, e - pos + 1); const b = Buffer.alloc(len); const r = fs.readSync(fd, b, 0, len, pos); if (!r) break; yield b.subarray(0, r); pos += r; } } finally { fs.closeSync(fd); } }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (b) => crypto.createHash('sha1').update(b).digest('hex');

// Determines rclone path based on platform
function getRclonePath() {
  if (isWindows) {
    return path.join(__dirname, '..', 'vendor', 'rclone.exe');
  } else if (isMac) {
    return path.join(__dirname, '..', 'vendor', 'rclone');
  }
  return path.join(__dirname, '..', 'vendor', 'rclone');
}

// Determines root mount point for tests
function getMountRoot(mountPoint) {
  if (isWindows) {
    return `${mountPoint}:\\`;
  } else {
    return mountPoint;
  }
}

(async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'teledisco-test-'));
  const index = new IndexStore(path.join(base, 'indice.json'));
  const storage = new FakeStorage(path.join(base, 'fake-telegram'));
  const token = 'tok' + Date.now();
  const server = new DriveServer({ index, storage, tmpDir: path.join(base, 'temp'), token, log: console.log });
  const port = await server.listen(0);
  console.log('server on port', port);

  // 1) testes HTTP diretos
  const H = { Authorization: `Bearer ${token}` };
  let r = await fetch(`http://127.0.0.1:${port}/`, { method: 'PROPFIND', headers: { ...H, Depth: '1' } });
  assert.strictEqual(r.status, 207);
  r = await fetch(`http://127.0.0.1:${port}/`, { method: 'PROPFIND' });
  assert.strictEqual(r.status, 401, 'no token must reject');
  r = await fetch(`http://127.0.0.1:${port}/Pasta%20A`, { method: 'MKCOL', headers: H });
  assert.strictEqual(r.status, 201);
  const data = crypto.randomBytes(3 * 1024 * 1024 + 123);
  r = await fetch(`http://127.0.0.1:${port}/Pasta%20A/arquivo%20%C3%A7.bin`, { method: 'PUT', headers: H, body: data });
  assert.strictEqual(r.status, 201);
  r = await fetch(`http://127.0.0.1:${port}/Pasta%20A/arquivo%20%C3%A7.bin`, { headers: { ...H, Range: 'bytes=1048570-2097160' } });
  assert.strictEqual(r.status, 206);
  const part = Buffer.from(await r.arrayBuffer());
  assert.ok(part.equals(data.subarray(1048570, 2097161)), 'incorrect range');
  r = await fetch(`http://127.0.0.1:${port}/Pasta%20A/arquivo%20%C3%A7.bin`, { method: 'MOVE', headers: { ...H, Destination: `http://127.0.0.1:${port}/Pasta%20A/renomeado.bin` } });
  assert.strictEqual(r.status, 201);
  assert.ok(index.get('/Pasta A/renomeado.bin') && !index.get('/Pasta A/arquivo ç.bin'));
  assert.strictEqual(storage.uploads, 1, 'move cannot re-upload');
  console.log('OK: HTTP (PROPFIND, MKCOL, PUT, Range, MOVE, token)');

  // 2) montagem real (só se rclone e driver FUSE estiverem disponíveis)
  const rclonePath = getRclonePath();
  if (!fs.existsSync(rclonePath)) {
    console.log('WARNING: rclone not found at', rclonePath, '- skipping mount test');
    await server.close();
    console.log('HTTP tests passed. Mount test skipped.');
    return;
  }

  // Verifica driver FUSE
  const { isFuseAvailable } = require('../src/fuse');
  if (!isFuseAvailable()) {
    console.log('WARNING: FUSE driver not available (WinFsp on Windows, macFUSE on macOS) - skipping mount test');
    await server.close();
    console.log('HTTP tests passed. Mount test skipped.');
    return;
  }

  // 2) montagem real
  const mountPoint = (await freeMountPoints()).reverse()[0];
  const mounter = new Mounter({ rclonePath, cacheDir: path.join(base, 'cache'), log: (...a) => console.log(...a) });
  const m = await mounter.mount({ mountPoint, port, token, label: 'TeleDiscoTeste', cacheSizeGB: 1 });
  console.log('mounted', m);
  try {
    const root = getMountRoot(m.mountPoint || m.letter);
    const ls = await fsp.readdir(root);
    assert.deepStrictEqual(ls, ['Pasta A']);
    const got = await fsp.readFile(path.join(root, 'Pasta A', 'renomeado.bin'));
    assert.strictEqual(sha(got), sha(data), 'read from drive differs');
    console.log('OK: reading from drive', m.mountPoint || m.letter);

    await fsp.mkdir(path.join(root, 'Nova Pasta', 'Sub'), { recursive: true });
    const big = crypto.randomBytes(12 * 1024 * 1024);
    await fsp.writeFile(path.join(root, 'Nova Pasta', 'Sub', 'grande.dat'), big);
    await fsp.writeFile(path.join(root, 'nota.txt'), 'olá TeleDisco');
    await fsp.rename(path.join(root, 'nota.txt'), path.join(root, 'Nova Pasta', 'nota-movida.txt'));
    // espera o write-back do rclone enviar
    for (let i = 0; i < 60; i++) {
      const n = index.get('/Nova Pasta/Sub/grande.dat');
      const t = index.get('/Nova Pasta/nota-movida.txt');
      if (n && n.size === big.length && t && t.size > 0 && !index.get('/nota.txt')) break;
      await sleep(500);
    }
    const n = index.get('/Nova Pasta/Sub/grande.dat');
    assert.ok(n && n.size === big.length, 'large file did not reach index');
    const chunks = [];
    for (const p of n.parts) for await (const b of storage.readRange(p, 0, p.size - 1)) chunks.push(b);
    assert.strictEqual(sha(Buffer.concat(chunks)), sha(big), 'sent content differs');
    assert.ok(index.get('/Nova Pasta/nota-movida.txt'), 'rename between folders failed');
    console.log('OK: writing, folders and moving via drive');

    await fsp.rm(path.join(root, 'Nova Pasta'), { recursive: true, force: true });
    for (let i = 0; i < 40 && index.get('/Nova Pasta'); i++) await sleep(500);
    assert.ok(!index.get('/Nova Pasta'), 'delete folder failed');
    console.log('OK: delete folder; messages deleted:', storage.deleted.length);
    assert.ok(!fs.existsSync(path.join(base, 'temp')), 'direct upload cannot create temp folder');
    const cacheBytes = fs.existsSync(path.join(base, 'cache')) ? fs.readdirSync(path.join(base, 'cache'), { recursive: true }).map((f) => { try { const st = fs.statSync(path.join(base, 'cache', f)); return st.isFile() ? st.size : 0; } catch { return 0; } }).reduce((a, b) => a + b, 0) : 0;
    assert.strictEqual(cacheBytes, 0, 'direct mode cannot store cache on disk');
    console.log('OK: nothing written to local disk (no temp and no cache)');
  } finally {
    await mounter.unmount();
    await server.close();
  }
  console.log('\nALL TESTS PASSED');
  process.exit(0);
})().catch((e) => { console.error('FALHOU:', e); process.exit(1); });
