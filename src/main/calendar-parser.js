// "내일 일정 알려줘", "내일 오후 3시 팀 회의 잡아줘" 같은 단순한 일정 문장을 로컬에서 해석한다.
// 애매하거나 복잡한 문장(반복, 여러 날짜 등)은 추측하지 않고 안내만 한다. 등록은 항상 사용자가 확인한 뒤에 한다.
// 다음 단계에서 Gemini 해석(SFR-002)이 같은 형태의 결과를 돌려주면 calendar-chat.js에 그대로 이어진다.
const { addDays } = require('./google-calendar');

const CAL_WORD = /일정|스케줄|캘린더|달력/;
const MEET_WORD = /회의|미팅|약속|예약|수업|모임/;
const ASK = /알려|보여|뭐|뭔|무슨|몇|언제|있(?:어|나|니|는지|을까|습|지)|확인|조회|어때|어떻게|말해|읽어|\?/;
// 등록 동사: "잡아줘", "등록해 주세요", "추가 부탁해", "넣어줘" …
const PLEASE = '부탁(?:해요?|드려요|드립니다)?';
const POLITE = `(?:\\s*(?:줘요?|주세요|주실래요|줄래요?|주라|달라고?|놔줘?|둬줘?|주시겠(?:어요|습니까)|주십시오|주셔요|주시면\\s*[가-힣]+|(?:줄|주실)\\s*수\\s*(?:있|없)[가-힣]*|${PLEASE}))?`;
const CREATE = new RegExp(
  `(?:좀\\s*)?(?:(?:잡아|넣어|만들어|적어)${POLITE}|(?:등록|추가|예약|생성|기록)\\s*(?:좀\\s*)?(?:해${POLITE}|${PLEASE}))(?=$|[\\s.,!~?])`,
);
const CHANGE = /취소|삭제|지워|지울|없애|빼\s*줘|변경|수정|옮겨|옮기|미뤄|미루|당겨|바꿔|바꾸/;
const WEAK_VERB = /^(?:좀\s*)?(?:넣어|만들어|적어)/; // "대본 만들어줘"처럼 일정이 아닌 말에도 흔한 동사
const REPEAT = /매일|매주|매월|매달|매년|매번|마다|격주|평일|주중|월수금|화목(?=\s|$)/;
// "회의 잘하는 방법 알려줘"처럼 일정을 묻는 말이 아닌 것
const NOT_ASKING = /방법|는\s*법|어떻게\s*(?:해|하|만)|뭐라고|이유|왜/;
// 아직 계산하지 못하는 날짜 표현. 남아 있으면 무시하고 추측하지 않고 안내한다.
const UNKNOWN_DATE = new RegExp([
  '내년|작년|올해|내후년', '(?:지난|저번)\\s*(?:주|달|해)', '그저께|그제|익일', '이틀|사흘|나흘|닷새|열흘|보름|일주일|앞으로',
  '(?:\\d+|한|두|세|몇)\\s*(?:달|개월|년|주일?)\\s*(?:뒤|후)', '[첫둘셋넷]째\\s*주|마지막\\s*주', '\\d\\s*[.\\-/]\\s*\\d',
  '(?:^|\\s)\\d{1,2}\\s*[,~-](?=\\s|$)', '(?:^|\\s)(?:이후|이전)(?:에|로)?(?=\\s|$)',
].join('|'));
// 날짜를 따로 말했으면 제목으로 볼 수 있는 말 (예: "12월 25일 크리스마스 파티")
const NAMED_DAY = /크리스마스|성탄절|설날|추석|연휴|말일|월말|월초|연말|연초/;
const DAYS_LONG = /\d+\s*(?:일\s*(?:동안|간)|박)/;

