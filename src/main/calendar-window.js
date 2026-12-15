// 일정 창 (UI-007): 구글 캘린더 일정 확인·추가·수정·삭제. 트레이 [일정 보기…]나 설정 창에서 연다. 한 번에 하나만 띄운다.
const { BrowserWindow } = require('electron');
const path = require('path');
const { ASSETS_DIR } = require('./config');

let win = null;

function openCalendarWindow() {
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    return win;
  }

  win = new BrowserWindow({
    width: 480,
    height: 680,
    minWidth: 420,
    minHeight: 480,
    show: false,
    title: '자비스 일정',
    icon: path.join(ASSETS_DIR, 'icon.png'),
    maximizable: false,
    fullscreenable: false,
    autoHideMenuBar: true,
    backgroundColor: '#f4f6fb',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'calendar-preload.js'),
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
  win.on('closed', () => { win = null; });

  win.loadFile(path.join(__dirname, '..', 'calendar', 'index.html'));
  return win;
}

function getCalendarWindow() {
  return win && !win.isDestroyed() ? win : null;
}

module.exports = { openCalendarWindow, getCalendarWindow };
