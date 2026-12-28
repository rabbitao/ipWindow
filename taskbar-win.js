// Windows-only helpers for the taskbar overlay widget.
//
// The overlay is a top-level window above Shell_TrayWnd. Win32 supplies
// taskbar, tray and monitor bounds. UI Automation fills in the individual
// button locations missing from the compositor's native window hierarchy.

// All native calls go through koffi (FFI) and are wrapped so failures degrade
// gracefully. Only require() this module on Windows.

const koffi = require('koffi');
const { execFile } = require('child_process');

const user32 = koffi.load('user32.dll');
const shell32 = koffi.load('shell32.dll');
const dwmapi = koffi.load('dwmapi.dll');

// ---- Win32 type / function bindings ----
// HWNDs are passed as pointer-sized unsigned integers (uintptr_t); on x64 a
// returned pointer and a uintptr_t share the same register, so this is safe.
const RECT = koffi.struct('RECT', {
  left: 'long',
  top: 'long',
  right: 'long',
  bottom: 'long',
});
const POINT = koffi.struct('POINT', {
  x: 'long',
  y: 'long',
});
const MONITORINFO = koffi.struct('MONITORINFO', {
  cbSize: 'uint32',
  rcMonitor: RECT,
  rcWork: RECT,
  dwFlags: 'uint32',
});

const FindWindowW = user32.func('FindWindowW', 'uintptr_t', ['str16', 'str16']);
const FindWindowExW = user32.func('FindWindowExW', 'uintptr_t', [
  'uintptr_t', 'uintptr_t', 'str16', 'str16',
]);
const GetWindowRect = user32.func('GetWindowRect', 'bool', [
  'uintptr_t', koffi.out(koffi.pointer(RECT)),
]);
const GetClientRect = user32.func('GetClientRect', 'bool', [
  'uintptr_t', koffi.out(koffi.pointer(RECT)),
]);
const ClientToScreen = user32.func('ClientToScreen', 'bool', [
  'uintptr_t', koffi.inout(koffi.pointer(POINT)),
]);
const SetWindowPos = user32.func('SetWindowPos', 'bool', [
  'uintptr_t', 'uintptr_t', 'int', 'int', 'int', 'int', 'uint',
]);
const GetAsyncKeyState = user32.func('GetAsyncKeyState', 'short', ['int']);
const GetForegroundWindow = user32.func('GetForegroundWindow', 'uintptr_t', []);
const GetAncestor = user32.func('GetAncestor', 'uintptr_t', ['uintptr_t', 'uint']);
const GetClassNameW = user32.func('GetClassNameW', 'int', ['uintptr_t', 'void *', 'int']);
const IsZoomed = user32.func('IsZoomed', 'bool', ['uintptr_t']);
const DwmGetWindowAttribute = dwmapi.func('DwmGetWindowAttribute', 'long', [
  'uintptr_t', 'uint', koffi.out(koffi.pointer('uint32')), 'uint',
]);
const IsWindowVisible = user32.func('IsWindowVisible', 'bool', ['uintptr_t']);
const IsIconic = user32.func('IsIconic', 'bool', ['uintptr_t']);
const MonitorFromWindow = user32.func('MonitorFromWindow', 'uintptr_t', ['uintptr_t', 'uint']);
const GetMonitorInfoW = user32.func('GetMonitorInfoW', 'bool', [
  'uintptr_t', koffi.inout(koffi.pointer(MONITORINFO)),
]);
// Windows exposes this notification state for fullscreen / presentation
// activity. Window geometry alone is unreliable for many games.
const SHQueryUserNotificationState = shell32.func('SHQueryUserNotificationState', 'long', [
  koffi.out(koffi.pointer('int')),
]);

// WinEvent hook: fires whenever the system foreground window changes. We use it
// to re-assert our overlay's z-order the instant another app is activated,
// instead of waiting for the slow (1s) reposition tick.
const WinEventProc = koffi.proto(
  'void __stdcall WinEventProc(void* hook, uint32 event, uintptr_t hwnd, ' +
    'int32 idObject, int32 idChild, uint32 idEventThread, uint32 dwmsEventTime)'
);
const SetWinEventHook = user32.func('SetWinEventHook', 'void*', [
  'uint32', 'uint32', 'uintptr_t', koffi.pointer(WinEventProc), 'uint32', 'uint32', 'uint32',
]);
const UnhookWinEvent = user32.func('UnhookWinEvent', 'bool', ['void*']);

