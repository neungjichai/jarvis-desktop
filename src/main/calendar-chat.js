// 대화 입력 → 일정 조회·등록 (UI-002, SFR-003). 말풍선에 띄울 내용을 돌려준다.
const { parseCalendarCommand } = require('./calendar-parser');
const { CalendarError, userMessage } = require('./calendar-errors');
const { addDays } = require('./google-calendar');

const WEEK = '일월화수목금토';
const MAX_LINES = 4; // 말풍선 높이에 맞는 일정 줄 수
const NEEDS_SETTINGS = ['not-configured', 'not-connected', 'reauth', 'denied', 'client', 'ical-address'];

const pad = (n) => String(n).padStart(2, '0');
const hm = (ms) => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const md = (ms) => { const d = new Date(ms); return `${d.getMonth() + 1}/${d.getDate()}`; };
const sameDay = (a, b) => new Date(a).toDateString() === new Date(b).toDateString();

/** 긴 제목을 말풍선에 맞게 줄인다 */
function short(s, max) {
  const c = [...(String(s || '').replace(/\s+/g, ' ').trim() || '(제목 없음)')];
  return c.length > max ? `${c.slice(0, max - 1).join('')}…` : c.join('');
}

/** "12월 16일(수) 15:00~16:00". 올해가 아니면 연도도 보여준다 (해를 잘못 잡은 것을 알아볼 수 있게) */
function whenText(e, nowMs) {
  const d = new Date(e.start);
  const year = d.getFullYear() === new Date(nowMs).getFullYear() ? '' : `${d.getFullYear()}년 `;
  const day = `${year}${d.getMonth() + 1}월 ${d.getDate()}일(${WEEK[d.getDay()]})`;
  if (e.allDay) return `${day} 하루 종일`;
  return `${day} ${hm(e.start)}~${sameDay(e.start, e.end) ? '' : `${md(e.end)} `}${hm(e.end)}`;
}

/**
 * @param {{
 *   service: object, showBubble: (b: object) => void,
 *   openSettings: () => void, openCalendar: () => void,
 *   openGoogleAdd: (event?: object) => void, 구글 캘린더 웹의 등록 화면 열기
 *   openGoogleCalendar: () => void, now?: () => number,
 * }} deps
 */
function createCalendarChat({
  service, showBubble, openSettings, openCalendar, openGoogleAdd, openGoogleCalendar, now = Date.now,
}) {
  const viewButton = () => ({ label: '일정 보기', run: openCalendar });

  function failure(err) {
    return {
      type: 'error',
      text: userMessage(err),
      actions: NEEDS_SETTINGS.includes(err && err.code) ? [{ label: '설정 열기', run: openSettings }] : [],
    };
  }

  async function answerQuery(cmd) {
    const { events, stale } = await service.range(cmd.from, cmd.to);
    const t = now();
    const oneDay = addDays(new Date(cmd.from), 1).getTime() === cmd.to;
    const isToday = oneDay && t >= cmd.from && t < cmd.to;
    const list = isToday ? events.filter((e) => e.allDay || e.end > t) : events; // 오늘은 이미 끝난 일정을 뺀다
    const head = `${cmd.label}${isToday ? ' 남은' : ''} 일정`;
    const note = stale ? ' (오프라인 기록)' : '';
    if (!list.length) return { type: 'notify', text: `${head}이 없어요.${note}` };

    const line = (e) => {
      const time = e.allDay ? '종일' : e.start < cmd.from ? '진행 중' : hm(e.start);
      return `· ${oneDay ? '' : `${md(Math.max(e.start, cmd.from))} `}${time} ${short(e.title, oneDay ? 14 : 10)}`;
    };
    const shown = list.length > MAX_LINES ? list.slice(0, MAX_LINES - 1) : list;
    const lines = shown.map(line);
    if (list.length > shown.length) lines.push(`· 그 밖에 ${list.length - shown.length}개`);
    return { type: 'notify', text: [`${head}은 ${list.length}개예요.${note}`, ...lines].join('\n') };
  }

  async function answerNext() {
    const t = now();
    const { events, stale } = await service.range(t, addDays(new Date(t), 30).getTime());
    const e = events.find((x) => !x.allDay && x.start > t);
    const note = stale ? ' (오프라인 기록)' : '';
    if (!e) return { type: 'notify', text: `앞으로 30일 안에 시간이 정해진 일정이 없어요.${note}` };
    return { type: 'notify', text: `다음 일정이에요.${note}\n${whenText(e, t)}\n"${short(e.title, 30)}"` };
  }

  async function save(event) {
    try {
      await service.create(event);
      showBubble({
        type: 'notify',
        text: `구글 캘린더에 등록했어요.\n${whenText(event, now())}\n"${short(event.title, 16)}"`,
        actions: [viewButton()],
      });
    } catch (err) {
      const b = failure(err);
      // 같은 id로 다시 보내므로, 앞선 요청이 사실 성공했더라도 두 번 등록되지 않는다
      if (['offline', 'server', 'rate'].includes(err.code)) b.actions = [{ label: '다시 시도', run: () => save(event) }];
      showBubble(b);
    }
  }

  /** @returns {Promise<null | object>} null이면 일정 문장이 아님 */
  async function handle(text) {
    const cmd = parseCalendarCommand(text, new Date(now()));
    if (!cmd) return null;
    if (cmd.kind === 'problem') return { type: 'notify', text: cmd.message };
    const st = service.status();
    if (!st.connected) return failure(new CalendarError(st.needsReauth ? 'reauth' : 'not-connected'));
    try {
      if (cmd.kind === 'query') return await answerQuery(cmd);
      if (cmd.kind === 'next') return await answerNext();
      if (cmd.kind === 'change' && st.readOnly) {
        return { type: 'notify', text: '일정 수정·삭제는 구글 캘린더에서 할 수 있어요.', actions: [{ label: '구글 캘린더 열기', run: openGoogleCalendar }] };
      }
      if (cmd.kind === 'change') {
        return { type: 'notify', text: '일정 수정·삭제는 일정 창에서 할 수 있어요.', actions: [viewButton()] };
      }
      if (st.readOnly) {
        return {
          type: 'notify',
          text: `${whenText(cmd.event, now())}\n"${short(cmd.event.title, 16)}"\n구글 캘린더에서 등록할까요?`,
          keepSec: 30,
          actions: [{ label: '구글에서 등록', run: () => openGoogleAdd(cmd.event) }, { label: '취소', run: () => {} }],
        };
      }
      const event = { ...cmd.event, id: service.newEventId() };
      return {
        type: 'notify',
        text: `${whenText(event, now())}\n"${short(event.title, 16)}" 등록할까요?`,
        keepSec: 30, // 읽고 고를 시간을 준다. 그냥 닫히면 등록하지 않는다
        actions: [{ label: '등록', run: () => save(event) }, { label: '취소', run: () => {} }],
      };
    } catch (err) {
      return failure(err);
    }
  }

  return { handle };
}

module.exports = { createCalendarChat, short };
