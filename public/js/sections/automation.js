// Repeating tasks: moving between rooms and switching voice states.
import { logActivity } from '../activity-log.js';
import { chooseAccounts } from '../choose.js';
import { api, findClient, guildList, modeOf, post, refresh, roomName, store, titleOf, VOICE_MODES } from '../core.js';
import { count, formatDateTime, formatInterval, isolate, list, serverText, t } from '../i18n.js';
import { loadTasks } from '../live.js';
import { accountItems, createPicker } from '../picker.js';
import { accountInTask, allTasks, findTask, modeName, tasksOf } from '../tasks.js';
import {
  accountHeading, avatar, button, byId, chip, confirmAction, countdown, empty, errorText, feedback, fillSelect, h, icon, openDialog, renderList, setDisabled, setText, toast, withBusy,
} from '../ui.js';
import { guildOptions, roomItems } from './voice.js';

const PREVIEW = 6;
const UNITS = { minutes: 60_000, hours: 3_600_000 };
let type = 'rotation';
let guildId = '';
let accounts = null;
let rooms = null;
let openTaskId = null;

const intervalMs = () => Math.max(1, Number(byId('taskInterval').value) || 0) * UNITS[byId('taskUnit').value];
const chosenStates = () => [...document.querySelectorAll('#taskStates input:checked')].map((input) => input.value);

// --- Running tasks ---------------------------------------------------------
function taskState(task) {
  if (task.initializing) return { text: t('task.starting'), tone: 'warn' };
  if (task.accounts.length && task.accounts.every((name) => task.pausedAccounts?.includes(name))) return { text: t('task.paused'), tone: 'warn' };
  return task.running ? { text: t('task.working'), tone: 'warn' } : { text: t('task.active'), tone: 'success' };
}
function taskSteps(task) {
  if (task.type === 'cycle') return (task.states || []).map((state) => isolate(modeName(state)));
  return (task.channels || []).map((id) => isolate(roomName(task.guildId, id)));
}
function taskSummary(task) {
  const parts = [t('task.every', { interval: formatInterval(task.intervalMs) })];
  if (task.type === 'rotation') parts.push(count(task.channels?.length || 0, 'room'), t(task.randomOrder ? 'task.random' : 'task.inOrder'));
  else parts.push(taskSteps(task).join(` ${t('common.arrow')} `));
  return parts.join(' · ');
}
const taskData = (task) => ({
  id: task.id, type: task.type, guildName: task.guildName || task.guildId, state: taskState(task), summary: taskSummary(task), nextAt: task.nextAt,
  accounts: task.accounts.map((name) => ({ name, avatar: findClient(name)?.avatar, ...accountInTask(task, name) })),
});

function memberChip(member) {
  const text = member.error ? serverText(member.error) : member.paused ? t('task.paused') : member.now;
  return h('span', { class: `member ${member.error ? 'is-error' : ''}`.trim(), title: text }, avatar(findClient(member.name), member.name), h('bdi', {}, titleOf(member.name)), text && h('small', {}, h('bdi', {}, text)), member.error && icon('alert'));
}
function taskCard(task) {
  const failed = task.accounts.filter((member) => member.error).length;
  return h('article', { class: 'task' },
    h('div', { class: 'task-head' },
      icon(task.type === 'rotation' ? 'rotate' : 'cycle'),
      h('div', { class: 'row-text' }, h('strong', {}, t(task.type === 'rotation' ? 'task.rotation' : 'task.cycle'), ' — ', h('bdi', {}, task.guildName)), h('small', {}, task.summary)),
      chip(task.state.text, task.state.tone),
      failed > 0 && chip(t('task.failed', { count: count(failed, 'account') }), 'error')),
    h('div', { class: 'members' }, task.accounts.slice(0, PREVIEW).map(memberChip), task.accounts.length > PREVIEW && chip(`+${task.accounts.length - PREVIEW}`)),
    h('div', { class: 'task-foot' },
      h('span', { class: 'task-next' }, icon('clock'), t('task.next'), ' ', countdown(task.nextAt)),
      button(t('task.details'), { tone: 'ghost small', dataset: { act: 'details' }, onclick: () => openDetails(task.id) }),
      button(t('task.add'), { icon: 'plus', tone: 'ghost small', dataset: { act: 'add' }, onclick: () => openCandidates(task.id) }),
      button(t('task.stop'), { icon: 'stop', tone: 'danger small', dataset: { act: 'stop' }, onclick: (event) => withBusy(event.currentTarget, () => stopTask(task.id)) })));
}

