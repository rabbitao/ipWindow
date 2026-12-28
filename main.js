const {
  app,
  BrowserWindow,
  ipcMain,
  Menu,
  Notification,
  Tray,
  nativeImage,
  nativeTheme,
  net,
  screen,
  session,
} = require('electron');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { isIPv4 } = require('node:net');

// ---------- Config persistence ----------
const CONFIG_PATH = path.join(app.getPath('userData'), 'config.json');

function loadConfig() {
  try {
    // Strip a leading BOM if present so JSON.parse doesn't choke.
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8').replace(/^\uFEFF/, '');
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
    const result = {};
    if (['left', 'right'].includes(data.taskbarSide)) result.taskbarSide = data.taskbarSide;
    if (['ip', 'loc', 'isp'].includes(data.menubarField)) result.menubarField = data.menubarField;
    const { x, y } = data.bounds || {};
    if ([x, y].every(v => Number.isInteger(v) && Math.abs(v) < 0x40000000)) {
      result.bounds = { x, y };
    }
    return result;
  } catch {
    return {};
  }
}

function saveConfig(cfg) {
  try {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf8');
  } catch (e) {
    console.error('Failed to save config:', e);
  }
}

const config = loadConfig();

const WIN_WIDTH = 260;
const WIN_HEIGHT = 74;
const POPOVER_WIDTH = 260;
const POPOVER_HEIGHT = 84;
// Taskbar overlay widget footprint and spacing (DIP).
const TASKBAR_WIDGET_WIDTH = 210; // initial width before the renderer reports its content size
const TASKBAR_MIN_WIDTH = 110; // never shrink below this (keeps "Loading…" / short text readable)
const TASKBAR_MAX_WIDTH = 320; // beyond this the location text ellipsizes instead of growing
const TASKBAR_LEFT_MARGIN = 6;
const TASKBAR_GAP = 8; // padding around native taskbar controls
const FALLBACK_TRAY_WIDTH = 350; // reserve when both Win32 and UI Automation miss the tray
const ICON_PATH = path.join(__dirname, 'assets', 'icon.png');
const MAC_TRAY_ICON_PATH = path.join(__dirname, 'assets', 'trayTemplate.png');

// ---------- Display mode ----------
// taskbar  -> Windows 11 (embed widget into the taskbar)
// menubar  -> macOS (title in the menu bar + click notification)
// floating -> Windows 10 and below, Linux (original desktop card)
function detectMode() {
  if (process.platform === 'darwin') return 'menubar';
  if (process.platform === 'win32') {
    const build = parseInt(os.release().split('.')[2], 10);
    if (Number.isFinite(build) && build >= 22000) return 'taskbar';
  }
  return 'floating';
}

let mode = detectMode();

// taskbar-win.js pulls in a native FFI dependency, so only load it on Windows.
let taskbarWin = null;
if (mode === 'taskbar') {
  try {
    taskbarWin = require('./taskbar-win');
  } catch (error) {
    console.error('[main] native taskbar support unavailable', error);
    mode = 'floating';
  }
}

// ---------- i18n ----------
// Detect the OS UI language. Chinese locales use Chinese; everything else
// falls back to English.
const STRINGS = {
  zh: {
    apiLang: 'zh-CN',
    trayShow: '显示面板',
    trayRefresh: '立即刷新',
    trayQuit: '退出',
    trayFieldIp: '菜单栏显示 IP',
    trayFieldLoc: '菜单栏显示位置',
    trayFieldIsp: '菜单栏显示运营商',
    tooltip: 'IPWindow',
    ipLoading: '获取中…',
    labelIp: 'IP',
    labelLoc: '位置',
    labelIsp: '运营商',
    closeTitle: '退出',
    dragTitle: '拖动窗口',
    unknownLoc: '未知位置',
    updatePrefix: '更新 ',
    queryFailed: '查询失败',
    networkError: '网络错误',
    noIPv4: '未获取到公网 IPv4',
    timeout: '查询超时',
    invalidData: '返回数据无效',
    serviceError: '查询服务不可用',
    rateLimited: '请求受限，请稍后重试',
  },
  en: {
    apiLang: 'en',
    trayShow: 'Show Panel',
    trayRefresh: 'Refresh Now',
    trayQuit: 'Quit',
    trayFieldIp: 'Menu bar: IP',
    trayFieldLoc: 'Menu bar: Location',
    trayFieldIsp: 'Menu bar: ISP',
    tooltip: 'IPWindow',
    ipLoading: 'Loading…',
    labelIp: 'IP',
    labelLoc: 'Location',
    labelIsp: 'ISP',
    closeTitle: 'Quit',
    dragTitle: 'Drag window',
    unknownLoc: 'Unknown location',
    updatePrefix: 'Updated ',
    queryFailed: 'Lookup failed',
    networkError: 'Network error',
    noIPv4: 'Public IPv4 unavailable',
    timeout: 'Lookup timed out',
    invalidData: 'Invalid response',
    serviceError: 'Service unavailable',
    rateLimited: 'Rate limited, please try again later',
  },
};

