// TEMPORARY: an account writes a command, and the card shows whether it stays connected.
// The card is behind a button, and opens with the password of the backup. The key that
// the server gives for it is only here, so loading the page again closes the card.
// How to take this out again is said in server.js, above `runCommandTrial`.
import { accountTitle, api, guildList, onlineClients, post, refresh, store, titleOf } from './core.js';
import { alphabetical, formatDateTime, formatInterval, isolate, serverText, t } from './i18n.js';
import { fillMenu } from './menu.js';
import { byId, errorText, feedback, h, icon, openDialog, renderList, setDisabled, showMessage, withBusy } from './ui.js';

const TONES = { fine: 'success', left: 'error', leftEarlier: 'error', refusedEarlier: 'warn', refusedNow: 'warn', open: '' };
const chosen = { account: '', guildId: '', channelId: '' };
let texts = { guildId: '', list: [] }; // the text rooms of the chosen server
let key = ''; // while the card is open

function askPassword(problem = '') {
  byId('trialPassword').value = '';
  feedback(byId('trialLockFeedback'), problem, 'warn');
  openDialog(byId('trialDialog'));
}
async function unlock() {
  const field = byId('trialPassword');
  try {
    ({ key } = await post('/api/discord/commands/trial/open', { password: field.value }));
    field.value = '';
    drawTrial();
    byId('trialDialog').close();
    byId('trialAccount').focus();
  } catch (error) {
    feedback(byId('trialLockFeedback'), errorText(error), 'error');
    field.select();
  }
}

async function loadTextRooms() {
  const { guildId } = chosen;
  if (!guildId) return;
  try {
    const { channels } = await api(`/api/playing/channels?guildId=${encodeURIComponent(guildId)}`);
    if (guildId === chosen.guildId) texts = { guildId, list: channels || [] };
  } catch (error) { feedback(byId('trialFeedback'), errorText(error), 'error'); }
  refresh();
}
function menu(id, field, nothing, items) {
  if (!items.some(({ value }) => value === chosen[field])) chosen[field] = '';
  fillMenu(byId(id), [{ value: '', label: nothing, placeholder: true }, ...items], chosen[field]);
}
function stepRow({ key, ok, afterMs, detail }) {
  const [state, tone, sign] = ok ? ['yes', 'success', 'check'] : ok === null ? ['unknown', 'warn', 'info'] : ['no', 'error', 'close'];
  return h('div', { class: `row is-${tone}` }, icon(sign),
    h('span', { class: 'row-text' }, h('span', {}, t(`trial.${key}.${state}`, { time: formatInterval(Math.round((afterMs || 0) / 1000) * 1000) }))),
    detail && h('p', { class: 'row-info' }, serverText(detail)));
}
function statusOf(trial) {
  const account = titleOf(trial.account);
  if (!trial.running) return [t(`trial.result.${trial.result}`), TONES[trial.result]];
  const waits = trial.byHand && !trial.steps.some(({ key }) => key === 'written');
  return [t(waits ? 'trial.writeNow' : 'trial.watching', { account }), 'pending'];
}

export function drawTrial() {
  byId('trialLocked').hidden = !!key || store.login.role === 'client'; // Only the owner may do it.
  byId('trialForm').hidden = !key;
  if (!key) return;
  const { trial } = store.commands;
  const byHand = byId('trialByHand').checked;
  for (const part of document.querySelectorAll('[data-trial-tool]')) part.hidden = byHand;
  menu('trialAccount', 'account', t('trial.pickAccount'), alphabetical(onlineClients(), accountTitle).map((client) => ({ value: client.name, label: accountTitle(client) })));
  const guilds = guildList().filter(({ accounts }) => accounts.has(chosen.account));
  menu('trialGuild', 'guildId', t(guilds.length || !chosen.account ? 'voice.pickServer' : 'voice.noServers'), guilds.map(({ id, name }) => ({ value: id, label: name })));
  const rooms = texts.guildId === chosen.guildId ? texts.list.filter(({ accounts }) => accounts.includes(chosen.account)) : [];
  menu('trialChannel', 'channelId', t('playing.needRoom'), rooms.map(({ id, name }) => ({ value: id, label: `#${name}` })));
  setDisabled(byId('trialStart'), !chosen.account || (!byHand && !chosen.channelId));

  byId('trialOutcome').hidden = !trial;
  if (!trial) return;
  const [command] = (trial.command || '').split(' '); // `rot` without the numbers of its rooms
  byId('trialWhat').textContent = [titleOf(trial.account), command, formatDateTime(trial.at)].filter(Boolean).map(isolate).join(' · ');
  renderList(byId('trialSteps'), trial.steps, { key: ({ key }) => key, render: stepRow });
  showMessage(byId('trialResult'), ...statusOf(trial));
}
export function initTrial() {
  byId('trialOpen').addEventListener('click', () => askPassword());
  byId('trialLock').addEventListener('submit', (event) => { event.preventDefault(); withBusy(byId('trialUnlock'), unlock); });
  byId('trialClose').addEventListener('click', () => { key = ''; drawTrial(); byId('trialOpen').focus(); });
  // 'input' on a field itself comes before the form's own listener below.
  byId('trialAccount').addEventListener('input', ({ target }) => { chosen.account = target.value; });
  byId('trialGuild').addEventListener('input', ({ target }) => { chosen.guildId = target.value; chosen.channelId = ''; loadTextRooms(); });
  byId('trialChannel').addEventListener('input', ({ target }) => { chosen.channelId = target.value; });
  byId('trialForm').addEventListener('input', refresh);
  byId('trialForm').addEventListener('submit', (event) => {
    event.preventDefault();
    withBusy(byId('trialStart'), async () => {
      try {
        const request = byId('trialByHand').checked ? { byHand: true } : { channelId: chosen.channelId, command: byId('trialCommand').value };
        store.commands.trial = (await post('/api/discord/commands/trial', { key, account: chosen.account, ...request })).trial;
      } catch (error) {
        if (error.status === 403) askPassword(t('backup.expired'));
        else feedback(byId('trialFeedback'), errorText(error), 'error');
      }
    }).finally(refresh);
  });
}
