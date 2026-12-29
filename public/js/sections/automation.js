// Repeating tasks: moving between rooms and switching voice states. A running
// task can be paused, changed, and lose or gain accounts.
import { logActivity } from '../activity-log.js';
import { chooseAccounts } from '../choose.js';
import { accountStatus, api, findClient, guildList, isOnline, modeOf, post, refresh, roomName, store, titleOf, VOICE_MODES } from '../core.js';
import { alphabetical, count, formatDateTime, formatInterval, isolate, list, serverText, t } from '../i18n.js';
import { loadTasks } from '../live.js';
import { fillMenu, fillUnits, readInterval, showInterval } from '../menu.js';
import { accountItems, createPicker } from '../picker.js';
import { accountInTask, allTasks, findTask, modeName, tasksOf } from '../tasks.js';
import {
  accountHeading, avatar, button, byId, chip, confirmAction, countdown, empty, errorText, feedback, h, icon, iconButton, openDialog, renderList, setDisabled, setText,
  showFailure, toast, withBusy,
} from '../ui.js';
import { guildOptions, roomItems } from './voice.js';

const PREVIEW = 6;
let type = 'rotation';
let guildId = '';
let accounts = null;
let rooms = null;
let openTaskId = null;
let editing = null; // the task as it was when the window for changing it was opened
let editRooms = null;

const intervalMs = () => readInterval(byId('taskInterval'), byId('taskUnit'));
const checkedStates = (list) => [...list.querySelectorAll('input:checked')].map((input) => input.value);
const chosenStates = () => checkedStates(byId('taskStates'));

// --- Running tasks ---------------------------------------------------------
const taskName = (task) => t(task.type === 'rotation' ? 'task.rotation' : 'task.cycle');
const taskTitle = (task) => `${taskName(task)} — ${isolate(task.guildName || task.guildId)}`;
const allPaused = (task) => task.accounts.length > 0 && task.accounts.every((name) => task.pausedAccounts?.includes(name));
// Until `time` ends, the server refuses to pause, continue or remove its accounts.
const heldByTime = (name) => !!store.commands.timedRoom?.accounts.includes(name);
const pausedText = (timed) => t(timed ? 'task.timed' : 'task.paused');
function taskState(task) {
  if (task.initializing) return { text: t('task.starting'), tone: 'warn' };
  if (allPaused(task)) return { text: pausedText(task.accounts.some(heldByTime)), tone: 'warn' };
  return task.running ? { text: t('task.working'), tone: 'warn' } : { text: t('task.active'), tone: 'success' };
}
function taskSteps(task) {
  if (task.type === 'cycle') return (task.states || []).map((state) => isolate(modeName(state)));
  return (task.channels || []).map((id) => isolate(roomName(task.guildId, id)));
}
function taskSummary(task) {
  const parts = [t('task.every', { interval: formatInterval(task.intervalMs) })];
  if (task.type === 'rotation') parts.push(count(task.channels?.length || 0, 'room'));
  else parts.push(task.randomOrder ? list(taskSteps(task)) : taskSteps(task).join(` ${t('common.arrow')} `));
  parts.push(t(task.randomOrder ? 'task.random' : 'task.inOrder'));
  return parts.join(' · ');
}
const taskData = (task) => ({
  id: task.id, type: task.type, guildName: task.guildName || task.guildId, state: taskState(task), summary: taskSummary(task), nextAt: task.nextAt,
  paused: allPaused(task), timed: task.accounts.some(heldByTime),
  accounts: alphabetical(task.accounts, titleOf).map((name) => ({ name, title: titleOf(name), avatar: findClient(name)?.avatar, timed: heldByTime(name), ...accountInTask(task, name) })),
});

