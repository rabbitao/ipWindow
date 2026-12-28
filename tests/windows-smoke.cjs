// Run with the project's Electron on Windows. All windows stay hidden.
// Exercise the actual HWND, last-window lifecycle, page, preload and IPC.
const { app, BrowserWindow, ipcMain, nativeImage, nativeTheme, screen } = require('electron');
const { EventEmitter } = require('node:events');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: pause } = require('node:timers/promises');
const root = path.resolve(__dirname, '..');
const source = (file) => fs.readFileSync(path.join(root, file), 'utf8');

app.disableHardwareAcceleration();
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'ipwindow-test-')));
let finished = false;
function fail(error) {
  if (finished) return;
  finished = true;
  console.error(error);
  app.exit(1);
}
process.on('uncaughtException', fail);
process.on('unhandledRejection', fail);
app.on('before-quit', (event) => {
  if (!finished) {
    event.preventDefault();
    fail(Error('Application quit during fallback'));
  }
});
setTimeout(() => fail(Error('Smoke test timed out')), 20000);

function checkMonitor() {
  const koffi = require('koffi');
  // Use the real bindings, including the direction of the MONITORINFO pointer.
  const native = Function(
    'require',
    'module',
    source('taskbar-win.js') +
      '\nreturn { MonitorFromWindow, MONITORINFO, GetMonitorInfoW, isFullscreenWindow };'
  )(require, {});
  const w = new BrowserWindow({ show: false, frame: false, skipTaskbar: true });
  const hwnd = w.getNativeWindowHandle().readBigUInt64LE(0);
  const monitor = native.MonitorFromWindow(hwnd, 2);
  const info = { cbSize: koffi.sizeof(native.MONITORINFO) };
  assert.ok(native.GetMonitorInfoW(monitor, info));
  const r = info.rcMonitor;
  assert.ok(r.right > r.left && r.bottom > r.top);
  w.setBounds(
    screen.screenToDipRect(w, {
      x: r.left,
      y: r.top,
      width: r.right - r.left,
      height: r.bottom - r.top,
    })
  );
  assert.ok(native.isFullscreenWindow(hwnd, r));
  w.setBounds({ width: 260, height: 74 });
  assert.equal(native.isFullscreenWindow(hwnd, r), false);
  w.destroy();
}

async function checkFallback() {
  let requests = 0;
  let card;
  let menu;
  class HiddenWindow {
    constructor(options) {
      const w = new BrowserWindow({ ...options, show: false });
      const load = w.loadFile.bind(w);
      w.loadFile = (file) => {
        if (file === 'index.html') card = w;
        return load(path.join(root, file)).catch((error) => {
          if (!w.isDestroyed()) throw error;
        });
      };
      return w;
    }
  }
  class Tray extends EventEmitter {
    setToolTip() {}
    setContextMenu(items) {
      menu = items;
    }
  }
  const net = {
    request({ url }) {
      const request = new EventEmitter();
      request.end = () => {
        const addressQuery = url === 'https://api.ipify.org?format=json';
        if (addressQuery) requests++;
        const ip = '192.0.2.' + requests;
        if (!addressQuery) assert.equal(new URL(url).pathname, '/' + ip);
        setImmediate(() => {
          const response = Object.assign(new EventEmitter(), { statusCode: 200 });
          request.emit('response', response);
          response.emit(
            'data',
            Buffer.from(JSON.stringify(addressQuery ? { ip } : { success: true, ip, city: '上海' }))
          );
          response.emit('end');
        });
      };
      return request;
    },
  };
  const electron = {
    app,
    ipcMain,
    screen,
    nativeImage,
    nativeTheme,
    Tray,
    net,
    BrowserWindow: HiddenWindow,
    Menu: { buildFromTemplate: (items) => items },
    session: { defaultSession: { setProxy: async () => {}, resolveProxy: async () => 'DIRECT' } },
  };
  const modules = {
    electron,
    os: { release: () => '10.0.22621', networkInterfaces: () => ({}) },
    './taskbar-win': { getLayout: () => null, stopForegroundWatch() {} },
  };
  Function('require', '__dirname', source('main.js'))((name) => modules[name] ?? require(name), root);
  for (let i = 0; i < 120 && !requests; i++) await pause(50);
  assert.ok(card && !card.isDestroyed());
  assert.equal(BrowserWindow.getAllWindows().length, 1);
  assert.equal(menu.length, 4);
  const run = (code) => card.webContents.executeJavaScript(code);
  async function waitForIp(expected) {
    for (let i = 0; i < 50; i++) {
      if ((await run("document.getElementById('ip').textContent")) === expected) return;
      await pause(20);
    }
    throw Error('Renderer did not receive ' + expected);
  }
  await waitForIp('192.0.2.1');
  assert.equal(await run("document.getElementById('loc').textContent"), '上海');
  assert.equal(
    await run("getComputedStyle(document.getElementById('drag-handle')).webkitAppRegion"),
    'drag'
  );
  assert.notEqual(
    await run("getComputedStyle(document.getElementById('card')).webkitAppRegion"),
    'drag'
  );
  await run("document.getElementById('ip').dispatchEvent(new MouseEvent('dblclick', {bubbles:true}))");
  await waitForIp('192.0.2.2');
  assert.equal(requests, 2);
}

app
  .whenReady()
  .then(async () => {
    // Install the app's close handlers only after the standalone monitor test.
    app.on('window-all-closed', () => {});
    checkMonitor();
    await checkFallback();
    console.log('PASS Windows monitor, fallback, renderer and double-click IPC');
    finished = true;
    app.exit(0);
  })
  .catch(fail);