// ---- Win32 constants ----
const HWND_TOPMOST = 0xffffffffffffffffn; // (HWND)-1
const SWP_NOSIZE = 0x0001;
const SWP_NOMOVE = 0x0002;
const SWP_NOACTIVATE = 0x0010;
const VK_LBUTTON = 0x01;
const MONITOR_DEFAULTTONEAREST = 0x00000002;
const EVENT_SYSTEM_FOREGROUND = 0x0003;
const WINEVENT_OUTOFCONTEXT = 0x0000;
const WINEVENT_SKIPOWNPROCESS = 0x0002;
const S_OK = 0;
const GA_ROOTOWNER = 3;
const DWMWA_CLOAKED = 14;
const SHELL_CLASSES = new Set(['Progman', 'WorkerW', 'Shell_TrayWnd', 'Shell_SecondaryTrayWnd']);
const QUNS_RUNNING_D3D_FULL_SCREEN = 3;
const QUNS_PRESENTATION_MODE = 4;

function toHandle(v) {
  return typeof v === 'bigint' ? v : BigInt(v);
}

function rectOf(h) {
  const r = {};
  if (!GetWindowRect(h, r)) return null;
  return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
}

// A fullscreen app's *content* can fill the monitor even when its outer
// window keeps a small invisible resize border. Looking at both rectangles
// prevents those F11 / video-player windows being mistaken for normal windows.
function clientRectOf(h) {
  const r = {};
  if (!GetClientRect(h, r)) return null;
  const topLeft = { x: r.left, y: r.top };
  const bottomRight = { x: r.right, y: r.bottom };
  if (!ClientToScreen(h, topLeft) || !ClientToScreen(h, bottomRight)) return null;
  return {
    left: topLeft.x,
    top: topLeft.y,
    right: bottomRight.x,
    bottom: bottomRight.y,
  };
}

function coversMonitor(rect, monitorRect) {
  if (!rect || !monitorRect) return false;
  // Account for the few physical pixels of invisible resize border Windows
  // may add around a borderless/fullscreen window.
  const tolerance = 8;
  return rect.left <= monitorRect.left + tolerance &&
    rect.top <= monitorRect.top + tolerance &&
    rect.right >= monitorRect.right - tolerance &&
    rect.bottom >= monitorRect.bottom - tolerance;
}

function isAppWindow(hwnd, monitor) {
  if (!hwnd || !IsWindowVisible(hwnd) || IsIconic(hwnd)) return false;
  if (toHandle(MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST)) !== monitor) return false;
  const name = Buffer.alloc(512);
  const length = GetClassNameW(hwnd, name, 256);
  if (!length || SHELL_CLASSES.has(name.toString('utf16le', 0, length * 2))) return false;

  const cloaked = [0];
  return DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, cloaked, 4) !== S_OK || !cloaked[0];
}

function isFullscreenWindow(hwnd, monitorRect) {
  const client = clientRectOf(hwnd);
  // Auto-hidden taskbars leave just a few pixels outside the work area.
  // A maximized window's resize border alone can cover those pixels.
  if (IsZoomed(hwnd)) {
    return !!client && client.left <= monitorRect.left && client.top <= monitorRect.top &&
      client.right >= monitorRect.right && client.bottom >= monitorRect.bottom;
  }
  return coversMonitor(rectOf(hwnd), monitorRect) || coversMonitor(client, monitorRect);
}

function findTaskbar() {
  return toHandle(FindWindowW('Shell_TrayWnd', null));
}

// Query only visible button geometry. Never collect titles or app names.
// This includes the Start button and running apps even with left alignment.
const UIA_PROBE = [
  "$ErrorActionPreference='Stop'",
  'Add-Type -AssemblyName UIAutomationClient',
  'Add-Type -AssemblyName UIAutomationTypes',
  '$ae=[System.Windows.Automation.AutomationElement]',
  "$tc=New-Object System.Windows.Automation.PropertyCondition($ae::ClassNameProperty,'Shell_TrayWnd')",
  '$tray=$ae::RootElement.FindFirst([System.Windows.Automation.TreeScope]::Children,$tc)',
  'if($tray){',
  '  $bc=New-Object System.Windows.Automation.PropertyCondition($ae::ControlTypeProperty,[System.Windows.Automation.ControlType]::Button)',
  '  foreach($button in $tray.FindAll([System.Windows.Automation.TreeScope]::Descendants,$bc)){',
  '    $item=$button.Current',
  '    $r=$item.BoundingRectangle',
  '    if(!$item.IsOffscreen -and $r.Width -gt 0){',
  "      Write-Output ('{0},{1},{2}' -f [int]$r.Left,[int]$r.Right,[int]($item.ClassName -like 'SystemTray.*'))",
  '    }',
  '  }',
  '}',
].join('\n');

let buttons = [];
function refreshTaskbarButtons() {
  const encoded = Buffer.from(UIA_PROBE, 'utf16le').toString('base64');
  return new Promise(resolve => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { timeout: 4000, windowsHide: true },
      (err, stdout) => {
        if (!err) {
          buttons = stdout.trim().split(/\r?\n/)
            .filter(line => /^-?\d+,-?\d+,[01]$/.test(line))
            .map(line => line.split(',').map(Number));
        }
        resolve();
      }
    );
  });
}

