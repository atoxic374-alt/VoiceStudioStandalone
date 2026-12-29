// Server tags, and avatars and banners that change on a schedule.
import { logActivity } from '../activity-log.js';
import { api, on, post, refresh, store, titleOf } from '../core.js';
import { count, formatInterval, ltr, serverText, t } from '../i18n.js';
import { applyProfile, loadMedia, loadProfile } from '../live.js';
import { runOperation } from '../operations.js';
import { accountItems, createPicker } from '../picker.js';
import {
  accountHeading, byId, confirmAction, countdown, empty, errorText, feedback, guildIcon, h, icon, nameLine, renderList, setDisabled, setText, toast, withBusy,
} from '../ui.js';

const KINDS = ['avatars', 'banners'];
const UNITS = { minutes: 60_000, hours: 3_600_000, days: 86_400_000 };
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_REQUEST_BYTES = 15 * 1024 * 1024; // grows by a third as text; the server takes 25 MB
let picker = null;
let tags = null; // the last lookup: { accounts, list, unresolved, failed }
let mediaRequested = false;
let formEdited = false;
let formFilledFrom = '';

const nitroOf = (name) => store.nitro.get(name.toLocaleLowerCase());

// --- Accounts and Nitro ----------------------------------------------------
function accountTags(client) {
  const details = nitroOf(client.name);
  if (!details) return [];
  const paid = details.premiumType > 0;
  const shown = details.primaryGuild?.enabled && details.primaryGuild.tag;
  return [
    shown && { text: details.primaryGuild.tag, tone: 'gold' },
    { text: paid ? details.label || 'Nitro' : t('profile.noNitro'), tone: paid ? 'nitro' : 'faint' },
  ].filter(Boolean);
}
async function checkNitro() {
  const note = byId('profileFeedback');
  feedback(note, t('profile.checkingNitro'), 'pending');
  try {
    const { results = [], summary = {} } = await post('/api/profile/nitro/check', { accounts: picker.value(), force: true });
    for (const result of results) if (result.ok) store.nitro.set(result.name.toLocaleLowerCase(), result);
    const failed = results.filter((result) => !result.ok);
    const text = t('profile.nitroResult', { nitro: summary.nitro || 0, none: summary.noNitro || 0 });
    const errors = failed.map((result) => `${titleOf(result.name)}: ${serverText(result.error)}`).join(' — ');
    feedback(note, errors ? `${text} ${errors}` : text, failed.length ? 'error' : 'success');
  } catch (error) { feedback(note, errorText(error), 'error'); }
}

// --- Server tags -----------------------------------------------------------
async function findTags() {
  const accounts = picker.value();
  const note = byId('tagsFeedback');
  feedback(note, t('tags.searching', { count: count(accounts.length, 'account') }), 'pending');
  try {
    const answer = await post('/api/profile/tags/shared', { accounts });
    for (const { name, error, ...details } of answer.accountSummaries || []) {
      if (error) continue;
      const key = name.toLocaleLowerCase();
      store.nitro.set(key, { ...store.nitro.get(key), primaryGuild: details.primaryGuild || null, canSetBanner: details.canSetBanner, label: details.nitroLabel, premiumType: details.premiumType });
    }
    const failed = (answer.accountSummaries || []).filter((item) => item.error);
    tags = { accounts, list: [...(answer.sharedTags || []), ...(answer.otherTags || [])], unresolved: answer.unresolved || [] };
    const errors = failed.map((item) => `${titleOf(item.name)}: ${serverText(item.error)}`).join(' — ');
    feedback(note, errors || (tags.list.length ? '' : t('tags.none', { count: count(answer.sharedGuildCount || 0, 'server') })), errors ? 'error' : 'pending');
  } catch (error) { feedback(note, errorText(error), 'error'); }
}

const describeTag = (result) => {
  if (result.status === 'running') return { tone: 'pending', text: serverText(result.message) };
  return { tone: result.ok ? 'success' : 'error', text: serverText(result.error || result.message) };
};
async function changeTag(tag, accounts) {
  await runOperation({
    title: tag ? t('tags.applying', { tag: tag.tag }) : t('tags.removing'),
    accounts,
    describe: describeTag,
    run: async (update) => {
      const stop = on('tag-progress', (event) => update({ ...event, name: event.account }));
      try {
        const { results = [] } = await post('/api/profile/tags/apply', { accounts, guildId: tag?.guildId || null, enabled: !!tag });
        for (const result of results) {
          if (!result.ok) continue;
          const key = result.account.toLocaleLowerCase();
          store.nitro.set(key, { ...store.nitro.get(key), primaryGuild: result.primaryGuild || null });
        }
        return { results: results.map((result) => ({ ...result, name: result.account })) };
      } finally { stop(); }
    },
  });
  refresh();
}