const HOURS = { 한: 1, 두: 2, 세: 3, 네: 4, 다섯: 5, 여섯: 6, 일곱: 7, 여덟: 8, 아홉: 9, 열: 10, 열한: 11, 열두: 12 };
const DOW = { 일: 0, 월: 1, 화: 2, 수: 3, 목: 4, 금: 5, 토: 6 };
const J = '(?:에는|에|부터|까지|은|는|의|로|으로)?(?=$|[\\s,.?!~])'; // 날짜·시각 바로 뒤에 붙은 조사
const MER = '오전|오후|아침|새벽|낮|점심|저녁|밤';
const CLOCK = `(?:(${MER})\\s*)?`
  + '(?:(?<!\\d)(\\d{1,2})\\s*시(?!간)(?:\\s*(반)|\\s*(\\d{1,2})\\s*분(?!\\s*(?:동안|짜리|간|전)))?'
  + '|(?<![\\d:])(\\d{1,2}):(\\d{2})(?![\\d:])|(정오|자정))';

const midnight = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());

/** 실제로 있는 날짜면 Date, 아니면 null */
function ymd(y, m, d) {
  const x = new Date(y, m - 1, d);
  return x.getFullYear() === y && x.getMonth() === m - 1 && x.getDate() === d ? x : null;
}

const one = (d) => (d ? { day: d } : { bad: true });
const span = (from, days, label) => ({ from, to: addDays(from, days), label });
const monday = (d) => addDays(d, -((d.getDay() + 6) % 7));

/** 연도 없이 말한 월·일 → 오늘 이후의 가장 가까운 날 */
function nextMonthAndDay(today, m, d) {
  for (let y = today.getFullYear(); y <= today.getFullYear() + 4; y += 1) { // 2월 29일은 최대 4년 뒤
    const x = ymd(y, m, d);
    if (x && x >= today) return x;
  }
  return null;
}

/** 월 없이 말한 일 → 오늘 이후의 가장 가까운 날 */
function nextDayOfMonth(today, d) {
  for (let i = 0; i <= 2; i += 1) {
    const base = new Date(today.getFullYear(), today.getMonth() + i, 1);
    const x = ymd(base.getFullYear(), base.getMonth() + 1, d);
    if (x && x >= today) return x;
  }
  return null;
}