let t = STRINGS.en; // resolved in app.whenReady once the locale is available.

let win = null; // primary window: floating card or taskbar overlay widget
let popover = null; // hover detail popover (Windows taskbar mode)
let tray = null;
let refreshTimer = null;
let popoverHideTimer = null;
let lookupState = { channel: 'ip:loading' };
let detailNotification = null;
let detailNotificationTimer = null;
let refreshInFlight = null; // identity of the only request allowed to publish results
let quitting = false;

// ---------- Taskbar overlay state (Windows 11) ----------
let taskbarHwnd = null; // BigInt HWND of our overlay window
let taskbarTimer = null; // periodic reposition / z-order assert
let fullscreenTimer = null; // quick fullscreen polling (same app can enter F11 without a focus event)
let taskbarTick = 0;
let missedLayouts = 0;
let reassertTimer = null; // delayed z-order re-assert after a foreground change
let dragTimer = null; // active while the user drags the widget
let dragSafetyTimer = null; // hard stop so a missed mouse-up can't wedge the drag
let draggingTaskbar = false;
let dragGrabDX = 0; // cursor-x minus window-x at drag start
let taskbarWidgetWidth = TASKBAR_WIDGET_WIDTH; // current width (DIP), driven by content
let taskbarHiddenForFullscreen = false;

// ---------- IP lookup ----------
const MAX_RESPONSE_BYTES = 64 * 1024;
// api.ipify.org is IPv4-only. Keep both requests on Chromium's system proxy.
const IPV4_URL = 'https://api.ipify.org?format=json';
const retryAt = { address: 0, location: 0 };

function locationUrl(ip) {
  return `https://ipwho.is/${ip}?fields=success,ip,country,region,city,connection.isp&lang=${t.apiLang}`;
}

function parseLocation(ip, data) {
  // A proxy can route these two hosts differently. Never mix two exits.
  if (data?.success !== true || data.ip !== ip) throw new Error(t.invalidData);
  const location = [data.country, data.region, data.city];
  const isp = data.connection?.isp;
  if ([...location, isp].some(value => value != null && typeof value !== 'string')) {
    throw new Error(t.invalidData);
  }
  return { ip, location: [...new Set(location.filter(Boolean))].join(' '), isp: isp || '' };
}

function recordRateLimit(service, { statusCode, headers = {} }) {
  // Electron exposes header values as arrays. Honor both Retry-After formats.
  const header = key => Array.isArray(headers[key]) ? headers[key][0] : headers[key];
  if (statusCode !== 429 && header('x-rl') !== '0') return;
  const retry = header('retry-after') ?? header('x-ttl');
  const now = Date.now();
  const deadline = /^\d+$/.test(retry) ? now + Number(retry) * 1000 : Date.parse(retry);
  retryAt[service] = Number.isFinite(deadline) && deadline > now ? deadline : now + 60000;
}

function fetchJson(request, url, service) {
  return new Promise((resolve, reject) => {
    const req = net.request({ url, useSessionCookies: false, redirect: 'error' });
    const networkError = service === 'address' ? `IPv4 ${t.networkError}` : t.networkError;
    const chunks = [];
    let size = 0;
    let settled = false;

    const fail = (message, abort = false) => {
      if (settled) return;
      settled = true;
      reject(new Error(message));
      if (abort) {
        try { req.abort(); } catch {}
      }
    };
    request.cancel = (message = networkError) => fail(message, true);

    req.on('response', res => {
      res.on('error', () => fail(networkError));
      res.on('aborted', () => fail(networkError));
      if (settled) return;
      recordRateLimit(service, res);
      if (res.statusCode === 429) return fail(t.rateLimited, true);
      if (res.statusCode !== 200) return fail(t.serviceError, true);

      res.on('data', chunk => {
        if (settled) return;
        size += chunk.length;
        if (size > MAX_RESPONSE_BYTES) return fail(t.invalidData, true);
        chunks.push(chunk);
      });
      res.on('end', () => {
        if (settled) return;
        settled = true;
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          reject(new Error(t.invalidData));
        }
      });
    });
    req.on('error', () => fail(networkError));
    try {
      req.end();
    } catch {
      fail(networkError, true);
    }
  });
}