function childRect(parent, name) {
  const child = toHandle(FindWindowExW(parent, 0n, name, null));
  return child ? rectOf(child) : null;
}

function readTaskbarLayout() {
  const tray = findTaskbar();
  if (!tray) return null;
  const taskbarRect = rectOf(tray);
  if (!taskbarRect || taskbarRect.right <= taskbarRect.left || taskbarRect.bottom <= taskbarRect.top) {
    return null;
  }
  const trayRect = childRect(tray, 'TrayNotifyWnd');
  const apps = childRect(tray, 'ReBarWindow32');
  const occupied = buttons.map(([left, right]) => ({ left, right }));
  if (apps && apps.right - apps.left < taskbarRect.right - taskbarRect.left) occupied.push(apps);
  const trayEdges = buttons.filter(([, , isTray]) => isTray).map(([left]) => left);
  if (trayRect) trayEdges.push(trayRect.left);
  return { taskbarRect, occupied, trayLeft: trayEdges.length ? Math.min(...trayEdges) : null };
}

function getLayout() {
  try {
    return readTaskbarLayout();
  } catch (error) {
    console.error('[taskbar] failed to read layout', error);
    return null;
  }
}

// Re-assert our window's z-order above the (topmost) taskbar without moving,
// resizing, or activating it.
function assertTopmost(hwnd) {
  try {
    SetWindowPos(toHandle(hwnd), HWND_TOPMOST, 0, 0, 0, 0,
      SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
  } catch {}
}

// Physical left-mouse-button state — lets the drag loop detect release even
// when the cursor has left our (non-activating) window.
function isLeftMouseDown() {
  try {
    return (GetAsyncKeyState(VK_LBUTTON) & 0x8000) !== 0;
  } catch {
    return false;
  }
}

// Test only the foreground app and its owner on the overlay's monitor.
// An unrelated background window or the shell desktop can fill a screen too.
function hasFullscreenForeground(ownHwnd) {
  try {
    const state = [0];
    const shellState = SHQueryUserNotificationState(state) === S_OK ? state[0] : 0;
    if (shellState === QUNS_PRESENTATION_MODE) return true;

    const foreground = toHandle(GetForegroundWindow());
    if (!foreground || foreground === ownHwnd) return false;
    const monitor = toHandle(MonitorFromWindow(ownHwnd, MONITOR_DEFAULTTONEAREST));
    if (!monitor || !isAppWindow(foreground, monitor)) return false;
    // QUNS_BUSY is ambiguous. Only exclusive Direct3D overrides geometry.
    if (shellState === QUNS_RUNNING_D3D_FULL_SCREEN) return true;

    const info = { cbSize: koffi.sizeof(MONITORINFO) };
    if (!GetMonitorInfoW(monitor, info)) return false;
    if (isFullscreenWindow(foreground, info.rcMonitor)) return true;
    const owner = toHandle(GetAncestor(foreground, GA_ROOTOWNER));
    return owner !== foreground && owner !== ownHwnd && isAppWindow(owner, monitor) &&
      isFullscreenWindow(owner, info.rcMonitor);
  } catch {
    return false;
  }
}

// ---- Foreground-change watch ----
// Keep references alive so the registered callback isn't garbage-collected while
// the OS still holds the hook.
let foregroundHook = null; // HWINEVENTHOOK pointer
let foregroundCb = null; // koffi-registered callback pointer

// Start watching for foreground-window changes. `onForeground` is invoked (with
// no arguments) on the main thread each time another app is activated, so the
// caller can immediately re-assert the overlay's z-order. Events from our own
// process are skipped. Returns true if the hook was installed. Calling again
// replaces any existing hook.
function startForegroundWatch(onForeground) {
  stopForegroundWatch();
  try {
    foregroundCb = koffi.register(() => {
      try {
        onForeground();
      } catch {}
    }, koffi.pointer(WinEventProc));
    foregroundHook = SetWinEventHook(
      EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND,
      0n, foregroundCb, 0, 0,
      WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS
    );
    if (!foregroundHook) {
      stopForegroundWatch();
      return false;
    }
    return true;
  } catch {
    stopForegroundWatch();
    return false;
  }
}

function stopForegroundWatch() {
  try {
    if (foregroundHook) UnhookWinEvent(foregroundHook);
  } catch {}
  try {
    if (foregroundCb) koffi.unregister(foregroundCb);
  } catch {}
  foregroundHook = null;
  foregroundCb = null;
}

module.exports = {
  getLayout,
  refreshTaskbarButtons,
  assertTopmost,
  isLeftMouseDown,
  hasFullscreenForeground,
  startForegroundWatch,
  stopForegroundWatch,
};
