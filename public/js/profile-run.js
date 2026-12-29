// The change of texts that runs on the server, one account after another: how far it is,
// what became of every account, and the way back. It goes on when the page is closed.
import { logActivity } from './activity-log.js';
import { findClient, on, post, refresh, store, titleOf } from './core.js';
import { count, isolate, list, serverText, t } from './i18n.js';
import { cooldownSeconds } from './menu.js';
import { resultRow } from './operations.js';
import { button, byId, drawNextTurn, errorText, h, icon, renderList, setDisabled, setText, showFailure, showMessage, toast, withBusy } from './ui.js';

const nameOf = (field) => t(`nickname.tab.${field}`);
const titleOfRun = ({ fields }) => t('nickname.run.title', { what: list(fields.map(nameOf)) });

/** Changes are { account, field, text, guildId }; an empty text removes what is there. */
export async function startRun(changes) {
  try {
    const { run } = await post('/api/profile/texts/apply', { changes, cooldownSeconds: cooldownSeconds() });
    // The live events may have been faster than this answer.
    if (store.texts.run?.id !== run.id) Object.assign(store.texts, { run, results: [] });
    drawRun();
    byId('textRun').scrollIntoView({ block: 'nearest' });
  } catch (error) { showFailure(byId('nicknameFeedback'), t('nickname.title'), errorText(error)); }
}
async function stop() {
  try { await post('/api/profile/texts/stop'); } catch (error) { toast(errorText(error), 'error'); }
}
async function clear() {
  try { Object.assign(store.texts, await post('/api/profile/texts/clear')); } catch (error) { toast(errorText(error), 'error'); }
}
// Without knowing what was there before, there is nothing to put back. What the owner did in
// the Discord app cannot be put back from here either.
const replaced = () => store.texts.results.filter(({ ok, byHand, before, text }) => ok && !byHand && before !== undefined && before !== text);
const putBack = () => startRun(replaced().map(({ account, field, before, guildId }) => ({ account, field, text: before, guildId })));

// Where Discord wants a CAPTCHA, only the owner can go on, in the Discord app. The row follows
// by itself when Discord tells the account of the change; the button asks for the rest.
const waitsForOwner = () => store.texts.results.filter(({ needsOwner }) => needsOwner);
async function check() {
  try {
    Object.assign(store.texts, await post('/api/profile/texts/check'));
    const left = new Set(waitsForOwner().map(({ account }) => account)).size;
    if (left) toast(t('nickname.byHand.left', { count: count(left, 'account') }), 'warn');
    else toast(t('nickname.byHand.done'), 'success');
  } catch (error) { toast(errorText(error), 'error'); }
}
async function copy(text) {
  try { await navigator.clipboard.writeText(text); toast(t('nickname.copied'), 'success'); }
  catch { toast(t('nickname.copyFailed'), 'error'); } // A browser allows it only on HTTPS pages.
}

