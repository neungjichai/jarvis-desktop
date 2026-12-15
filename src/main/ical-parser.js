// iCal(.ics) 해석: 구글 캘린더 "iCal 형식의 비공개 주소"가 주는 파일 → Calendar API와 같은 모양의 일정 목록.
// iCal에는 반복 일정이 규칙(RRULE)으로만 들어 있으므로 기간 안의 날짜로 펼친다 (RFC 5545 중 구글이 쓰는 범위).
// - 펼치지 않는 규칙(시간·분 단위 반복, BYWEEKNO, BYYEARDAY)은 첫 일정만 돌려준다.
// - 구글이 쓰지 않는 EXRULE, BYHOUR, RANGE=THISANDFUTURE는 무시한다. IANA 이름이 아닌 시간대는 서머타임을 반영하지 않는다.
const DAY = 86_400_000;
const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
const KEEP = new Set([
  'UID', 'SUMMARY', 'LOCATION', 'DESCRIPTION', 'STATUS', 'DTSTART', 'DTEND', 'DURATION',
  'RRULE', 'RDATE', 'EXDATE', 'RECURRENCE-ID', 'ATTENDEE', 'X-GOOGLE-CONFERENCE',
]);

// ---------- 줄 해석 ----------
/** "NAME;PARAM=값;PARAM=\"a:b\":내용" → { name, params, value }. 따옴표 안의 ; : 는 구분자가 아니다 */
function parseLine(line, useQuotes = true) {
  const parts = [];
  let quoted = false;
  let from = 0;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (c === '"' && useQuotes) quoted = !quoted;
    else if (!quoted && (c === ';' || c === ':')) {
      parts.push(line.slice(from, i));
      from = i + 1;
      if (c === ':') {
        const params = {};
        for (const p of parts.slice(1)) {
          const eq = p.indexOf('=');
          if (eq > 0) params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"(.*)"$/, '$1');
        }
        return { name: parts[0].toUpperCase(), params, value: line.slice(from) };
      }
    }
  }
  return quoted ? parseLine(line, false) : null; // 이름에 짝이 안 맞는 따옴표가 있으면 따옴표를 무시하고 다시 나눈다
}

const unescapeText = (s) => String(s || '').replace(/\\([\\;,nN])/g, (_, c) => (c === 'n' || c === 'N' ? '\n' : c));

/** "+0900" → ms */
function parseOffset(s) {
  const m = /^([+-])(\d{2})(\d{2})(\d{2})?$/.exec(s);
  return m ? (m[1] === '-' ? -1 : 1) * ((Number(m[2]) * 60 + Number(m[3])) * 60 + Number(m[4] || 0)) * 1000 : null;
}

/** "P1DT2H30M", "P1W" → ms. 형식이 아니면 null */
function parseDuration(s) {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(s);
  if (!m) return null;
  const [w, d, h, min, sec] = m.slice(2).map((v) => Number(v || 0));
  return (m[1] === '-' ? -1 : 1) * ((((w * 7 + d) * 24 + h) * 60 + min) * 60 + sec) * 1000;
}

function readCalendar(text) {
  const cal = { name: '', timeZone: '', events: [], offsets: new Map() };
  const stack = [];
  let event = null;
  let zone = null;
  for (const raw of text.replace(/\r?\n[ \t]/g, '').split(/\r?\n/)) { // 이어진 줄을 먼저 붙인다
    const line = raw && parseLine(raw);
    if (!line) continue;
    const { name, value } = line;
    if (name === 'BEGIN') {
      const type = value.trim().toUpperCase();
      stack.push(type);
      if (type === 'VEVENT') event = {};
      if (type === 'VTIMEZONE') zone = {};
      continue;
    }
    if (name === 'END') {
      const type = stack.pop();
      if (type === 'VEVENT' && event) { cal.events.push(event); event = null; }
      if (type === 'VTIMEZONE' && zone) {
        if (zone.id && Number.isFinite(zone.offset)) cal.offsets.set(zone.id, zone.offset);
        zone = null;
      }
      continue;
    }
    const inside = stack[stack.length - 1];
    if (inside === 'VEVENT') { // VALARM 안의 같은 이름(DESCRIPTION 등)은 섞지 않는다
      if (KEEP.has(name)) (event[name] = event[name] || []).push(line);
    } else if (inside === 'VCALENDAR') {
      if (name === 'X-WR-CALNAME') cal.name = unescapeText(value).trim();
      if (name === 'X-WR-TIMEZONE') cal.timeZone = value.trim();
    } else if (inside === 'VTIMEZONE' && name === 'TZID') zone.id = value.trim();
    else if (inside === 'STANDARD' && zone && name === 'TZOFFSETTO') zone.offset = parseOffset(value.trim());
  }
  return cal;
}