async function fetchIpInfo(request) {
  // The two steps share one timeout, cancellation and network generation.
  const timer = setTimeout(() => request.cancel?.(t.timeout), 10000);
  try {
    const address = await fetchJson(request, IPV4_URL, 'address');
    if (request !== refreshInFlight) return;
    const ip = address?.ip;
    if (typeof ip !== 'string' || !isIPv4(ip)) throw new Error(t.noIPv4);

    const addressOnly = { ip, location: '', isp: '' };
    if (Date.now() < retryAt.location) return addressOnly;
    try {
      const details = await fetchJson(request, locationUrl(ip), 'location');
      return parseLocation(ip, details);
    } catch {
      // A valid IPv4 remains useful if geolocation is unavailable.
      return addressOnly;
    }
  } finally {
    clearTimeout(timer);
  }
}

// Replaying the current state keeps a late-loading or reopened view in sync.
function sendLookupState(target) {
  if (target && !target.isDestroyed()) {
    target.webContents.send(lookupState.channel, lookupState.payload);
  }
}

function publishLookup(channel, payload) {
  lookupState = { channel, payload };
  sendLookupState(win);
  sendLookupState(popover);
  updateTrayTitle();
  closeDetailNotification();
}

function cancelLookup() {
  const previous = refreshInFlight;
  refreshInFlight = null;
  previous?.cancel?.();
}

function refreshAndSend() {
  if (quitting || netChangeDebounce) return;
  if (refreshInFlight) return refreshInFlight.promise;
  if (Date.now() < retryAt.address) {
    publishLookup('ip:error', { message: t.rateLimited, time: Date.now() });
    return;
  }

  const request = {};
  refreshInFlight = request;
  publishLookup('ip:loading');
  request.promise = fetchIpInfo(request).then(
    (info) => {
      if (request === refreshInFlight) publishLookup('ip:update', { ...info, time: Date.now() });
    },
    (error) => {
      if (request === refreshInFlight) publishLookup('ip:error', { message: error.message, time: Date.now() });
    }
  ).finally(() => {
    if (request === refreshInFlight) refreshInFlight = null;
  });
  return request.promise;
}

// ---------- Network-change auto refresh ----------
// Watch for local network transitions (link up/down, VPN/TUN adapters coming
// and going, system proxy toggled on/off) and trigger a single refresh shortly
// after things settle. We don't have a reliable cross-platform "network
// changed" event in the main process, so we poll a cheap signature instead.
let lastNetSig = null; // null = baseline not established yet
let netWatchTimer = null;
let netChangeDebounce = null;
let netSigInFlight = false;

// Signature of every non-internal interface address. Captures connect /
// disconnect and proxy adapters (Clash/V2Ray TUN etc.) appearing or vanishing.
function netInterfaceSig() {
  const ifaces = os.networkInterfaces();
  const parts = [];
  for (const name of Object.keys(ifaces)) {
    for (const ni of ifaces[name] || []) {
      if (ni.internal) continue;
      parts.push(`${name}:${ni.family}:${ni.address}`);
    }
  }
  return parts.sort().join('|');
}

// Combine the interface signature with the proxy Chromium would use for the
// lookup, so flipping the *system proxy* (no adapter change) is also caught.
async function computeNetSig() {
  let proxy = '';
  try {
    proxy = await session.defaultSession.resolveProxy(IPV4_URL);
  } catch {}
  return netInterfaceSig() + '##' + proxy;
}

function onNetSig(sig) {
  if (quitting) return;
  if (lastNetSig === null) {
    lastNetSig = sig; // first observation is just the baseline, no refresh
    return;
  }
  if (sig === lastNetSig) return;
  lastNetSig = sig;
  // Quotas apply to the previous exit IP. A different network gets a fresh lookup.
  retryAt.address = retryAt.location = 0;
  // Invalidate immediately, even if the old response arrives during debounce.
  cancelLookup();
  publishLookup('ip:loading');
  // A single transition emits several intermediate states (address dropped,
  // then re-acquired, proxy re-resolved); coalesce them into one refresh.
  if (netChangeDebounce) clearTimeout(netChangeDebounce);
  netChangeDebounce = setTimeout(() => {
    netChangeDebounce = null;
    refreshAndSend();
  }, 1500);
}

function startNetworkWatch() {
  const tick = async () => {
    // Proxy/PAC resolution can take longer than the polling cadence. Never
    // queue another resolver while the current one still owns native resources.
    if (netSigInFlight) return;
    netSigInFlight = true;
    try {
      onNetSig(await computeNetSig());
    } catch {}
    finally {
      netSigInFlight = false;
    }
  };
  tick(); // establish the baseline now
  netWatchTimer = setInterval(tick, 3000);
}