function memberChip(member) {
  const text = member.error ? serverText(member.error) : member.paused ? pausedText(member.timed) : member.now;
  return h('span', { class: `member ${member.error ? 'is-error' : ''}`.trim(), title: text }, avatar(findClient(member.name), member.name), h('bdi', {}, member.title), text && h('small', {}, h('bdi', {}, text)), member.error && icon('alert'));
}
const pauseLabel = (paused) => [icon(paused ? 'play' : 'pause'), h('span', {}, t(paused ? 'task.resume' : 'task.pause'))];
function taskCard(task) {
  const failed = task.accounts.filter((member) => member.error).length;
  const whileBusy = (action) => (event) => withBusy(event.currentTarget, action);
  return h('article', { class: 'task' },
    h('div', { class: 'task-head' },
      icon(task.type === 'rotation' ? 'rotate' : 'cycle'),
      h('div', { class: 'row-text' }, h('strong', {}, taskName(task), ' — ', h('bdi', {}, task.guildName)), h('small', {}, task.summary)),
      chip(task.state.text, task.state.tone),
      failed > 0 && chip(t('task.failed', { count: count(failed, 'account') }), 'error')),
    h('div', { class: 'members' }, task.accounts.slice(0, PREVIEW).map(memberChip), task.accounts.length > PREVIEW && chip(`+${task.accounts.length - PREVIEW}`)),
    h('div', { class: 'task-foot' },
      h('span', { class: 'task-next' }, !task.paused && [icon('clock'), t('task.next'), ' ', countdown(task.nextAt)]),
      button(t('task.details'), { tone: 'ghost small', dataset: { act: 'details' }, onclick: () => openDetails(task.id) }),
      button(t('task.edit'), { icon: 'edit', tone: 'ghost small', dataset: { act: 'edit' }, onclick: () => openEdit(task.id) }),
      button(t('task.add'), { icon: 'plus', tone: 'ghost small', dataset: { act: 'add' }, onclick: () => openCandidates(task.id) }),
      h('button', { type: 'button', class: 'button small', disabled: task.timed, dataset: { act: 'pause' }, onclick: whileBusy(() => togglePause(task.id)) }, pauseLabel(task.paused)),
      button(t('task.stop'), { icon: 'stop', tone: 'danger small', dataset: { act: 'stop' }, onclick: whileBusy(() => stopTask(task.id)) })));
}

async function stopTask(id, note = '') {
  const task = findTask(id);
  if (!task) return;
  const title = taskTitle(task);
  if (!await confirmAction({ title: t('task.stopTitle'), text: [`${title}.`, note, t('task.stopText')].filter(Boolean).join(' '), action: t('task.stop') })) return;
  try {
    await post(task.type === 'rotation' ? '/api/voice/rotation/stop' : '/api/voice/state-cycle/stop', { id });
    byId('taskDialog').close();
    toast(t('task.stopped'), 'success');
    logActivity({ title: t('task.stopped'), detail: title });
  } catch (error) { toast(errorText(error), 'error'); }
  await loadTasks().catch(() => {});
}

