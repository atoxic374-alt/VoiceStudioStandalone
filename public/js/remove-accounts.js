// Removing accounts for good. It cannot be undone, so the password comes first, each time.
import { logActivity } from './activity-log.js';
import { post, refresh, store, titleOf } from './core.js';
import { count, isolate, list, serverText, t } from './i18n.js';
import { loadSnapshot } from './live.js';
import { accountItems, createPicker } from './picker.js';
import { byId, confirmAction, errorText, feedback, openDialog, setDisabled, setText, toast, withBusy } from './ui.js';

const NAMES_SHOWN = 10;
let picker = null;
let openUntil = 0;

function lock(problem = '') {
  byId('removePassword').value = '';
  byId('removeLock').hidden = false;
  byId('removeContents').hidden = true;
  feedback(byId('removeLockFeedback'), problem, 'warn');
  feedback(byId('removeFeedback'));
}
async function unlock() {
  const field = byId('removePassword');
  try {
    const { openForMs } = await post('/api/accounts/removal/open', { password: field.value });
    openUntil = Date.now() + openForMs;
    field.value = '';
    byId('removeLock').hidden = true;
    byId('removeContents').hidden = false;
  } catch (error) {
    feedback(byId('removeLockFeedback'), errorText(error), 'error');
    field.select();
  }
}

async function remove() {
  if (Date.now() >= openUntil) { lock(t('backup.expired')); byId('removePassword').focus(); return; }
  const names = picker.value();
  const titles = names.map((name) => isolate(titleOf(name)));
  const agreed = await confirmAction({
    title: t('remove.confirm', { count: count(names.length, 'account') }),
    text: t('remove.confirmText', { accounts: list(names.length > NAMES_SHOWN ? [...titles.slice(0, NAMES_SHOWN), '…'] : titles) }),
    action: t('remove.action'),
  });
  if (!agreed) return;
  const note = byId('removeFeedback');
  try {
    const { results, saved } = await post('/api/accounts/removal', { accounts: names });
    const done = results.filter((result) => result.ok).map((result) => result.name);
    const failed = results.filter((result) => !result.ok);
    store.clients = store.clients.filter((client) => !done.includes(client.name));
    for (const account of done) logActivity({ title: t('event.accountRemoved'), tone: 'warn', account });
    loadSnapshot().catch(() => {});
    const problems = [
      ...failed.map(({ name, error }) => `${isolate(titleOf(name))}: ${serverText(error)}`),
      !saved && t('remove.notSaved'),
    ].filter(Boolean);
    const text = done.length ? t('remove.done', { count: count(done.length, 'account') }) : '';
    if (problems.length) { feedback(note, [text, ...problems].filter(Boolean).join(' — '), 'error'); return; }
    byId('removeDialog').close();
    toast(text, 'success');
  } catch (error) {
    if (error.status === 403) lock(errorText(error));
    else feedback(note, errorText(error), 'error');
  }
}

export function initRemoval() {
  picker = createPicker(byId('removeAccounts'), { label: 'profile.accounts', emptyText: 'choose.nobody', onChange: () => drawRemoval() });
  byId('removeOpen').addEventListener('click', () => { picker.set([]); lock(); drawRemoval(); openDialog(byId('removeDialog')); });
  byId('removeLock').addEventListener('submit', (event) => { event.preventDefault(); withBusy(byId('removeUnlock'), unlock).finally(refresh); });
  byId('removeConfirm').addEventListener('click', (event) => withBusy(event.currentTarget, remove).finally(refresh));
}
export function drawRemoval() {
  byId('removeOpen').hidden = store.login.role === 'client'; // Only the owner may do it.
  setDisabled(byId('removeOpen'), !store.clients.length);
  // Accounts that are not connected can be removed as well.
  picker.setItems(accountItems(store.clients).map((item) => ({ ...item, disabled: false, subtitle: item.disabled ? item.reason : item.subtitle })));
  const chosen = picker.value().length;
  setText(byId('removeConfirm').lastElementChild, chosen ? `${t('remove.action')} (${count(chosen, 'account')})` : t('remove.action'));
  setDisabled(byId('removeConfirm'), !chosen);
}
