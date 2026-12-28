// Overview: every account, where it is, and what needs attention.
import { accountStatus, accountTitle, isOnline, modeOf, onlineClients, post, store } from '../core.js';
import { count, formatBytes, formatDateTime, ltr, serverText, t } from '../i18n.js';
import { loadSnapshot } from '../live.js';
import { runOperation } from '../operations.js';
import { allTasks, tasksOf } from '../tasks.js';
import {
  avatar, button, byId, chip, countdown, empty, errorText, feedback, fillSelect, h, icon, nameLine, openDialog, renderList, setDisabled, setText, toast, withBusy,
} from '../ui.js';

const PAGE = 20;
const STATUS_TONES = { room: 'success', ready: '', off: 'warn', reconnecting: 'warn', offline: 'error', verification: 'error' };
let filter = 'all';
let shown = PAGE;
let backupOpenUntil = 0;

export const leaveRoom = (accounts) => runOperation({
  title: t('voice.leaving'), accounts, run: () => post('/api/voice/leave', { accounts }),
});

// With the token that is saved. A new token is entered in Accounts.
async function reconnect(name) {
  await runOperation({
    title: t('accounts.reconnect'),
    accounts: [name],
    run: async () => {
      await post('/api/discord/reconnect', { account: name });
      return { results: [{ name, ok: true }] };
    },
  });
  // No event tells why it failed and when it was tried.
  loadSnapshot().catch(() => {});
}

function needsAttention(client) {
  return !!client.health?.requiredAction || ['offline', 'verification', 'reconnecting'].includes(accountStatus(client)) || tasksOf(client.name).some((task) => task.error);
}
const filters = {
  all: () => true,
  room: (client) => isOnline(client) && !!client.voice,
  ready: (client) => isOnline(client) && !client.voice,
  attention: needsAttention,
};

function rowData(client) {
  const session = store.sessions.find((item) => item.name === client.name && item.guildId === client.voice?.guildId);
  return { client, title: accountTitle(client), status: accountStatus(client), members: session?.memberCount || 0, tasks: tasksOf(client.name) };
}

function taskChip(task) {
  const label = t(task.type === 'rotation' ? 'task.rotation' : 'task.cycle');
  return h('a', { class: `chip task-chip ${task.error ? 'error' : ''}`, href: '#automation', title: task.error ? `${label}: ${serverText(task.error)}` : label },
    icon(task.type === 'rotation' ? 'rotate' : 'cycle'),
    h('span', { class: 'sr-only' }, label),
    task.paused ? t('task.paused') : countdown(task.nextAt));
}

// Since when an account does not work, and whether it is still being tried.
function lastConnections({ lastLoginAt, lastAttemptAt }) {
  return [['dashboard.lastLogin', lastLoginAt], ['dashboard.lastAttempt', lastAttemptAt]]
    .filter(([, at]) => at).map(([key, at]) => t(key, { time: formatDateTime(at) })).join(' · ');
}

// Where `on` brings an account that was turned off. A task of rooms chooses itself.
function afterOff({ off }, tasks) {
  const moves = tasks.some((task) => task.type === 'rotation');
  return h('small', {}, moves ? t('dashboard.onContinues') : t('dashboard.onReturns', { room: off.channelName }));
}

