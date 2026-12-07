'use strict';
const { app, BrowserWindow, ipcMain, Tray, Menu, shell, safeStorage, nativeImage, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Engine } = require('./src/engine');
const { spawn } = require('child_process');
const { winfspInstalled, macfuseInstalled, isFuseAvailable } = require('./src/mount');
const { encrypt: encryptSecret, decrypt: decryptSecret, isEncryptionAvailable: isSecureEncryptionAvailable } = require('./src/secure-store');

const YT_URL = 'https://www.youtube.com/@xerifetech';

if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

const isWindows = process.platform === 'win32';
const isMac = process.platform === 'darwin';

// Portable version: stores everything next to the .exe
const portableDir = process.env.PORTABLE_EXECUTABLE_DIR;
const dataDir = portableDir ? path.join(portableDir, 'TeleDisco-data') : path.join(app.getPath('userData'), 'data');
fs.mkdirSync(dataDir, { recursive: true });
const configFile = path.join(dataDir, 'config.json');

// rclone path - differs by platform
let rclonePath;
if (isWindows) {
  rclonePath = app.isPackaged ? path.join(process.resourcesPath, 'vendor', 'rclone.exe') : path.join(__dirname, 'vendor', 'rclone.exe');
} else if (isMac) {
  rclonePath = app.isPackaged ? path.join(process.resourcesPath, 'vendor', 'rclone') : path.join(__dirname, 'vendor', 'rclone');
} else {
  rclonePath = app.isPackaged ? path.join(process.resourcesPath, 'vendor', 'rclone') : path.join(__dirname, 'vendor', 'rclone');
}

const iconPath = isWindows
  ? path.join(__dirname, 'assets', 'icon.ico')
  : path.join(__dirname, 'assets', 'icon.icns');

const winfspMsi = app.isPackaged ? path.join(process.resourcesPath, 'vendor', 'winfsp.msi') : path.join(__dirname, 'vendor', 'winfsp.msi');

// ---------- Config with encrypted secrets (cross-platform) ----------
// Windows: DPAPI via safeStorage
// macOS: Keychain via keytar
// Fallback: local encrypted file (AES-256-GCM)
const SECRET_KEYS = ['apiHash', 'session', 'chaveCifra'];
const naoLidos = {}; // secrets we couldn't decrypt: preserved as-is
// File logging (data/registro.log) — helps diagnose issues without console.
const arqRegistro = path.join(dataDir, 'registro.log');
function registrar(line) {
  try {
    const st = fs.statSync(arqRegistro);
    if (st.size > 1024 * 1024) fs.renameSync(arqRegistro, arqRegistro + '.1');
  } catch {}
  try { fs.appendFileSync(arqRegistro, line + '\n'); } catch {}
}

function loadConfig() {
  const raw = lerArquivoConfig();
  const cfg = { ...raw };
  registrar(`--- Starting v${app.getVersion()} (${app.isPackaged ? 'installed' : 'dev'}) data=${dataDir} encryption=${isSecureEncryptionAvailable()}`);
  for (const k of SECRET_KEYS) {
    if (raw[k + 'Enc']) {
      try { cfg[k] = decryptSecret(raw[k + 'Enc']); registrar(`${k}: read (${cfg[k].length})`); }
      catch (e) { cfg[k] = ''; naoLidos[k] = raw[k + 'Enc']; registrar(`${k}: COULD NOT decrypt (kept in file): ${e.message}`); }
      delete cfg[k + 'Enc'];
    } else if (raw[k]) registrar(`${k}: in plaintext (will be encrypted)`);
  }
  return cfg;
}

async function saveConfig(cfg) {
  const out = { ...cfg };
  for (const k of SECRET_KEYS) {
    if (out[k]) { out[k + 'Enc'] = await encryptSecret(out[k]); delete naoLidos[k]; }
    else if (naoLidos[k]) out[k + 'Enc'] = naoLidos[k]; // don't delete what we couldn't read
    delete out[k];
  }
  const txt = JSON.stringify(out, null, 2);
  const tmp = configFile + '.tmp';
  fs.writeFileSync(tmp, txt);
  fs.renameSync(tmp, configFile);
  try { fs.writeFileSync(configFile + '.bak', txt); } catch {}
}

