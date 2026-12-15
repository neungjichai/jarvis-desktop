// 로컬 타이머 (SFR-007 ②④)
// 메인 프로세스에서 돌기 때문에 캐릭터 창이 숨겨져도 동작한다.
// 지금은 "3분 타이머", "10초 뒤 알려줘" 같은 단순 형식만 로컬에서 해석한다.
// 다음 단계에서 Gemini 해석 결과도 이 모듈의 add()로 넘긴다.
// demo/stub.js에 같은 규칙이 복사돼 있다. 고칠 때 함께 고친다.

const MAX_MS = 24 * 3_600_000;

// "타이머"·"알람"이라고 분명히 말했는지
const EXPLICIT_TIMER_RE = /타이머|알람/;
// 타이머 표현: "3분 타이머", "10초 뒤", "1시간 반 후에", "20분만 있다가", "10분이 지나면", "10분 이후에", "5분 기다렸다가"
// ("오후"의 '후'처럼 단위와 떨어진 글자는 치지 않는다)
const TIMER_WORD_RE = /타이머|알람|(?:시간|분|초|반)\s*(?:만|정도|쯤|이)?\s*(?:뒤|후|있다|있으면|이따|지나|지난|지났|기다)/;
// 날짜·시각이 들어 있으면 일정 문장이다 (예: "내일 오후 3시 30분", "3시 회의 10분 전에") → 로컬 타이머가 아님
// ("10분 전화"의 '전', "월급", "2일차"는 치지 않는다)
const DATE_TIME_RE = /오전|오후|정오|자정|오늘|내일|모레|글피|어제|이번\s*주|다음\s*주|주말|[월화수목금토일]요일|\d+\s*시(?!간)|\d+\s*월(?!급)|\d+\s*일(?![차째])|\d{1,2}\s*:\s*\d{2}|(?:시간|분|초|반)\s*전(?:에|부터|까지)?(?![가-힣])/;
// 일정 등록·변경 표현. "타이머"·"알람"이라고 말하지 않았으면 일정 문장으로 본다 (예: "10분 뒤 회의 잡아줘", "회의 30분 뒤로 미뤄줘")
// ("물 추가해야 하니까 알려줘"처럼 할 일을 알려 달라는 말은 타이머다)
const SCHEDULE_WORD_RE = /일정|캘린더|스케줄|잡아|(?:등록|예약)\s*해|(?:등록|예약|추가)\s*(?:좀\s*)?(?:부탁|해\s*(?:줘|주|줄|$))|(?:회의|미팅|약속|예약|수업|모임).*(?:넣어|만들어|적어|취소|삭제|미뤄|미루|당겨|옮겨|변경|바꿔)/;
// 이어진 시간 표현 한 덩어리: "1시간 30분", "1시간 반", "3분 30초", "3분 반", "10초"
const DURATION_RE = /(?<![\d.])(?:(\d+)\s*시간(?:\s*(반)|(?:\s*(\d+)\s*분)?(?:\s*(\d+)\s*초)?)|(\d+)\s*분(?:\s*(반)|\s*(\d+)\s*초)?|(\d+)\s*초)(?![\d.])/g;

let seq = 0;
const active = new Map();
let onFire = () => {};

/** @returns {null | { ms: number, label: string }} */
function parseLocalTimer(text) {
  const t = String(text || '');
  if (!TIMER_WORD_RE.test(t) || DATE_TIME_RE.test(t)) return null;
  if (SCHEDULE_WORD_RE.test(t) && !EXPLICIT_TIMER_RE.test(t)) return null;
  if (/\d\s*\.\s*\d/.test(t)) return null; // "1.5시간"은 로컬에서 다루지 않는다
  const found = [...t.matchAll(DURATION_RE)];
  if (found.length !== 1) return null; // "3분, 5분"처럼 시간이 여러 개면 AI에 맡긴다
  const g = found[0];
  const h = Number(g[1] || 0);
  const m = Number(g[3] || g[5] || 0) + (g[2] ? 30 : 0);
  const s = Number(g[4] || g[7] || g[8] || 0) + (g[6] ? 30 : 0);
  const ms = ((h * 60 + m) * 60 + s) * 1000;
  if (!ms || ms > MAX_MS) return null;
  const label = [h && `${h}시간`, m && `${m}분`, s && `${s}초`].filter(Boolean).join(' ');
  return { ms, label };
}

function add(ms, label) {
  seq += 1;
  const id = seq;
  const handle = setTimeout(() => {
    active.delete(id);
    onFire({ id, label });
  }, ms);
  active.set(id, { handle, label, endsAt: Date.now() + ms });
  return id;
}

function setOnFire(fn) {
  onFire = fn;
}

function clearAll() {
  for (const { handle } of active.values()) clearTimeout(handle);
  active.clear();
}

module.exports = { parseLocalTimer, add, setOnFire, clearAll };