async function stopTask(id) {
  const task = findTask(id);
  if (!task) return;
  const title = `${t(task.type === 'rotation' ? 'task.rotation' : 'task.cycle')} — ${isolate(task.guildName || task.guildId)}`;
  if (!await confirmAction({ title: t('task.stopTitle'), text: `${title}. ${t('task.stopText')}`, action: t('task.stop') })) return;
  try {
    await post(task.type === 'rotation' ? '/api/voice/rotation/stop' : '/api/voice/state-cycle/stop', { id });
    byId('taskDialog').close();
    toast(t('task.stopped'), 'success');
    logActivity({ title: t('task.stopped'), detail: title });
  } catch (error) { toast(errorText(error), 'error'); }
  await loadTasks().catch(() => {});
}

function openDetails(id) {
  openTaskId = id;
  drawDetails();
  openDialog(byId('taskDialog'));
}
function drawDetails() {
  const task = findTask(openTaskId);
  if (!task) { byId('taskDialog').close(); return; }
  const data = taskData(task);
  const fact = (label, value) => h('div', {}, h('dt', {}, label), h('dd', {}, value));
  setText(byId('taskDialogTitle'), `${t(task.type === 'rotation' ? 'task.rotation' : 'task.cycle')} — ${isolate(data.guildName)}`);
  const facts = [
    { id: 'state', label: t('task.state'), value: data.state.text },
    { id: 'every', label: t('task.interval'), value: formatInterval(task.intervalMs) },
    { id: 'since', label: t('task.since'), value: formatDateTime(task.startedAt) },
    { id: 'next', label: t('task.next'), value: formatDateTime(task.nextAt) },
    { id: 'steps', label: t(task.type === 'rotation' ? 'task.rooms' : 'task.states'), value: list(taskSteps(task)) },
    ...(task.type === 'rotation' ? [{ id: 'order', label: t('task.order'), value: t(task.randomOrder ? 'task.random' : 'task.inOrder') }] : []),
  ];
  renderList(byId('taskFacts'), facts, { key: (item) => item.id, render: (item) => fact(item.label, item.value) });
  renderList(byId('taskMembers'), data.accounts, {
    key: (member) => member.name,
    render: (member) => h('div', { class: 'row' },
      accountHeading(member.name),
      h('div', { class: 'row-note' }, member.now && h('strong', {}, h('bdi', {}, member.now)),
        member.error ? h('span', { class: 'text-error' }, serverText(member.error)) : member.held && h('span', {}, t('task.held'))),
      member.paused ? chip(t('task.paused'), 'warn') : countdown(member.nextAt)),
  });
}

function openCandidates(id) {
  const task = findTask(id);
  if (!task) return;
  const name = t(task.type === 'rotation' ? 'task.rotation' : 'task.cycle');
  chooseAccounts({
    title: t('task.add'),
    text: `${name} — ${isolate(task.guildName || task.guildId)}`,
    action: t('task.addChosen'),
    load: async () => {
      const { candidates = [] } = await api(`/api/voice/task/candidates?type=${task.type}&id=${encodeURIComponent(id)}`);
      const reasons = new Map(candidates.map((item) => [item.name, item.available ? '' : serverText(item.reason) || t('operation.failed')]));
      return accountItems(store.clients.filter((client) => reasons.has(client.name)), { check: (client) => reasons.get(client.name) });
    },
    confirm: async (chosen) => {
      try {
        await post('/api/voice/task/add-accounts', { type: task.type, id, accounts: chosen });
      } finally { await loadTasks().catch(() => {}); }
      toast(t('task.added', { count: count(chosen.length, 'account') }), 'success');
      chosen.forEach((account) => logActivity({ title: t('task.add'), detail: name, tone: 'success', account }));
    },
  });
}

