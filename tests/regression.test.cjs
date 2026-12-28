// Run from the project root with npm test. No network, GUI or user settings.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { setImmediate: settle } = require('node:timers/promises');
const source = (file) => fs.readFileSync(file, 'utf8');
const fixture = { success: true, ip: '192.0.2.15', city: '上海', connection: { isp: 'Demo ISP' } };

async function boot({
  platform = 'win32',
  build = 22621,
  layout = true,
  config = '{}',
  locale = 'zh-CN',
  noTray = false,
  noBindings = false,
  scale = 1,
} = {}) {
  const s = {
    cursor: { x: 30, y: 1044 },
    layout,
    full: false,
    requests: [],
    windows: [],
    writes: [],
    quit: 0,
    timers: new Map(),
  };
  const app = Object.assign(new EventEmitter(), {
    getPath: () => '.',
    whenReady: async () => {},
    getLocale: () => locale,
    quit: () => {
      s.quit++;
    },
  });
  let seq = 0;
  function schedule(fn, ms, repeat) {
    const id = ++seq;
    s.timers.set(id, { fn, ms, repeat });
    return id;
  }
  s.fire = async (ms) => {
    for (const [id, t] of [...s.timers]) {
      if (t.ms !== ms || !s.timers.has(id)) continue;
      if (!t.repeat) s.timers.delete(id);
      t.fn();
    }
    await settle();
  };
  const ipcMain = new EventEmitter();
  class BrowserWindow extends EventEmitter {
    constructor(opts) {
      super();
      this.bounds = { x: opts.x ?? 0, y: opts.y ?? 0, width: opts.width, height: opts.height };
      this.visible = opts.show !== false;
      this.webContents = new EventEmitter();
      this.webContents.send = (name, data) => this.webContents.emit('msg:' + name, {}, data);
      s.windows.push(this);
    }
    loadFile(name) {
      this.file = name;
      // 通过项目的 preload 将 IPC 消息交给真实渲染脚本。只模拟脚本所需的 DOM 操作。
      const nodes = (this.dom = {});
      const scope = vm.createContext({
        window: { addEventListener() {} },
        document: {
          body: {},
          documentElement: {},
          addEventListener() {},
          getElementById(id) {
            return (nodes[id] ||= { textContent: '', addEventListener() {} });
          },
        },
        requestAnimationFrame() {},
        require: () => ({
          contextBridge: {
            exposeInMainWorld: (key, api) => {
              scope.window[key] = api;
            },
          },
          ipcRenderer: {
            on: (name, cb) => {
              this.webContents.on('msg:' + name, cb);
            },
            send: (name, ...args) => ipcMain.emit(name, {}, ...args),
          },
        }),
      });
      const script = source(name).match(/<script src="([^"]+)"/)[1];
      vm.runInContext(source('preload.js'), scope);
      vm.runInContext(source(script), scope);
    }
    showInactive() {
      this.visible = true;
    }
    hide() {
      this.visible = false;
    }
    getNativeWindowHandle() {
      return Buffer.from([1, 0, 0, 0, 0, 0, 0, 0]);
    }
    getBounds() {
      return { ...this.bounds };
    }
    setBounds(b) {
      this.bounds = { ...this.bounds, ...b };
    }
    setAlwaysOnTop() {}
    isDestroyed() {
      return !!this.destroyed;
    }
    destroy() {
      this.destroyed = true;
      if (!s.windows.some((w) => !w.destroyed)) app.emit('window-all-closed');
    }
  }
  class Tray extends EventEmitter {
    constructor() {
      super();
      if (noTray) throw Error('Tray unavailable');
      s.tray = this;
    }
    setToolTip() {}
    setContextMenu(menu) {
      this.menu = menu;
    }
    setIgnoreDoubleClickEvents() {}
    popUpContextMenu(menu) {
      this.menu = menu;
    }
    setTitle(t) {
      this.title = t;
    }
  }
  const net = {
    request(options) {
      const request = new EventEmitter();
      request.options = options;
      request.end = () => s.requests.push(request);
      request.abort = () => {
        request.aborted = true;
      };
      return request;
    },
  };
  const taskbar = {
    getLayout: () =>
      s.layout === true
        ? {
            taskbarRect: { left: 0, top: 1032, right: 1920, bottom: 1080 },
            trayLeft: 1598,
            occupied: [],
          }
        : s.layout,
    hasFullscreenForeground: () => s.full,
    isLeftMouseDown: () => true,
    refreshTaskbarButtons() {},
    startForegroundWatch() {},
    stopForegroundWatch() {},
    assertTopmost() {},
  };
  const electron = {
    app,
    ipcMain,
    BrowserWindow,
    net,
    Tray,
    nativeTheme: new EventEmitter(),
    screen: Object.assign(new EventEmitter(), {
      screenToDipRect: (_, r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v / scale])),
      getCursorScreenPoint: () => ({ ...s.cursor }),
      getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1032 } }),
    }),
    session: {
      defaultSession: {
        setProxy: async () => {},
        resolveProxy: async (url) => {
          s.proxyUrl = url;
          return 'DIRECT';
        },
      },
    },
    Notification: { isSupported: () => false },
    nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
    Menu: { buildFromTemplate: (t) => t },
  };
  const modules = {
    electron,
    './taskbar-win': taskbar,
    path: require('node:path'),
    'node:net': require('node:net'),
    os: { release: () => '10.0.' + build, networkInterfaces: () => ({}) },
    fs: {
      readFileSync: () => config,
      writeFileSync: (_file, value) => s.writes.push(JSON.parse(value)),
    },
  };
  const clear = (id) => s.timers.delete(id);
  const context = vm.createContext({
    process: { platform },
    __dirname: process.cwd(),
    require(key) {
      if (noBindings && key === './taskbar-win') throw Error('No native bindings');
      if (!Object.hasOwn(modules, key)) throw Error('未模拟的模块 ' + key);
      return modules[key];
    },
    console: { error: () => {}, log: () => {}, warn: () => {} },
    Buffer,
    setTimeout: (fn, ms) => schedule(fn, ms, false),
    setInterval: (fn, ms) => schedule(fn, ms, true),
    clearTimeout: clear,
    clearInterval: clear,
  });
  vm.runInContext(source('main.js'), context, { filename: 'main.js' });
  await settle();
  for (const w of s.windows) if (!w.destroyed) w.webContents.emit('did-finish-load');
  await settle();
  s.emit = (channel) => {
    ipcMain.emit(channel, {});
  };
  s.screen = electron.screen;
  s.app = app;
  s.changeNetwork = (sig = 'new-adapter##DIRECT') => {
    context.onNetSig(sig);
  };
  s.error = async () => {
    s.requests.at(-1).emit('error', Error('offline'));
    await settle();
  };
  s.reply = async (
    payload = fixture,
    code = 200,
    split = false,
    headers = {},
    request = s.requests.at(-1)
  ) => {
    const res = Object.assign(new EventEmitter(), { statusCode: code, headers });
    request.emit('response', res);
    const buf = Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload));
    const cut = split ? buf.indexOf(Buffer.from('上')) + 1 : buf.length;
    res.emit('data', buf.subarray(0, cut));
    if (split) res.emit('data', buf.subarray(cut));
    res.emit('end');
    await settle();
  };
  s.widget = s.windows.find((w) => w.file === 'taskbar.html');
  s.pop = s.windows.find((w) => w.file === 'popover.html');
  return s;
}

