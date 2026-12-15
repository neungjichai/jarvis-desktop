// 비서 자비스 - 메인 프로세스 진입점
// 범위: 캐릭터 위젯(UI-001), 트레이(UI-004), 단축키 대화 말풍선(UI-002 껍데기),
// 일정 알림 말풍선(UI-003 표시부), 예외 안내(UI-008), 로컬 타이머, 업데이트 안내.
// 구글 캘린더(로그인·동기화·일정 알림·등록)는 calendar-*.js에 있고 여기서 연결만 한다.
// Gemini는 다음 단계에서 handleChat()에 연결한다.
const {
  app, globalShortcut, ipcMain, net, powerMonitor, screen, shell, Notification,
} = require('electron');
const path = require('path');
const settings = require('./settings');
const config = require('./config');
const { createWidgetWindow, layoutWidget } = require('./widget-window');
const { openSettingsWindow, getSettingsWindow } = require('./settings-window');
const { createTray, bugReportUrl } = require('./tray');
const { startFullscreenWatcher } = require('./fullscreen-watcher');
const { checkForUpdate } = require('./update-check');
const { scanFrames } = require('./frames');
const timers = require('./timers');
const { openCalendarWindow, getCalendarWindow } = require('./calendar-window');
const { createSecureStore } = require('./secure-store');
const { findCredentials, createKeyStore } = require('./google-credentials');
const { createGoogleAuth } = require('./google-auth');
const { createIcalFeed } = require('./ical-feed');
const { createCalendarApi, isCalendarLink, googleAddUrl } = require('./google-calendar');
const { createCalendarService, fromForm, toView } = require('./calendar-service');
const { createCalendarChat, short } = require('./calendar-chat');
const { userMessage } = require('./calendar-errors');

let win = null;
let tray = null;
let stopFullscreenWatcher = () => {};
let registeredHotkey = null;
let hotkeySuspended = false; // 설정 창에서 새 단축키를 누르는 중
let widgetExpanded = false; // 캐릭터를 잡아서 옮기는 중 (창을 화면 높이로 늘림)
let rendererReady = false;
const queuedBubbles = [];

// 숨김 사유를 나눠서 관리: 사용자가 OFF로 숨김 / 전체화면이라 자동 숨김
const visibility = { userHidden: false, autoHidden: false };

// ---------- 중복 실행 방지 (SFR-001) ----------
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showWidget({ pop: true }));
  app.whenReady().then(init);
}

app.setAppUserModelId('com.heyjarvis.desktop');

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function relayoutWidget() {
  layoutWidget(win, { scale: settings.get().characterScale, expanded: widgetExpanded });
}

/**
 * 끌기를 강제로 끝내고 창을 원래 높이·클릭 통과로 되돌린다.
 * 끄는 중 숨김(OFF·전체화면), 렌더러 다시 로드·크래시 때 늘어난 투명 창이 화면 클릭을 막지 않게 한다.
 */
function resetDragState({ notifyRenderer = true } = {}) {
  if (!win || win.isDestroyed()) return;
  if (notifyRenderer) send('widget:cancel-drag');
  if (widgetExpanded) {
    widgetExpanded = false;
    relayoutWidget();
  }
  win.setIgnoreMouseEvents(true, { forward: true });
}

function applyVisibility() {
  if (!win || win.isDestroyed()) return;
  const shouldHide = visibility.userHidden || visibility.autoHidden;
  if (shouldHide) {
    resetDragState();
    if (win.isVisible()) win.hide();
  } else if (!win.isVisible()) {
    relayoutWidget();
    win.showInactive(); // 사용자 작업 창의 포커스를 뺏지 않는다
  }
}

function showWidget({ pop = false } = {}) {
  visibility.userHidden = false;
  visibility.autoHidden = false; // 사용자가 직접 불렀으면 전체화면이어도 보여준다
  applyVisibility();
  if (pop) send('widget:pop');
}

function hideWidgetByUser() {
  visibility.userHidden = true;
  applyVisibility();
}

// ---------- 말풍선 ----------
// 버튼 동작은 main이 id로 보관하고, 렌더러는 id만 돌려준다 (렌더러가 임의 URL을 열 수 없게)
const bubbleActions = new Map();
let actionSeq = 0;