function tagButton({ tag, members, chosen }) {
  return h('button', { type: 'button', class: 'tag-button', onclick: () => changeTag(tag, members) },
    guildIcon({ name: tag.guildName, icon: tag.badgeUrl || tag.guildIcon }),
    h('span', { class: 'row-text' }, h('strong', {}, nameLine(tag.tag)), h('small', {}, nameLine(tag.guildName))),
    h('span', { class: 'chip' }, chosen === members.length ? t('tags.all') : ltr(`${members.length} / ${chosen}`)));
}
function renderTags(chosen) {
  const known = tags && chosen.every((name) => tags.accounts.includes(name));
  const options = !tags || !chosen.length ? [] : tags.list
    .map((tag) => ({ tag, members: tag.members.filter((name) => chosen.includes(name)), chosen: chosen.length }))
    .filter((option) => option.members.length);
  const shared = options.filter((option) => option.members.length === chosen.length);
  const some = options.filter((option) => option.members.length < chosen.length);
  const list = { key: (option) => option.tag.guildId, render: tagButton };
  renderList(byId('tagsShared'), shared, { ...list, emptyNode: empty(tags && chosen.length ? t('tags.noShared') : t('tags.hint'), 'tag') });
  renderList(byId('tagsSome'), some, list);
  byId('tagsSomeGroup').hidden = !some.length;
  byId('tagsStale').hidden = !tags || known;
  byId('tagsUnresolved').hidden = !tags?.unresolved.length;
  setText(byId('tagsUnresolvedTitle'), t('tags.unresolved', { count: count(tags?.unresolved.length || 0, 'server') }));
  renderList(byId('tagsUnresolvedList'), tags?.unresolved || [], {
    key: (item) => item.guildId,
    render: (item) => h('li', {}, h('bdi', {}, item.guildName), ': ', serverText(item.error)),
  });
  setDisabled(byId('tagsButton'), !chosen.length);
  setDisabled(byId('tagRemoveButton'), !chosen.length);
  setText(byId('tagsButton').lastElementChild, t(tags ? 'tags.update' : 'tags.show'));
}

// --- Images ----------------------------------------------------------------
const readFile = (file) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve({ name: file.name, dataUrl: String(reader.result) });
  reader.onerror = () => reject(new Error(t('images.unreadable', { file: file.name })));
  reader.readAsDataURL(file);
});
function inBatches(files) {
  const batches = [];
  let size = Infinity;
  for (const file of files) {
    if (size + file.size > MAX_REQUEST_BYTES) { batches.push([]); size = 0; }
    batches.at(-1).push(file);
    size += file.size;
  }
  return batches;
}
async function upload(kind, files) {
  const note = byId('uploadFeedback');
  const bar = byId('uploadProgress');
  const rejected = [];
  const accepted = files.filter((file) => {
    if (!/^image\/(png|jpe?g|gif|webp)$/i.test(file.type)) rejected.push(t('images.badType', { file: file.name }));
    else if (file.size > MAX_IMAGE_BYTES) rejected.push(t('images.tooBig', { file: file.name }));
    else return true;
    return false;
  });
  let saved = 0;
  let sent = 0;
  bar.max = accepted.length || 1;
  bar.value = 0;
  bar.hidden = !accepted.length;
  try {
    for (const batch of inBatches(accepted)) {
      feedback(note, t('images.uploading', { done: sent, total: accepted.length }), 'pending');
      const answer = await post('/api/profile/media/upload', { kind, files: await Promise.all(batch.map(readFile)) });
      saved += answer.savedCount || 0;
      for (const item of answer.rejected || []) rejected.push(`${item.name}: ${serverText(item.error)}`);
      sent += batch.length;
      bar.value = sent;
    }
  } catch (error) { rejected.push(t('images.stopped', { left: accepted.length - sent, error: errorText(error) })); }
  bar.hidden = true;
  feedback(note, [t('images.saved', { count: count(saved, 'image') }), ...rejected].join(' — '), rejected.length ? 'error' : 'success');
  await loadMedia().catch((error) => toast(errorText(error), 'error'));
}
async function removeImage(kind, id) {
  try {
    await api(`/api/profile/media/${kind}/${encodeURIComponent(id)}`, { method: 'DELETE' });
    await loadMedia();
  } catch (error) { toast(errorText(error), 'error'); }
}
async function clearImages(kind) {
  const accepted = await confirmAction({ title: t(`images.clear.${kind}`), text: t('images.clearText'), action: t('images.clearAction') });
  if (!accepted) return;
  try {
    await post('/api/profile/media/clear', { kind });
    await loadMedia();
  } catch (error) { toast(errorText(error), 'error'); }
}
async function moreImages(kind) {
  const shown = store.media[kind];
  const page = Math.floor(shown.length / 60);
  const query = kind === 'avatars' ? `avatarPage=${page}` : `bannerPage=${page}`;
  try {
    const answer = await api(`/api/profile/media?limit=60&${query}`);
    const known = new Set(shown.map((item) => item.id));
    store.media = { ...store.media, [kind]: [...shown, ...(answer[kind] || []).filter((item) => !known.has(item.id))] };
  } catch (error) { toast(errorText(error), 'error'); }
}
function renderImages() {
  for (const kind of KINDS) {
    const images = store.media[kind];
    const total = store.media.counts[kind] || 0;
    setText(byId(`${kind}Count`), count(total, 'image'));
    renderList(byId(`${kind}Grid`), images, {
      key: (item) => item.id,
      render: (item) => h('div', { class: 'thumb' },
        h('img', { src: item.url, alt: item.originalName || '', loading: 'lazy' }),
        h('button', { type: 'button', class: 'icon-button', 'aria-label': t('images.remove', { file: item.originalName || '' }), onclick: () => removeImage(kind, item.id) }, icon('trash'))),
      emptyNode: empty(t(`images.none.${kind}`)),
    });
    byId(`${kind}Clear`).hidden = !total;
    byId(`${kind}More`).hidden = images.length >= total;
  }
}