function lerArquivoConfig() {
  for (const f of [configFile, configFile + '.bak']) {
    try { const j = JSON.parse(fs.readFileSync(f, 'utf8')); if (f !== configFile) registrar('config.json unreadable: using backup'); return j; }
    catch (e) { if (e.code !== 'ENOENT') registrar(`${path.basename(f)} unreadable: ${e.message}`); }
  }
  return {};
}

let win = null;
let tray = null;
let engine = null;
let quitting = false;
let config = {};

function send(ch, data) { if (win && !win.isDestroyed()) win.webContents.send(ch, data); }

function createWindow() {
  win = new BrowserWindow({
    width: 1040, height: 700, minWidth: 760, minHeight: 540,
    backgroundColor: '#070b12',
    title: 'Xerife TeleDisco',
    icon: iconPath,
    autoHideMenuBar: true,
    show: !process.argv.includes('--hidden'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  if (process.env.TELEDISCO_SHOT && !app.isPackaged) { // test: save window screenshot and exit
    win.webContents.on('did-finish-load', () => setTimeout(async () => {
      fs.writeFileSync(process.env.TELEDISCO_SHOT, (await win.webContents.capturePage()).toPNG());
      quitting = true; app.exit(0);
    }, 2500));
  }
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    win.hide();
    if (!config.trayHintShown && tray) {
      tray.displayBalloon({ title: 'Xerife TeleDisco', content: 'Still running in the tray. The drive stays mounted.', iconType: 'info' });
      config.trayHintShown = true; saveConfig(config);
    }
    if (!config.ytOpened) { config.ytOpened = true; saveConfig(config); shell.openExternal(YT_URL); }
  });
}

function updateTray(state) {
  if (!tray) return;
  const m = state && state.mounted;
  const mountInfo = m ? (isWindows ? `drive ${m.letter}:` : m.mountPoint || m.letter) : null;
  tray.setToolTip(m ? `Xerife TeleDisco — ${mountInfo} mounted` : 'Xerife TeleDisco');
  const openAction = m
    ? { label: isWindows ? `Open drive ${m.letter}:` : `Open ${mountInfo}`, click: () => shell.openPath(m.mountPoint || `${m.letter}:\\`) }
    : { label: 'Mount drive', enabled: state && state.status === 'conectado', click: () => doMount() };
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Xerife TeleDisco', click: () => { win.show(); win.focus(); } },
    openAction,
    m ? { label: 'Unmount', click: () => engine.unmount() } : { type: 'separator' },
    { type: 'separator' },
    { label: 'Quit', click: () => quitApp() },
  ]));
}

// ---------- FUSE Driver (WinFsp on Windows, macFUSE on macOS) ----------
let instalandoFuse = null;
async function instalarFuse() {
  if (isFuseAvailable()) return Promise.resolve(true);
  if (isWindows) {
    if (!fs.existsSync(winfspMsi)) return Promise.resolve(false);
    if (instalandoFuse) return instalandoFuse;
    engine.log('Installing WinFsp (drive component). Confirm Windows permission...');
    instalandoFuse = new Promise((resolve) => {
      const p = spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'msiexec.exe'), ['/i', winfspMsi, '/passive', '/norestart'], { windowsHide: false });
      p.on('error', () => resolve(-1));
      p.on('exit', (code) => resolve(code));
    }).then((code) => {
      const ok = winfspInstalled();
      engine.log(ok ? 'WinFsp installed: drive has no size limit.' : `WinFsp was not installed (code ${code}). Drive will work in limited mode.`);
      instalandoFuse = null;
      engine._emit();
      return ok;
    });
    return instalandoFuse;
  } else if (isMac) {
    engine.log('macFUSE not found. Install with: brew install macfuse');
    engine.log('Or download from: https://osxfuse.github.io/');
    // On macOS, we don't install automatically - user must install manually
    return Promise.resolve(false);
  }
  return Promise.resolve(false);
}

async function doMount(letter) {
  if (engine.mounter.mountPoint || engine.mounter.letter) return engine.state();
  // first mount without FUSE driver: tries to install (once; then only via button)
  if (!isFuseAvailable() && !config.fusePerguntado) {
    config.fusePerguntado = true; saveConfig(config);
    await instalarFuse();
  }
  try { return await engine.mount(letter); }
  catch (e) { engine.log('Mount error:', e.message); throw e; }
}