test('正常查询会同时更新任务栏和详情卡', async () => {
  const s = await boot();
  await s.reply();
  assert.equal(s.widget.dom.ip.textContent, fixture.ip);
  assert.equal(s.pop.dom.isp.textContent, fixture.connection.isp);
});

test('同一网络连续点击时复用一个请求', async () => {
  const s = await boot();
  s.emit('ip:refresh');
  s.emit('ip:refresh');
  assert.equal(s.requests.length, 1);
});

test('请求超时后允许再次刷新', async () => {
  const s = await boot();
  await s.fire(10000);
  assert.equal(s.requests[0].aborted, true);
  s.emit('ip:refresh');
  assert.equal(s.requests.length, 2);
});

test('定时到达五分钟时再次刷新', async () => {
  const s = await boot();
  await s.reply();
  await s.fire(300000);
  assert.equal(s.requests.length, 2);
});

test('没有在途查询时网络变化触发防抖刷新', async () => {
  const s = await boot();
  await s.reply();
  s.changeNetwork();
  assert.equal(s.requests.length, 1);
  await s.fire(1500);
  assert.equal(s.requests.length, 2);
});

test('任务栏向右拖动后记住右侧停靠并避开托盘', async () => {
  const s = await boot();
  s.emit('taskbar:dragStart');
  s.cursor.x = 1200;
  await s.fire(16);
  s.emit('taskbar:dragEnd');
  assert.equal(s.writes.at(-1)?.taskbarSide, 'right');
  const b = s.widget.getBounds();
  assert.equal(b.x + b.width, 1598 - 8);
});

test('Windows 浮窗收到 moved 事件后持久化坐标', async () => {
  const s = await boot({ build: 19045 });
  s.windows[0].setBounds({ x: 18, y: 28 });
  s.windows[0].emit('moved');
  await s.fire(300);
  assert.deepEqual(s.writes.at(-1)?.bounds, { x: 18, y: 28 });
});