function describe({ field, ok, needsOwner, wanted, error, text, message }) {
  const what = nameOf(field);
  if (ok) return { what, tone: 'success', text: text ? isolate(text) : t('nickname.removed') };
  if (needsOwner) return { what, tone: 'warn', wanted, text: wanted ? t('nickname.byHand', { text: wanted }) : t('nickname.byHand.remove') };
  if (error) return { what, tone: 'error', text: serverText(error) };
  return { what, tone: 'pending', text: serverText(message) || t('nickname.running') };
}
/** How an account stands: its new text, or with several kinds what has changed and what has not. */
function stateOf(name, { active, current, nextAt, fields }) {
  const isNow = active && !nextAt && current === name;
  const answers = store.texts.results.filter(({ account }) => account === name).map(describe);
  if (!answers.length) {
    if (isNow) return { tone: 'pending', text: t('nickname.running') };
    return { tone: active ? 'idle' : 'info', text: t(active ? 'join.status.waiting' : 'join.status.stopped') };
  }
  const byHand = answers.filter(({ tone }) => tone === 'warn').map(({ what, wanted }) => ({ what, wanted }));
  if (fields.length === 1) return { tone: answers[0].tone, text: answers[0].text, byHand };
  const changed = answers.filter(({ tone }) => tone === 'success');
  const failed = answers.filter(({ tone }) => tone === 'error');
  const left = answers.filter(({ tone }) => tone === 'warn');
  return {
    tone: isNow ? 'pending' : failed.length ? 'error' : left.length ? 'warn' : 'success',
    byHand,
    text: [
      changed.length && t('nickname.changed', { what: list(changed.map(({ what }) => what)) }),
      ...[...failed, ...left].map(({ what, text }) => `${what}: ${text}`),
      isNow && (answers.find(({ tone }) => tone === 'pending')?.text || t('nickname.running')),
    ].filter(Boolean).join(' — '),
  };
}
const rowsOf = (run) => run.accounts.map((name) => ({ name, ...stateOf(name, run) }));
function runRow(row) {
  const node = resultRow(row);
  if (row.byHand?.length) {
    node.append(h('div', { class: 'row-actions' },
      row.byHand.filter(({ wanted }) => wanted).map(({ what, wanted }) => button(t('nickname.copy', { what }), { icon: 'copy', tone: 'small', onclick: () => copy(wanted) })),
      h('a', { class: 'button small', href: 'https://discord.com/channels/@me', target: '_blank', rel: 'noopener noreferrer' }, icon('link'), h('span', {}, t('nickname.openDiscord')))));
  }
  return node;
}
function summaryOf(run) {
  if (run.active) {
    const key = run.stopping ? 'nickname.run.stopping' : run.nextAt ? 'queue.next' : 'nickname.run.progress';
    return { tone: 'pending', text: t(key, { account: titleOf(run.current || ''), index: Math.min(run.done + 1, run.total), total: run.total }) };
  }
  const tones = rowsOf(run).map(({ tone }) => tone);
  const [passed, failed, byHand, left] = ['success', 'error', 'warn', 'info'].map((tone) => tones.filter((item) => item === tone).length);
  return {
    tone: failed ? 'error' : byHand || left ? 'warn' : 'success',
    text: [
      passed && !failed && t('operation.allDone', { count: count(passed, 'account') }),
      failed && (passed ? t('operation.partly', { passed, failed }) : t('operation.noneDone')),
      byHand && t('nickname.run.byHand', { count: count(byHand, 'account') }),
      left && t('nickname.run.stopped', { count: count(left, 'account') }),
    ].filter(Boolean).join(' — '),
  };
}

export function initRun() {
  const press = (id, action) => byId(id).addEventListener('click', (event) => withBusy(event.currentTarget, action).finally(refresh));
  press('textRunStop', stop);
  press('textRunCheck', check);
  press('textRunUndo', putBack);
  press('textRunClear', clear);
  on('texts-finished', (run) => {
    const title = titleOfRun(run);
    for (const { name, tone, text } of rowsOf(run)) logActivity({ title, detail: text, tone, account: name });
    const { tone, text } = summaryOf(run);
    if (!byId('textRun').offsetParent) toast(`${title}: ${text}`, tone); // It cannot be seen right now.
  });
}
export function drawRun() {
  const { run } = store.texts;
  byId('textRun').hidden = !run?.accounts.length;
  if (!run) return;
  const { text, tone } = summaryOf(run);
  showMessage(byId('textRunStatus'), text, tone);
  drawNextTurn(byId('textRunNext'), run);
  byId('textRunBar').hidden = !run.active;
  byId('textRunBar').max = run.total;
  byId('textRunBar').value = run.done;
  byId('textRunStop').hidden = !run.active;
  setDisabled(byId('textRunStop'), run.stopping);
  renderList(byId('textRunRows'), rowsOf(run), {
    key: ({ name }) => name,
    signature: (row) => JSON.stringify([row, titleOf(row.name), findClient(row.name)?.avatar]),
    render: runRow,
  });
  byId('textRunDone').hidden = run.active;
  byId('textRunCheck').hidden = !waitsForOwner().length;
  const accounts = new Set(replaced().map(({ account }) => account)).size;
  byId('textRunUndo').hidden = !accounts;
  setText(byId('textRunUndo').lastElementChild, t('nickname.undo', { count: count(accounts, 'account') }));
}