// 날짜 표현. 위에서부터 먼저 맞는 것을 쓴다. 결과: { day } 하루 / { from, to, label } 기간 / { bad } 없는 날짜
const DATE_RULES = [
  ['(?<!\\d)(\\d{4})\\s*[-./]\\s*(\\d{1,2})\\s*[-./]\\s*(\\d{1,2})(?!\\d)', (m) => one(ymd(Number(m[1]), Number(m[2]), Number(m[3])))],
  ['(?:(?:(\\d{4})\\s*년|(올해|내년))\\s*)?(?<!\\d)(\\d{1,2})\\s*월\\s*(\\d{1,2})\\s*일(?![차째])', (m, today) => {
    const year = m[1] ? Number(m[1]) : m[2] && today.getFullYear() + (m[2] === '내년' ? 1 : 0);
    if (year) return one(ymd(year, Number(m[3]), Number(m[4])));
    return { ...one(nextMonthAndDay(today, Number(m[3]), Number(m[4]))), yearless: true };
  }],
  ['(?<![\\d/])(\\d{1,2})/(\\d{1,2})(?![\\d/])', (m, today) => (
    { ...one(nextMonthAndDay(today, Number(m[1]), Number(m[2]))), yearless: true })],
  ['(이번|다음)\\s*달\\s*(\\d{1,2})\\s*일', (m, today) => {
    const base = new Date(today.getFullYear(), today.getMonth() + (m[1] === '이번' ? 0 : 1), 1);
    return one(ymd(base.getFullYear(), base.getMonth() + 1, Number(m[2])));
  }],
  ['(이번|다다음|다음)\\s*주\\s*([월화수목금토일])요일', (m, today) => one(
    addDays(monday(today), { 이번: 0, 다음: 7, 다다음: 14 }[m[1]] + ((DOW[m[2]] + 6) % 7)),
  )],
  ['(이번|다음)\\s*주말', (m, today) => span(addDays(monday(today), m[1] === '이번' ? 5 : 12), 2, `${m[1]} 주말`)],
  ['(이번|다다음|다음)\\s*주(?![제문식소])', (m, today) => span(
    addDays(monday(today), { 이번: 0, 다음: 7, 다다음: 14 }[m[1]]), 7, `${m[1]} 주`,
  )],
  ['(이번|다음)\\s*달', (m, today) => {
    const n = today.getMonth() + (m[1] === '이번' ? 0 : 1);
    return { from: new Date(today.getFullYear(), n, 1), to: new Date(today.getFullYear(), n + 1, 1), label: `${m[1]} 달` };
  }],
  ['주말', (m, today) => span(addDays(monday(today), 5), 2, '이번 주말')],
  ['(지난|저번|다음)\\s*[월화수목금토일]요일', () => ({ unknown: true })], // "다음 금요일"은 이번 주인지 다음 주인지 애매하다
  ['(?:이번\\s*)?([월화수목금토일])요일', (m, today) => ({ ...one(addDays(today, (DOW[m[1]] - today.getDay() + 7) % 7)), weekly: true })],
  ['(?<!\\d)(\\d{1,3})\\s*일\\s*(?:뒤|후)', (m, today) => one(addDays(today, Number(m[1])))],
  ['(?:(?<!\\d)(\\d{1,2})\\s*주일?|일주일)\\s*(?:뒤|후)', (m, today) => one(addDays(today, 7 * Number(m[1] || 1)))],
  ['글피', (m, today) => one(addDays(today, 3))],
  ['(?:내일\\s*)?모레', (m, today) => one(addDays(today, 2))],
  ['내일', (m, today) => one(addDays(today, 1))],
  ['오늘', (m, today) => one(today)],
  ['어제', (m, today) => one(addDays(today, -1))],
  ['(?<!\\d)(\\d{1,2})\\s*일(?!\\s*(?:동안|간|[차째정]))', (m, today) => ({ ...one(nextDayOfMonth(today, Number(m[1]))), monthless: true })],
  ['(?<!\\d)(\\d{1,2})\\s*월(?![급세요])', (m, today) => { // "1월 일정"
    const month = Number(m[1]);
    if (month < 1 || month > 12) return { bad: true };
    const from = new Date(today.getFullYear() + (month < today.getMonth() + 1 ? 1 : 0), month - 1, 1);
    return { from, to: new Date(from.getFullYear(), month, 1), label: `${month}월` };
  }],
].map(([re, fn]) => [new RegExp(re + J), new RegExp(re), fn]);

function cut(text, m) {
  return `${text.slice(0, m.index)} ${text.slice(m.index + m[0].length)}`.replace(/\s+/g, ' ').trim();
}

/** 문장에서 날짜를 하나 떼어 낸다. @returns {{ date: object | null, rest: string }} */
function takeDate(text, today) {
  for (const [withParticle, plain, fn] of DATE_RULES) {
    const m = withParticle.exec(text) || plain.exec(text);
    if (m) return { date: fn(m, today), rest: cut(text, m) };
  }
  return { date: null, rest: text };
}

/**
 * 시각 표현(CLOCK의 묶음 7개) → 가능한 분(0시 기준) 목록. 틀린 시각이면 [].
 * 오전·오후를 안 말했으면 그럴듯한 쪽(1~7시는 오후, 8~11시는 오전)이 먼저 온다.
 */