test('macOS 菜单栏可切换为 IP 并保存字段', async () => {
  const s = await boot({ platform: 'darwin' });
  await s.reply();
  s.tray.emit('right-click');
  s.tray.menu.find((item) => item.label?.endsWith(' IP')).click();
  assert.equal(s.tray.title.trim(), fixture.ip);
  assert.equal(s.writes.at(-1)?.menubarField, 'ip');
});

test('启动找不到任务栏时应保留浮窗并继续运行', async () => {
  const s = await boot({ layout: false });
  assert.equal(s.quit, 0);
  assert.ok(s.windows.some((w) => w.file === 'index.html' && !w.destroyed));
});

test('旧请求跨越网络切换时应补查新网络', async () => {
  const s = await boot();
  s.changeNetwork();
  await s.fire(1500);
  await s.reply();
  assert.ok(s.requests.length >= 2);
});

test('刷新失败后悬停详情卡不能将旧 IP 标绿', async () => {
  const s = await boot();
  await s.reply();
  s.emit('ip:refresh');
  await s.error();
  s.emit('popover:enter');
  assert.notEqual(s.pop.dom['status-dot'].className, 'dot ok');
});

test('浮窗失败时不应把上次 ISP 和本次错误混排', async () => {
  const s = await boot({ build: 19045 });
  await s.reply();
  s.emit('ip:refresh');
  await s.error();
  assert.notEqual(s.windows[0].dom.isp.textContent, fixture.connection.isp);
});

test('macOS 首次查询失败后应退出加载状态', async () => {
  const s = await boot({ platform: 'darwin' });
  const loading = s.tray.title;
  await s.error();
  assert.notEqual(s.tray.title, loading);
});

test('退出全屏时如果任务栏暂时不可用，恢复后应显示窗口', async () => {
  const s = await boot();
  s.full = true;
  await s.fire(250);
  assert.equal(s.widget.visible, false);
  s.full = false;
  s.layout = false;
  await s.fire(250);
  s.layout = true;
  await s.fire(1000);
  assert.equal(s.widget.visible, true);
});

test('中文字符跨响应块时仍应完整显示', async () => {
  const s = await boot();
  await s.reply(fixture, 200, true);
  assert.equal(s.widget.dom.loc.textContent, fixture.city);
});

test('非成功 HTTP 响应不能被标记为查询成功', async () => {
  const s = await boot();
  await s.reply(fixture, 503);
  assert.notEqual(s.widget.dom['status-dot'].className, 'dot ok');
});

test('无效 IP 不能被标记为查询成功', async () => {
  const s = await boot();
  await s.reply({ ...fixture, ip: 'invalid' });
  assert.notEqual(s.widget.dom['status-dot'].className, 'dot ok');
});

test('收到限流回复后应在冷却期内阻止立即重试', async () => {
  const s = await boot();
  await s.reply('', 429, false, { 'x-rl': ['0'], 'x-ttl': ['45'] });
  s.emit('ip:refresh');
  assert.equal(s.requests.length, 1);
});

test('Linux 平台 move 后应保存浮窗位置', async () => {
  const s = await boot({ platform: 'linux' });
  s.windows[0].setBounds({ x: 18, y: 28 });
  s.windows[0].emit('move');
  await s.fire(300);
  assert.deepEqual(s.writes.at(-1)?.bounds, { x: 18, y: 28 });
});

test('连续切网时合并中间状态，迟到的旧响应不能覆盖新出口', async () => {
  const s = await boot();
  const old = s.requests[0];
  s.changeNetwork('B');
  s.changeNetwork('C');
  assert.equal(old.aborted, true);
  await s.fire(1500);
  assert.equal(s.requests.length, 2);
  await s.reply({ ...fixture, ip: '2001:db8::1' });
  await s.reply(fixture, 200, false, {}, old);
  assert.equal(s.widget.dom.ip.textContent, '2001:db8::1');
  assert.equal(s.pop.dom.ip.textContent, '2001:db8::1');
});

test('刷新中悬停清空旧数据，恢复后各窗口一致', async () => {
  const s = await boot();
  await s.reply();
  s.emit('ip:refresh');
  s.emit('popover:enter');
  assert.equal(s.pop.dom.ip.textContent, '获取中…');
  assert.equal(s.pop.dom.isp.textContent, '');
  await s.error();
  s.emit('ip:refresh');
  await s.reply();
  assert.equal(s.pop.dom.ip.textContent, s.widget.dom.ip.textContent);
  assert.equal(s.widget.dom['status-dot'].className, 'dot ok');
});