function registerAction(fn) {
  actionSeq += 1;
  const id = `a${actionSeq}`;
  bubbleActions.set(id, fn);
  if (bubbleActions.size > 50) bubbleActions.delete(bubbleActions.keys().next().value);
  return id;
}

function handleBubbleAction(id) {
  const fn = bubbleActions.get(id);
  if (!fn) return;
  bubbleActions.delete(id);
  fn();
}

/** @param {{type?: 'notify'|'error', text: string, actions?: {label: string, run: () => void}[], sound?: boolean}} b */
function toBubblePayload(b) {
  return {
    type: b.type,
    text: b.text,
    sound: Boolean(b.sound),
    keepSec: b.keepSec, // 설정보다 오래 띄워 둘 때만
    actions: (b.actions || []).map((a) => ({ label: a.label, action: registerAction(a.run) })),
  };
}

function showBubble(b) {
  const payload = toBubblePayload(b);
  if (!rendererReady) {
    queuedBubbles.push(payload);
    return;
  }
  send('bubble:show', payload);
}

function isAllowedMeetingUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:'
      && config.MEETING_HOSTS.some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`));
  } catch {
    return false;
  }
}

/**
 * 일정 알림 말풍선 (UI-003, SFR-003)
 * 일정 알림 엔진(calendar-service.js)이 일정 10분·5분 전에 호출한다.
 * 같은 때 알릴 일정이 여러 개면 말풍선 하나에 모은다 (따로 띄우면 앞의 것이 덮인다).
 * @param {{ title: string, minutesBefore: number, meetingUrl?: string }[]} list
 */
function showScheduleAlert(list) {
  // 회의 링크가 없으면 [회의 참석] 버튼을 숨긴다 (화면설계서 UI-003 예외)
  const many = list.length > 1;
  const shown = list.length > 3 ? list.slice(0, 2) : list;
  const actions = shown
    .map((ev, i) => ({ ...ev, no: i + 1 }))
    .filter((ev) => ev.meetingUrl && isAllowedMeetingUrl(ev.meetingUrl))
    .map((ev) => ({
      label: many ? `${ev.no}번 참석` : '회의 참석',
      run: () => shell.openExternal(ev.meetingUrl),
    }));
  const lines = shown.map((ev, i) => `${i + 1}. ${ev.minutesBefore}분 뒤 ${short(ev.title, 14)}`); // 버튼과 함께 3줄까지 보인다
  if (list.length > shown.length) lines.push(`그 밖에 ${list.length - shown.length}개`);
  const text = many
    ? lines.join('\n')
    : `📅 ${list[0].minutesBefore}분 뒤 "${short(list[0].title, 26)}" 일정이 있어요.`;

  showImportant({ type: 'notify', text, actions, sound: true });
}

/** 놓치면 안 되는 알림: 전체화면 중에는 OS 알림으로, 캐릭터를 숨겨 뒀으면 다시 꺼내서 보여준다 */
function showImportant(b) {
  if (visibility.autoHidden && Notification.isSupported()) {
    new Notification({ title: '비서 자비스', body: b.text }).show();
    return;
  }
  visibility.userHidden = false;
  applyVisibility();
  showBubble(b);
}

// ---------- 단축키 (SFR-001, PER-001) ----------
// 입력 말풍선은 렌더러에 미리 만들어 두고 표시만 한다 → 0.5초 이내 포커스
function openChat() {
  if (!win || win.isDestroyed()) return;
  showWidget();
  win.show();
  win.moveTop();
  win.focus();
  win.webContents.focus();
  send('input:open');
}

/**
 * @param {string} accelerator
 * @param {{ notify?: boolean }} [opts] notify=false면 실패해도 말풍선을 띄우지 않는다 (설정 창이 직접 안내)
 * @returns {boolean} 등록 성공 여부
 */
function registerHotkey(accelerator, { notify = true } = {}) {
  if (registeredHotkey) globalShortcut.unregister(registeredHotkey);
  registeredHotkey = null;
  let ok = false;
  try {
    ok = globalShortcut.register(accelerator, openChat);
  } catch {
    ok = false;
  }
  if (ok) {
    registeredHotkey = accelerator;
  } else if (notify) {
    // 화면설계서 UI-006 예외: 단축키 충돌 시 안내
    showBubble({
      type: 'error',
      text: `${settings.hotkeyLabel(accelerator)} 단축키가 다른 프로그램과 겹쳐요. 트레이 [설정…]에서 다른 키로 바꾸거나 [말 걸기]로 불러 주세요.`,
    });
  }
  return ok;
}

/** 설정 창에서 새 단축키를 누르는 동안 기존 단축키를 잠시 끈다 (눌러도 대화창이 열리지 않게) */
function setHotkeySuspended(on) {
  if (on === hotkeySuspended) return;
  hotkeySuspended = on;
  if (on) {
    if (registeredHotkey) globalShortcut.unregister(registeredHotkey);
    registeredHotkey = null;
  } else {
    registerHotkey(settings.get().hotkey);
  }
}

// ---------- 대화 처리 ----------
// 타이머 → 일정(calendar-chat.js) 순서로 해석한다.
// TODO(다음 단계): 여기서 못 알아들은 문장을 Gemini Structured Output으로 해석 (SFR-002)
async function handleChat(text) {
  const trimmed = String(text || '').trim().slice(0, 500);
  if (!trimmed) return null;

  const t = timers.parseLocalTimer(trimmed);
  if (t) {
    timers.add(t.ms, t.label);
    return { type: 'notify', text: `${t.label} 타이머를 맞췄어요. 끝나면 알려드릴게요!` };
  }
  const reply = await calendarChat.handle(trimmed);
  if (reply) return toBubblePayload(reply);
  return {
    type: 'notify',
    text: '아직 이 말은 이해하지 못해요. "3분 타이머 맞춰줘", "내일 일정 알려줘", "내일 3시 회의 잡아줘"처럼 말해 주세요.',
  };
}

timers.setOnFire(({ label }) => {
  const text = `⏰ ${label} 타이머가 끝났어요!`;
  if (visibility.autoHidden && Notification.isSupported()) {
    // 전체화면 중에는 캐릭터 대신 OS 알림으로
    new Notification({ title: '비서 자비스', body: text }).show();
    return;
  }
  visibility.userHidden = false; // 사용자가 숨겼어도 알람은 보여준다
  applyVisibility();
  showBubble({ type: 'notify', text, sound: true });
});

// ---------- 구글 캘린더 (SFR-003, UI-005, UI-007) ----------
// 구글 요청에는 앱 세션의 쿠키를 붙이지 않는다
const googleFetch = (url, opts) => net.fetch(url, { ...opts, credentials: 'omit' });

// 설정 창에서 입력한 개인 키가 먼저, 없으면 환경변수·파일·릴리스 빌드 값
const googleKey = createKeyStore({
  store: createSecureStore('google-key.bin'),
  fallback: () => findCredentials({
    file: path.join(app.getPath('userData'), 'google-oauth.json'),
    buildInfo: config.BUILD_INFO,
  }),
});

const googleAuth = createGoogleAuth({
  fetch: googleFetch,
  openExternal: (url) => shell.openExternal(url),
  store: createSecureStore('google-token.bin'),
  getCredentials: () => googleKey.get(),
  onReauthNeeded: () => {
    calendar.handleReauthNeeded();
    showImportant({
      type: 'error',
      text: '구글 캘린더 연결이 만료됐어요. 다시 연결해 주세요.',
      actions: [{ label: '설정 열기', run: openSettings }],
    });
  },
});

const calendar = createCalendarService({
  auth: googleAuth,
  api: createCalendarApi({ fetch: googleFetch, auth: googleAuth }),
  ical: createIcalFeed({ fetch: googleFetch, store: createSecureStore('google-ical.bin') }),
  cacheStore: createSecureStore('google-calendar-cache.bin'),
  isAllowedMeetingUrl,
  alertsEnabled: () => settings.get().calendarAlerts,
  onAlert: showScheduleAlert,
  onAddressInvalid: () => showImportant({
    type: 'error',
    text: 'iCal 주소로 일정을 읽을 수 없어요. 주소를 다시 넣어 주세요.',
    actions: [{ label: '설정 열기', run: openSettings }],
  }),
  onChange: () => {
    for (const w of [getSettingsWindow(), getCalendarWindow()]) {
      if (w) w.webContents.send('calendar:changed', calendar.status());
    }
  },
});

const calendarChat = createCalendarChat({
  service: calendar,
  showBubble,
  openSettings,
  openCalendar: openCalendarWindow,
  openGoogleAdd: (event) => shell.openExternal(googleAddUrl(event)),
  openGoogleCalendar: () => shell.openExternal('https://calendar.google.com/calendar/r'),
});

/** 화면의 요청을 처리하고 { ok } 또는 { ok: false, error: 안내 문구 }로 돌려준다 */
async function calendarResult(fn) {
  try {
    return { ok: true, value: await fn() };
  } catch (err) {
    if (!err || err.name !== 'CalendarError') console.error('[calendar]', err);
    return { ok: false, error: userMessage(err), code: err && err.name === 'CalendarError' ? err.code : 'server' };
  }
}

// ---------- 업데이트 안내 (SFR-005 ④) ----------
function announceUpdate(update) {
  showBubble({
    type: 'notify',
    text: `새 버전 ${update.version}이 나왔어요!`,
    actions: [{ label: '다운로드', run: () => shell.openExternal(`${config.SITE_URL}/download`) }],
  });
}

// ---------- 시연 메뉴 (발표용) ----------
const demo = {
  scheduleAlert: () => showScheduleAlert([{
    title: '캡스톤 팀 회의', minutesBefore: 5, meetingUrl: 'https://meet.google.com/',
  }]),
  scheduleAlertNoLink: () => showScheduleAlert([{ title: '도서관 스터디', minutesBefore: 10 }]),
  update: () => announceUpdate({ version: 'v0.2.0' }),
  offline: () => showBubble({
    type: 'error',
    text: '인터넷 연결이 끊겼어요. 연결되면 다시 시도할게요. 타이머는 계속 쓸 수 있어요.',
  }),
  thinking: () => {
    send('widget:thinking', 2500);
    setTimeout(() => showBubble({
      type: 'notify',
      text: '오늘 남은 일정은 2개예요.\n· 15:00 팀 회의\n· 19:00 헬스장',
    }), 2500);
  },
  timer: () => {
    timers.add(10_000, '10초');
    showBubble({ type: 'notify', text: '10초 타이머를 맞췄어요. 끝나면 알려드릴게요!' });
  },
};

// ---------- 설정 변경 (트레이·설정 창 공용) ----------
// 설정 창에서 바꿀 수 있는 항목. greeted 같은 내부 값은 받지 않는다.
const EDITABLE_KEYS = [
  'moveFrequency', 'walkSpeed', 'characterScale', 'dragEnabled', 'throwEnabled',
  'bubbleAutoCloseSec', 'soundEnabled', 'calendarAlerts', 'hotkey', 'autoLaunch',
];

function pickEditable(patch) {
  const out = {};
  if (patch && typeof patch === 'object') {
    for (const k of EDITABLE_KEYS) if (k in patch) out[k] = patch[k];
  }
  return out;
}

function applyLoginItem(on) {
  // 개발 실행(npm start)에서 켜면 로그인 때 Electron 기본 창이 뜨므로 설치본에서만 적용한다
  if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: on });
}

function broadcastSettings(s) {
  send('settings:changed', s);
  const sw = getSettingsWindow();
  if (sw) sw.webContents.send('settings:changed', s);
}

/**
 * @param {object} patch
 * @returns {{ ok: true, settings: object } | { ok: false, error: string, settings: object }}
 */
function applySettings(patch) {
  const before = settings.get();
  const clean = pickEditable(patch);
  let error = null;

  // 단축키가 안 되면 단축키만 원래대로 두고 나머지 항목은 적용한다 (모두 기본값으로 등)
  if ('hotkey' in clean && clean.hotkey !== before.hotkey) {
    const label = settings.hotkeyLabel(clean.hotkey);
    const problem = settings.hotkeyProblem(clean.hotkey);
    if (problem) {
      error = `${label} 키는 쓸 수 없어요. ${problem}`;
      delete clean.hotkey;
    } else if (!registerHotkey(clean.hotkey, { notify: false })) {
      registerHotkey(before.hotkey, { notify: false }); // 원래 단축키로 되돌린다
      // Windows가 등록을 거절한 경우: 다른 프로그램이 쓰고 있거나 Windows가 예약한 키 (F12, Alt+Tab, Ctrl+Esc 등)
      const why = /^(?:Shift\+)?F12$/.test(clean.hotkey) // F12·Shift+F12만 Windows 예약 (Ctrl+F12 등은 등록됨)
        ? 'Windows가 예약해 둔 키라서'
        : '다른 프로그램이나 Windows가 이미 쓰고 있어서';
      error = `${label} 키는 ${why} 등록되지 않았어요. ${settings.hotkeyLabel(before.hotkey)} 키를 그대로 둘게요. 다른 키를 골라 주세요.`;
      delete clean.hotkey;
    }
  }

  const s = settings.update(clean);
  if (!settings.lastSaveOk()) {
    error = '설정을 파일에 저장하지 못했어요. 지금은 적용됐지만 앱을 다시 켜면 이전 값으로 돌아갈 수 있어요.';
  }
  if (s.autoLaunch !== before.autoLaunch) applyLoginItem(s.autoLaunch);
  if (s.characterScale !== before.characterScale) relayoutWidget();
  broadcastSettings(s);
  return error ? { ok: false, error, settings: s } : { ok: true, settings: s };
}

function resetSettings() {
  const defaults = pickEditable(settings.DEFAULTS);
  return applySettings(defaults);
}

function openSettings() {
  openSettingsWindow({
    onClosed: () => {
      setHotkeySuspended(false);
      // 캐릭터 우클릭으로 열었으면 닫을 때 Windows가 위젯을 다시 활성화할 수 있다.
      // 키 입력이 보이지 않는 위젯으로 가지 않게 원래 작업 창에 포커스를 돌려준다.
      setTimeout(() => {
        if (win && !win.isDestroyed() && win.isFocused()) win.blur();
      }, 50);
    },
  });
}

// ---------- IPC ----------
function setupIpc() {
  ipcMain.on('widget:set-ignore-mouse', (_e, ignore) => {
    if (win && !win.isDestroyed()) win.setIgnoreMouseEvents(Boolean(ignore), { forward: true });
  });
  ipcMain.on('widget:hide', hideWidgetByUser);
  ipcMain.on('widget:drag-mode', (e, on) => {
    // 시메지 동작: 잡고 있는 동안·떨어지는 동안만 창을 작업 영역 전체 높이로 늘린다
    if (!win || e.sender !== win.webContents) return;
    const next = Boolean(on);
    if (next === widgetExpanded) return;
    widgetExpanded = next;
    relayoutWidget();
  });
  ipcMain.on('widget:open-settings', (e) => {
    // 캐릭터 우클릭 → 설정 창 (트레이 [설정…]과 같은 창, 이미 열려 있으면 앞으로)
    if (!win || e.sender !== win.webContents) return;
    openSettings();
  });
  ipcMain.on('widget:release-focus', () => {
    // 입력을 끝내면 원래 작업 창으로 포커스를 돌려준다
    if (win && !win.isDestroyed() && win.isFocused()) win.blur();
  });
  ipcMain.on('bubble:action', (_e, id) => handleBubbleAction(String(id)));
  ipcMain.on('network:changed', (_e, online) => {
    // 예외 안내 (UI-008, COR-002)
    if (online) {
      showBubble({ type: 'notify', text: '인터넷에 다시 연결됐어요!' });
      calendar.syncQuietly();
    } else {
      demo.offline();
    }
  });
  ipcMain.handle('chat:submit', (_e, text) => handleChat(text));
  ipcMain.handle('widget:init', () => {
    // 렌더러가 준비되면 그동안 쌓인 말풍선을 보낸다
    rendererReady = true;
    setTimeout(() => {
      while (queuedBubbles.length) send('bubble:show', queuedBubbles.shift());
    }, 600);
    return {
      settings: settings.get(),
      frames: scanFrames(),
      characterSize: config.CHARACTER_SIZE,
    };
  });

  // ----- 설정 창 전용 (보낸 쪽이 설정 창일 때만 처리) -----
  const fromSettingsWindow = (e) => {
    const sw = getSettingsWindow();
    return Boolean(sw) && e.sender === sw.webContents;
  };
  ipcMain.handle('settings:load', (e) => {
    if (!fromSettingsWindow(e)) return null;
    return {
      settings: settings.get(),
      defaults: { ...settings.DEFAULTS },
      limits: {
        scaleMin: settings.SCALE_MIN,
        scaleMax: settings.SCALE_MAX,
        bubbleSecMin: settings.BUBBLE_SEC_MIN,
        bubbleSecMax: settings.BUBBLE_SEC_MAX,
      },
      version: app.getVersion(),
      isPackaged: app.isPackaged,
    };
  });
  ipcMain.handle('settings:update', (e, patch) => {
    if (!fromSettingsWindow(e)) return { ok: false, error: '허용되지 않은 요청이에요.' };
    return applySettings(patch);
  });
  ipcMain.handle('settings:reset', (e) => {
    if (!fromSettingsWindow(e)) return { ok: false, error: '허용되지 않은 요청이에요.' };
    return resetSettings();
  });
  ipcMain.on('settings:hotkey-recording', (e, on) => {
    if (fromSettingsWindow(e)) setHotkeySuspended(Boolean(on));
  });
  ipcMain.on('settings:bug-report', (e) => {
    if (fromSettingsWindow(e)) shell.openExternal(bugReportUrl());
  });

  // ----- 구글 캘린더: 연결은 설정 창, 일정은 일정 창에서 보낸 요청만 처리 -----
  const DENIED = { ok: false, error: '허용되지 않은 요청이에요.' };
  const fromCalendarWindow = (e) => {
    const cw = getCalendarWindow();
    return Boolean(cw) && e.sender === cw.webContents;
  };
  ipcMain.handle('calendar:status', (e) => (fromSettingsWindow(e) ? calendar.status() : null));
  ipcMain.handle('calendar:connect-ical', (e, address) => (fromSettingsWindow(e)
    ? calendarResult(() => calendar.connectIcal(address))
    : DENIED));
  ipcMain.on('calendar:open-google-settings', (e) => {
    if (fromSettingsWindow(e)) shell.openExternal('https://calendar.google.com/calendar/r/settings');
  });
  ipcMain.handle('calendar:connect', (e) => (fromSettingsWindow(e) ? calendarResult(() => calendar.connect()) : DENIED));
  ipcMain.on('calendar:cancel-connect', (e) => { if (fromSettingsWindow(e)) calendar.cancelConnect(); });
  ipcMain.handle('calendar:disconnect', (e) => (fromSettingsWindow(e) ? calendarResult(() => calendar.disconnect()) : DENIED));
  ipcMain.handle('calendar:save-key', (e, input) => (fromSettingsWindow(e)
    ? calendarResult(() => calendar.changeKey(() => googleKey.save(input)))
    : DENIED));
  ipcMain.handle('calendar:remove-key', (e) => (fromSettingsWindow(e)
    ? calendarResult(() => calendar.changeKey(() => googleKey.remove()))
    : DENIED));
  ipcMain.on('calendar:open-console', (e) => {
    if (fromSettingsWindow(e)) shell.openExternal('https://console.cloud.google.com/auth/clients');
  });
  ipcMain.on('calendar:open-window', (e) => { if (fromSettingsWindow(e)) openCalendarWindow(); });

  ipcMain.handle('calendar:events', (e) => (fromCalendarWindow(e)
    ? { status: calendar.status(), events: calendar.upcoming().map(toView) }
    : null));
  ipcMain.handle('calendar:refresh', (e) => (fromCalendarWindow(e) ? calendarResult(() => calendar.sync()) : DENIED));
  ipcMain.handle('calendar:create', (e, form) => (fromCalendarWindow(e)
    ? calendarResult(async () => {
      const made = await calendar.create({ ...fromForm(form), id: form && form.id });
      return { listed: Boolean(made && calendar.find(made.id)) };
    })
    : DENIED));
  ipcMain.handle('calendar:update', (e, id, form, opened) => (fromCalendarWindow(e)
    ? calendarResult(async () => {
      await calendar.update(id, fromForm(form), { base: fromForm(opened && opened.form), etag: opened && opened.version });
    })
    : DENIED));
  ipcMain.handle('calendar:remove', (e, id, version) => (fromCalendarWindow(e)
    ? calendarResult(() => calendar.remove(id, version))
    : DENIED));
  // 화면은 일정 id만 보내고, 주소는 main이 검사해 둔 것만 연다
  ipcMain.on('calendar:join', (e, id) => {
    const ev = fromCalendarWindow(e) && calendar.find(id);
    if (ev && ev.meetingUrl && isAllowedMeetingUrl(ev.meetingUrl)) shell.openExternal(ev.meetingUrl);
  });
  ipcMain.on('calendar:open-link', (e, id) => {
    const ev = fromCalendarWindow(e) && calendar.find(id);
    if (ev && ev.link && isCalendarLink(ev.link)) shell.openExternal(ev.link);
  });
  ipcMain.on('calendar:add-in-google', (e) => { if (fromCalendarWindow(e)) shell.openExternal(googleAddUrl()); });
  ipcMain.on('calendar:open-settings', (e) => { if (fromCalendarWindow(e)) openSettings(); });
}

// ---------- 시작 ----------
async function init() {
  setupIpc();
  win = createWidgetWindow({ scale: settings.get().characterScale });

  win.once('ready-to-show', () => {
    applyVisibility();
    send('widget:pop');
  });
  win.on('closed', () => { win = null; });
  // 렌더러가 다시 로드되거나 죽으면 준비 상태·끌기 상태 초기화
  win.webContents.on('did-start-loading', () => {
    rendererReady = false;
    resetDragState({ notifyRenderer: false });
  });
  let crashReloads = 0;
  win.webContents.on('render-process-gone', (_e, details) => {
    rendererReady = false;
    resetDragState({ notifyRenderer: false });
    // 캐릭터를 다시 띄운다 (계속 죽으면 무한 반복하지 않게 3번까지만)
    if (details.reason !== 'clean-exit' && crashReloads < 3 && win && !win.isDestroyed()) {
      crashReloads += 1;
      win.webContents.reload();
    }
  });

  tray = createTray({
    onShow: () => showWidget({ pop: true }),
    onOpenChat: openChat,
    onOpenSettings: openSettings,
    onOpenCalendar: openCalendarWindow,
    onBugReport: () => shell.openExternal(bugReportUrl()),
    onSettingsChange: applySettings,
    onQuit: () => app.quit(),
    demo: config.DEMO_MENU ? demo : null,
  });

  registerHotkey(settings.get().hotkey);
  applyLoginItem(settings.get().autoLaunch);

  // 첫 실행 인사
  if (!settings.get().greeted) {
    const key = settings.hotkeyLabel(settings.get().hotkey);
    showBubble({
      type: 'notify',
      text: `안녕하세요, 비서 자비스예요!\n${key} 키를 누르면 말을 걸 수 있어요.`,
    });
    settings.update({ greeted: true });
  }

  // 모니터 구성·배율·작업 표시줄 위치 변경, 절전 복귀 시 재배치 (TER-001)
  const relayout = () => relayoutWidget();
  screen.on('display-metrics-changed', relayout);
  screen.on('display-added', relayout);
  screen.on('display-removed', relayout);
  powerMonitor.on('resume', () => setTimeout(relayout, 1500));
  powerMonitor.on('unlock-screen', relayout);

  stopFullscreenWatcher = startFullscreenWatcher((isFull) => {
    visibility.autoHidden = isFull;
    applyVisibility();
  });

  calendar.start();

  // 업데이트 확인 (SFR-005 ④)
  const update = await checkForUpdate(app.getVersion());
  if (update) announceUpdate(update);
}

app.on('window-all-closed', (e) => e.preventDefault()); // 트레이 상주
app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  stopFullscreenWatcher();
  timers.clearAll();
  calendar.stop();
  if (tray) tray.destroy();
});