function minutesOf(mer, hour, half, minute, hh, mm, word) {
  if (word === '정오') return [720];
  if (word === '자정') return [1440];
  const raw = hour ?? hh;
  const h = Number(raw);
  const min = half ? 30 : Number(minute ?? mm ?? 0);
  if (h > 24 || min > 59 || (h === 24 && min > 0)) return [];
  const at = (x) => x * 60 + min;
  if (mer) {
    if (h > 12 || h === 0) return h > 12 && /오전|아침|새벽/.test(mer) ? [] : [at(h)];
    if (mer === '오전' || mer === '새벽') return [at(h % 12)];
    if (mer === '아침') return [at(h)];
    if (mer === '낮' || mer === '점심') return [at(h >= 10 ? h : h + 12)];
    if (mer === '밤') return [at(h === 12 || h < 6 ? (h % 12) + 24 : h + 12)]; // 밤 12시·1시는 다음 날 새벽
    return [at(h === 12 ? 12 : h + 12)];
  }
  if (h >= 12 || h === 0 || /^0/.test(raw)) return [at(h)];
  return h <= 7 ? [at(h + 12), at(h)] : [at(h), at(h + 12)];
}

const ABOUT = '(?:\\s*(?:쯤|경|정도))?';
const RANGE_RE = new RegExp(`${CLOCK}\\s*(?:부터|에서|~|-)\\s*${CLOCK}(?:까지)?${ABOUT}${J}`);
const CLOCK_RE = new RegExp(CLOCK + ABOUT + J);
const LOOSE_MER_RE = new RegExp(`(?<![가-힣])(${MER})(에는|에|쯤에?)?(?=\\s|$)`); // 시각과 떨어진 "저녁 약속 8시"의 '저녁'
const CLOCK_PLAIN_RE = new RegExp(CLOCK);
const UNTIL_RE = new RegExp(`${CLOCK}\\s*까지`);
const LENGTH = '(?<!\\d)(?:(\\d{1,2})\\s*시간(?:\\s*(반)|\\s*(\\d{1,2})\\s*분)?|(\\d{1,3})\\s*분)';
const DURATION_RE = new RegExp(`${LENGTH}\\s*(?:동안|짜리|간)?(?:으?로|의)?(?=$|[\\s,.])`);
const RELATIVE_RE = new RegExp(`${LENGTH}\\s*(?:뒤|후)(?:에|로)?(?=$|[\\s,.])`);
const BEFORE_RE = /\d\s*(?:시간|분)\s*전/;

const lengthMinutes = (m) => Number(m[1] || 0) * 60 + (m[2] ? 30 : 0) + Number(m[3] || m[4] || 0);

function hasFinalConsonant(ch) {
  const c = ch.charCodeAt(0) - 0xac00;
  return c >= 0 && c < 11172 && c % 28 !== 0;
}

/** 날짜·시각·동사를 떼고 남은 글을 제목으로 다듬는다 */
function cleanTitle(text) {
  let s = text
    .replace(/(?:구글\s*)?(?:캘린더|달력|스케줄)(?:에다가?|에)(?=\s|$)/g, ' ')
    .replace(/(?:^|\s)일정에(?=\s)/g, ' ')
    .replace(/(?:^|\s)(?:하루\s*종일|종일|정각에?)(?=\s)/g, ' ')
    .replace(/["'“”‘’「」]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s,.~!?-]+|[\s,.~!?-]+$/g, '')
    .replace(/^(?:에|부터|까지|동안)\s+/, '')
    .replace(/\s*(?:있다고|이?라고|이?라는|이?란)$/, '')
    .replace(/\s*일정(?:으로|을|에|이)?$/, '')
    .replace(/^일정\s+/, '')
    .trim();
  // 끝에 붙은 을/를. "노을"처럼 낱말의 일부인 '을'은 앞 글자 받침으로 구별한다
  const last = s.slice(-1);
  const prev = s.slice(-2, -1);
  if (s.length > 2 && ((last === '을' && hasFinalConsonant(prev)) || (last === '를' && !hasFinalConsonant(prev)))) {
    s = s.slice(0, -1);
  }
  return s;
}

const problem = (message) => ({ kind: 'problem', message });
const unknownDate = () => problem('그 날짜 표현은 아직 이해하지 못해요. "12월 20일"이나 "다음 주 화요일"처럼 말해 주세요.');

/** 자주 쓰는 줄임말과 "3~5시"를 규칙이 아는 모양으로 바꾼다 */
function normalize(text) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(?:헤이\s*)?자비스(?:야|님)?[\s,]+/, '')
    .replace(/담\s?주|차주/g, '다음 주')
    .replace(/다음\s?다음\s?주/g, '다다음 주')
    .replace(/금일/g, '오늘')
    .replace(/명일/g, '내일')
    .replace(/(?<!\d)(\d{2})\s*년(?=\s*\d{1,2}\s*월)/g, '20$1년')
    .replace(/(?<![가-힣])(열한|열두|다섯|여섯|일곱|여덟|아홉|한|두|세|네|열)\s*시(?=\s|에|반|부터|까지|쯤|경|로|$)/g, (m, h) => `${HOURS[h]}시`)
    .replace(/(?<![가-힣])(한|두|세|네)\s*시간/g, (m, h) => `${HOURS[h]}시간`)
    .replace(/([월화수목금토일])욜/g, '$1요일')
    .replace(new RegExp(`(?<![\\d:./-])(\\d{1,2})\\s*([~-])\\s*(?=(?:(?:${MER})\\s*)?\\d{1,2}\\s*시(?!간))`), '$1시$2');
}

