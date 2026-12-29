// The `time` command from the page: every account in one room for a while. The
// server refuses to move them meanwhile, so a notice says it in every section.
import { logActivity } from './activity-log.js';
import { guildList, onlineClients, post, roomList, roomName, store } from './core.js';
import { count, formatDateTime, formatInterval, isolate, ltr, t } from './i18n.js';
import { loadCommands } from './live.js';
import { fillMenu, fillUnits, readInterval } from './menu.js';
import { runOperation } from './operations.js';
import {
  button, byId, confirmAction, countdown, errorText, feedback, h, icon, openDialog, renderList, setDisabled, setText, toast, withBusy,
} from './ui.js';

const MAX_MS = 24 * 60 * 60 * 1000;
let extending = false; // the window adds to a running `time` instead of starting one
let guildId = '';
let channelId = '';

const lengthMs = () => readInterval(byId('timedLength'), byId('timedUnit'));
/** Whether `time` can be started now: it takes every connected account, and there is only one. */
export const canGather = () => onlineClients().length > 0 && !store.commands.timedRoom;

// --- The notice ------------------------------------------------------------
export function drawTimedRoom() {
  const { timedRoom } = store.commands;
  const notices = timedRoom ? [{ ...timedRoom, accounts: timedRoom.accounts.length, room: roomName(timedRoom.guildId, timedRoom.channelId) }] : [];
  renderList(byId('notices'), notices, {
    key: () => 'time',
    render: ({ accounts, room, endsAt, finishing }) => h('div', { class: 'notice' }, icon('clock'),
      h('p', {}, finishing ? t('timed.finishing') : t('timed.notice', { count: count(accounts, 'account'), room })),
      !finishing && [
        h('span', { class: 'notice-time' }, t('timed.left'), ' ', countdown(endsAt)),
        h('div', { class: 'actions' },
          button(t('timed.extend'), { icon: 'plus', tone: 'small', dataset: { act: 'extend' }, onclick: () => openWindow(true) }),
          button(t('timed.end'), { icon: 'stop', tone: 'small', dataset: { act: 'end' }, onclick: (event) => withBusy(event.currentTarget, endNow) })),
      ]),
  });
  if (byId('timedDialog').open) drawWindow();
}
async function endNow() {
  const { timedRoom } = store.commands;
  if (!timedRoom || !await confirmAction({ title: t('timed.endTitle'), text: t('timed.endText'), action: t('timed.end'), danger: false })) return;
  await runOperation({ title: t('timed.ending'), accounts: timedRoom.accounts, run: () => post('/api/voice/time/stop') });
  await loadCommands().catch(() => {});
}

// --- The window for starting and extending ---------------------------------
// `time` can also start and end in Discord, while the window is open.
function windowFits() {
  const { timedRoom } = store.commands;
  return extending ? !!timedRoom && !timedRoom.finishing : canGather();
}
function drawWindow() {
  if (!windowFits()) { byId('timedDialog').close(); return; }
  const { timedRoom } = store.commands;
  fillUnits(byId('timedUnit'));
  const length = lengthMs();
  let hint;
  let problem = '';
  if (extending) {
    const endsAt = timedRoom.endsAt + length;
    if (endsAt - Date.now() > MAX_MS) problem = t('timed.max');
    hint = t('timed.newEnd', { time: formatDateTime(endsAt) });
  } else {
    const guilds = guildList();
    if (!guildId && guilds.length === 1) guildId = guilds[0].id;
    const rooms = guildId ? roomList(guildId) : [];
    const room = rooms.find(({ id }) => id === channelId);
    const label = ({ name, members, userLimit }) => (userLimit ? `${isolate(name)} — ${ltr(`${members} / ${userLimit}`)}` : name);
    fillMenu(byId('timedGuild'), [{ value: '', label: t(guilds.length ? 'voice.pickServer' : 'voice.noServers'), placeholder: true }, ...guilds.map(({ id, name }) => ({ value: id, label: name }))], guildId);
    fillMenu(byId('timedRoom'), [{ value: '', label: t('voice.pickRoom'), placeholder: true }, ...rooms.map((item) => ({ value: item.id, label: label(item) }))], room ? channelId : '');
    if (!room) problem = t('voice.needRoom');
    else if (length > MAX_MS) problem = t('timed.max');
    else hint = t('timed.summary', { count: count(room.accounts.length, 'account'), length: formatInterval(length) });
  }
  setText(byId('timedHint'), problem || hint);
  setDisabled(byId('timedConfirm'), problem);
}
function openWindow(extend) {
  extending = extend;
  if (!windowFits()) return;
  setText(byId('timedTitle'), t(extend ? 'timed.extendTitle' : 'timed.title'));
  setText(byId('timedNote'), t(extend ? 'timed.extendNote' : 'timed.note'));
  setText(byId('timedConfirm'), t(extend ? 'timed.extend' : 'timed.start'));
  for (const part of document.querySelectorAll('[data-timed-start]')) part.hidden = extend;
  feedback(byId('timedFeedback'));
  drawWindow();
  openDialog(byId('timedDialog'));
}
/** Asks for the room and the time. What the section has chosen already is filled in. */
export function openTimedRoom(chosen = {}) {
  if (chosen.guildId) ({ guildId, channelId = '' } = chosen);
  openWindow(false);
}

async function extendBy(durationMs) {
  try {
    const { endsAt } = await post('/api/voice/time/extend', { durationMs });
    byId('timedDialog').close();
    const text = t('timed.newEnd', { time: formatDateTime(endsAt) });
    toast(text, 'success');
    logActivity({ title: t('timed.extendTitle'), detail: text, tone: 'success' });
  } catch (error) { feedback(byId('timedFeedback'), errorText(error), 'error'); }
}
function start(request) {
  byId('timedDialog').close();
  return runOperation({
    title: t('timed.starting', { room: roomName(request.guildId, request.channelId) }),
    accounts: onlineClients().map((client) => client.name),
    run: () => post('/api/voice/time/start', request),
  });
}
export function initTimedRoom() {
  // 'input' on a field itself comes before the form's own listener below.
  byId('timedGuild').addEventListener('input', (event) => { guildId = event.target.value; channelId = ''; });
  byId('timedRoom').addEventListener('input', (event) => { channelId = event.target.value; });
  byId('timedForm').addEventListener('input', drawWindow);
  byId('timedForm').addEventListener('submit', (event) => {
    event.preventDefault();
    withBusy(byId('timedConfirm'), async () => {
      await (extending ? extendBy(lengthMs()) : start({ guildId, channelId, durationMs: lengthMs() }));
      await loadCommands().catch(() => {});
    });
  });
}