// ---------- 시간대 ----------
// "벽시계 시각"은 그 시각을 UTC인 것처럼 적은 ms로 다룬다. 실제 시각(ms)으로는 toInstant로 바꾼다.
const formats = new Map(); // 시간대 이름 → Intl 형식기. 모르는 이름이면 null

function formatOf(name) {
  if (!formats.has(name)) {
    let f = null;
    try {
      f = new Intl.DateTimeFormat('en-US', {
        timeZone: name, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
      });
    } catch { /* 모르는 시간대 */ }
    formats.set(name, f);
  }
  return formats.get(name);
}

/** 그 순간 시간대의 UTC 차이(ms). zone은 숫자(고정 차이) 또는 시간대 이름 */
function offsetAt(ms, zone) {
  if (typeof zone === 'number') return zone;
  const p = {};
  for (const { type, value } of formatOf(zone).formatToParts(ms)) p[type] = Number(value);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}

/** 벽시계 시각 → 실제 시각. 서머타임으로 없는 시각은 바뀌기 전 기준, 두 번 있는 시각은 앞의 것 (RFC 5545) */
function toInstant(wall, zone) {
  if (typeof zone === 'number') return wall - zone;
  const before = wall - offsetAt(wall - DAY, zone);
  const after = wall - offsetAt(wall + DAY, zone);
  if (before === after || before + offsetAt(before, zone) === wall) return before;
  return after + offsetAt(after, zone) === wall ? after : before;
}

// ---------- 반복 규칙 ----------
const dayOf = (wall) => Math.floor(wall / DAY) * DAY;
const weekdayOf = (wall) => new Date(wall).getUTCDay();

function parseRule(value) {
  const r = {};
  for (const part of value.split(';')) {
    const [k, v] = part.split('=');
    if (v) r[k.trim().toUpperCase()] = v.trim().toUpperCase();
  }
  const ints = (v) => (v ? v.split(',').map(Number).filter((n) => Number.isInteger(n) && n !== 0) : null);
  const positive = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };
  const byDay = r.BYDAY && r.BYDAY.split(',').map((d) => {
    const m = /^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/.exec(d.trim());
    return m && { nth: Number(m[1] || 0), weekday: WEEKDAYS.indexOf(m[2]) };
  }).filter(Boolean);
  return {
    freq: r.FREQ,
    interval: positive(r.INTERVAL) || 1,
    count: positive(r.COUNT) || Infinity,
    until: r.UNTIL || null,
    byDay: byDay && byDay.length ? byDay : null,
    byMonthDay: ints(r.BYMONTHDAY),
    byMonth: ints(r.BYMONTH),
    bySetPos: ints(r.BYSETPOS),
    weekStart: Math.max(WEEKDAYS.indexOf(r.WKST || 'MO'), 0),
    supported: ['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'].includes(r.FREQ) && !r.BYWEEKNO && !r.BYYEARDAY,
  };
}

/**
 * 규칙을 [lo, hi] 안의 벽시계 시각으로 펼친다. 첫 일정(DTSTART)은 항상 포함하고 COUNT의 첫 번째로 센다.
 * @param {number} start 첫 일정의 벽시계 시각
 * @param {number} untilWall 마지막으로 허용하는 벽시계 시각
 */