function sendI18n(target) {
  if (!target || target.isDestroyed()) return;
  target.webContents.send('i18n', {
    ipLoading: t.ipLoading,
    labelLoc: t.labelLoc,
    closeTitle: t.closeTitle,
    dragTitle: t.dragTitle,
    refreshTitle: t.trayRefresh,
    lang: t.apiLang,
    unknownLoc: t.unknownLoc,
    updatePrefix: t.updatePrefix,
    queryFailed: t.queryFailed,
    networkError: t.networkError,
  });
}

function currentTheme() {
  return nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
}

// ---------- Windows ----------
function fitToWorkArea(bounds) {
  const area = screen.getDisplayMatching(bounds).workArea;
  return {
    ...bounds,
    x: Math.max(area.x, Math.min(bounds.x, area.x + area.width - bounds.width)),
    y: Math.max(area.y, Math.min(bounds.y, area.y + area.height - bounds.height)),
  };
}

function recoverFloatingWindow() {
  if (mode !== 'floating' || !win || win.isDestroyed()) return;
  const current = win.getBounds();
  const next = fitToWorkArea(current);
  if (current.x !== next.x || current.y !== next.y) win.setBounds(next);
}

function createFloatingWindow() {
  const saved = config.bounds
    ? fitToWorkArea({ ...config.bounds, width: WIN_WIDTH, height: WIN_HEIGHT })
    : {};
  win = new BrowserWindow({
    width: WIN_WIDTH,
    height: WIN_HEIGHT,
    x: saved.x,
    y: saved.y,
    icon: ICON_PATH,
    frame: false,
    transparent: true,
    resizable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: false,
    fullscreenable: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  win.setAlwaysOnTop(true, 'screen-saver');
  win.loadFile('index.html');

  // Persist position after the user drags the window.
  let saveDebounce = null;
  const persistBounds = () => {
    if (!win || win.isDestroyed()) return;
    const b = win.getBounds();
    config.bounds = { x: b.x, y: b.y };
    if (saveDebounce) clearTimeout(saveDebounce);
    saveDebounce = setTimeout(() => {
      saveDebounce = null;
      saveConfig(config);
    }, 300);
  };
  win.on('move', persistBounds);
  win.on('moved', persistBounds);
  app.once('before-quit', () => {
    if (saveDebounce) {
      clearTimeout(saveDebounce);
      saveConfig(config);
    }
  });

  win.webContents.on('did-finish-load', () => {
    sendI18n(win);
    sendLookupState(win);
    if (lookupState.channel === 'ip:loading') refreshAndSend();
  });
}

function fallBackToFloating() {
  // Creating the replacement first avoids a synchronous window-all-closed/quit.
  const oldWindow = win;
  mode = 'floating';
  taskbarHwnd = null;
  clearInterval(taskbarTimer);
  clearInterval(fullscreenTimer);
  clearTimeout(reassertTimer);
  stopTaskbarDrag(false);
  taskbarWin?.stopForegroundWatch();
  createFloatingWindow();
  destroyPopover();
  if (oldWindow && !oldWindow.isDestroyed()) oldWindow.destroy();
  if (tray) tray.setContextMenu(buildTrayMenu());
}

function createTaskbarWindow() {
  taskbarHwnd = null;
  taskbarHiddenForFullscreen = false;
  missedLayouts = 0;
  win = new BrowserWindow({
    width: taskbarWidgetWidth,
    height: 48,
    icon: ICON_PATH,
    frame: false,
    transparent: true, // -> WS_EX_LAYERED, blends into the taskbar
    backgroundColor: '#00000000',
    resizable: false,
    focusable: false, // -> WS_EX_NOACTIVATE, clicking it never steals focus
    skipTaskbar: true, // -> tool window, no taskbar button / Alt-Tab entry
    alwaysOnTop: true,
    show: false,
    hasShadow: false,
    fullscreenable: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // The window may be considered occluded by the taskbar; keep painting.
      backgroundThrottling: false,
    },
  });

  // 'screen-saver' is a z-band above the (topmost) taskbar.
  win.setAlwaysOnTop(true, 'screen-saver');
  win.loadFile('taskbar.html');

  const overlay = win;
  overlay.webContents.once('did-finish-load', async () => {
    if (overlay !== win || quitting) return;
    sendI18n(overlay);
    overlay.webContents.send('theme', currentTheme());
    if (!taskbarWin.getLayout()) return fallBackToFloating();
    refreshAndSend();
    // Wait for real button positions before placing an interactive overlay.
    await taskbarWin.refreshTaskbarButtons();
    if (quitting || overlay !== win || overlay.isDestroyed()) return;
    const hb = overlay.getNativeWindowHandle();
    taskbarHwnd = hb.length >= 8 ? hb.readBigUInt64LE(0) : BigInt(hb.readUInt32LE(0));
    if (!positionTaskbarWidget()) return fallBackToFloating();
    if (syncTaskbarFullscreenVisibility()) overlay.showInactive();
    // Re-assert placement + z-order every second to follow taskbar resize / DPI
    // / theme / explorer restarts.
    taskbarTimer = setInterval(onTaskbarTick, 1000);
    fullscreenTimer = setInterval(syncTaskbarFullscreenVisibility, 250);
    // Activating another app reshuffles the z-order and lets the (topmost)
    // taskbar paint over our (also-topmost) overlay. Re-assert immediately on
    // every foreground change so the widget doesn't blink out until the next
    // tick.
    taskbarWin.startForegroundWatch(reassertTaskbarTopmost);
  });
}

function taskbarSide() {
  return config.taskbarSide === 'right' ? 'right' : 'left';
}

// Win32 RECT (in physical px) -> {x,y,width,height}.
function rectXYWH(r) {
  return { x: r.left, y: r.top, width: r.right - r.left, height: r.bottom - r.top };
}

// Choose a free interval on the preferred side, including on left-aligned
// taskbars. All edges must use the taskbar's DPI, even at a monitor boundary.
function computeTaskbarBounds() {
  const layout = taskbarWin.getLayout();
  if (!layout) return null;
  const rect = rectXYWH(layout.taskbarRect);
  const tb = screen.screenToDipRect(null, rect);
  const dip = x => tb.x + Math.round((x - rect.x) * tb.width / rect.width);
  // Keep a conservative tray reserve if neither Win32 nor UIA can locate it.
  const trayLeft = layout.trayLeft == null ? tb.x + tb.width - FALLBACK_TRAY_WIDTH : dip(layout.trayLeft);
  const end = Math.min(tb.x + tb.width, trayLeft) - TASKBAR_GAP;
  let start = tb.x + TASKBAR_LEFT_MARGIN;
  const slots = [];
  for (const { left, right } of layout.occupied.sort((a, b) => a.left - b.left)) {
    if (dip(left) >= trayLeft) break;
    if (dip(right) <= tb.x) continue;
    const gapEnd = Math.min(end, dip(left) - TASKBAR_GAP);
    if (gapEnd - start >= TASKBAR_MIN_WIDTH) slots.push({ start, end: gapEnd });
    start = Math.max(start, dip(right) + TASKBAR_GAP);
  }
  if (end - start >= TASKBAR_MIN_WIDTH) slots.push({ start, end });
  if (!slots.length) return null;

  const right = taskbarSide() === 'right';
  const slot = right ? slots.at(-1) : slots[0];
  const width = Math.min(taskbarWidgetWidth, slot.end - slot.start);
  return { x: right ? slot.end - width : slot.start, y: tb.y, width, height: tb.height };
}

function positionTaskbarWidget() {
  if (!win || win.isDestroyed()) return false;
  const b = computeTaskbarBounds();
  if (!b) return false;
  win.setBounds(b);
  return true;
}

// The renderer measures its content and reports the width the widget needs. We
// clamp it to a sane range, then resize + reposition so the refresh button hugs
// the text (no fixed-width gap) while staying anchored to its taskbar side.
function setTaskbarWidth(width) {
  if (mode !== 'taskbar' || !win || win.isDestroyed() || !Number.isFinite(width)) return;
  const w = Math.max(TASKBAR_MIN_WIDTH, Math.min(TASKBAR_MAX_WIDTH, Math.round(width)));
  if (w === taskbarWidgetWidth) return;
  taskbarWidgetWidth = w;
  // Don't fight an in-progress drag; the next reposition picks up the new width.
  if (!draggingTaskbar) positionTaskbarWidget();
}

// Our overlay normally sits in a topmost z-band so it remains visible above
// the taskbar. Suppress it while another application owns a fullscreen monitor,
// then restore it as soon as that application leaves fullscreen or loses focus.
function syncTaskbarFullscreenVisibility(checkLayout = false) {
  if (!win || win.isDestroyed() || !taskbarHwnd) return false;
  if (taskbarWin.hasFullscreenForeground(taskbarHwnd)) {
    if (!taskbarHiddenForFullscreen) {
      taskbarHiddenForFullscreen = true;
      stopTaskbarDrag(false);
      if (popover && !popover.isDestroyed()) popover.hide();
      win.hide();
    }
    return false;
  }

  const needsShow = taskbarHiddenForFullscreen || missedLayouts > 0;
  if (!checkLayout && !taskbarHiddenForFullscreen) return !needsShow;
  taskbarHiddenForFullscreen = false;
  if (!positionTaskbarWidget()) {
    // Don't cover native buttons while Explorer restarts or the bar is full.
    if (!missedLayouts) {
      win.hide();
      if (popover && !popover.isDestroyed()) popover.hide();
      taskbarWin.refreshTaskbarButtons();
    }
    if (++missedLayouts >= 5) fallBackToFloating();
    return false;
  }
  missedLayouts = 0;
  if (needsShow) win.showInactive();
  return true;
}

function onTaskbarTick() {
  if (draggingTaskbar || !syncTaskbarFullscreenVisibility(true)) return;
  if (++taskbarTick % 10 === 0) taskbarWin.refreshTaskbarButtons();
  taskbarWin.assertTopmost(taskbarHwnd);
}

// Fired by the foreground-change hook. Re-assert z-order at once, then once more
// shortly after — the new window's activation finishes restacking slightly after
// the event, so a single immediate call can lose the race.
function reassertTaskbarTopmost() {
  if (!win || win.isDestroyed() || draggingTaskbar || !taskbarHwnd) return;
  if (!syncTaskbarFullscreenVisibility()) return;
  taskbarWin.assertTopmost(taskbarHwnd);
  if (reassertTimer) clearTimeout(reassertTimer);
  reassertTimer = setTimeout(() => {
    reassertTimer = null;
    if (win && !win.isDestroyed() && !draggingTaskbar && taskbarHwnd) {
      if (!syncTaskbarFullscreenVisibility()) return;
      taskbarWin.assertTopmost(taskbarHwnd);
    }
  }, 50);
}

// ---------- Drag to reposition (snaps to the nearer side) ----------
function startTaskbarDrag() {
  if (mode !== 'taskbar' || !win || win.isDestroyed()) return;
  // Self-healing: always clear any prior drag state first. If a previous drag
  // ever failed to detect mouse-up (e.g. the poll was skipped across a
  // sleep/resume or a throttled timer), `draggingTaskbar` would otherwise stay
  // stuck true and silently block every future drag.
  clearDragTimers();
  const cur = screen.getCursorScreenPoint();
  dragGrabDX = cur.x - win.getBounds().x;
  draggingTaskbar = true;
  if (popover && !popover.isDestroyed()) popover.hide();
  dragTimer = setInterval(onTaskbarDrag, 16);
  // Backstop: even if mouse-up detection fails entirely, never stay in drag mode
  // longer than this (a single drag is always far shorter).
  dragSafetyTimer = setTimeout(() => stopTaskbarDrag(true), 15000);
}

function clearDragTimers() {
  if (dragTimer) {
    clearInterval(dragTimer);
    dragTimer = null;
  }
  if (dragSafetyTimer) {
    clearTimeout(dragSafetyTimer);
    dragSafetyTimer = null;
  }
}

function onTaskbarDrag() {
  if (!win || win.isDestroyed()) return stopTaskbarDrag(false);
  // The renderer can't report mouseup once the cursor leaves our non-activating
  // window, so we poll the physical button state instead.
  if (!taskbarWin.isLeftMouseDown()) return stopTaskbarDrag(true);
  const layout = taskbarWin.getLayout();
  const b = win.getBounds();
  let x = screen.getCursorScreenPoint().x - dragGrabDX;
  if (layout) {
    const tb = screen.screenToDipRect(null, rectXYWH(layout.taskbarRect));
    x = Math.max(tb.x, Math.min(x, tb.x + tb.width - b.width));
  }
  win.setBounds({ x: Math.round(x), y: b.y, width: b.width, height: b.height });
  if (taskbarHwnd) taskbarWin.assertTopmost(taskbarHwnd);
}

function stopTaskbarDrag(snap) {
  if (!draggingTaskbar) {
    clearDragTimers();
    return;
  }
  clearDragTimers();
  draggingTaskbar = false;
  if (!snap || !win || win.isDestroyed()) return;
  // Choose the side from the widget's center relative to the taskbar center,
  // persist it, then snap to that side's anchor.
  const layout = taskbarWin.getLayout();
  if (layout) {
    const tb = screen.screenToDipRect(null, rectXYWH(layout.taskbarRect));
    const b = win.getBounds();
    config.taskbarSide = b.x + b.width / 2 < tb.x + tb.width / 2 ? 'left' : 'right';
    saveConfig(config);
  }
  positionTaskbarWidget();
}

function createPopover() {
  popover = new BrowserWindow({
    width: POPOVER_WIDTH,
    height: POPOVER_HEIGHT,
    frame: false,
    transparent: true,
    resizable: false,
    show: false,
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    fullscreenable: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  popover.setAlwaysOnTop(true, 'screen-saver');
  popover.loadFile('popover.html');
  popover.webContents.on('did-finish-load', () => {
    sendI18n(popover);
    sendLookupState(popover);
  });
}

function destroyPopover() {
  if (popover && !popover.isDestroyed()) popover.destroy();
  popover = null;
}

// ---------- Hover popover ----------
function positionPopover() {
  if (!popover || popover.isDestroyed()) return;
  const pb = popover.getBounds();
  if (mode === 'taskbar') {
    // The widget is now a normal window we position ourselves, so anchor the
    // popover directly above its current bounds.
    if (!win || win.isDestroyed()) return;
    const wb = win.getBounds();
    popover.setBounds(fitToWorkArea({
      x: Math.round(wb.x),
      y: Math.round(wb.y) - pb.height - 6,
      width: pb.width,
      height: pb.height,
    }));
  }
}

function showPopover() {
  if (!popover || popover.isDestroyed()) return;
  if (draggingTaskbar || taskbarHiddenForFullscreen || missedLayouts) return;
  if (popoverHideTimer) {
    clearTimeout(popoverHideTimer);
    popoverHideTimer = null;
  }
  positionPopover();
  sendLookupState(popover);
  popover.showInactive();
}

function hidePopover() {
  if (popoverHideTimer) clearTimeout(popoverHideTimer);
  // Small delay so moving the cursor between the widget and the popover (or
  // within either) doesn't make it flicker.
  popoverHideTimer = setTimeout(() => {
    if (popover && !popover.isDestroyed()) popover.hide();
  }, 220);
}

// ---------- Tray ----------
function updateTrayTitle() {
  if (mode !== 'menubar' || !tray) return;
  const field = config.menubarField || 'loc';
  const { channel, payload } = lookupState;
  let text = channel === 'ip:error' ? t.queryFailed : t.ipLoading;
  if (channel === 'ip:update') {
    const fields = { ip: payload.ip, isp: payload.isp, loc: payload.location };
    text = fields[field] || payload.location || payload.ip;
  }
  tray.setTitle(' ' + (text || ''));
}

function closeDetailNotification() {
  if (detailNotificationTimer) {
    clearTimeout(detailNotificationTimer);
    detailNotificationTimer = null;
  }
  if (detailNotification) {
    detailNotification.close();
    detailNotification = null;
  }
}

function detailNotificationBody() {
  if (lookupState.channel === 'ip:loading') return t.ipLoading;
  const info = lookupState.payload;
  if (lookupState.channel === 'ip:error') return t.queryFailed + ' — ' + info.message;
  const lines = [
    `${t.labelIp}: ${info.ip}`,
    `${t.labelLoc}: ${info.location || t.unknownLoc}`,
  ];
  if (info.isp) lines.push(`${t.labelIsp}: ${info.isp}`);
  lines.push(`${t.updatePrefix}${new Date(info.time).toLocaleTimeString()}`);
  return lines.join('\n');
}

function showTrayDetailNotification() {
  if (mode !== 'menubar') return;
  if (!Notification.isSupported()) {
    tray.popUpContextMenu(buildTrayMenu());
    return;
  }
  closeDetailNotification();
  detailNotification = new Notification({
    title: t.tooltip,
    body: detailNotificationBody(),
    silent: true,
  });
  const notification = detailNotification;
  detailNotification.on('close', () => {
    if (detailNotification !== notification) return;
    detailNotification = null;
    if (detailNotificationTimer) {
      clearTimeout(detailNotificationTimer);
      detailNotificationTimer = null;
    }
  });
  notification.on('failed', () => {
    if (detailNotification !== notification || quitting) return;
    closeDetailNotification();
    tray.popUpContextMenu(buildTrayMenu());
  });
  detailNotificationTimer = setTimeout(closeDetailNotification, 6000);
  notification.show();
}

function showWindow() {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  if (mode === 'taskbar') {
    if (!syncTaskbarFullscreenVisibility()) return;
    win.showInactive();
  } else {
    recoverFloatingWindow();
    win.show();
  }
  win.setAlwaysOnTop(true, 'screen-saver');
}

function buildTrayMenu() {
  const items = [];
  if (mode === 'floating') items.push({ label: t.trayShow, click: showWindow });
  items.push({ label: t.trayRefresh, click: () => refreshAndSend() });
  if (mode === 'menubar') {
    for (const line of detailNotificationBody().split('\n')) {
      items.push({ label: line, enabled: false });
    }
    const field = config.menubarField || 'loc';
    const setField = (f) => {
      config.menubarField = f;
      saveConfig(config);
      updateTrayTitle();
    };
    items.push({ type: 'separator' });
    items.push({
      label: t.trayFieldLoc,
      type: 'radio',
      checked: field === 'loc',
      click: () => setField('loc'),
    });
    items.push({
      label: t.trayFieldIp,
      type: 'radio',
      checked: field === 'ip',
      click: () => setField('ip'),
    });
    items.push({
      label: t.trayFieldIsp,
      type: 'radio',
      checked: field === 'isp',
      click: () => setField('isp'),
    });
  }
  items.push({ type: 'separator' });
  items.push({ label: t.trayQuit, click: () => app.quit() });
  return Menu.buildFromTemplate(items);
}

function createTray() {
  const iconPath = mode === 'menubar' ? MAC_TRAY_ICON_PATH : ICON_PATH;
  let icon = nativeImage.createFromPath(iconPath);
  if (!icon.isEmpty()) {
    // Tray icons are tiny; scale the master image down so it renders crisply.
    icon = icon.resize({ width: mode === 'menubar' ? 18 : 32, height: mode === 'menubar' ? 18 : 32 });
    if (mode === 'menubar') icon.setTemplateImage(true);
  }
  try {
    tray = new Tray(icon);
  } catch (error) {
    console.error('[main] system tray unavailable', error);
    if (mode !== 'floating') fallBackToFloating();
    return;
  }

  if (mode === 'menubar') {
    updateTrayTitle();
    tray.setIgnoreDoubleClickEvents(true);
    tray.on('click', (event) => {
      if (event && event.ctrlKey) {
        tray.popUpContextMenu(buildTrayMenu());
      } else {
        showTrayDetailNotification();
      }
    });
    tray.on('right-click', () => tray.popUpContextMenu(buildTrayMenu()));
  } else {
    // Double-clicking the tray icon also brings the widget back.
    tray.on('double-click', showWindow);
  }
  tray.setToolTip(t.tooltip);
  tray.setContextMenu(mode === 'menubar' ? null : buildTrayMenu());
}

// ---------- IPC ----------
ipcMain.on('ip:refresh', () => refreshAndSend());
ipcMain.on('app:quit', () => app.quit());
ipcMain.on('popover:enter', showPopover);
ipcMain.on('popover:leave', hidePopover);
ipcMain.on('taskbar:dragStart', startTaskbarDrag);
ipcMain.on('taskbar:dragEnd', () => stopTaskbarDrag(true));
ipcMain.on('taskbar:resize', (_e, width) => setTaskbarWidth(width));

app.whenReady().then(async () => {
  // Resolve UI language from the OS locale (Chinese → zh, otherwise English).
  t = app.getLocale().toLowerCase().startsWith('zh') ? STRINGS.zh : STRINGS.en;

  // Follow the OS proxy configuration so the IP lookup reflects the proxy.
  await session.defaultSession.setProxy({ mode: 'system' }).catch(() => {});

  if (mode === 'taskbar') {
    createTaskbarWindow();
    createPopover();
  } else if (mode === 'floating') {
    createFloatingWindow();
  }
  createTray();
  if (mode === 'menubar') refreshAndSend();

  screen.on('display-removed', recoverFloatingWindow);
  screen.on('display-metrics-changed', recoverFloatingWindow);

  // Keep the embedded taskbar widget legible when the OS theme flips.
  nativeTheme.on('updated', () => {
    if (mode === 'taskbar' && win && !win.isDestroyed()) {
      win.webContents.send('theme', currentTheme());
    }
  });

  // Refresh every 5 minutes.
  refreshTimer = setInterval(refreshAndSend, 5 * 60 * 1000);

  // Also refresh once whenever the local network changes (connect / disconnect,
  // proxy started, VPN adapter up/down).
  startNetworkWatch();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      if (mode === 'taskbar') createTaskbarWindow();
      else if (mode === 'floating') createFloatingWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  quitting = true;
  cancelLookup();
  if (popoverHideTimer) clearTimeout(popoverHideTimer);
  if (refreshTimer) clearInterval(refreshTimer);
  if (netWatchTimer) clearInterval(netWatchTimer);
  if (netChangeDebounce) clearTimeout(netChangeDebounce);
  if (taskbarTimer) clearInterval(taskbarTimer);
  if (fullscreenTimer) clearInterval(fullscreenTimer);
  closeDetailNotification();
  clearDragTimers();
  if (reassertTimer) clearTimeout(reassertTimer);
  if (taskbarWin) taskbarWin.stopForegroundWatch();
});
