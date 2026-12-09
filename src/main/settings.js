// 사용자 설정 저장 (userData/settings.json).
// 비밀 값(API Key, OAuth 토큰)은 여기 두지 않는다 → 다음 단계에서 safeStorage로 별도 보관 (DAR-001).
const { app } = require('electron');
const fs = require('fs');
const path = require('path');
const { DEFAULT_HOTKEY } = require('./config');

const MOVE_FREQUENCIES = ['often', 'sometimes', 'never']; // 자주 / 가끔 / 안 함 (QUR-001)
const WALK_SPEEDS = ['slow', 'normal', 'fast']; // 느리게 / 보통 / 빠르게
const SCALE_MIN = 60; // 캐릭터 크기(%) 범위
const SCALE_MAX = 150;
const BUBBLE_SEC_MIN = 3; // 말풍선 자동 닫힘(초) 범위
const BUBBLE_SEC_MAX = 60;

const DEFAULTS = {
  // 캐릭터
  moveFrequency: 'sometimes',
  walkSpeed: 'normal',
  characterScale: 100, // %
  // 시메지 동작
  dragEnabled: true, // 마우스로 잡아서 옮기기
  throwEnabled: true, // 놓을 때 던지기(관성). 끄면 제자리에서 떨어지기만
  // 말풍선·알림
  bubbleAutoCloseSec: 8, // TODO(확정 필요): 화면설계서 9장 "알림창 자동 닫힘 시간"
  soundEnabled: true,
  // 일반
  hotkey: DEFAULT_HOTKEY,
  autoLaunch: false,
  greeted: false, // 첫 실행 인사를 했는지
};

// Electron accelerator 중 설정 창에서 만들 수 있는 형식만 허용: 수식키 2개 이상 + 키 1개.
// 수식키 1개(Ctrl+C, Ctrl+V, Alt+F4 등)는 다른 앱의 단축키를 Windows 전체에서 빼앗으므로 받지 않는다.
const HOTKEY_RE = /^(?:(?:Control|Alt|Shift|Super)\+){2,4}(?:[A-Z0-9]|F(?:[1-9]|1[0-9]|2[0-4])|Space|Up|Down|Left|Right|Home|End|PageUp|PageDown|Insert|Delete|Backspace|Tab|Enter|Plus|[-=[\];',./`\\])$/;
const HOTKEY_RULE = 'Ctrl·Alt·Shift·Win 중 두 개 이상과 다른 키 하나를 함께 눌러요. (예: Ctrl+Alt+J)';

let cache = null;
let lastSaveError = null; // 마지막 저장 실패 원인 (성공하면 null)
const listeners = new Set();

function filePath() {
  return path.join(app.getPath('userData'), 'settings.json');
}

function intIn(v, min, max) {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

function isValidHotkey(v) {
  if (typeof v !== 'string' || !HOTKEY_RE.test(v)) return false;
  const mods = v.split('+').slice(0, -1);
  return new Set(mods).size === mods.length; // 같은 수식키 반복 금지
}

/** "Control+Alt+J" → "Ctrl+Alt+J" (화면 표시용) */
function hotkeyLabel(accelerator) {
  return String(accelerator || '')
    .split('+')
    .map((k) => ({ Control: 'Ctrl', Super: 'Win' }[k] || k))
    .join('+');
}

/**
 * 형식에 맞는 값만 받아들이고, 틀린 값은 base(지금 값 또는 기본값)를 유지한다.
 * @param {object} raw
 * @param {object} [base]
 */
function sanitize(raw, base = DEFAULTS) {
  const s = { ...DEFAULTS, ...base };
  if (!raw || typeof raw !== 'object') return s;
  if (MOVE_FREQUENCIES.includes(raw.moveFrequency)) s.moveFrequency = raw.moveFrequency;
  if (WALK_SPEEDS.includes(raw.walkSpeed)) s.walkSpeed = raw.walkSpeed;
  const scale = intIn(raw.characterScale, SCALE_MIN, SCALE_MAX);
  if (scale !== null) s.characterScale = scale;
  const sec = intIn(raw.bubbleAutoCloseSec, BUBBLE_SEC_MIN, BUBBLE_SEC_MAX);
  if (sec !== null) s.bubbleAutoCloseSec = sec;
  for (const k of ['dragEnabled', 'throwEnabled', 'soundEnabled', 'autoLaunch', 'greeted']) {
    if (typeof raw[k] === 'boolean') s[k] = raw[k];
  }
  if (typeof raw.hotkey === 'string' && isValidHotkey(raw.hotkey.trim())) s.hotkey = raw.hotkey.trim();
  return s;
}

function load() {
  if (cache) return cache;
  try {
    cache = sanitize(JSON.parse(fs.readFileSync(filePath(), 'utf8')));
  } catch {
    cache = { ...DEFAULTS };
  }
  return cache;
}

function get() {
  return { ...load() };
}

function pause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** 임시 파일에 쓰고 디스크에 내린 뒤 바꿔 끼운다. 백신·인덱서가 잠깐 잡고 있으면 몇 번 다시 시도한다. */
function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, text, null, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  for (let i = 0; ; i += 1) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (err) {
      if (i >= 4 || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) {
        // 바꿔 끼우기가 끝내 안 되면 직접 덮어쓰고 임시 파일은 지운다
        fs.writeFileSync(file, text, 'utf8');
        try { fs.unlinkSync(tmp); } catch { /* 이미 없음 */ }
        return;
      }
      pause(30 * (i + 1));
    }
  }
}

function update(patch) {
  const next = sanitize({ ...load(), ...patch }, load());
  cache = next;
  try {
    writeAtomic(filePath(), JSON.stringify(next, null, 2));
    lastSaveError = null;
  } catch (err) {
    lastSaveError = err;
    console.error('[settings] 저장 실패', err);
  }
  for (const fn of listeners) fn(get());
  return get();
}

/** 마지막 update()의 파일 저장이 성공했는지 */
function lastSaveOk() {
  return lastSaveError === null;
}

function onChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

module.exports = {
  get,
  update,
  lastSaveOk,
  onChange,
  isValidHotkey,
  HOTKEY_RULE,
  hotkeyLabel,
  DEFAULTS,
  MOVE_FREQUENCIES,
  WALK_SPEEDS,
  SCALE_MIN,
  SCALE_MAX,
  BUBBLE_SEC_MIN,
  BUBBLE_SEC_MAX,
};