async function quitApp() {
  const busy = engine && engine.server && [...engine.server.active.values()].some((a) => a.type === 'enviando' || a.type === 'recebendo');
  if (busy) {
    const r = await dialog.showMessageBox(win, { type: 'warning', buttons: ['Wait', 'Quit anyway'], defaultId: 0, cancelId: 0, title: 'Upload in progress', message: 'Files are being uploaded to Telegram right now. If you quit, these copies are interrupted and the OS will warn they didn\'t finish: just copy again later.' });
    if (r.response === 0) return;
  }
  quitting = true;
  try { await engine.shutdown(); } catch {}
  app.quit();
}

app.whenReady().then(async () => {
  app.setAppUserModelId('tech.xerife.teledisco');
  config = loadConfig();
  engine = new Engine({
    dataDir, rclonePath, config,
    saveConfig: (c) => { config = c; saveConfig(c); },
    log: (line) => { console.log(line); registrar(line); },
    onState: (s) => { send('estado', s); updateTray(s); },
  });
  // after any login (QR, phone or reconnect) mounts the drive automatically
  engine.onLoggedIn = () => { if (config.autoMount !== false) doMount().then(() => engine.refreshLetters()).catch(() => {}); };
  createWindow();
  tray = new Tray(nativeImage.createFromPath(iconPath));
  tray.on('click', () => { win.show(); win.focus(); });
  updateTray(engine.state());
  engine.refreshLetters();

  // auto-reconnect and mount if configured
  try {
    await engine.resume();
  } catch (e) { engine.log('Could not reconnect:', e.message); }
  engine.refreshLetters();
});

app.on('second-instance', () => { if (win) { win.show(); win.focus(); } });
app.on('before-quit', (e) => { if (!quitting) { e.preventDefault(); quitApp(); } });

// ---------- IPC (invoke only; renderer has no Node) ----------
const wrap = (fn) => async (_e, ...args) => {
  try { return { ok: true, data: await fn(...args) }; }
  catch (e) { const m = traduz(e); if (engine) engine.log('Error:', m); return { ok: false, error: m }; }
};
function traduz(e) {
  const m = e.errorMessage || e.message || String(e);
  const map = {
    PHONE_NUMBER_INVALID: 'Invalid phone number. Include country code, e.g.: +1 000 000 0000',
    PHONE_CODE_INVALID: 'Incorrect code.',
    PHONE_CODE_EXPIRED: 'Code expired. Request another.',
    PASSWORD_HASH_INVALID: 'Two-step verification password incorrect.',
    API_ID_INVALID: 'This copy of TeleDisco has an invalid app key. Download the latest version.',
    FLOOD_WAIT: 'Too many attempts. Wait a few minutes.',
    PHONE_NUMBER_BANNED: 'This number is banned by Telegram.',
  };
  for (const k of Object.keys(map)) if (m.includes(k)) return map[k];
  return m;
}

