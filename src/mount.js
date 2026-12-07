'use strict';
// Mounts the local WebDAV server as a drive (Windows: drive letter, macOS: /Volumes).
// Uses the cross-platform FuseMounter abstraction (rclone + WinFsp on Windows, rclone + macFUSE on macOS).
// Keeps backward compatibility with the old API (Mounter, winfspInstalled, freeLetters, driveExists).
const { FuseMounter, winfspInstalled, macfuseInstalled, isFuseAvailable, freeMountPoints, mountPointExists } = require('./fuse');
const fs = require('fs');
const path = require('path');

// IMPORTANT: never use fs.*Sync on mount points — this same process serves the mounted
// drive's files and a synchronous call deadlocks everything.
const driveExists = (L) => mountPointExists(`${L}:\\`);

// For compatibility: freeLetters returns free drive letters on Windows, free mount points on macOS
async function freeLetters(skip) {
  return freeMountPoints(skip);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * rclone creates a cache folder per mount (the path changes each time), and old ones were never
 * reused: in previous versions this filled up drive C:. Deletes old folders that have no pending
 * uploads ("Dirty"). Returns {deleted, bytes, kept}.
 */
async function limparCacheAntigo(cacheDir, keep) {
  const fsp = fs.promises;
  const r = { deleted: 0, bytes: 0, kept: 0 };
  const meta = path.join(cacheDir, 'vfsMeta'), data = path.join(cacheDir, 'vfs');
  let folders = [];
  try { folders = await fsp.readdir(data); } catch { return r; }
  const size = async (d) => { let t = 0; try { for (const e of await fsp.readdir(d, { withFileTypes: true, recursive: true })) if (e.isFile()) { try { t += (await fsp.stat(path.join(e.parentPath || e.path, e.name))).size; } catch {} } } catch {} return t; };
  const hasPending = async (d) => {
    try {
      for (const e of await fsp.readdir(d, { withFileTypes: true, recursive: true })) {
        if (!e.isFile()) continue;
        const txt = await fsp.readFile(path.join(e.parentPath || e.path, e.name), 'utf8').catch(() => '');
        if (/"Dirty":\s*true/.test(txt)) return true;
      }
    } catch {}
    return false;
  };
  for (const p of folders) {
    if (keep && p === keep) continue;
    if (await hasPending(path.join(meta, p))) { r.kept++; continue; }
    r.bytes += await size(path.join(data, p));
    await fsp.rm(path.join(data, p), { recursive: true, force: true }).catch(() => {});
    await fsp.rm(path.join(meta, p), { recursive: true, force: true }).catch(() => {});
    r.deleted++;
  }
  return r;
}

// Wrapper to maintain compatibility with existing code
class Mounter {
  constructor({ rclonePath, cacheDir, log }) {
    this._fuseMounter = new FuseMounter({ rclonePath, cacheDir, log });
    // Proxy properties
    Object.defineProperty(this, 'proc', { get: () => this._fuseMounter.proc, set: (v) => { this._fuseMounter.proc = v; } });
    Object.defineProperty(this, 'mode', { get: () => this._fuseMounter.mode, set: (v) => { this._fuseMounter.mode = v; } });
    Object.defineProperty(this, 'letter', { get: () => this._fuseMounter.mountPoint, set: (v) => { this._fuseMounter.mountPoint = v; } });
    this.onUnexpectedExit = null;
    Object.defineProperty(this._fuseMounter, 'onUnexpectedExit', { get: () => this.onUnexpectedExit, set: (v) => { this.onUnexpectedExit = v; } });
  }

  _emptyConf() { return this._fuseMounter._emptyConf(); }
  hasRclone() { return this._fuseMounter.hasRclone(); }

  async mount({ letter, port, token, label, cacheSizeGB, comCache }) {
    // On Windows, letter is the drive letter (e.g. 'T')
    // On macOS, letter can be the volume name (e.g. 'TeleDisco') or full path
    const mountPoint = letter || 'T';
    const result = await this._fuseMounter.mount({ mountPoint, port, token, label, cacheSizeGB, comCache });
    // Sync properties for compatibility
    this.mode = this._fuseMounter.mode;
    this.letter = this._fuseMounter.mountPoint;
    return { mode: this.mode, letter: this.letter };
  }

  async unmount() {
    await this._fuseMounter.unmount();
    this.mode = null; this.letter = null;
  }
}

// Also exports the new functions for direct use
module.exports = { Mounter, winfspInstalled, macfuseInstalled, isFuseAvailable, freeLetters, freeMountPoints, driveExists, mountPointExists, limparCacheAntigo };
