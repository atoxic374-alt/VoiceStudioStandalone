// Connecting accounts and letting them join a server by invite.
import { logActivity } from '../activity-log.js';
import { findClient, on, onlineClients, post, refresh, store, titleOf } from '../core.js';
import { count, isolate, list, serverText, t } from '../i18n.js';
import { loadCatalog, loadJoins, loadSnapshot } from '../live.js';
import { cooldownSeconds, drawCooldown, initCooldown } from '../menu.js';
import { accountItems, createPicker } from '../picker.js';
import { drawRemoval, initRemoval } from '../remove-accounts.js';
import { avatar, byId, chip, countdown, drawNextTurn, empty, errorText, feedback, h, icon, nameLine, renderList, setDisabled, setText, showFailure, showMessage, toast, withAccount, withBusy } from '../ui.js';

const RESULTS_STAY_S = 180; // long enough to correct the tokens with the reasons in view
let mode = 'one';
let picker = null;
let connectResults = [];

const linesOf = (text) => text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
// One token per line, optionally as "name | token".
function accountIn(line) {
  const at = line.lastIndexOf('|');
  return at < 0 ? { token: line } : { name: line.slice(0, at).trim(), token: line.slice(at + 1).trim() };
}
const reload = () => Promise.all([loadSnapshot(), loadCatalog()]).catch(() => {});
function limitNote(answer) {
  if (answer.limitReached && answer.limitMessage) toast(serverText(answer.limitMessage), 'error');
}

async function connectOne() {
  const note = byId('connectFeedback');
  const input = byId('tokenInput');
  const token = input.value.trim();
  if (!token) { feedback(note, t('accounts.tokenMissing'), 'error'); input.focus(); return; }
  feedback(note, t('accounts.connecting'), 'pending');
  try {
    const answer = await post('/api/discord/connect', { token, name: '' });
    const name = answer.nickname || answer.username || answer.name;
    input.value = '';
    feedback(note, t('accounts.connected', { account: name }), 'success');
    logActivity({ title: t('accounts.connectedTitle'), detail: name, tone: 'success', account: answer.name });
    limitNote(answer);
    await reload();
  } catch (error) { showFailure(note, t('accounts.connectFailed'), errorText(error)); }
}

// Tokens that did not connect stay in the box so that they can be tried again.
async function connectMany() {
  const note = byId('connectFeedback');
  const input = byId('tokensInput');
  const lines = linesOf(input.value);
  connectResults = [];
  if (!lines.length) { feedback(note, t('accounts.tokenMissing'), 'error'); input.focus(); return; }
  feedback(note, t('accounts.connectingMany', { count: count(lines.length, 'account') }), 'pending');
  refresh();
  try {
    const answer = await post('/api/discord/connect-bulk', { accounts: lines.map(accountIn) });
    const results = answer.results || [];
    connectResults = results.map((result, index) => ({ index, ok: !!result.ok, name: result.name || '', error: result.error || '' }));
    const left = lines.filter((_, index) => !results[index]?.ok);
    const connected = lines.length - left.length;
    input.value = left.join('\n');
    const reasons = new Set(connectResults.filter(({ ok }) => !ok).map(({ error }) => serverText(error)));
    if (left.length) feedback(note, t('accounts.connectedPartly', { connected, left: left.length }), 'error', RESULTS_STAY_S);
    else feedback(note, t('accounts.connectedMany', { count: count(connected, 'account') }), 'success');
    logActivity({ title: t('accounts.connectedTitle'), detail: [count(connected, 'account'), ...reasons].join(' — '), tone: left.length ? 'warn' : 'success' });
    limitNote(answer);
    await reload();
  } catch (error) { showFailure(note, t('accounts.connectFailed'), errorText(error)); }
}

// --- Joining a server ------------------------------------------------------
function inviteAndAccounts() {
  const input = byId('inviteInput');
  const inviteUrl = input.value.trim();
  if (!inviteUrl) { feedback(byId('joinFeedback'), t('join.inviteMissing'), 'error'); input.focus(); return null; }
  return { inviteUrl, accounts: picker.value() };
}

async function checkMembership() {
  const request = inviteAndAccounts();
  if (!request) return;
  const note = byId('joinFeedback');
  feedback(note, t('join.checking'), 'pending');
  try {
    const { results, summary } = await post('/api/ts/check-membership', request);
    await loadJoins();
    const unknown = results.filter((result) => !result.ok).map((result) => `${isolate(titleOf(result.name))}: ${serverText(result.error)}`);
    const text = t('join.checked', summary);
    if (unknown.length) showFailure(note, t('join.check'), `${text} — ${t('join.notChecked', { accounts: list(unknown) })}`);
    else feedback(note, text, 'success');
  } catch (error) { showFailure(note, t('join.check'), errorText(error)); }
}

