// Which accounts have Nitro, and the server tag they show.
import { on, post, refresh, store, titleOf } from '../core.js';
import { count, ltr, serverText, t } from '../i18n.js';
import { loadProfile } from '../live.js';
import { runOperation } from '../operations.js';
import { accountItems, createPicker } from '../picker.js';
import { byId, empty, errorText, feedback, guildIcon, h, nameLine, renderList, setDisabled, setText, showFailure, withBusy } from '../ui.js';

let picker = null;
let tags = null; // the last lookup: { accounts, list, unresolved }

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
    if (errors) showFailure(note, t('profile.checkNitro'), `${text} ${errors}`);
    else feedback(note, text, 'success');
  } catch (error) { showFailure(note, t('profile.checkNitro'), errorText(error)); }
}

// --- Nickname, bio and status ----------------------------------------------
// Each box holds the values to pick from, one per line; an empty box means the
// server makes the values up.
const IDENTITY = {
  nickname: { box: 'identityPickNickname', pool: 'identityNicknames' },
  bio: { box: 'identityPickBio', pool: 'identityBios' },
  status: { box: 'identityPickStatus', pool: 'identityStatuses' },
};
const identityLines = (id) => byId(id).value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
const describeIdentity = (result) => {
  if (!result.ok) return { tone: 'error', text: serverText(result.error || result.message) };
  const text = Object.entries(result.values || {}).map(([field, value]) => `${t(`identity.${field}`)}: ${ltr(value)}`).join(' · ');
  return { tone: 'success', text };
};
async function applyIdentity() {
  const accounts = picker.value();
  const note = byId('identityFeedback');
  const fields = Object.keys(IDENTITY).filter((field) => byId(IDENTITY[field].box).checked);
  if (!fields.length) return showFailure(note, t('identity.title'), t('identity.pickOne'));
  const pools = Object.fromEntries(fields.map((field) => [field, identityLines(IDENTITY[field].pool)]));
  await runOperation({
    title: t('identity.applying'),
    accounts,
    describe: describeIdentity,
    run: async () => {
      const fieldFlags = Object.fromEntries(fields.map((field) => [field, true]));
      const { results = [] } = await post('/api/profile/identity/apply', { accounts, fields: fieldFlags, pools });
      return { results: results.map((result) => ({ ...result, name: result.account })) };
    },
  });
  refresh();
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
      store.nitro.set(key, { ...store.nitro.get(key), primaryGuild: details.primaryGuild || null, label: details.nitroLabel, premiumType: details.premiumType });
    }
    const failed = (answer.accountSummaries || []).filter((item) => item.error);
    tags = { accounts, list: [...(answer.sharedTags || []), ...(answer.otherTags || [])], unresolved: answer.unresolved || [] };
    const errors = failed.map((item) => `${titleOf(item.name)}: ${serverText(item.error)}`).join(' — ');
    if (errors) showFailure(note, t('tags.title'), errors);
    else feedback(note, tags.list.length ? '' : t('tags.none', { count: count(answer.sharedGuildCount || 0, 'server') }));
  } catch (error) { showFailure(note, t('tags.title'), errorText(error)); }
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

export const profile = {
  init() {
    picker = createPicker(byId('profileAccounts'), { label: 'profile.accounts', emptyText: 'common.noAccounts', onChange: () => this.render() });
    const press = (id, action) => byId(id).addEventListener('click', (event) => withBusy(event.currentTarget, action).finally(refresh));
    press('nitroButton', checkNitro);
    press('tagsButton', findTags);
    press('identityButton', applyIdentity);
    press('tagRemoveButton', () => changeTag(null, picker.value()));
  },
  show() { loadProfile().catch(() => {}); },
  render() {
    picker.setItems(accountItems(store.clients, { tags: accountTags }));
    const chosen = picker.value();
    setDisabled(byId('nitroButton'), !chosen.length);
    setDisabled(byId('identityButton'), !chosen.length);
    renderTags(chosen);
  },
};