function parseCreate(text, verb, now) {
  const today = midnight(now);
  // "치과 예약해줘"의 '예약'은 제목에 남긴다
  const noun = /^(?:좀\s*)?예약/.test(verb[0]) ? ' 예약 ' : ' ';
  let rest = `${text.slice(0, verb.index)}${noun}${text.slice(verb.index + verb[0].length)}`.replace(/\s+/g, ' ').trim();
  if (REPEAT.test(rest)) return problem('반복 일정은 아직 말로 등록할 수 없어요. 구글 캘린더에서 등록해 주세요.');
  if (BEFORE_RE.test(rest)) return problem('시작 시각을 이해하지 못했어요. "내일 3시 회의 잡아줘"처럼 말해 주세요.');

  const rel = RELATIVE_RE.exec(rest);
  if (rel) rest = cut(rest, rel);
  const taken = takeDate(rest, today);
  const { date } = taken;
  rest = taken.rest;
  if (date && date.unknown) return unknownDate();
  if (date && date.bad) return problem('달력에 없는 날짜예요. 날짜를 다시 확인해 주세요.');
  if (date && !date.day) return problem('날짜를 하루로 정해서 말해 주세요. (예: "다음 주 화요일 3시 회의 잡아줘")');

  let startOptions = null;
  let endOptions = null;
  // 시각 바로 앞에 오전·오후가 없으면 문장의 다른 곳에 있는 것을 쓴다 ("저녁 약속 8시", "저녁에 8시 영화")
  const readStart = (groups, left) => {
    const [mer, hour, , , hh] = groups;
    const h = Number(hour ?? hh);
    const loose = !mer && h >= 1 && h <= 12 ? LOOSE_MER_RE.exec(left) : null;
    if (!loose) return [minutesOf(...groups), left];
    const inTitle = !loose[2] && !/오전|오후|새벽/.test(loose[1]); // "저녁 약속"의 '저녁'은 제목에 남긴다
    return [minutesOf(loose[1], ...groups.slice(1)), inTitle ? left : cut(left, loose)];
  };
  const range = RANGE_RE.exec(rest);
  if (range) {
    [startOptions, rest] = readStart(range.slice(1, 8), cut(rest, range));
    endOptions = minutesOf(...range.slice(8, 15));
    if (!startOptions.length || !endOptions.length) return problem('시각을 다시 확인해 주세요.');
    // "밤 10시부터 12시"의 12시는 자정일 수 있다
    if (startOptions.length === 1 && !range[8] && Number(range[9] ?? range[12]) === 12) endOptions.push(1440 + (endOptions[0] % 60));
  } else {
    if (UNTIL_RE.test(rest)) return problem('시작 시각도 함께 말해 주세요. (예: "내일 3시부터 5시까지 회의 잡아줘")');
    const clock = CLOCK_RE.exec(rest) || CLOCK_PLAIN_RE.exec(rest);
    if (clock) {
      [startOptions, rest] = readStart(clock.slice(1, 8), cut(rest, clock));
      if (!startOptions.length) return problem('시각을 다시 확인해 주세요.');
    }
  }
  if (rel && (date || startOptions)) return problem('"30분 뒤"와 날짜·시각 중 하나만 말해 주세요.');
  if (!rel && !date && !startOptions) return problem('언제인지 함께 말해 주세요. (예: "내일 3시 회의 잡아줘")');
  if (takeDate(rest, today).date || CLOCK_PLAIN_RE.test(rest) || RELATIVE_RE.test(rest)) {
    return problem('날짜나 시각이 여러 개라 하나로 정하지 못했어요. 한 번에 한 일정씩 말해 주세요.');
  }
  if (UNKNOWN_DATE.test(rest) || (!date && NAMED_DAY.test(rest))) return unknownDate();
  if (DAYS_LONG.test(rest)) return problem('여러 날 이어지는 일정은 일정 창에서 추가해 주세요. (트레이 → 일정 보기)');
  if (!rel && !startOptions && (LOOSE_MER_RE.test(rest) || DURATION_RE.test(rest))) {
    return problem('몇 시에 시작하는지 함께 말해 주세요. (예: "내일 오후 3시 회의 잡아줘")');
  }

  let minutes = 60;
  const length = (rel || startOptions) && !endOptions ? DURATION_RE.exec(rest) : null;
  if (length) {
    minutes = lengthMinutes(length);
    if (!minutes) return problem('일정 길이를 다시 확인해 주세요.');
    rest = cut(rest, length);
  }

  const title = cleanTitle(rest);
  if (!title) return problem('일정 이름도 함께 말해 주세요. (예: "내일 3시 팀 회의 잡아줘")');

  if (rel) {
    const ms = lengthMinutes(rel) * 60_000;
    if (!ms) return problem('시각을 다시 확인해 주세요.');
    const start = Math.ceil((now.getTime() + ms) / 60_000) * 60_000;
    return { kind: 'create', event: { title, allDay: false, start, end: start + minutes * 60_000 } };
  }
  if (!startOptions) {
    if (date.day < today) return problem('이미 지난 날짜예요. 날짜를 다시 확인해 주세요.');
    return { kind: 'create', event: { title, allDay: true, start: date.day.getTime(), end: addDays(date.day, 1).getTime() } };
  }

  const at = (day, min) => new Date(day.getFullYear(), day.getMonth(), day.getDate(), 0, min).getTime();
  // "오후 3시부터 5시"처럼 끝에 오전·오후가 없으면 시작보다 늦은 가장 가까운 시각으로 본다
  const endOf = (start) => (endOptions
    ? Math.min(...[...endOptions, ...endOptions.map((m) => m + 1440)].filter((m) => m > start))
    : start + minutes);
  // "10시부터 12시"의 10시를 밤 10시로 보면 14시간짜리가 된다 → 짧은 쪽만 남긴다
  let plausible = startOptions.length > 1 || (endOptions && endOptions.length > 1)
    ? startOptions.filter((m) => endOf(m) - m < 720) : startOptions;
  // "9시부터 6시까지"는 밤 9시~새벽 6시가 아니라 낮으로 본다
  if (endOptions && plausible.some((m) => endOf(m) <= 1440)) plausible = plausible.filter((m) => endOf(m) <= 1440);
  if (!plausible.length) return problem('시각을 다시 확인해 주세요.');

  let day = date ? date.day : today;
  let start = plausible.find((m) => at(day, m) > now.getTime());
  if (start === undefined) {
    // 날짜를 말하지 않았으면 내일, 요일만 말했으면 다음 주 같은 요일로 본다
    if (!date) day = addDays(day, 1);
    else if (date.weekly) day = addDays(day, 7);
    else return problem('이미 지난 시각이에요. 날짜와 시각을 다시 확인해 주세요.');
    [start] = plausible;
  }
  return { kind: 'create', event: { title, allDay: false, start: at(day, start), end: at(day, endOf(start)) } };
}