function expandRule(rule, start, untilWall, lo, hi) {
  const out = [];
  if (start > untilWall) return out;
  if (start >= lo && start <= hi) out.push(start);
  if (!rule.supported) return out;

  const day0 = dayOf(start);
  const time = start - day0;
  const first = new Date(day0);
  const [y0, m0, d0] = [first.getUTCFullYear(), first.getUTCMonth(), first.getUTCDate()];
  const { interval, byDay, byMonth, byMonthDay } = rule;
  const monthOk = (m) => !byMonth || byMonth.includes(m + 1);
  const weekdayOk = (d) => !byDay || byDay.some((b) => b.weekday === weekdayOf(d));

  /** begin부터 length일 중 BYDAY(몇 번째 요일)·BYMONTHDAY에 맞는 날 */
  const pick = (begin, length) => {
    const days = [];
    for (let i = 1; i <= length; i += 1) {
      const d = begin + (i - 1) * DAY;
      if (byMonthDay && !byMonthDay.includes(i) && !byMonthDay.includes(i - length - 1)) continue;
      if (byDay && !byDay.some((b) => b.weekday === weekdayOf(d)
        && (!b.nth || (b.nth > 0 ? Math.ceil(i / 7) === b.nth : Math.ceil((length - i + 1) / 7) === -b.nth)))) continue;
      days.push(d);
    }
    return days;
  };
  const daysInMonth = (y, m) => {
    if (!monthOk(m)) return [];
    const begin = Date.UTC(y, m, 1);
    const length = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
    if (byDay || byMonthDay) return pick(begin, length);
    return d0 <= length ? [begin + (d0 - 1) * DAY] : []; // 31일이 없는 달, 2월 29일이 없는 해는 건너뛴다
  };
  const week0 = day0 - ((weekdayOf(day0) - rule.weekStart + 7) % 7) * DAY;

  // n번째 주기의 시작일과 그 안의 날짜들
  const PERIODS = {
    DAILY: (n) => {
      const d = day0 + n * DAY;
      const date = new Date(d);
      const length = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
      const ok = monthOk(date.getUTCMonth()) && weekdayOk(d)
        && (!byMonthDay || byMonthDay.includes(date.getUTCDate()) || byMonthDay.includes(date.getUTCDate() - length - 1));
      return [d, ok ? [d] : []];
    },
    WEEKLY: (n) => {
      const begin = week0 + n * 7 * DAY;
      const days = (byDay ? byDay.map((b) => b.weekday) : [weekdayOf(day0)])
        .map((w) => begin + ((w - rule.weekStart + 7) % 7) * DAY)
        .filter((d) => monthOk(new Date(d).getUTCMonth()));
      return [begin, days];
    },
    MONTHLY: (n) => {
      const index = y0 * 12 + m0 + n;
      const [y, m] = [Math.floor(index / 12), index % 12];
      return [Date.UTC(y, m, 1), daysInMonth(y, m)];
    },
    YEARLY: (n) => {
      const y = y0 + n;
      const begin = Date.UTC(y, 0, 1);
      if (byDay && !byMonth && !byMonthDay) return [begin, pick(begin, (Date.UTC(y + 1, 0, 1) - begin) / DAY)];
      const months = byMonth || byMonthDay ? [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] : [m0];
      return [begin, months.flatMap((m) => daysInMonth(y, m))];
    },
  };
  const LENGTH = { DAILY: DAY, WEEKLY: 7 * DAY, MONTHLY: 31 * DAY, YEARLY: 366 * DAY };

  // 횟수 제한이 없으면 기간 앞부분은 세지 않고 건너뛴다 (오래된 매일 반복도 빠르게)
  const skip = rule.count === Infinity ? Math.max(0, Math.floor((lo - day0) / LENGTH[rule.freq] / interval) - 1) : 0;
  let made = 1; // 첫 일정
  for (let i = skip; made < rule.count; i += 1) {
    const [begin, found] = PERIODS[rule.freq](i * interval);
    if (!(begin <= hi && begin <= untilWall)) break; // 간격이 너무 커서 날짜가 NaN이 되어도 끝난다
    let days = [...new Set(found)].sort((a, b) => a - b);
    if (rule.bySetPos) days = days.filter((_, k) => rule.bySetPos.includes(k + 1) || rule.bySetPos.includes(k - days.length));
    for (const d of days) {
      const wall = d + time;
      if (wall <= start) continue;
      if (wall > untilWall || made >= rule.count) return out;
      made += 1;
      if (wall >= lo && wall <= hi) out.push(wall);
    }
  }
  return out;
}

