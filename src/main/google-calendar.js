// Google Calendar REST API 클라이언트 (SFR-003, SIR-001). 기본 캘린더(primary)만 다룬다.
const { CalendarError } = require('./calendar-errors');

const EVENTS_URL = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_PAGES = 20;

const pad = (n) => String(n).padStart(2, '0');
/** 이 PC 시간대 기준 "YYYY-MM-DD" */
const toDateStr = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** "YYYY-MM-DD" → 그날 0시(이 PC 시간대). 없는 날짜(2월 30일 등)면 null */
function parseDateStr(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return toDateStr(d) === s ? d : null;
}

function addDays(d, n) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, d.getHours(), d.getMinutes());
}

/** 일정의 회의 정보 → 장소 → 설명 순서로 참석 링크를 찾는다 (SFR-003) */
function findMeetingUrl(raw, isAllowed) {
  const video = ((raw.conferenceData && raw.conferenceData.entryPoints) || [])
    .filter((p) => p && p.entryPointType === 'video').map((p) => p.uri);
  for (const u of [raw.hangoutLink, ...video]) if (u && isAllowed(u)) return u;
  for (const text of [raw.location, raw.description]) {
    const urls = String(text || '').replace(/&amp;/g, '&').match(/https:\/\/[^\s"'<>]+/g) || [];
    for (const found of urls) {
      const u = found.replace(/[).,;\]}]+$/, '');
      if (!isAllowed(u)) continue;
      const { hostname, pathname } = new URL(u);
      // 같은 사이트의 안내 페이지(다운로드·전화번호 목록 등)가 아니라 실제 회의 주소만
      if (hostname === 'meet.google.com' ? /^\/(?:[a-z]{3}-|lookup\/)/.test(pathname) : /^\/(?:wc\/|j\/|my\/|w\/|s\/)/.test(pathname)) return u;
    }
  }
  return null;
}

function isCalendarLink(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && (u.hostname === 'calendar.google.com'
      || (u.hostname === 'www.google.com' && u.pathname.startsWith('/calendar/')));
  } catch {
    return false;
  }
}

/** 구글 캘린더 웹의 일정 등록 화면 주소. event가 있으면 내용을 채워 둔다 (iCal 주소로 연결해 앱에서 등록할 수 없을 때) */
function googleAddUrl(event) {
  const q = new URLSearchParams({ action: 'TEMPLATE' });
  if (event) {
    const stamp = (ms) => (event.allDay ? toDateStr(new Date(ms)) : new Date(ms).toISOString().slice(0, 19)).replace(/[-:]/g, '') + (event.allDay ? '' : 'Z');
    q.set('text', [...event.title].slice(0, 150).join('')); // Windows가 여는 주소 길이 제한(약 2,000자)
    q.set('dates', `${stamp(event.start)}/${stamp(event.end)}`);
  }
  return `https://calendar.google.com/calendar/render?${q}`;
}