function accountRow({ client, title, status, members, tasks }) {
  const { voice } = client;
  const { requiredAction, retryAt } = client.health || {};
  const connections = isOnline(client) ? '' : lastConnections(client.health || {});
  const mode = modeOf(voice);
  const problem = ['ready', 'room', 'off'].includes(status) ? tasks.find((task) => task.error)?.error : client.health?.lastError;
  return h('div', { class: 'row account-row' },
    h('div', { class: 'row-who' }, avatar(client),
      h('span', { class: 'row-text' }, h('strong', {}, nameLine(title)), title !== client.name && h('small', {}, nameLine(client.name)))),
    h('div', { class: 'row-where' },
      voice
        ? [h('strong', {}, icon('volume'), nameLine(voice.channelName)), h('small', {}, h('bdi', {}, voice.guildName), members > 0 && ` · ${count(members, 'member')}`)]
        : [chip(t(`status.${status}`), STATUS_TONES[status]), status === 'off' && afterOff(client, tasks)]),
    h('div', { class: 'row-tags' },
      voice && status !== 'room' && chip(t(`status.${status}`), STATUS_TONES[status]),
      mode && chip(t(`mode.${mode}`), `mode-${mode}`),
      tasks.map(taskChip)),
    h('div', { class: 'row-actions' },
      voice && button(t('voice.leave'), { icon: 'leave', tone: 'danger small', dataset: { act: 'leave' }, onclick: () => leaveRoom([client.name]) }),
      !isOnline(client) && button(t('accounts.reconnect'), { icon: 'cycle', tone: 'small', dataset: { act: 'reconnect' }, onclick: () => reconnect(client.name) }),
      status === 'verification' && h('a', { class: 'button small', href: '#accounts' }, icon('link'), h('span', {}, t('accounts.relinkAction')))),
    requiredAction && h('p', { class: 'row-problem' }, t('dashboard.requiredAction', { action: requiredAction })),
    retryAt ? h('p', { class: 'row-problem' }, t('dashboard.limitedUntil', { time: formatDateTime(retryAt) }))
      : problem && h('p', { class: 'row-problem' }, serverText(problem)),
    connections && h('p', { class: 'row-info' }, connections));
}

const sorters = {
  account: (a, b) => a.title.localeCompare(b.title),
  server: (a, b) => (a.client.voice?.guildName || '\uffff').localeCompare(b.client.voice?.guildName || '\uffff') || a.title.localeCompare(b.title),
  members: (a, b) => b.members - a.members || a.title.localeCompare(b.title),
};

function matches(client, query) {
  if (!query) return true;
  return [accountTitle(client), client.name, client.username, client.voice?.guildName, client.voice?.channelName]
    .some((value) => String(value || '').toLocaleLowerCase().includes(query));
}

// The file holds every account, so the password comes first, each time.
function lockBackup(problem = '') {
  byId('backupPassword').value = '';
  byId('backupLock').hidden = false;
  byId('backupContents').hidden = true;
  feedback(byId('backupFeedback'), problem, 'warn');
}
function openBackup() {
  lockBackup();
  openDialog(byId('backupDialog'));
}
// Then the window shows what the file would hold now.
async function unlockBackup() {
  const field = byId('backupPassword');
  try {
    const { openForMs, ...contents } = await post('/api/storage/portable-backup/open', { password: field.value });
    backupOpenUntil = Date.now() + openForMs;
    field.value = '';
    drawBackup(contents);
    byId('backupLock').hidden = true;
    byId('backupContents').hidden = false;
    byId('backupContents').querySelector('.actions button:enabled').focus();
  } catch (error) {
    feedback(byId('backupFeedback'), errorText(error), 'error');
    field.select();
  }
}
function drawBackup({ accounts, offline, tasks, playing, images, accountsUnreadable, key }) {
  const fact = (label, value, more) => h('div', {}, h('dt', {}, t(label)), h('dd', {}, value), more && h('small', {}, more));
  byId('backupFacts').replaceChildren(
    fact('backup.accounts', count(accounts, 'account'), offline > 0 && t('backup.offline', { count: count(offline, 'account') })),
    fact('backup.tasks', ltr(tasks)),
    fact('backup.playing', ltr(playing)));
  const withImages = byId('backupImages');
  withImages.checked = images.count > 0;
  withImages.disabled = !images.count;
  setText(byId('backupImagesText'), images.count ? t('backup.images', { count: count(images.count, 'image'), size: formatBytes(images.bytes) }) : t('backup.noImages'));
  const problems = [
    accountsUnreadable ? t('backup.unreadable') : !accounts && t('backup.empty'),
    images.lost > 0 && t('backup.lost', { count: count(images.lost, 'image') }),
    !key && t('backup.noKey'),
  ].filter(Boolean);
  byId('backupProblems').replaceChildren(...problems.map((text) => h('p', { class: 'hint is-warn' }, text)));
  const steps = [key && t('backup.step.key', { key }), t('backup.step.file'), t('backup.step.start')].filter(Boolean);
  byId('backupSteps').replaceChildren(...steps.map((text) => h('li', {}, text)));
  setDisabled(byId('backupDownload'), !accounts);
}
// The browser saves the file while it arrives, so its size does not matter.
function downloadBackup() {
  if (Date.now() >= backupOpenUntil) { lockBackup(t('backup.expired')); byId('backupPassword').focus(); return; }
  const images = byId('backupImages').checked ? 1 : 0;
  h('a', { href: `/api/storage/portable-backup?images=${images}`, download: '' }).click();
  byId('backupDialog').close();
  toast(t('backup.started'), 'success');
}

