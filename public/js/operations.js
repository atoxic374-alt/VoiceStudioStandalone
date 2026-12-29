// The window that follows an action account by account.
import { logActivity } from './activity-log.js';
import { api, on, post, titleOf } from './core.js';
import { alphabetical, count, formatDuration, serverText, t } from './i18n.js';
import { accountHeading, byId, errorText, h, icon, openDialog, renderList, toast } from './ui.js';

const CLOSE_AFTER_MS = 1400;
const TONE_ICONS = { success: 'check', error: 'alert', warn: 'clock', idle: 'clock', info: 'info' };
let current = null;

// What a result means to a person. `warn` keeps the window open, because there
// is something to know even though the action worked.
export function describeResult(result) {
  if (!result.ok) return { tone: 'error', text: serverText(result.error || result.reason) || t('operation.failed') };
  if (result.pendingGateway) return { tone: 'warn', text: t('operation.leaveQueued') };
  if (result.rotationNextAt) return { tone: 'warn', text: t('operation.rotationNext', { time: formatDuration(result.rotationNextAt - Date.now()) }) };
  if (result.alreadyLeft) return { tone: 'info', text: t('operation.notInRoom') };
  return { tone: 'success', text: t('operation.done') };
}

function summaryText(operation) {
  if (operation.error) return operation.error;
  const rows = [...operation.rows.values()];
  if (!operation.finished) return t('operation.running', { done: rows.filter((row) => row.tone !== 'pending').length, total: rows.length });
  const failed = rows.filter((row) => row.tone === 'error').length;
  const passed = rows.length - failed;
  if (!failed) return t('operation.allDone', { count: count(passed, 'account') });
  return passed ? t('operation.partly', { passed, failed }) : t('operation.noneDone');
}
function toneOf(operation) {
  if (operation.error || [...operation.rows.values()].some((row) => row.tone === 'error')) return 'error';
  return [...operation.rows.values()].some((row) => row.tone === 'warn') ? 'warn' : 'success';
}

/** What became of one account. */
export const resultRow = ({ name, tone, text }) => h('div', { class: `row operation-row is-${tone}` },
  accountHeading(name),
  h('span', { class: 'row-note' }, text),
  tone === 'pending' ? h('span', { class: 'spinner', 'aria-hidden': 'true' }) : icon(TONE_ICONS[tone]));
function draw() {
  const operation = current;
  if (!operation) return;
  const dialog = byId('operationDialog');
  dialog.dataset.state = operation.finished ? toneOf(operation) : 'running';
  byId('operationTitle').textContent = operation.title;
  byId('operationStatus').textContent = summaryText(operation);
  renderList(byId('operationRows'), [...operation.rows].map(([name, row]) => ({ name, ...row })), {
    key: (row) => row.name,
    render: resultRow,
  });
}

// run(update) does the work and returns `{ results }`; update(result) reports
// one account early. Returns true when every account succeeded.
export async function runOperation({ title, accounts, run, describe = describeResult }) {
  const operation = { title, finished: false, error: '', rows: new Map(alphabetical(accounts, titleOf).map((name) => [name, { tone: 'pending', text: t('operation.waiting') }])) };
  const dialog = byId('operationDialog');
  const update = (result) => {
    operation.rows.set(result.name, describe(result));
    if (current === operation) draw();
  };
  current = operation;
  draw();
  openDialog(dialog);
  try {
    const answer = await run(update);
    (answer?.results || []).forEach(update);
  } catch (error) {
    operation.error = errorText(error);
    (error.payload?.results || []).filter((result) => result?.name).forEach((result) => update({ ok: false, ...result }));
  }
  for (const [name, row] of operation.rows) {
    if (row.tone === 'pending') operation.rows.set(name, { tone: operation.error ? 'error' : 'info', text: operation.error || t('operation.noAnswer') });
  }
  operation.finished = true;
  for (const [account, row] of operation.rows) logActivity({ title, detail: row.text, tone: row.tone, account });
  const tone = toneOf(operation);
  if (current !== operation || !dialog.open) {
    toast(`${title}: ${summaryText(operation)}`, tone);
  } else {
    draw();
    if (tone === 'success') setTimeout(() => { if (current === operation) dialog.close(); }, CLOSE_AFTER_MS);
  }
  return tone !== 'error';
}

// Voice states are confirmed by Discord later; the answer arrives as a live
// event, or by asking for it when live updates are interrupted.
const stateOperations = new Map();
on('state-progress', ({ operationId, result }) => stateOperations.get(operationId)?.update(result));
on('state-completed', ({ operationId, results }) => stateOperations.get(operationId)?.finish({ results }));

export async function applyVoiceState(accounts, state, update) {
  const { operationId } = await post('/api/voice/state', { accounts, ...state });
  return new Promise((resolve, reject) => {
    let timer = null;
    const end = (action, value) => { clearTimeout(timer); stateOperations.delete(operationId); action(value); };
    const ask = async () => {
      try {
        const answer = await api(`/api/voice/state/operations/${encodeURIComponent(operationId)}`);
        if (!stateOperations.has(operationId)) return;
        if (!answer.pending) end(resolve, answer.result);
        else timer = setTimeout(ask, 2500);
      } catch (error) {
        if (!stateOperations.has(operationId)) return;
        if (error.status === 404) end(reject, error);
        else timer = setTimeout(ask, 5000);
      }
    };
    stateOperations.set(operationId, { update, finish: (result) => end(resolve, result) });
    timer = setTimeout(ask, 1500);
  });
}
