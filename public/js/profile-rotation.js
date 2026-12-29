// The rotation of bio and status: the form that starts one and the ones that run. The
// nickname has none, because it changes only by hand.
import { logActivity } from './activity-log.js';
import { findClient, isOnline, post, profileText, refresh, store, titleOf } from './core.js';
import { alphabetical, count, formatInterval, list, serverText, t } from './i18n.js';
import { loadProfile } from './live.js';
import { cooldownSeconds, fillUnits, readInterval } from './menu.js';
import { avatar, button, byId, chip, confirmAction, countdown, errorText, feedback, h, icon, iconButton, renderList, setDisabled, setText, showFailure, withBusy } from './ui.js';

const PREVIEW = 8;
const opened = new Set(); // the rotations that show all their accounts
let source = { field: 'nickname', accounts: [], changes: [], texts: [] }; // what is chosen in the card above

export const rotationOf = (name, field) => store.texts.rotations.find((rotation) => rotation.field === field && rotation.accounts.includes(name));

/** Asks the server for a change; returns whether it was made. */
async function ask(path, body, title) {
  try {
    store.texts.rotations = (await post(path, body)).rotations;
    return true;
  } catch (error) {
    showFailure(byId('rotationFeedback'), title, errorText(error));
    loadProfile().catch(() => {}); // It may have ended meanwhile.
    return false;
  }
}
async function start() {
  const { field, accounts, changes, texts } = source;
  const title = t(`rotation.start.${field}`);
  const intervalMs = readInterval(byId('rotationInterval'), byId('rotationUnit'));
  if (!await ask('/api/profile/rotation/start', { field, changes, texts, intervalMs, cooldownSeconds: cooldownSeconds(), randomOrder: byId('rotationRandom').checked }, title)) return;
  const text = t('rotation.started', { accounts: count(accounts.length, 'account'), interval: formatInterval(intervalMs) });
  feedback(byId('rotationFeedback'), text, 'success');
  logActivity({ title, detail: text, tone: 'success' });
}
async function stop({ id, field }) {
  const title = t(`rotation.title.${field}`);
  if (!await confirmAction({ title: t('rotation.stop'), text: `${title}. ${t('rotation.stopText')}`, action: t('rotation.stop') })) return;
  if (await ask('/api/profile/rotation/stop', { id }, t('rotation.stop'))) logActivity({ title: t('rotation.stop'), detail: title });
}

function rotationState({ paused, running, accounts }) {
  if (paused) return { text: t('task.paused'), tone: 'warn' };
  if (running) return { text: t('task.working'), tone: 'warn' };
  return accounts.some((name) => isOnline(findClient(name))) ? { text: t('task.active'), tone: 'success' } : { text: t('rotation.allOffline'), tone: 'warn' };
}
function rotationData(rotation) {
  const { id, field, accounts, texts, intervalMs, randomOrder, nextAt, paused, problems, servers } = rotation;
  return {
    id, field, nextAt, paused, state: rotationState(rotation), all: opened.has(id),
    summary: [t('task.every', { interval: formatInterval(intervalMs) }), count(texts, 'text'), t(randomOrder ? 'task.random' : 'task.inOrder')].join(' · '),
    accounts: alphabetical(accounts, titleOf).map((name) => ({
      name, title: titleOf(name), avatar: findClient(name)?.avatar, now: profileText(name, field, servers[name]) || '',
      error: problems[name]?.error || '', held: !!problems[name]?.held,
    })),
  };
}
function memberChip(id, { name, title, now, error }) {
  const takeOut = () => ask('/api/profile/rotation/remove-accounts', { id, accounts: [name] }, t('rotation.takeOut')).finally(refresh);
  return h('span', { class: `member ${error ? 'is-error' : ''}`.trim(), title: error ? serverText(error) : now },
    avatar(findClient(name), name), h('bdi', {}, title), now && h('small', {}, h('bdi', {}, now)), error && icon('alert'),
    iconButton(`${t('rotation.takeOut')}: ${title}`, 'close', { onclick: takeOut }));
}
// Accounts with the same problem share a line.
function problemLines(accounts) {
  const lines = new Map();
  for (const { title, error, held } of accounts) {
    if (!error) continue;
    const text = [serverText(error), held && t('rotation.held')].filter(Boolean).join(' ');
    lines.set(text, [...(lines.get(text) || []), title]);
  }
  return [...lines].map(([text, names]) => h('p', { class: 'row-problem' }, h('bdi', {}, list(names)), ': ', text));
}
function rotationCard(rotation) {
  const { id, field, state, summary, nextAt, paused, accounts, all } = rotation;
  const act = (name, label, iconName, action, tone = '') => button(label, {
    icon: iconName, tone: `small ${tone}`.trim(), dataset: { act: name }, onclick: (event) => withBusy(event.currentTarget, action).finally(refresh),
  });
  const pauseLabel = t(paused ? 'task.resume' : 'task.pause');
  return h('article', { class: 'task' },
    h('div', { class: 'task-head' },
      icon('rotate'),
      h('div', { class: 'row-text' }, h('strong', {}, t(`rotation.title.${field}`)), h('small', {}, summary)),
      chip(state.text, state.tone)),
    h('div', { class: 'members' },
      (all ? accounts : accounts.slice(0, PREVIEW)).map((member) => memberChip(id, member)),
      !all && accounts.length > PREVIEW && button(`+${accounts.length - PREVIEW}`, { tone: 'ghost small', dataset: { act: 'all' }, onclick: () => { opened.add(id); refresh(); } })),
    problemLines(accounts),
    h('div', { class: 'task-foot' },
      h('span', { class: 'task-next' }, !paused && [icon('clock'), t('rotation.next'), ' ', countdown(nextAt)]),
      act('next', t('rotation.now'), 'shuffle', () => ask('/api/profile/rotation/next', { id }, t('rotation.now'))),
      act('pause', pauseLabel, paused ? 'play' : 'pause', () => ask('/api/profile/rotation/pause', { id, paused: !paused }, pauseLabel)),
      act('stop', t('rotation.stop'), 'stop', () => stop(rotation), 'danger')));
}

export function initRotation() {
  byId('rotationStart').addEventListener('click', (event) => withBusy(event.currentTarget, start).finally(refresh));
}
export function drawRotation(chosen) {
  source = chosen;
  const { field, accounts, texts } = source;
  const shortest = store.texts.shortest[field];
  byId('rotationForm').hidden = !shortest;
  setText(byId('rotationNote'), shortest
    ? t('rotation.note', { what: t(`nickname.tab.${field}`), texts: count(texts.length, 'text'), interval: formatInterval(shortest) })
    : t('rotation.fixed'));
  const unit = byId('rotationUnit');
  fillUnits(unit, unit.value || 'hours');
  if (shortest) {
    const label = t(`rotation.start.${field}`);
    setText(byId('rotationStart').lastElementChild, accounts.length ? `${label} (${count(accounts.length, 'account')})` : label);
  }
  setDisabled(byId('rotationStart'), !accounts.length);
  renderList(byId('rotationList'), store.texts.rotations.map(rotationData), { key: ({ id }) => id, render: rotationCard });
}