// The accounts join on the server, one after another; the page only follows.
async function joinServer() {
  const request = inviteAndAccounts();
  if (!request) return;
  const note = byId('joinFeedback');
  const postJoin = { acceptRules: byId('postJoinRules').checked, applyTag: byId('postJoinTag').checked };
  feedback(note, t('join.starting'), 'pending');
  try {
    await post('/api/ts/join-server-bulk', { ...request, postJoin, cooldownSeconds: cooldownSeconds(), background: true });
    await loadJoins();
    feedback(note);
    accounts.render();
    byId('joinRun').scrollIntoView({ block: 'nearest' });
  } catch (error) { showFailure(note, t('join.title'), errorText(error)); }
}
async function stopJoining() {
  try { await post('/api/ts/joins/stop'); } catch (error) { toast(errorText(error), 'error'); }
}
async function clearJoins() {
  try {
    await post('/api/ts/joins/clear');
    await loadJoins();
    feedback(byId('joinFeedback'));
  } catch (error) { toast(errorText(error), 'error'); }
}

// Counted from the list, so that an approval that comes later is in it too.
function runSummary(run) {
  const statuses = [...store.joins.values()].filter((join) => join.runId === run.id).map(statusOf);
  const number = (status) => statuses.filter((item) => item === status).length;
  const totals = ['done', 'guest', 'already', 'unfinished', 'pending', 'failed'].filter((status) => number(status));
  const left = number('stopped');
  return {
    text: [
      isolate(run.guild.name),
      ...totals.map((status) => t(`join.total.${status}`, { number: number(status) })),
      left && t('join.stopped', { count: count(left, 'account') }),
    ].filter(Boolean).join(' — '),
    tone: number('failed') ? 'error' : left || ['guest', 'unfinished', 'pending'].some(number) ? 'warn' : 'success',
  };
}
function drawRun() {
  const run = store.joinRun;
  byId('joinRun').hidden = !run;
  if (!run) return;
  const { text, tone } = run.active
    ? { text: t(run.stopping ? 'join.stopping' : run.nextAt ? 'queue.next' : 'join.progress', { account: titleOf(run.current || ''), server: run.guild.name, index: run.done + 1, total: run.total }), tone: 'pending' }
    : runSummary(run);
  showMessage(byId('joinStatus'), text, tone);
  drawNextTurn(byId('joinNext'), run);
  byId('joinBar').hidden = !run.active;
  byId('joinBar').max = run.total;
  byId('joinBar').value = run.done;
  byId('joinStopButton').hidden = !run.active;
  setDisabled(byId('joinStopButton'), run.stopping);
}

const MAIN_STEPS = ['invite', 'join', 'member'];
const AFTER_STEPS = { tag: 'applyTag' }; // step → its name in what was asked for
const STEP_ICONS = { done: 'check', failed: 'alert', waiting: 'clock', skipped: 'info' };
const JOIN_TONES = { done: 'success', already: 'success', failed: 'error', guest: 'warn', unfinished: 'warn', pending: 'warn', running: 'gold' };
function statusOf({ status, needs, guest, alreadyJoined }) {
  if (needs === 'staff') return 'pending'; // Everything is sent, only the staff is missing.
  if (needs && (status === 'done' || status === 'pending')) return 'unfinished';
  if (status !== 'done') return status;
  return guest ? 'guest' : alreadyJoined ? 'already' : 'done';
}
// Every step of joining and how it stands: [step, state].
function stepsOf({ status, step, needs, alreadyJoined, wanted, postJoin }) {
  if (status === 'outside' || status === 'stopped') return [];
  const now = { waiting: 'idle', pending: 'waiting', done: needs ? 'waiting' : 'done' }[status] || status;
  // Whatever else happens between the invite and the membership belongs to joining.
  const at = MAIN_STEPS.includes(step) ? MAIN_STEPS.indexOf(step) : 1;
  const main = alreadyJoined ? [] : MAIN_STEPS.map((name, index) => [name, index < at ? 'done' : index > at ? 'idle' : now]);
  const after = Object.keys(AFTER_STEPS).filter((name) => wanted?.[AFTER_STEPS[name]])
    .map((name) => [name, postJoin?.[name]?.status || (status === 'done' ? 'running' : 'idle')]);
  return [...main, ...after];
}
const stepItem = ([step, state]) => h('li', { class: `is-${state}` },
  state === 'running' ? h('span', { class: 'spinner', 'aria-hidden': 'true' }) : STEP_ICONS[state] && icon(STEP_ICONS[state]),
  t(`join.step.${step}`), h('span', { class: 'sr-only' }, ` (${t(`join.state.${state}`)})`));