// --- Schedule --------------------------------------------------------------
const intervalMs = () => Math.max(1, Number(byId('rotationValue').value) || 0) * UNITS[byId('rotationUnit').value];
function fillInterval(ms) {
  const unit = ['days', 'hours', 'minutes'].find((name) => ms % UNITS[name] === 0) || 'minutes';
  byId('rotationUnit').value = unit;
  byId('rotationValue').value = Math.max(1, Math.round(ms / UNITS[unit]));
}
// The form follows the schedule that is running until the person edits it.
function fillForm(rotation) {
  const mark = JSON.stringify([rotation.active, rotation.intervalMs, rotation.orderMode, rotation.applyAvatar, rotation.applyBanner, rotation.accounts]);
  if (!rotation.active || formEdited || mark === formFilledFrom) return;
  formFilledFrom = mark;
  fillInterval(rotation.intervalMs);
  byId('rotationOrder').value = rotation.orderMode;
  byId('rotationAvatar').checked = rotation.applyAvatar;
  byId('rotationBanner').checked = rotation.applyBanner;
  if (!picker.wanted().length) picker.set(rotation.accounts || []);
}
function scheduleProblem(chosen) {
  const avatar = byId('rotationAvatar').checked;
  const banner = byId('rotationBanner').checked;
  if (!chosen.length) return t('rotation.needAccounts');
  if (!avatar && !banner) return t('rotation.needKind');
  if (!((avatar && store.media.counts.avatars) || (banner && store.media.counts.banners))) return t('rotation.needImages');
  return '';
}
const schedule = () => ({
  accounts: picker.value(),
  orderMode: byId('rotationOrder').value,
  applyAvatar: byId('rotationAvatar').checked,
  applyBanner: byId('rotationBanner').checked,
});
async function rotationAction(path, body, message) {
  try {
    const answer = await post(path, body);
    formEdited = false;
    applyProfile(answer.snapshot);
    const failed = (answer.results || []).some((result) => !result.ok);
    const [text, tone] = failed ? [t('rotation.ranFailed'), 'error'] : [message, 'success'];
    toast(text, tone);
    logActivity({ title: t('rotation.title'), detail: text, tone });
  } catch (error) { toast(errorText(error), 'error'); }
}
function changeRow(result) {
  const parts = [
    result.avatarChanged && t('rotation.avatarChanged'),
    result.bannerChanged && t('rotation.bannerChanged'),
    result.bannerSkipped && t('rotation.bannerSkipped', { reason: serverText(result.bannerSkipReason) || t('profile.noNitro') }),
    result.captchaSolved && t('rotation.captchaSolved'),
    result.error && serverText(result.error),
  ].filter(Boolean);
  return h('div', { class: `row is-${result.ok ? 'success' : 'error'}` }, accountHeading(result.account), h('span', { class: 'row-note' }, parts.join(' · ') || t('rotation.noChange')), icon(result.ok ? 'check' : 'alert'));
}
function renderSchedule(chosen) {
  const rotation = store.profile || { active: false, accounts: [], remaining: {} };
  fillForm(rotation);
  const problem = scheduleProblem(chosen);
  setText(byId('rotationHint'), problem);
  byId('rotationHint').hidden = !problem;
  setDisabled(byId('rotationStart'), problem);
  setDisabled(byId('rotationRun'), problem || rotation.running);
  setDisabled(byId('rotationStop'), !rotation.active);
  setText(byId('rotationStart').lastElementChild, t(rotation.active ? 'rotation.save' : 'rotation.start'));
  for (const preset of document.querySelectorAll('[data-preset]')) {
    setText(preset, formatInterval(Number(preset.dataset.preset)));
    preset.setAttribute('aria-pressed', String(Number(preset.dataset.preset) === intervalMs()));
  }
  const status = byId('rotationStatus');
  const mark = JSON.stringify([rotation.active, rotation.running, rotation.nextAt, rotation.intervalMs, rotation.orderMode, rotation.accounts, rotation.remaining, t('rotation.title')]);
  if (status.renderMark !== mark) {
    status.renderMark = mark;
    status.className = `status-line ${rotation.active ? 'is-success' : ''}`.trim();
    status.replaceChildren(...(rotation.running ? [icon('rotate'), t('rotation.changing')]
      : rotation.active ? [icon('clock'), h('span', {},
        t('rotation.active', { interval: formatInterval(rotation.intervalMs), order: t(`rotation.order.${rotation.orderMode}`), count: count(rotation.accounts.length, 'account') }), ' ',
        t('rotation.next'), ' ', countdown(rotation.nextAt), '. ',
        t('rotation.remaining', { avatars: rotation.remaining?.avatars || 0, banners: rotation.remaining?.banners || 0 }))]
        : [icon('info'), t('rotation.stopped')]));
  }
  renderList(byId('rotationResults'), rotation.lastResults || [], { key: (result) => result.account, render: changeRow });
}

