'use strict';
// Cross-platform abstraction for secure secret storage
// Windows: uses DPAPI via electron.safeStorage
// macOS: uses Keychain via keytar (fallback: locally encrypted file)
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { app } = require('electron');

const isWindows = process.platform === 'win32';
const isMac = process.platform === 'darwin';

let safeStorage = null;
let keytar = null;

try {
  safeStorage = require('electron').safeStorage;
} catch {}

if (isMac) {
  try {
    keytar = require('keytar');
  } catch {}
}

const SERVICE_NAME = 'Xerife TeleDisco';
const ACCOUNT_NAME = 'secrets';

function getLocalKeyPath() {
  const dataDir = app.getPath('userData');
  return path.join(dataDir, 'chave-local.bin');
}

function getLocalKey() {
  const p = getLocalKeyPath();
  try {
    const k = fs.readFileSync(p);
    if (k.length === 32) return k;
  } catch {}
  const k = crypto.randomBytes(32);
  fs.writeFileSync(p, k);
  return k;
}

async function encryptWithLocalKey(value) {
  const key = getLocalKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return 'local:' + Buffer.concat([iv, authTag, encrypted]).toString('base64');
}

async function decryptWithLocalKey(encrypted) {
  if (!encrypted.startsWith('local:')) {
    throw new Error('Formato inválido');
  }
  const key = getLocalKey();
  const b = Buffer.from(encrypted.slice(6), 'base64');
  const iv = b.subarray(0, 12);
  const authTag = b.subarray(12, 28);
  const data = b.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

// Windows: usa DPAPI via safeStorage
async function encryptWindows(value) {
  if (safeStorage && safeStorage.isEncryptionAvailable()) {
    return 'dpapi:' + safeStorage.encryptString(value).toString('base64');
  }
  return encryptWithLocalKey(value);
}

async function decryptWindows(encrypted) {
  if (encrypted.startsWith('dpapi:')) {
    if (safeStorage && safeStorage.isEncryptionAvailable()) {
      return safeStorage.decryptString(Buffer.from(encrypted.slice(6), 'base64'));
    }
    throw new Error('DPAPI not available');
  }
  if (encrypted.startsWith('local:')) {
    return decryptWithLocalKey(encrypted);
  }
  // Fallback para formato antigo sem prefixo
  if (safeStorage && safeStorage.isEncryptionAvailable()) {
    try {
      return safeStorage.decryptString(Buffer.from(encrypted, 'base64'));
    } catch {}
  }
  return decryptWithLocalKey('local:' + encrypted);
}

// macOS: usa Keychain via keytar
async function encryptMac(value) {
  if (keytar) {
    try {
      await keytar.setPassword(SERVICE_NAME, ACCOUNT_NAME, value);
      return 'keychain:stored';
    } catch (e) {
      // If it fails, falls back to local file
    }
  }
  return encryptWithLocalKey(value);
}

async function decryptMac(encrypted) {
  if (encrypted === 'keychain:stored' || encrypted.startsWith('keychain:')) {
    if (keytar) {
      try {
        const password = await keytar.getPassword(SERVICE_NAME, ACCOUNT_NAME);
        if (password !== null) return password;
      } catch {}
    }
    throw new Error('Not found in Keychain');
  }
  if (encrypted.startsWith('local:')) {
    return decryptWithLocalKey(encrypted);
  }
  // Fallback
  return decryptWithLocalKey('local:' + encrypted);
}

// API pública
async function encrypt(value) {
  if (!value) return '';
  if (isWindows) return encryptWindows(value);
  if (isMac) return encryptMac(value);
  return encryptWithLocalKey(value);
}

async function decrypt(encrypted) {
  if (!encrypted) return '';
  if (isWindows) return decryptWindows(encrypted);
  if (isMac) return decryptMac(encrypted);
  return decryptWithLocalKey(encrypted);
}

async function deleteSecret() {
  if (isMac && keytar) {
    try {
      await keytar.deletePassword(SERVICE_NAME, ACCOUNT_NAME);
    } catch {}
  }
  // On Windows, DPAPI doesn't allow easy individual deletion
  // The local file remains but won't be used
}

module.exports = {
  encrypt,
  decrypt,
  deleteSecret,
  isEncryptionAvailable: () => {
    if (isWindows) return safeStorage && safeStorage.isEncryptionAvailable();
    if (isMac) return !!keytar;
    return true; // Sempre disponível com chave local
  },
};