// --- New task --------------------------------------------------------------
// Why an account cannot take part, in the same words the server would use.
function accountProblem(client) {
  const entry = store.catalog.find((item) => item.account === client.name && item.guildId === guildId);
  if (!entry) return t('task.notMember');
  const other = allTasks().find((task) => task.type !== type && task.guildId !== guildId && task.accounts.includes(client.name));
  if (other) return t('task.otherServer', { server: other.guildName || other.guildId });
  if (type === 'cycle') return client.voice?.guildId === guildId ? '' : t('task.notInRoom');
  const closed = rooms.wanted().filter((id) => !entry.voiceChannels.some((room) => room.id === id) && roomName(guildId, id) !== id);
  return closed.length ? t('task.noAccess', { rooms: list(closed.map((id) => roomName(guildId, id))) }) : '';
}
function accountNote(client) {
  if (tasksOf(client.name).some((task) => task.type === type)) return t('task.willReplace');
  return client.voice ? isolate(client.voice.channelName) : t('status.ready');
}
function formProblem(chosen) {
  if (!guildId) return t('voice.serverFirst');
  if (!chosen.length) return t('voice.needAccounts');
  if (type === 'rotation') return rooms.value().length < 2 ? t('task.needRooms') : '';
  return chosenStates().length < 2 ? t('task.needStates') : '';
}
async function startTask() {
  const guildName = guildList().find((guild) => guild.id === guildId)?.name || '';
  const chosen = accounts.value();
  const base = { accounts: chosen, guildId, guildName, intervalMs: intervalMs() };
  const note = byId('taskFeedback');
  feedback(note);
  try {
    if (type === 'rotation') await post('/api/voice/rotation/start', { ...base, channelIds: rooms.value(), randomOrder: byId('taskRandom').checked });
    else await post('/api/voice/state-cycle/start', { ...base, states: chosenStates().map((mode) => VOICE_MODES[mode]) });
    const title = t(type === 'rotation' ? 'task.rotation' : 'task.cycle');
    toast(t('task.startedToast'), 'success');
    chosen.forEach((account) => logActivity({ title: t('task.startedToast'), detail: `${title} — ${isolate(guildName)}`, tone: 'success', account }));
    await loadTasks();
    byId('taskList').scrollIntoView({ behavior: 'smooth', block: 'center' });
  } catch (error) { feedback(note, errorText(error), 'error'); }
}

export const automation = {
  init() {
    accounts = createPicker(byId('taskAccounts'), { label: 'voice.accounts', emptyText: () => (guildId ? 'common.noAccounts' : 'voice.serverFirst'), onChange: () => this.render() });
    rooms = createPicker(byId('taskRooms'), { noun: 'room', label: 'task.rooms', searchText: 'voice.searchRooms', emptyText: () => (guildId ? 'voice.noRooms' : 'voice.serverFirst'), onChange: () => this.render() });
    for (const tab of document.querySelectorAll('[data-task-type]')) {
      tab.addEventListener('click', () => { type = tab.dataset.taskType; feedback(byId('taskFeedback')); this.render(); });
    }
    // 'input' on the field itself comes before the form's own listener below.
    byId('taskGuild').addEventListener('input', (event) => { guildId = event.target.value; rooms.set([]); this.render(); });
    byId('taskForm').addEventListener('input', () => this.render());
    byId('taskForm').addEventListener('submit', (event) => {
      event.preventDefault();
      withBusy(byId('taskStart'), startTask).finally(refresh);
    });
    byId('taskDialogStop').addEventListener('click', () => stopTask(openTaskId));
    byId('taskDialogAdd').addEventListener('click', () => openCandidates(openTaskId));
  },
  render() {
    renderList(byId('taskList'), allTasks().map(taskData), { key: (task) => task.id, render: taskCard, emptyNode: empty(t('task.none'), 'rotate') });
    if (byId('taskDialog').open) drawDetails();

    for (const tab of document.querySelectorAll('[data-task-type]')) tab.setAttribute('aria-pressed', String(tab.dataset.taskType === type));
    for (const part of document.querySelectorAll('[data-only]')) part.hidden = part.dataset.only !== type;
    const guilds = guildList();
    if (!guildId && guilds.length === 1) guildId = guilds[0].id;
    fillSelect(byId('taskGuild'), guildOptions(guilds, [], t(guilds.length ? 'voice.pickServer' : 'voice.noServers')), guildId);
    accounts.setItems(guildId ? accountItems(store.clients, { check: accountProblem, subtitle: accountNote, tags: (client) => (type === 'cycle' && client.voice ? [{ text: t(`mode.${modeOf(client.voice)}`), tone: 'faint' }] : []) }) : []);
    const chosen = accounts.value();
    if (type === 'rotation') rooms.setItems(guildId ? roomItems(guildId, []) : []);

    const problem = formProblem(chosen);
    setDisabled(byId('taskStart'), problem);
    setText(byId('taskHint'), problem || t('task.summary', {
      accounts: count(chosen.length, 'account'),
      steps: type === 'rotation' ? count(rooms.value().length, 'room') : count(chosenStates().length, 'state'),
      interval: formatInterval(intervalMs()),
    }));
  },
};
