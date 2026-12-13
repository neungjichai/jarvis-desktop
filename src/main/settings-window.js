// 설정 창 (UI-006): 트레이 [설정…] 또는 캐릭터 우클릭으로 연다. 한 번에 하나만 띄운다.
// 바꾼 값은 저장 즉시 캐릭터에 반영된다 (main.js applySettings).
const { BrowserWindow } = require('electron');
const path = require('path');
const { ASSETS_DIR } = require('./config');

let win = null;

/**
 * @param {{ onClosed?: () => void }} [opts]
 */
function openSettingsWindow({ onClosed } = {}) {
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    return win;
  }

  win = new BrowserWindow({
    width: 480,
    height: 720,
    minWidth: 420,
    minHeight: 480,
    show: false,
    title: '자비스 설정',
    icon: path.join(ASSETS_DIR, 'icon.png'),
    maximizable: false,
    fullscreenable: false,
    autoHideMenuBar: true,
    backgroundColor: '#f4f6fb',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'settings-preload.js'),
      contextIsolation: true, // SER-001
      nodeIntegration: false, // SER-001
      sandbox: true,
      spellcheck: false,
    },
  });
  win.setMenu(null);

  // 외부 링크·새 창 열기 차단 (링크는 main에서 shell.openExternal로만 연다)
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());

  win.once('ready-to-show', () => win.show());
  win.on('closed', () => {
    win = null;
    if (onClosed) onClosed();
  });

  win.loadFile(path.join(__dirname, '..', 'settings', 'index.html'));
  return win;
}

function getSettingsWindow() {
  return win && !win.isDestroyed() ? win : null;
}

module.exports = { openSettingsWindow, getSettingsWindow };
