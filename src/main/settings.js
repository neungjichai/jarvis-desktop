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

// 단축키: 수식키(Ctrl·Alt·Shift·Win) 0~4개 + 키 1개. 설정 창에서 누른 키 그대로 등록한다.
// 예: F1, Shift+Q, Ctrl+Alt+J, Insert, Num0
const HOTKEY_RE = /^(?:(?:Control|Alt|Shift|Super)\+){0,4}(?:[A-Z0-9]|F(?:[1-9]|1[0-9]|2[0-4])|Space|Up|Down|Left|Right|Home|End|PageUp|PageDown|Insert|Delete|Backspace|Tab|Enter|Plus|PrintScreen|Scrolllock|num[0-9]|numdec|numadd|numsub|nummult|numdiv|[-=[\];',./`\\])$/;
// 수식키 없이 혼자 쓰면 모든 프로그램에서 그 글자를 칠 수 없게 되는 키 (글자·숫자·기호·띄어쓰기·Enter 등)
const TYPING_KEY_RE = /^(?:[A-Z0-9]|Space|Backspace|Tab|Enter|Plus|num[0-9]|numdec|numadd|numsub|nummult|numdiv|[-=[\];',./`\\])$/;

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

/**
 * 단축키로 쓸 수 없는 이유를 돌려준다. 쓸 수 있으면 null.
 * @param {unknown} v Electron accelerator (예: "Shift+Q")
 */
function hotkeyProblem(v) {
  if (typeof v !== 'string' || !HOTKEY_RE.test(v)) return '지원하지 않는 키예요.';
  const parts = v.split('+');
  const key = parts.pop();
  if (new Set(parts).size !== parts.length) return '같은 수식키가 두 번 들어 있어요.';
  if (key === 'F12') return 'F12는 Windows가 디버거용으로 예약해 둔 키예요.';
  if (parts.includes('Shift') && /^(?:num[0-9]|numdec)$/.test(key)) {
    return 'Shift+숫자패드는 Windows가 다른 키로 바꿔 보내서 동작하지 않아요.';
  }
  if (parts.length === 0 && TYPING_KEY_RE.test(key)) {
    return '글자·숫자·띄어쓰기 키 하나만으로는 쓸 수 없어요. 모든 프로그램에서 그 키를 칠 수 없게 돼요. Ctrl·Alt·Shift·Win과 함께 눌러 주세요.';
  }
  return null;
}

function isValidHotkey(v) {
  return hotkeyProblem(v) === null;
}

const KEY_LABELS = {
  Control: 'Ctrl', Super: 'Win', Scrolllock: 'ScrollLock',
  numdec: 'Num.', numadd: 'Num+', numsub: 'Num-', nummult: 'Num*', numdiv: 'Num/',
};

/** "Control+Alt+J" → "Ctrl+Alt+J", "num1" → "Num1" (화면 표시용) */
function hotkeyLabel(accelerator) {
  return String(accelerator || '')
    .split('+')
    .map((k) => KEY_LABELS[k] || k.replace(/^num(\d)$/, 'Num$1'))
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
  hotkeyProblem,
  hotkeyLabel,
  DEFAULTS,
  MOVE_FREQUENCIES,
  WALK_SPEEDS,
  SCALE_MIN,
  SCALE_MAX,
  BUBBLE_SEC_MIN,
  BUBBLE_SEC_MAX,
};
