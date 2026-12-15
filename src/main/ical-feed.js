// 구글 캘린더 "iCal 형식의 비공개 주소"로 연결 (UI-005, SFR-003). 사람·캘린더마다 다른 고유 주소이고 읽기만 할 수 있다.
// 주소를 아는 사람은 누구나 일정을 볼 수 있으므로 비밀번호처럼 다룬다: 암호화해 저장하고, 화면·로그로 내보내지 않는다.
const { CalendarError } = require('./calendar-errors');
const { parseIcal } = require('./ical-parser');

const REQUEST_TIMEOUT_MS = 30_000; // 지난 일정까지 한꺼번에 오므로 API보다 넉넉하게
const PATH_RE = /^\/calendar\/ical\/([^/]+)\/private-[\w-]+\/[\w-]+\.ics$/;

const invalid = (message) => new CalendarError('invalid', { message });

/** 붙여 넣은 값을 검사해 주소로 돌려준다. 잘못 넣기 쉬운 값은 무엇이 필요한지 알려준다 */
function parseAddress(input) {
  const text = String(input || '').replace(/\s+/g, ''); // 복사하면서 섞인 줄바꿈·공백
  if (!text) throw invalid('iCal 형식의 비공개 주소를 붙여 넣어 주세요.');
  if (/[•●*]{3}/.test(text)) throw invalid('가려진 글자(••••)가 들어왔어요. 구글 캘린더에서 주소 오른쪽의 복사 버튼을 눌러 주세요.');
  if (/^AIza|^GOCSPX-|\.apps\.googleusercontent\.com$/.test(text)) throw invalid('구글 로그인용 키예요. 여기에는 "iCal 형식의 비공개 주소"를 넣어 주세요.');
  let url = null;
  try {
    url = new URL(text.replace(/^webcals?:/i, 'https:'));
  } catch { /* 아래에서 안내 */ }
  const google = url && url.protocol === 'https:' && !url.port && !url.username && !url.password
    && ['calendar.google.com', 'www.google.com'].includes(url.hostname);
  if (google && /\/public\/[^/]+\.ics$/.test(url.pathname)) throw invalid('"공개 주소"예요. 그 아래에 있는 "iCal 형식의 비공개 주소"를 복사해 주세요.');
  if (!google || !PATH_RE.test(url.pathname)) {
    throw invalid('iCal 비공개 주소가 아니에요. "https://calendar.google.com/calendar/ical/"로 시작하고 ".ics"로 끝나야 해요.');
  }
  return `https://${url.hostname}${url.pathname}`;
}

/** 주소에 들어 있는 캘린더 ID. 기본 캘린더면 내 이메일이다 */
function calendarIdOf(address) {
  try {
    return decodeURIComponent(PATH_RE.exec(new URL(address).pathname)[1]);
  } catch {
    return '';
  }
}

/**
 * @param {{ fetch: typeof fetch, store: { available(): boolean, read(): any, write(v: any): void, remove(): void } }} deps
 */
function createIcalFeed({ fetch, store }) {
  let saved; // 주소 | null (undefined = 아직 안 읽음)
  let checked = null; // 연결할 때 확인하며 받은 내용. 첫 동기화에 한 번 쓴다

  function load() {
    if (saved === undefined) {
      let v;
      try {
        v = store.read();
      } catch (err) {
        console.error('[calendar] iCal 주소 파일을 읽지 못함', err.code);
        return null; // 잠깐 못 읽음: 다음에 다시 읽는다
      }
      try {
        saved = v ? parseAddress(v.address) : null;
      } catch {
        saved = null;
      }
    }
    return saved;
  }

  async function download(address) {
    let res;
    let text;
    try {
      res = await fetch(address, { cache: 'no-store', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      // 긴 줄은 바이트 수로 접혀 한글 중간에서 나뉠 수 있으므로, 글자로 바꾸기 전에 먼저 잇는다
      const bytes = Buffer.from(await res.arrayBuffer()).toString('latin1').replace(/\r?\n[ \t]/g, '');
      text = Buffer.from(bytes, 'latin1').toString('utf8');
    } catch (err) {
      throw new CalendarError('offline', { detail: String(err.message).split(address).join('(주소)') });
    }
    const detail = `iCal HTTP ${res.status}`;
    if (res.status === 429) throw new CalendarError('rate', { detail });
    if (res.status >= 400 && res.status < 500 && res.status !== 408) throw new CalendarError('ical-address', { detail });
    if (!res.ok) throw new CalendarError('server', { detail });
    if (!/^\uFEFF?\s*BEGIN:VCALENDAR/i.test(text)) throw new CalendarError('ical-address', { detail: 'iCal 내용이 아님' });
    if (!/END:VCALENDAR\s*$/i.test(text)) throw new CalendarError('server', { detail: 'iCal 내용이 중간에 끊김' });
    return text.replace(/^\uFEFF/, '');
  }

  return {
    isConnected: () => Boolean(load()),
    /** 입력한 주소로 실제로 읽어지는지 확인한다. @returns {Promise<{ address: string, text: string }>} save에 넘길 값 */
    async check(input) {
      const address = parseAddress(input);
      if (!store.available()) throw new CalendarError('storage', { message: '주소를 안전하게 저장할 수 없어서 연결하지 않았어요.' });
      const text = await download(address);
      parseIcal(text, { from: 0, to: 0 }); // 해석할 수 없는 내용이면 여기서 실패한다
      return { address, text };
    },
    save({ address, text }) {
      try {
        store.write({ address });
      } catch (err) {
        throw new CalendarError('storage', { detail: err.message, message: '주소를 안전하게 저장하지 못했어요. 다시 시도해 주세요.' });
      }
      saved = address;
      checked = text;
    },
    /** 파일을 지우지 못하면 예외. force=true면 그래도 이번 실행에서는 쓰지 않는다 */
    remove({ force = false } = {}) {
      checked = null;
      if (force) saved = null;
      try {
        store.remove();
      } catch (err) {
        throw new CalendarError('storage', { detail: err.message, message: '저장된 주소를 지우지 못했어요. 다시 시도해 주세요.' });
      }
      saved = null;
    },
    /** Calendar API의 listRange와 같은 모양. 항상 전체를 받으므로 syncToken은 없다 */
    async listRange(from, to) {
      const address = load();
      if (!address) throw new CalendarError('not-connected');
      const text = checked || await download(address);
      checked = null;
      const { name, items } = parseIcal(text, { from, to, selfEmail: calendarIdOf(address) });
      return { items, syncToken: null, calendarName: name };
    },
  };
}

module.exports = { createIcalFeed, parseAddress };