/** API 응답 → 앱에서 쓰는 형태. 설명 본문 같은 필요 없는 내용은 남기지 않는다. 쓸 수 없는 일정이면 null */
function normalizeEvent(raw, isAllowedMeetingUrl) {
  if (!raw || !raw.id || raw.status === 'cancelled' || raw.eventType === 'workingLocation' || !raw.start || !raw.end) return null;
  const allDay = Boolean(raw.start.date);
  const start = allDay ? parseDateStr(raw.start.date) : new Date(raw.start.dateTime);
  const end = allDay ? parseDateStr(raw.end.date) : new Date(raw.end.dateTime);
  if (!start || !end || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return null;
  const me = (raw.attendees || []).find((a) => a && a.self);
  const mine = !raw.organizer || raw.organizer.self === true || raw.guestsCanModify === true;
  return {
    id: raw.id,
    etag: raw.etag || null,
    title: String(raw.summary || ''),
    allDay,
    start: start.getTime(),
    end: end.getTime(), // 종일 일정은 마지막 날 다음 날 0시
    location: String(raw.location || ''),
    meetingUrl: findMeetingUrl(raw, isAllowedMeetingUrl),
    link: isCalendarLink(raw.htmlLink) ? raw.htmlLink : null,
    recurring: Boolean(raw.recurringEventId),
    declined: Boolean(me && me.responseStatus === 'declined'),
    editable: mine && (!raw.eventType || raw.eventType === 'default') && raw.locked !== true,
  };
}

/** 시작·끝을 API 형식으로. 종일↔시간 일정을 바꿀 수 있게 반대쪽 칸은 null로 비운다(수정할 때만). */
function toApiTimes({ allDay, start, end }, forPatch = false) {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const one = (ms) => (allDay
    ? { date: toDateStr(new Date(ms)), ...(forPatch ? { dateTime: null, timeZone: null } : {}) }
    : { dateTime: new Date(ms).toISOString(), timeZone, ...(forPatch ? { date: null } : {}) });
  return { start: one(start), end: one(end) };
}

/** @param {{ fetch: typeof fetch, auth: { getAccessToken(o?: object): Promise<string> } }} deps */
function createCalendarApi({ fetch, auth }) {
  async function send(method, url, { body, headers } = {}, retried = false) {
    const token = await auth.getAccessToken({ force: retried });
    let res;
    let data;
    try {
      res = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...headers,
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        cache: 'no-store',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      data = res.status === 204 ? '' : await res.text();
    } catch (err) {
      throw new CalendarError('offline', { detail: err.message });
    }
    if (res.status === 401 && !retried) return send(method, url, { body, headers }, true);
    let json = null;
    try { json = data ? JSON.parse(data) : null; } catch { /* JSON이 아님 */ }
    if (res.ok) {
      if (method !== 'DELETE' && !json) throw new CalendarError('server', { detail: '빈 응답' });
      return json;
    }
    throw apiError(res.status, json);
  }

  function apiError(status, json) {
    const e = (json && json.error) || {};
    const reasons = [
      ...(Array.isArray(e.errors) ? e.errors : []),
      ...(Array.isArray(e.details) ? e.details : []),
    ].map((x) => x && x.reason).filter(Boolean);
    const has = (re) => reasons.some((r) => re.test(r));
    const detail = `HTTP ${status} ${reasons.join(',')}`.trim();
    const make = (code) => new CalendarError(code, { detail });
    if (status === 429 || has(/rateLimitExceeded|quotaExceeded|RATE_LIMIT/i)) return make('rate');
    if (status === 403) {
      if (has(/accessNotConfigured|SERVICE_DISABLED/)) return make('api-disabled');
      if (has(/insufficientPermissions|SCOPE_INSUFFICIENT/)) return make('denied');
      return make('forbidden');
    }
    if (status === 404 || status === 410) return make('gone');
    if (status === 409) return make('exists');
    if (status === 412) return make('conflict');
    if (status === 400) return make('invalid');
    return make('server');
  }

  async function listAll(params) {
    const items = [];
    let pageToken = null;
    for (let i = 0; i < MAX_PAGES; i += 1) {
      const q = new URLSearchParams({ singleEvents: 'true', maxResults: '2500', ...params });
      if (pageToken) q.set('pageToken', pageToken);
      const r = await send('GET', `${EVENTS_URL}?${q}`);
      items.push(...(Array.isArray(r.items) ? r.items : []));
      pageToken = r.nextPageToken || null;
      if (!pageToken) return { items, syncToken: r.nextSyncToken || null, calendarName: String(r.summary || '') };
    }
    throw new CalendarError('server', { detail: '페이지가 너무 많음' });
  }

  const one = (id) => `${EVENTS_URL}/${encodeURIComponent(id)}`;
  const ifMatch = (etag) => (etag ? { 'If-Match': etag } : {});

  return {
    /** 기간 전체 조회. orderBy를 넣으면 구글이 syncToken을 주지 않으므로 정렬은 앱에서 한다. */
    listRange: (from, to) => listAll({ timeMin: new Date(from).toISOString(), timeMax: new Date(to).toISOString() }),
    /** 지난 조회 이후 바뀐 일정만 (증분 동기화). 토큰이 만료되면 'gone' */
    listChanges: (syncToken) => listAll({ syncToken }),
    get: (id) => send('GET', one(id)),
    insert: (body) => send('POST', EVENTS_URL, { body }),
    patch: (id, body, etag) => send('PATCH', one(id), { body, headers: ifMatch(etag) }),
    remove: (id, etag) => send('DELETE', one(id), { headers: ifMatch(etag) }),
  };
}

module.exports = {
  createCalendarApi, normalizeEvent, findMeetingUrl, toApiTimes, isCalendarLink, googleAddUrl, toDateStr, parseDateStr, addDays, EVENTS_URL,
};
