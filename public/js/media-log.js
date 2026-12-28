// What became of every Video and Stream: whether it worked, why not, and when
// the server tries again. The server keeps the list and sorts it, newest first.
import { findClient, roomName, store, titleOf } from './core.js';
import { formatDateTime, formatInterval, isolate, ltr, serverText, t } from './i18n.js';
import { avatar, byId, chip, empty, fillSelect, h, renderList } from './ui.js';

const PAGE = 8;
const MODES = { camera: 'cam', 'go-live': 'stream' };
const TONES = { started: 'success', failed: 'error', interrupted: 'warn' };
let shown = PAGE;

const seconds = (ms) => formatInterval(Math.max(1, Math.round(ms / 1000)) * 1000);
function details({ guildId, channelId, error, durationMs, nextTryMs, paused }) {
  const room = roomName(guildId, channelId);
  return [
    room && isolate(room),
    serverText(error),
    durationMs && t('mediaLog.took', { time: seconds(durationMs) }),
    nextTryMs && t('mediaLog.nextTry', { time: seconds(nextTryMs) }),
    paused && t('mediaLog.paused'),
  ].filter(Boolean).join(' · ');
}
function outcomeRow(entry) {
  const { account, mediaKind, outcome, times, time } = entry;
  return h('div', { class: 'row log-row' },
    avatar(findClient(account), account),
    h('div', { class: 'row-text' },
      h('strong', {}, t(`mediaLog.${outcome}`, { mode: t(`mode.${MODES[mediaKind]}`) }), ' — ', h('bdi', {}, titleOf(account))),
      h('small', {}, details(entry))),
    times > 1 && chip(ltr(`×${times}`), 'faint'),
    chip(formatDateTime(time), TONES[outcome]));
}

export function drawMediaLog() {
  const all = store.mediaLog || [];
  const account = byId('mediaLogAccount');
  const onlyProblems = byId('mediaLogProblems').checked;
  const names = [...new Set(all.map((entry) => entry.account))].sort();
  fillSelect(account, [{ value: '', label: t('common.allAccounts') }, ...names.map((name) => ({ value: name, label: titleOf(name) }))], account.value);
  const entries = all.filter((entry) => (!account.value || entry.account === account.value) && (!onlyProblems || entry.outcome !== 'started'));
  renderList(byId('mediaLogList'), entries.slice(0, shown), {
    key: (entry) => entry.id,
    signature: (entry) => JSON.stringify([entry, titleOf(entry.account), findClient(entry.account)?.avatar, roomName(entry.guildId, entry.channelId)]),
    render: outcomeRow,
    emptyNode: empty(!store.mediaLog ? t('common.loading') : onlyProblems ? t('mediaLog.noProblems') : t('mediaLog.none'), 'camera'),
  });
  byId('mediaLogMore').hidden = entries.length <= shown;
}
export function initMediaLog() {
  for (const id of ['mediaLogAccount', 'mediaLogProblems']) byId(id).addEventListener('input', () => { shown = PAGE; drawMediaLog(); });
  byId('mediaLogMore').addEventListener('click', () => { shown += PAGE; drawMediaLog(); });
}