test('英文按钮、代理探测与 HTTPS 查询使用同一语言和目标', async () => {
  const s = await boot({ locale: 'en-US' });
  const { url, redirect } = s.requests[0].options;
  assert.equal(new URL(url).origin, 'https://ipwho.is');
  assert.equal(new URL(url).searchParams.get('lang'), 'en');
  assert.equal(redirect, 'error');
  assert.equal(s.proxyUrl, url);
  assert.equal(s.widget.dom.refresh.title, 'Refresh Now');
});

test('Retry-After 对手动和定时刷新都生效', async () => {
  const s = await boot();
  await s.reply('', 429, false, { 'retry-after': ['600'] });
  await s.fire(300000);
  s.emit('ip:refresh');
  assert.equal(s.requests.length, 1);
  assert.match(s.widget.dom.loc.textContent, /受限/);
});

test('响应损坏、字段类型异常和超大响应均不得标绿', async () => {
  for (const payload of [
    '{',
    null,
    { ...fixture, city: {} },
    { success: false },
    { ...fixture, city: 'x'.repeat(65536) },
  ]) {
    const s = await boot();
    await s.reply(payload);
    assert.equal(s.widget.dom['status-dot'].className, 'dot err');
  }
});

test('macOS 未授权通知时可从菜单查看最新结果和失败原因', async () => {
  const s = await boot({ platform: 'darwin' });
  await s.reply();
  s.tray.emit('click');
  assert.ok(s.tray.menu.some((item) => item.label?.includes(fixture.ip)));
  s.emit('ip:refresh');
  await s.error();
  s.tray.emit('click');
  assert.ok(s.tray.menu.some((item) => item.label?.includes('网络错误')));
  assert.ok(!s.tray.menu.some((item) => item.label?.includes(fixture.ip)));
});

test('原生模块或托盘初始化失败时仍有可用浮窗', async () => {
  for (const options of [{ noBindings: true }, { noTray: true }, { platform: 'darwin', noTray: true }]) {
    const s = await boot(options);
    assert.equal(s.quit, 0);
    assert.ok(s.windows.some((w) => !w.destroyed && w.visible && w.file === 'index.html'));
    assert.equal(s.requests.length, 1);
  }
});

test('无效配置与已移除显示器的坐标都能安全恢复', async () => {
  for (const config of ['null', '[1]', 'bad', '{"bounds":{"x":"bad","y":10}}']) {
    const s = await boot({ build: 19045, config });
    assert.equal(s.windows[0].getBounds().x, 0);
  }
  const s = await boot({ build: 19045, config: '{"bounds":{"x":2200,"y":-500}}' });
  const w = s.windows[0];
  assert.deepEqual(w.getBounds(), { x: 1660, y: 0, width: 260, height: 74 });
  w.setBounds({ x: -800, y: 1500 });
  s.screen.emit('display-removed');
  assert.deepEqual(w.getBounds(), { x: 0, y: 958, width: 260, height: 74 });
});

test('窗口退出前立即保存尚未写入的坐标，并取消在途请求', async () => {
  const s = await boot({ build: 19045 });
  s.windows[0].setBounds({ x: 30, y: 40 });
  s.windows[0].emit('move');
  s.app.emit('before-quit');
  await settle();
  assert.deepEqual(s.writes.at(-1).bounds, { x: 30, y: 40 });
  assert.equal(s.requests[0].aborted, true);
  assert.equal(s.timers.size, 0);
});

test('高 DPI 下避开左对齐应用按钮，缺少托盘句柄时保留右侧空间', async () => {
  const layout = {
    taskbarRect: { left: 0, top: 2064, right: 3840, bottom: 2160 },
    occupied: [
      { left: 0, right: 1550 },
      { left: 1500, right: 1840 },
    ],
    trayLeft: null,
  };
  const left = await boot({ layout, scale: 2 });
  assert.equal(left.widget.bounds.x, 928);
  const right = await boot({ layout, scale: 2, config: '{"taskbarSide":"right"}' });
  assert.equal(right.widget.bounds.x + right.widget.bounds.width, 1562);
});

test('任务栏拥挤时缩窄组件，没有空位则恢复浮窗菜单', async () => {
  const layout = {
    taskbarRect: { left: 0, top: 1032, right: 1920, bottom: 1080 },
    occupied: [{ left: 0, right: 1400 }],
    trayLeft: 1550,
  };
  const s = await boot({ layout });
  assert.equal(s.widget.bounds.width, 134);
  layout.occupied[0].right = 1550;
  for (let tick = 0; tick < 5; tick++) await s.fire(1000);
  assert.equal(s.quit, 0);
  assert.equal(s.widget.destroyed, true);
  assert.ok(s.tray.menu.some((item) => item.label === '显示面板'));
});
