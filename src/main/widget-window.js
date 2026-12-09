// 캐릭터 위젯 창 (UI-001, SFR-001)
// 주 모니터 작업 영역 하단(작업 표시줄 바로 위)에 가로 전체 폭의 투명 창을 하나 두고,
// 캐릭터는 그 안에서 움직인다. 캐릭터·말풍선 밖은 클릭이 아래 창으로 통과한다.
// 캐릭터를 잡아서 옮기는 동안(시메지 동작)만 창을 작업 영역 전체 높이로 늘린다.
const { BrowserWindow, screen } = require('electron');
const path = require('path');
const { CHARACTER_SIZE, BUBBLE_SPACE } = require('./config');

/** 캐릭터 크기(%) → 실제 픽셀 */
function characterPx(scalePercent) {
  return Math.round((CHARACTER_SIZE * (scalePercent || 100)) / 100);
}

/**
 * @param {{ scale?: number, expanded?: boolean }} opts
 */
function computeBounds({ scale = 100, expanded = false } = {}) {
  // workArea는 작업 표시줄을 뺀 영역. 작업 표시줄이 하단이 아니어도
  // "주 모니터 작업 영역 하단" 기준으로 배치된다 (화면설계서 UI-001 예외).
  const { workArea } = screen.getPrimaryDisplay();
  const wanted = expanded ? workArea.height : characterPx(scale) + BUBBLE_SPACE;
  const height = Math.min(wanted, workArea.height);
  return {
    x: workArea.x,
    y: workArea.y + workArea.height - height,
    width: workArea.width,
    height,
  };
}

function createWidgetWindow(opts) {
  const win = new BrowserWindow({
    ...computeBounds(opts),
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: true,
    focusable: true,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true, // SER-001
      nodeIntegration: false, // SER-001
      sandbox: true,
      spellcheck: false,
      backgroundThrottling: false, // 숨겨진 동안에도 애니메이션 타이밍 유지
    },
  });

  // 작업 표시줄·일반 최상단 창보다 위에 둔다.
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true);
  // 기본은 클릭 통과. 렌더러가 캐릭터 위에 마우스가 올라왔을 때만 해제한다.
  win.setIgnoreMouseEvents(true, { forward: true });

  // 기본 메뉴의 Ctrl+R(다시 로드) 같은 단축키가 위젯에서 동작하지 않게 메뉴를 없앤다
  win.removeMenu();

  // 외부 링크·새 창 열기 차단 (링크는 main에서 shell.openExternal로만 연다)
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());

  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  return win;
}

/**
 * @param {Electron.BrowserWindow} win
 * @param {{ scale?: number, expanded?: boolean }} opts
 */
function layoutWidget(win, opts) {
  if (!win || win.isDestroyed()) return;
  win.setBounds(computeBounds(opts));
  // 다른 최상단 창에 밀렸을 수 있으므로 다시 올린다.
  win.setAlwaysOnTop(true, 'screen-saver');
}

module.exports = { createWidgetWindow, layoutWidget, characterPx };
