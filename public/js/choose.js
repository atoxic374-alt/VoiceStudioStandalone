// One window for "which accounts?" and "which rooms?", used wherever an action
// needs that answer.
import { feedback, byId, errorText, openDialog, setDisabled, withBusy } from './ui.js';
import { t } from './i18n.js';
import { createPicker } from './picker.js';

const KINDS = {
  accounts: { label: 'voice.accounts', emptyText: 'choose.nobody' },
  rooms: { noun: 'room', label: 'task.rooms', searchText: 'voice.searchRooms', emptyText: 'voice.noRooms' },
};
let picker = null;
let request = null;

export function initChooser() {
  byId('chooserConfirm').addEventListener('click', (event) => withBusy(event.currentTarget, async () => {
    const current = request;
    try {
      await current.confirm(picker.value());
      if (request === current) byId('chooserDialog').close();
    } catch (error) { feedback(byId('chooserFeedback'), errorText(error), 'error'); }
  }).then(draw));
}
function draw() { setDisabled(byId('chooserConfirm'), picker.value().length < request.atLeast); }

// `load` returns the choices; `confirm(ids)` does the work. An error keeps the
// window open with the reason.
async function choose(kind, { title, text = '', action, danger = false, chooseAll = false, atLeast = 1, load, confirm }) {
  const current = { confirm, atLeast };
  request = current;
  picker = createPicker(byId('chooserList'), { ...KINDS[kind], onChange: draw });
  byId('chooserTitle').textContent = title;
  byId('chooserText').textContent = text;
  byId('chooserText').hidden = !text;
  byId('chooserConfirm').textContent = action;
  byId('chooserConfirm').className = `button ${danger ? 'danger' : 'primary'}`;
  picker.setItems([]);
  draw();
  feedback(byId('chooserFeedback'), t('common.loading'), 'pending');
  openDialog(byId('chooserDialog'));
  try {
    const items = await load();
    if (request !== current) return;
    picker.setItems(items);
    if (chooseAll) picker.set(items.map((item) => item.id));
    feedback(byId('chooserFeedback'));
  } catch (error) {
    if (request === current) feedback(byId('chooserFeedback'), errorText(error), 'error');
  }
  draw();
}
export const chooseAccounts = (options) => choose('accounts', options);
export const chooseRooms = (options) => choose('rooms', options);