// ---------- 일정 ----------
/**
 * @param {string} text .ics 내용
 * @param {{ from: number, to: number, selfEmail?: string }} opts 기간(ms)과 내 주소(거절한 초대를 가려낸다)
 * @returns {{ name: string, items: object[] }} items는 Calendar API의 일정과 같은 모양.
 *   기간 바로 바깥의 일정이 조금 섞일 수 있다 (부르는 쪽이 정확히 거른다)
 */
function parseIcal(text, { from, to, selfEmail = '' }) {
  const cal = readCalendar(text);
  const systemZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const calendarZone = formatOf(cal.timeZone || systemZone) ? cal.timeZone || systemZone : systemZone;
  const zoneOf = (tzid) => {
    if (!tzid) return systemZone; // 시간대 없는 시각은 이 PC 기준
    if (formatOf(tzid)) return tzid;
    return cal.offsets.has(tzid) ? cal.offsets.get(tzid) : calendarZone;
  };

  /** "20261216", "20261216T150000(Z)" → { date: 종일 여부, wall, zone, at: 실제 시각 } */
  function stamp(value, tzid) {
    const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/.exec(String(value || '').trim());
    if (!m) return null;
    const day = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    if (new Date(day).getUTCDate() !== Number(m[3])) return null; // 2월 30일 등
    if (m[4] === undefined) return { date: true, wall: day };
    const wall = day + ((Number(m[4]) * 60 + Number(m[5])) * 60 + Number(m[6] || 0)) * 1000;
    const zone = m[7] ? 0 : zoneOf(tzid);
    return { date: false, wall, zone, utc: Boolean(m[7]), get at() { return toInstant(wall, zone); } };
  }
  const stampOf = (line) => (line ? stamp(line.value, line.params.TZID) : null);
  const stampsOf = (lines = []) => lines
    .flatMap((l) => l.value.split(',').map((v) => stamp(v.split('/')[0], l.params.TZID))) // RDATE의 "시작/끝"은 시작만
    .filter(Boolean);
  const keyOf = (s) => (s.date ? `d${s.wall}` : `t${s.at}`);
  const uidOf = (e) => (e.UID ? e.UID[0].value.trim() : '');

  // 반복 중 하루만 바꾼 일정(RECURRENCE-ID)의 원래 시각은 반복에서 뺀다
  const replaced = new Map(); // uid → 원래 시각들
  for (const e of cal.events) {
    const original = e['RECURRENCE-ID'] && stampOf(e['RECURRENCE-ID'][0]);
    if (!original) continue;
    if (!replaced.has(uidOf(e))) replaced.set(uidOf(e), []);
    replaced.get(uidOf(e)).push(original);
  }

  /** 종일 일정의 예외·끝이 시각으로 적힌 경우 그 날짜 */
  const localDay = (s) => dayOf(s.utc ? s.at + offsetAt(s.at, calendarZone) : s.wall);

  function lengthOf(e, start) {
    const end = e.DTEND && stampOf(e.DTEND[0]);
    let ms = null;
    if (end && end.date === start.date) ms = start.date ? end.wall - start.wall : end.at - start.at;
    else if (e.DURATION) ms = parseDuration(e.DURATION[0].value.trim());
    if (start.date) return Math.max(DAY, Math.round((ms || 0) / DAY) * DAY);
    return Math.max(0, ms || 0);
  }

  function untilOf(rule, start) {
    const until = rule.until && stamp(rule.until);
    if (!until) return Infinity;
    if (until.date) return until.wall + DAY - 1; // 그날까지 포함
    if (start.date) return localDay(until);
    return until.utc ? until.at + offsetAt(until.at, start.zone) : until.wall;
  }

  /** 기간 안에 있을 수 있는 시작 시각들 */
  function startsOf(e, start, length) {
    const lo = from - length - DAY; // 벽시계와 실제 시각의 차이(최대 14시간)만큼 넉넉하게
    const hi = to + DAY;
    const isRepeat = !e['RECURRENCE-ID'] && Boolean(e.RRULE || e.RDATE);
    if (!isRepeat) return start.wall >= lo && start.wall <= hi ? [start] : [];
    const walls = e.RRULE
      ? e.RRULE.flatMap((l) => { const r = parseRule(l.value); return expandRule(r, start.wall, untilOf(r, start), lo, hi); })
      : [start.wall].filter((w) => w >= lo && w <= hi);
    const found = [
      ...walls.map((wall) => (start.date ? { date: true, wall } : { date: false, wall, at: toInstant(wall, start.zone) })),
      ...stampsOf(e.RDATE).filter((s) => s.date === start.date && s.wall >= lo && s.wall <= hi),
    ];
    const skip = new Set([...stampsOf(e.EXDATE), ...(replaced.get(uidOf(e)) || [])].map((s) => (start.date ? `d${localDay(s)}` : keyOf(s))));
    const unique = new Map(found.map((s) => [keyOf(s), s]));
    return [...unique.values()].filter((s) => !skip.has(keyOf(s)) && !skip.has(`d${dayOf(s.wall)}`));
  }

  const textOf = (e, name) => (e[name] ? unescapeText(e[name][0].value) : '');
  const dateText = (wall) => ({ date: new Date(wall).toISOString().slice(0, 10) });
  const timeText = (ms) => ({ dateTime: new Date(ms).toISOString() });
  const me = selfEmail.toLowerCase();

  const items = [];
  const used = new Set();
  function addEvent(e) {
    const start = e.DTSTART && stampOf(e.DTSTART[0]);
    if (!start || textOf(e, 'STATUS').toUpperCase() === 'CANCELLED') return;
    const original = e['RECURRENCE-ID'] && stampOf(e['RECURRENCE-ID'][0]);
    const repeats = Boolean(original || e.RRULE || e.RDATE);
    const length = lengthOf(e, start);
    const starts = startsOf(e, start, length);
    if (!starts.length) return;

    const uid = uidOf(e) || `no-uid-${start.wall}-${textOf(e, 'SUMMARY')}`;
    const mine = me && (e.ATTENDEE || []).find((a) => a.value.trim().toLowerCase() === `mailto:${me}`);
    const common = {
      summary: textOf(e, 'SUMMARY'),
      location: textOf(e, 'LOCATION'),
      description: textOf(e, 'DESCRIPTION'),
      hangoutLink: textOf(e, 'X-GOOGLE-CONFERENCE').trim(),
      organizer: { self: false }, // 주소로 받은 일정은 앱에서 고칠 수 없다
      ...(mine ? { attendees: [{ self: true, responseStatus: String(mine.params.PARTSTAT || '').toLowerCase() }] } : {}),
      ...(repeats ? { recurringEventId: uid } : {}),
    };
    for (const s of starts) {
      // 반복이 아닌데 UID가 겹치는 일정은 시각으로 구분한다 (같은 id면 하나가 사라진다)
      const id = repeats || used.has(uid) ? `${uid}_${keyOf(original || s)}` : uid;
      used.add(id);
      items.push({
        id,
        ...common,
        start: s.date ? dateText(s.wall) : timeText(s.at),
        end: s.date ? dateText(s.wall + length) : timeText(s.at + length),
      });
    }
  }
  for (const e of cal.events) {
    try {
      addEvent(e);
    } catch (err) {
      console.error('[calendar] 해석할 수 없는 일정 하나를 건너뜀', err.name); // 나머지 일정은 보여준다
    }
  }
  return { name: cal.name, items };
}

module.exports = { parseIcal };
