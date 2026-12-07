'use strict';
// Cross-platform FUSE mounting abstraction
// Windows: uses rclone + WinFsp
// macOS: uses rclone + macFUSE (via fuse-bindings)
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const isWindows = process.platform === 'win32';
const isMac = process.platform === 'darwin';

let fuse = null;
if (isMac) {
  try {
    // fuse-bindings é opcional - só carrega no macOS
    fuse = require('fuse-bindings');
  } catch (e) {
    // fuse-bindings not installed; will be handled as a mount error
  }
}

function winfspInstalled() {
  if (!isWindows) return false;
  const candidates = [
    'C:\\Program Files (x86)\\WinFsp\\bin\\winfsp-x64.dll',
    'C:\\Program Files\\WinFsp\\bin\\winfsp-x64.dll',
  ];
  return candidates.some((p) => fs.existsSync(p));
}

function macfuseInstalled() {
  if (!isMac) return false;
  // Verifica se o macFUSE está instalado
  // Tenta carregar a biblioteca dinâmica
  try {
    require('fuse-bindings');
    return true;
  } catch {
    return false;
  }
}

function isFuseAvailable() {
  return isWindows ? winfspInstalled() : isMac ? macfuseInstalled() : false;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// On Windows, checks if a drive letter exists
// On macOS, checks if the mount point exists under /Volumes
async function mountPointExists(mountPoint) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    setTimeout(() => finish(false), 3000);
    fs.promises.access(mountPoint).then(() => finish(true), (e) => finish(e.code !== 'ENOENT'));
  });
}

async function freeMountPoints(skip) {
  if (isWindows) {
    const letters = [];
    for (let c = 68; c <= 90; c++) letters.push(String.fromCharCode(c));
    const used = await Promise.all(letters.map((L) => (L === skip ? true : mountPointExists(`${L}:\\`))));
    return letters.filter((L, i) => !used[i]);
  } else {
    // On macOS, returns available mount points under /Volumes
    // For simplicity, returns an array with a default name
    const base = '/Volumes/TeleDisco';
    if (skip && await mountPointExists(skip)) return [];
    if (await mountPointExists(base)) {
      // Try with numeric suffixes
      for (let i = 2; i <= 10; i++) {
        const mp = `${base}${i}`;
        if (!(await mountPointExists(mp))) return [mp];
      }
      return [];
    }
    return [base];
  }
}

class FuseMounter {
  constructor({ rclonePath, cacheDir, log }) {
    this.rclonePath = rclonePath;
    this.cacheDir = cacheDir;
    this.log = log || (() => {});
    this.proc = null;
    this.mode = null;
    this.mountPoint = null;
    this.onUnexpectedExit = null;
  }

  _emptyConf() {
    const p = path.join(this.cacheDir, 'rclone-vazio.conf');
    if (!fs.existsSync(p)) fs.writeFileSync(p, '');
    return p;
  }

  hasRclone() {
    return fs.existsSync(this.rclonePath);
  }

  async mount({ mountPoint, port, token, label, cacheSizeGB, comCache }) {
    if (isWindows) {
      return this._mountWindows({ mountPoint, port, token, label, cacheSizeGB, comCache });
    } else if (isMac) {
      return this._mountMac({ mountPoint, port, token, label, cacheSizeGB, comCache });
    } else {
      throw new Error(`Unsupported platform: ${process.platform}`);
    }
  }

  async _mountWindows({ mountPoint, port, token, label, cacheSizeGB, comCache }) {
    const letter = String(mountPoint || 'T').replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 1) || 'T';
    if (await mountPointExists(`${letter}:\\`)) throw new Error(`Letter ${letter}: is already in use. Choose another.`);
    if (!this.hasRclone()) throw new Error('rclone not found.');
    if (!winfspInstalled()) throw new Error('WinFsp not installed.');

    fs.mkdirSync(this.cacheDir, { recursive: true });
    const args = [
      'mount', ':webdav:', `${letter}:`,
      `--webdav-url=http://127.0.0.1:${port}/`,
      `--webdav-bearer-token=${token}`,
      '--webdav-vendor=other',
      ...(comCache ? ['--vfs-cache-mode=full', `--vfs-cache-max-size=${cacheSizeGB || 10}G`, '--vfs-cache-max-age=168h', '--vfs-write-back=3s'] : ['--vfs-cache-mode=off']),
      '--vfs-read-chunk-size=16M',
      '--vfs-read-chunk-size-limit=256M',
      '--buffer-size=1M',
      '--dir-cache-time=10s',
      '--poll-interval=0',
      '--timeout=2h',
      '--contimeout=30s',
      '--low-level-retries=20',
      '--transfers=2',
      `--cache-dir=${this.cacheDir}`,
      `--volname=${label || 'TeleDisco'}`,
      '-o', 'FileSystemName=TeleDisco',
      '--log-level=NOTICE',
      '--no-checksum',
      `--config=${this._emptyConf()}`,
    ];
    this.log('Mounting with rclone at', `${letter}:`, comCache ? '(with disk cache)' : '(direct upload, no disk cache)');
    const proc = spawn(this.rclonePath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    this.proc = proc;
    let lastErr = '';
    const RUIDO = /can't change size without --vfs-cache-mode|is recommended for this remote|symlinks not supported|have no hashes in common/i;
    const onData = (d) => { for (const s of d.toString().split(/\r?\n/).map((x) => x.trim()).filter(Boolean)) { if (RUIDO.test(s)) continue; lastErr = s; this.log('[rclone]', s); } };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    let exited = false;
    proc.on('exit', (code) => { exited = true; this.log('rclone exited with code', code); if (this.proc === proc) { this.proc = null; this.mode = null; this.mountPoint = null; if (this.onUnexpectedExit) this.onUnexpectedExit(code); } });
    for (let i = 0; i < 60; i++) {
      if (exited) throw new Error('rclone could not mount: ' + lastErr);
      if (await mountPointExists(`${letter}:\\`)) { this.mode = 'rclone'; this.mountPoint = `${letter}:`; return { mode: 'rclone', mountPoint: `${letter}:` }; }
      await sleep(500);
    }
    this.unmount();
    throw new Error('Tempo esgotado esperando a unidade aparecer. ' + lastErr);
  }