// Only the person can finish these, in the Discord app or website.
function discordLink({ status, guild, inviteCode }) {
  const inside = status === 'done';
  const address = inside ? `https://discord.com/channels/${encodeURIComponent(guild.id)}` : `https://discord.gg/${encodeURIComponent(inviteCode)}`;
  return h('a', { class: 'button small', href: address, target: '_blank', rel: 'noopener noreferrer' }, icon('link'), h('span', {}, t(inside ? 'join.openServer' : 'join.openInvite')));
}
function joinRow(join) {
  const status = statusOf(join);
  const steps = stepsOf(join);
  const left = Object.entries(join.postJoin || {}).filter(([step, result]) => step in AFTER_STEPS && result.status !== 'done');
  // Being a member needs no sentence, but what the account agreed to and answered does.
  const message = !['done', 'already'].includes(status) && serverText(join.message);
  const answered = [join.rulesAccepted && t('join.rulesAccepted'), ...(join.answers || []).map((item) => t('join.answered', item))].filter(Boolean);
  return h('div', { class: 'row join-row' },
    h('div', { class: 'row-who' }, avatar(findClient(join.account), join.account),
      h('span', { class: 'row-text' }, h('strong', {}, nameLine(titleOf(join.account))), join.guild && h('small', {}, nameLine(join.guild.name)))),
    steps.length > 0 && h('ol', { class: 'join-steps', 'aria-label': t('join.steps') }, steps.map(stepItem)),
    chip(t(`join.status.${status}`), JOIN_TONES[status]),
    message && h('p', { class: `row-${status === 'failed' ? 'problem' : 'info'}` }, message, join.retryAt && [' ', t('join.retryIn'), ' ', countdown(join.retryAt)]),
    answered.length > 0 && h('p', { class: 'row-info' }, answered.join(' · ')),
    (join.problems || []).map(({ step, text }) => h('p', { class: 'row-problem' }, `${t(`join.problem.${step}`)}: ${serverText(text)}`)),
    left.map(([step, result]) => h('p', { class: `row-${result.status === 'failed' ? 'problem' : 'info'}` }, `${t(`join.step.${step}`)}: ${serverText(result.message)}`)),
    (status === 'unfinished' || join.needs === 'byHand' || join.problems?.length > 0) && discordLink(join));
}

export const accounts = {
  init() {
    for (const tab of document.querySelectorAll('[data-connect-mode]')) {
      tab.addEventListener('click', () => { mode = tab.dataset.connectMode; feedback(byId('connectFeedback')); this.render(); });
    }
    byId('connectForm').addEventListener('submit', (event) => {
      event.preventDefault();
      withBusy(byId('connectButton'), mode === 'one' ? connectOne : connectMany).finally(refresh);
    });
    byId('tokensInput').addEventListener('input', (event) => {
      if (connectResults.length) event.stopPropagation(); // The reasons stay while the tokens are corrected.
      this.render();
    });
    initRemoval();
    initCooldown(byId('joinCooldown'));
    picker = createPicker(byId('joinAccounts'), { label: 'join.accounts', emptyText: 'common.noAccounts', onChange: () => this.render() });
    byId('joinForm').addEventListener('submit', (event) => {
      event.preventDefault();
      withBusy(byId('joinServerButton'), joinServer).finally(refresh);
    });
    const press = (id, action) => byId(id).addEventListener('click', (event) => withBusy(event.currentTarget, action).finally(refresh));
    press('membershipButton', checkMembership);
    press('joinStopButton', stopJoining);
    press('joinClearButton', clearJoins);
    on('join-finished', (run) => {
      const { text, tone } = runSummary(run);
      logActivity({ title: t('join.title'), detail: text, tone });
      if (byId('accounts').hidden) toast(`${t('join.title')}: ${text}`, tone);
    });
  },
  render() {
    for (const tab of document.querySelectorAll('[data-connect-mode]')) tab.setAttribute('aria-pressed', String(tab.dataset.connectMode === mode));
    byId('tokenField').hidden = mode !== 'one';
    byId('tokensField').hidden = mode !== 'many';
    const lines = linesOf(byId('tokensInput').value).length;
    setText(byId('connectButton').lastElementChild, mode === 'many' && lines ? t('accounts.connectCount', { count: count(lines, 'account') }) : t('accounts.connect'));
    drawRemoval();
    setText(byId('connectedCount'), t('accounts.connectedNow', { count: count(onlineClients().length, 'account') }));
    // They belong to the message above them and go away with it.
    renderList(byId('connectResults'), mode === 'many' && !byId('connectFeedback').hidden ? connectResults : [], {
      key: (result) => result.index,
      render: (result) => h('div', { class: `row is-${result.ok ? 'success' : 'error'}` },
        icon(result.ok ? 'check' : 'alert'),
        h('span', { class: 'row-text' }, h('strong', {}, result.ok ? nameLine(titleOf(result.name)) : t('accounts.tokenNumber', { number: result.index + 1 })), !result.ok && h('small', {}, serverText(result.error)))),
    });

    picker.setItems(accountItems(store.clients));
    drawCooldown(byId('joinCooldown'));
    const chosen = picker.value().length;
    setDisabled(byId('membershipButton'), !chosen);
    setDisabled(byId('joinServerButton'), !chosen || !!store.joinRun?.active);
    setText(byId('joinServerButton').lastElementChild, chosen ? t('join.joinCount', { count: count(chosen, 'account') }) : t('join.join'));
    drawRun();
    renderList(byId('joinList'), [...store.joins.values()], {
      key: (join) => join.account,
      signature: withAccount,
      render: joinRow,
      emptyNode: empty(t('join.empty')),
    });
    byId('joinClearButton').hidden = !store.joins.size || !!store.joinRun?.active;
  },
};