function dayLabel(d, today) {
  const diff = Math.round((d - today) / 86_400_000);
  const year = d.getFullYear() === today.getFullYear() ? '' : `${d.getFullYear()}년 `;
  return { '-1': '어제', 0: '오늘', 1: '내일', 2: '모레' }[diff] || `${year}${d.getMonth() + 1}월 ${d.getDate()}일`;
}

/**
 * @param {string} text
 * @param {Date} [now]
 * @returns {null
 *   | { kind: 'query', from: number, to: number, label: string }
 *   | { kind: 'next' } | { kind: 'change' } | { kind: 'problem', message: string }
 *   | { kind: 'create', event: { title: string, allDay: boolean, start: number, end: number } }}
 *   null이면 일정 문장이 아니다
 */
function parseCalendarCommand(text, now = new Date()) {
  const t = normalize(text);
  if (!t || /타이머|알람/.test(t)) return null;
  const today = midnight(now);
  const { date: found, rest } = takeDate(t, today);
  const about = CAL_WORD.test(t) || MEET_WORD.test(t);

  const verb = CREATE.exec(t);
  if (verb && (about || CLOCK_PLAIN_RE.test(t) || RELATIVE_RE.test(t) || (found && !WEAK_VERB.test(verb[0])))) {
    return parseCreate(t, verb, now);
  }
  if (about && CHANGE.test(t)) return { kind: 'change' };

  const asks = ASK.test(t);
  const bare = /(?:일정|스케줄)\s*[.!~]*$/.test(t); // "내일 일정"
  if (NOT_ASKING.test(t)) return null;
  const meeting = MEET_WORD.test(t) && asks && (found || UNKNOWN_DATE.test(rest) || /있|몇\s*시|언제|다음/.test(t));
  if (!(CAL_WORD.test(t) && (asks || bare)) && !meeting) return null;
  if (BEFORE_RE.test(t)) return problem('구글 캘린더에 있는 일정은 시작 10분 전과 5분 전에 자동으로 알려드려요.');
  if (found && found.unknown) return unknownDate();
  if (found && found.bad) return problem('달력에 없는 날짜예요. 날짜를 다시 확인해 주세요.');
  if (UNKNOWN_DATE.test(rest) || DAYS_LONG.test(rest) || (!found && NAMED_DAY.test(rest))) return unknownDate();
  if (takeDate(rest, today).date) return problem('날짜나 기간은 한 번에 하나씩 물어봐 주세요. (예: "내일 일정 알려줘")');
  if (!found && /다음|가까운/.test(t)) return { kind: 'next' };
  if (!found && /언제/.test(t)) return problem('이름으로 일정을 찾는 건 아직 못 해요. "이번 주 일정 알려줘"처럼 날짜로 물어봐 주세요.');
  if (found && !found.day) {
    // 이번 주·이번 달은 오늘부터 남은 일정만
    const from = found.from < today && found.to > today ? today : found.from;
    return { kind: 'query', from: from.getTime(), to: found.to.getTime(), label: found.label };
  }
  let day = found ? found.day : today;
  if (/[였었했]/.test(t) && day > today) { // "12월 10일 회의 뭐였어?"는 지난 날짜
    if (found.weekly) day = addDays(day, -7);
    else if (found.monthless) { // "1일 일정 뭐 있었지?" → 지난 1일
      const month = today.getMonth() + (day.getDate() > today.getDate() ? -1 : 0);
      const past = new Date(today.getFullYear(), month, day.getDate());
      if (past.getDate() === day.getDate()) day = past;
    }
    else if (found.yearless) day = new Date(day.getFullYear() - 1, day.getMonth(), day.getDate());
  }
  return { kind: 'query', from: day.getTime(), to: addDays(day, 1).getTime(), label: dayLabel(day, today) };
}

module.exports = { parseCalendarCommand };