export const profile = {
  init() {
    picker = createPicker(byId('profileAccounts'), { label: 'profile.accounts', emptyText: 'common.noAccounts', onChange: () => this.render() });
    const press = (id, action) => byId(id).addEventListener('click', (event) => withBusy(event.currentTarget, action).finally(refresh));
    press('nitroButton', checkNitro);
    press('tagsButton', findTags);
    press('tagRemoveButton', () => changeTag(null, picker.value()));
    press('rotationStart', () => rotationAction('/api/profile/rotation/start', { ...schedule(), intervalMs: intervalMs(), runImmediately: !store.profile?.active }, t(store.profile?.active ? 'rotation.saved' : 'rotation.started')));
    press('rotationRun', () => rotationAction('/api/profile/rotation/run-now', schedule(), t('rotation.ran')));
    press('rotationStop', () => rotationAction('/api/profile/rotation/stop', {}, t('rotation.stoppedNow')));
    for (const kind of KINDS) {
      byId(`${kind}Input`).addEventListener('change', (event) => {
        const files = [...event.target.files];
        event.target.value = '';
        if (files.length) upload(kind, files);
      });
      byId(`${kind}Clear`).addEventListener('click', () => clearImages(kind));
      byId(`${kind}More`).addEventListener('click', () => moreImages(kind).finally(refresh));
    }
    byId('rotationForm').addEventListener('submit', (event) => event.preventDefault());
    byId('rotationForm').addEventListener('input', () => { formEdited = true; this.render(); });
    for (const preset of document.querySelectorAll('[data-preset]')) {
      preset.addEventListener('click', () => { formEdited = true; fillInterval(Number(preset.dataset.preset)); this.render(); });
    }
  },
  show() {
    loadProfile().catch(() => {});
    if (!mediaRequested) {
      mediaRequested = true;
      loadMedia().catch((error) => { mediaRequested = false; toast(errorText(error), 'error'); });
    }
  },
  render() {
    picker.setItems(accountItems(store.clients, { tags: accountTags }));
    const chosen = picker.value();
    setDisabled(byId('nitroButton'), !chosen.length);
    renderTags(chosen);
    renderImages();
    renderSchedule(chosen);
  },
};
