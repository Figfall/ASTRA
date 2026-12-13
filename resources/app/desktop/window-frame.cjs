const path = require('node:path');
const { BrowserWindow, screen } = require('electron');

// Let the shelf and reader glass show through the native caption buttons.
const captionStyle = { color: '#00000000', symbolColor: '#55647d' };
const overlays = {
  shelf: { ...captionStyle, height: 68 },
  reader: { ...captionStyle, height: 30 },
};

// Electron work areas and BrowserWindow limits use device-independent pixels.
function windowMinimum({ width, height }) {
  return { minWidth: Math.min(1056, width), minHeight: Math.min(752, height) };
}

function followWorkArea(window) {
  function refresh() {
    if (window.isDestroyed() || window.isMinimized()) return;
    const { workAreaSize } = screen.getDisplayMatching(window.getBounds());
    const { minWidth, minHeight } = windowMinimum(workAreaSize);
    const [width, height] = window.getMinimumSize();
    if (width !== minWidth || height !== minHeight) window.setMinimumSize(minWidth, minHeight);
  }
  window.on('move', refresh);
  window.on('restore', refresh);
  screen.on('display-metrics-changed', refresh);
  screen.on('display-removed', refresh);
  window.once('closed', () => {
    screen.off('display-metrics-changed', refresh);
    screen.off('display-removed', refresh);
  });
  refresh();
}

function createReadingWindow({ preload, devTools = false } = {}) {
  const { workAreaSize } = screen.getPrimaryDisplay();
  const { minWidth, minHeight } = windowMinimum(workAreaSize);
  const width = Math.max(minWidth, Math.min(1360, workAreaSize.width - 24));
  const height = Math.max(minHeight, Math.min(930, workAreaSize.height - 24));
  const window = new BrowserWindow({
    title: 'ASTRA / 星读', width, height,
    icon: path.join(__dirname, '../renderer/brand/astra.ico'),
    minWidth, minHeight, useContentSize: true,
    ...(process.platform === 'win32' ? {
      titleBarStyle: 'hidden', titleBarOverlay: overlays.shelf,
    } : { frame: false }),
    backgroundColor: '#e8edf8', show: false, autoHideMenuBar: true,
    webPreferences: { preload, nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true, devTools },
  });
  followWorkArea(window);
  return window;
}

function setReadingWindowChrome(window, surface) {
  const palette = surface === 'shelf-dark' ? 'shelf' :
    ['reader-dark', 'reader-e-ink'].includes(surface) ? 'reader' : surface;
  if (!Object.hasOwn(overlays, palette)) throw new Error('无效的窗口布局');
  if (process.platform === 'win32') window.setTitleBarOverlay(overlays[palette]);
}

module.exports = { createReadingWindow, setReadingWindowChrome };
