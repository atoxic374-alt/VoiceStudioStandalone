// One window for "which accounts?", used wherever an action needs that answer.
import { feedback, byId, errorText, openDialog, setDisabled, withBusy } from './ui.js';
import { t } from './i18n.js';
import { createPicker } from './picker.js';

let picker = null;
let request = null;

export function initChooser() {
  picker = createPicker(byId('chooserList'), { label: 'voice.accounts', emptyText: 'choose.nobody', onChange: draw });
  byId('chooserConfirm').addEventListener('click', (event) => withBusy(event.currentTarget, async () => {
    const current = request;
    try {
      await current.confirm(picker.value());
      if (request === current) byId('chooserDialog').close();
    } catch (error) { feedback(byId('chooserFeedback'), errorText(error), 'error'); }
  }).then(draw));
}
function draw() { setDisabled(byId('chooserConfirm'), !picker.value().length); }

// `load` returns the choices; `confirm(names)` does the work. An error keeps
// the window open with the reason.
export async function chooseAccounts({ title, text = '', action, danger = false, chooseAll = false, load, confirm }) {
  const current = { confirm };
  request = current;
  byId('chooserTitle').textContent = title;
  byId('chooserText').textContent = text;
  byId('chooserText').hidden = !text;
  byId('chooserConfirm').textContent = action;
  byId('chooserConfirm').className = `button ${danger ? 'danger' : 'primary'}`;
  picker.set([]);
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