function renderStats() {
  const online = onlineClients();
  const tasks = allTasks();
  const failing = tasks.reduce((sum, task) => sum + (task.accounts || []).filter((name) => tasksOf(name).some((item) => item.id === task.id && item.error)).length, 0);
  const playing = store.playing.filter((session) => session.active).length;
  setText(byId('statAccounts'), store.loaded ? ltr(`${online.length} / ${store.clients.length}`) : '—');
  setText(byId('statRooms'), store.loaded ? ltr(online.filter((client) => client.voice).length) : '—');
  setText(byId('statTasks'), ltr(tasks.length));
  setText(byId('statPlaying'), ltr(playing));
  setText(byId('statAccountsNote'), store.clients.length > online.length ? t('dashboard.notConnected', { count: count(store.clients.length - online.length, 'account') }) : '');
  setText(byId('statTasksNote'), failing ? t('dashboard.taskErrors', { count: count(failing, 'account') }) : '');
}

export const dashboard = {
  init() {
    byId('dashboardSearch').addEventListener('input', () => { shown = PAGE; this.render(); });
    byId('dashboardSort').addEventListener('input', () => this.render());
    byId('dashboardMore').addEventListener('click', () => { shown += PAGE; this.render(); });
    for (const tab of document.querySelectorAll('[data-filter]')) {
      tab.addEventListener('click', () => { filter = tab.dataset.filter; shown = PAGE; this.render(); });
    }
    byId('backupButton').addEventListener('click', openBackup);
    byId('backupLock').addEventListener('submit', (event) => { event.preventDefault(); withBusy(byId('backupUnlock'), unlockBackup); });
    byId('backupDownload').addEventListener('click', downloadBackup);
  },
  render() {
    renderStats();
    byId('backupCard').hidden = store.login.role === 'client'; // It holds every account.
    const sort = byId('dashboardSort');
    fillSelect(sort, ['account', 'server', 'members'].map((value) => ({ value, label: t(`dashboard.sort.${value}`) })), sort.value || 'account');
    for (const tab of document.querySelectorAll('[data-filter]')) {
      tab.setAttribute('aria-pressed', String(tab.dataset.filter === filter));
      setText(tab.querySelector('.tab-count'), ltr(store.clients.filter(filters[tab.dataset.filter]).length));
    }
    const query = byId('dashboardSearch').value.trim().toLocaleLowerCase();
    const rows = store.clients.filter((client) => filters[filter](client) && matches(client, query)).map(rowData).sort(sorters[sort.value]);
    renderList(byId('dashboardList'), rows.slice(0, shown), {
      key: (row) => row.client.name,
      render: accountRow,
      emptyNode: !store.loaded ? empty(t('common.loading'))
        : store.clients.length ? empty(t('common.noMatch'), 'search')
          : h('div', { class: 'empty' }, icon('users'), h('p', {}, t('dashboard.noAccounts')), h('a', { class: 'button primary', href: '#accounts' }, t('dashboard.connectFirst'))),
    });
    byId('dashboardMore').hidden = rows.length <= shown;
  },
};