  async _mountMac({ mountPoint, port, token, label, cacheSizeGB, comCache }) {
    if (!this.hasRclone()) throw new Error('rclone not found.');
    if (!macfuseInstalled()) throw new Error('macFUSE not installed. Install with: brew install macfuse');

    // On macOS, mountPoint can be a full path or just a name
    let mp = mountPoint;
    if (!mp || mp === 'T') mp = '/Volumes/TeleDisco';
    if (!path.isAbsolute(mp)) mp = path.join('/Volumes', mp);

    if (await mountPointExists(mp)) throw new Error(`Mount point ${mp} is already in use.`);

    fs.mkdirSync(this.cacheDir, { recursive: true });

    // On macOS, rclone mounts to a directory, not a drive letter
    const args = [
      'mount', ':webdav:', mp,
      `--webdav-url=http://127.0.0.1:${port}/`,
      `--webdav-bearer-token=${token}`,
      '--webdav-vendor=other',
      ...(comCache ? ['--vfs-cache-mode=full', `--vfs-cache-max-size=${cacheSizeGB || 10}G`, '--vfs-cache-max-age=168h', '--vfs-write-back=3s'] : ['--vfs-cache-mode=off']),
      '--vfs-read-chunk-size=16M',
      '--vfs-read-chunk-size-limit=256M',
      '--buffer-size=1M',
      '--dir-cache-time=10s',
      '--poll-interval=0',
      '--timeout=2h',
      '--contimeout=30s',
      '--low-level-retries=20',
      '--transfers=2',
      `--cache-dir=${this.cacheDir}`,
      `--volname=${label || 'TeleDisco'}`,
      '--log-level=NOTICE',
      '--no-checksum',
      `--config=${this._emptyConf()}`,
      // Opções específicas do macFUSE
      '-o', 'allow_other',
      '-o', 'local',
      '-o', 'volname=TeleDisco',
    ];
    this.log('Mounting with rclone at', mp, comCache ? '(with disk cache)' : '(direct upload, no disk cache)');
    const proc = spawn(this.rclonePath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    this.proc = proc;
    let lastErr = '';
    const RUIDO = /can't change size without --vfs-cache-mode|is recommended for this remote|symlinks not supported|have no hashes in common/i;
    const onData = (d) => { for (const s of d.toString().split(/\r?\n/).map((x) => x.trim()).filter(Boolean)) { if (RUIDO.test(s)) continue; lastErr = s; this.log('[rclone]', s); } };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    let exited = false;
    proc.on('exit', (code) => { exited = true; this.log('rclone exited with code', code); if (this.proc === proc) { this.proc = null; this.mode = null; this.mountPoint = null; if (this.onUnexpectedExit) this.onUnexpectedExit(code); } });
    for (let i = 0; i < 60; i++) {
      if (exited) throw new Error('rclone could not mount: ' + lastErr);
      if (await mountPointExists(mp)) { this.mode = 'rclone'; this.mountPoint = mp; return { mode: 'rclone', mountPoint: mp }; }
      await sleep(500);
    }
    this.unmount();
    throw new Error('Tempo esgotado esperando o ponto de montagem aparecer. ' + lastErr);
  }

  async unmount() {
    const mp = this.mountPoint;
    if (this.proc) {
      const p = this.proc;
      this.proc = null;
      try { p.kill(); } catch {}
      // Aguarda o processo sair
      await new Promise((resolve) => {
        const check = setInterval(() => {
          if (p.killed) { clearInterval(check); resolve(); }
        }, 100);
        p.on('exit', () => { clearInterval(check); resolve(); });
        // Timeout de segurança
        setTimeout(() => { clearInterval(check); resolve(); }, 5000);
      });
    }
    // No macOS, pode precisar forçar desmontagem
    if (isMac && mp) {
      const { execFile } = require('child_process');
      await new Promise((resolve) => execFile('umount', ['-f', mp], () => resolve()));
    }
    this.mode = null; this.mountPoint = null;
  }
}

module.exports = {
  FuseMounter,
  winfspInstalled,
  macfuseInstalled,
  isFuseAvailable,
  freeMountPoints,
  mountPointExists,
};