ipcMain.handle('estado', wrap(async () => engine.state()));
ipcMain.handle('enviarCodigo', wrap((phone) => engine.sendCode(phone)));
ipcMain.handle('entrar', wrap((code) => engine.signIn(code)));
ipcMain.handle('senha', wrap((pw) => engine.checkPassword(pw)));
ipcMain.handle('qrIniciar', wrap(() => { engine.startQr().catch((e) => send('erro', traduz(e))); return true; }));
ipcMain.handle('qrCancelar', wrap(() => engine.cancelQr()));
ipcMain.handle('pararReconexao', wrap(() => engine.pararReconexao()));
ipcMain.handle('limparPrevias', wrap(() => engine.limparPrevias()));
ipcMain.handle('montar', wrap((letter) => doMount(letter)));
ipcMain.handle('desmontar', wrap(() => engine.unmount()));
ipcMain.handle('instalarFuse', wrap(async () => {
  const ok = await instalarFuse();
  if (!ok) {
    if (isWindows) throw new Error('WinFsp was not installed. Try again and click "Yes" when Windows asks for permission.');
    else throw new Error('macFUSE not installed. Install with: brew install macfuse');
  }
  // was in limited mode: remount in full mode
  const mp = engine.mounter.mountPoint || engine.mounter.letter;
  if (mp && engine.mounter.mode !== 'rclone') { await engine.unmount(); await doMount(mp); }
  return true;
}));
ipcMain.handle('abrirUnidade', wrap(() => { if (engine.mounter.mountPoint || engine.mounter.letter) shell.openPath(engine.mounter.mountPoint || `${engine.mounter.letter}:\\`); }));
ipcMain.handle('letras', wrap(() => engine.refreshLetters()));
ipcMain.handle('backup', wrap(() => engine.backupNow()));
ipcMain.handle('conversas', wrap(() => engine.listarConversas()));
ipcMain.handle('salvarSync', wrap((o) => engine.salvarSync(o)));
ipcMain.handle('sincronizar', wrap(() => { engine.sincronizar().catch((e) => send('erro', traduz(e))); return true; }));
ipcMain.handle('buscarMudancas', wrap(() => engine.buscarMudancas()));
ipcMain.handle('reativarPasta', wrap((k) => engine.reativarPasta(k)));
ipcMain.handle('sair', wrap(async () => { await engine.logout(); }));
ipcMain.handle('abrirLink', wrap((which) => shell.openExternal(which === 'tg' ? 'https://t.me/xerifetech' : YT_URL)));
ipcMain.handle('abrirDados', wrap(() => shell.openPath(dataDir)));
ipcMain.handle('opcoes', wrap(() => ({
  autoMount: config.autoMount !== false,
  autoStart: app.getLoginItemSettings().openAtLogin,
  cacheSizeGB: config.cacheSizeGB || 10,
  miniaturas: config.miniaturas !== false,
  modoEnvio: config.modoEnvio === 'cache' ? 'cache' : 'direto',
  cachePreviasMB: engine._limitePrevias(),
  pastaCache: engine._pastaCache(),
  pastaCachePadrao: !config.pastaCache,
  portable: !!portableDir,
})));
ipcMain.handle('salvarOpcoes', wrap(async (o) => {
  if ('autoMount' in o) config.autoMount = !!o.autoMount;
  if ('cacheSizeGB' in o) engine.setCacheSize(o.cacheSizeGB);
  if ('miniaturas' in o) engine.setMiniaturas(o.miniaturas);
  if ('autoStart' in o) app.setLoginItemSettings({ openAtLogin: !!o.autoStart, path: process.env.PORTABLE_EXECUTABLE_FILE || process.execPath, args: ['--hidden'] });
  saveConfig(config);
  const remontar = engine.setOpcoesCache({ modoEnvio: o.modoEnvio, cachePreviasMB: o.cachePreviasMB, pastaCache: o.pastaCache });
  if (remontar) {
    const ocupado = engine.server && [...engine.server.active.values()].some((a) => a.type === 'enviando');
    if (ocupado) return { remontar: 'depois' };
    const mp = engine.mounter.mountPoint || engine.mounter.letter;
    await engine.unmount();
    await doMount(mp);
    return { remontar: 'feito' };
  }
  return true;
}));
ipcMain.handle('escolherPastaCache', wrap(async () => {
  const r = await dialog.showOpenDialog(win, { title: 'TeleDisco cache folder', properties: ['openDirectory', 'createDirectory'], defaultPath: engine._pastaCache() });
  if (r.canceled || !r.filePaths[0]) return null;
  const p = r.filePaths[0];
  if (engine.mounter.letter && p.toUpperCase().startsWith(engine.mounter.letter + ':')) throw new Error('The cache cannot be inside the TeleDisco drive itself.');
  return path.join(p, 'TeleDisco-cache');
}));
ipcMain.handle('cifraLigar', wrap((senha) => engine.ligarCifra(senha)));
ipcMain.handle('cifraDesligar', wrap(() => engine.desligarCifra()));
ipcMain.handle('cifraDesbloquear', wrap((senha) => engine.desbloquearCifra(senha)));
ipcMain.handle('cifraTrocar', wrap((atual, nova) => engine.trocarSenhaCifra(atual, nova)));