// Without names the whole task pauses or goes on.
async function pauseTask(id, paused, names = []) {
  const task = findTask(id);
  if (!task) return;
  try {
    const { results } = await post('/api/voice/task/pause', { type: task.type, id, accounts: names, paused });
    const failed = results.filter((result) => !result.ok);
    const done = results.length - failed.length;
    if (done) toast(t(paused ? 'task.pausedToast' : 'task.resumedToast', { count: count(done, 'account') }), 'success');
    if (failed.length) toast(failed.map(({ name, error }) => `${isolate(titleOf(name))}: ${serverText(error)}`).join(' | '), 'error');
    for (const { name, ok, error } of results) logActivity({ title: t(paused ? 'task.pause' : 'task.resume'), detail: ok ? taskTitle(task) : serverText(error), tone: ok ? 'success' : 'error', account: name });
  } catch (error) { toast(errorText(error), 'error'); }
  await loadTasks().catch(() => {});
}
async function togglePause(id) {
  const task = findTask(id);
  if (task) await pauseTask(id, !allPaused(task));
}
async function takeOut(id, account) {
  const task = findTask(id);
  if (!task) return;
  if (task.accounts.length === 1) { await stopTask(id, t('task.lastAccount')); return; }
  try {
    await post('/api/voice/task/remove-accounts', { type: task.type, id, accounts: [account] });
    toast(t('task.takenOut', { account: titleOf(account) }), 'success');
    logActivity({ title: t('task.takeOut'), detail: taskTitle(task), tone: 'success', account });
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
  setText(byId('taskDialogTitle'), taskTitle(task));
  const pause = byId('taskDialogPause');
  const label = pauseLabel(data.paused);
  if (pause.textContent !== label.at(-1).textContent) pause.replaceChildren(...label);
  setDisabled(pause, data.timed);
  const facts = [
    { id: 'state', label: t('task.state'), value: data.state.text },
    { id: 'every', label: t('task.interval'), value: formatInterval(task.intervalMs) },
    { id: 'since', label: t('task.since'), value: formatDateTime(task.startedAt) },
    { id: 'next', label: t('task.next'), value: data.paused ? '—' : formatDateTime(task.nextAt) },
    { id: 'steps', label: t(task.type === 'rotation' ? 'task.rooms' : 'task.states'), value: list(taskSteps(task)) },
    { id: 'order', label: t('task.order'), value: t(task.randomOrder ? 'task.random' : 'task.inOrder') },
  ];
  renderList(byId('taskFacts'), facts, { key: (item) => item.id, render: (item) => fact(item.label, item.value) });
  renderList(byId('taskMembers'), data.accounts, { key: (member) => member.name, render: memberRow });
}
function memberRow(member) {
  const tool = (label, iconName, act, action) => iconButton(label, iconName, { disabled: member.timed, dataset: { act }, onclick: (event) => withBusy(event.currentTarget, action) });
  return h('div', { class: 'row member-row' },
    accountHeading(member.name),
    h('div', { class: 'row-note' }, member.now && h('strong', {}, h('bdi', {}, member.now)),
      member.error ? h('span', { class: 'text-error' }, serverText(member.error)) : member.held && h('span', {}, t('task.held'))),
    member.paused ? chip(pausedText(member.timed), 'warn') : countdown(member.nextAt),
    h('div', { class: 'row-actions' },
      tool(t(member.paused ? 'task.resume' : 'task.pause'), member.paused ? 'play' : 'pause', 'pause', () => pauseTask(openTaskId, !member.paused, [member.name])),
      tool(t('task.takeOut'), 'close', 'remove', () => takeOut(openTaskId, member.name))));
}

// --- Changing a running task -----------------------------------------------
// A new room has to be open for every account of the task. One that the task has
// already stays in the list, also when nobody sees it any more.
function editRoomItems(task) {
  const online = task.accounts.filter((name) => isOnline(findClient(name)));
  const items = roomItems(task.guildId, online).map((item) => {
    if (task.channels.includes(item.id)) return item;
    const outside = online.filter((name) => !item.accounts.includes(name));
    const reason = !online.length ? t('task.allOffline') : outside.length && t('task.roomClosed', { accounts: list(outside.map(titleOf)) });
    return reason ? { ...item, disabled: true, reason } : item;
  });
  const gone = task.channels.filter((id) => !items.some((item) => item.id === id));
  return [...items, ...gone.map((id) => ({ id, icon: 'volume', title: id, subtitle: t('task.roomGone') }))];
}
function drawEdit() {
  const isRotation = editing.type === 'rotation';
  if (isRotation) editRooms.setItems(editRoomItems(editing));
  const problem = isRotation ? editRooms.value().length < 2 && t('task.needRooms') : checkedStates(byId('taskEditStates')).length < 2 && t('task.needStates');
  setDisabled(byId('taskEditSave'), problem);
  setText(byId('taskEditHint'), problem || t('task.editNote'));
}
function openEdit(id) {
  const task = findTask(id);
  if (!task) return;
  editing = task;
  showInterval(byId('taskEditInterval'), byId('taskEditUnit'), task.intervalMs);
  byId('taskEditRandom').checked = !!task.randomOrder;
  const modes = (task.states || []).map(modeOf);
  for (const input of byId('taskEditStates').querySelectorAll('input')) input.checked = modes.includes(input.value);
  editRooms.set(task.channels || []);
  for (const part of document.querySelectorAll('[data-edit]')) part.hidden = part.dataset.edit !== task.type;
  setText(byId('taskEditTitle'), `${t('task.edit')}: ${taskTitle(task)}`);
  feedback(byId('taskEditFeedback'));
  drawEdit();
  openDialog(byId('taskEditDialog'));
}
// Only what was changed here is sent. What the task had keeps its order.
function taskChanges(task) {
  const changes = {};
  const wanted = readInterval(byId('taskEditInterval'), byId('taskEditUnit'));
  if (wanted !== task.intervalMs) changes.intervalMs = wanted;
  if (byId('taskEditRandom').checked !== !!task.randomOrder) changes.randomOrder = byId('taskEditRandom').checked;
  const inOrder = (before, chosen) => [...before.filter((item) => chosen.includes(item)), ...chosen.filter((item) => !before.includes(item))];
  if (task.type === 'rotation') {
    const channelIds = inOrder(task.channels, editRooms.value());
    if (String(channelIds) !== String(task.channels)) changes.channelIds = channelIds;
  } else {
    const before = task.states.map(modeOf);
    const modes = inOrder(before, checkedStates(byId('taskEditStates')));
    if (String(modes) !== String(before)) changes.states = modes.map((mode) => VOICE_MODES[mode]);
  }
  return changes;
}
async function saveEdit() {
  const task = editing;
  const changes = taskChanges(task);
  feedback(byId('taskEditFeedback'));
  try {
    if (Object.keys(changes).length) {
      await post('/api/voice/task/update', { type: task.type, id: task.id, ...changes });
      toast(t('task.saved'), 'success');
      logActivity({ title: t('task.saved'), detail: taskTitle(task), tone: 'success' });
    }
    byId('taskEditDialog').close();
  } catch (error) { feedback(byId('taskEditFeedback'), errorText(error), 'error'); }
  await loadTasks().catch(() => {});
}

function openCandidates(id) {
  const task = findTask(id);
  if (!task) return;
  chooseAccounts({
    title: t('task.add'),
    text: taskTitle(task),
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
      chosen.forEach((account) => logActivity({ title: t('task.add'), detail: taskTitle(task), tone: 'success', account }));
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
  return client.voice ? isolate(client.voice.channelName) : t(`status.${accountStatus(client)}`);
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
    else await post('/api/voice/state-cycle/start', { ...base, states: chosenStates().map((mode) => VOICE_MODES[mode]), randomOrder: byId('taskRandomStates').checked });
    const title = t(type === 'rotation' ? 'task.rotation' : 'task.cycle');
    toast(t('task.startedToast'), 'success');
    chosen.forEach((account) => logActivity({ title: t('task.startedToast'), detail: `${title} — ${isolate(guildName)}`, tone: 'success', account }));
    await loadTasks();
    byId('taskList').scrollIntoView({ behavior: 'smooth', block: 'center' });
  } catch (error) { showFailure(note, t('task.new'), errorText(error)); }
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
    byId('taskDialogEdit').addEventListener('click', () => openEdit(openTaskId));
    byId('taskDialogPause').addEventListener('click', (event) => withBusy(event.currentTarget, () => togglePause(openTaskId)).then(refresh));
    editRooms = createPicker(byId('taskEditRooms'), { noun: 'room', label: 'task.rooms', searchText: 'voice.searchRooms', emptyText: 'voice.noRooms', onChange: drawEdit });
    byId('taskEditForm').addEventListener('input', drawEdit);
    byId('taskEditForm').addEventListener('submit', (event) => {
      event.preventDefault();
      withBusy(byId('taskEditSave'), saveEdit);
    });
  },
  render() {
    renderList(byId('taskList'), allTasks().map(taskData), { key: (task) => task.id, render: taskCard, emptyNode: empty(t('task.none'), 'rotate') });
    if (byId('taskDialog').open) drawDetails();
    if (byId('taskEditDialog').open) drawEdit();

    for (const tab of document.querySelectorAll('[data-task-type]')) tab.setAttribute('aria-pressed', String(tab.dataset.taskType === type));
    for (const part of document.querySelectorAll('[data-only]')) part.hidden = part.dataset.only !== type;
    const guilds = guildList();
    if (!guildId && guilds.length === 1) guildId = guilds[0].id;
    fillUnits(byId('taskUnit'));
    fillMenu(byId('taskGuild'), guildOptions(guilds, [], t(guilds.length ? 'voice.pickServer' : 'voice.noServers')), guildId);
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
