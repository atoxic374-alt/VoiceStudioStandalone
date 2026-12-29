// Rooms and voice states, for exactly the accounts that are ticked.
import { accountStatus, accountTitle, findClient, guildList, modeOf, onlineClients, post, refresh, roomList, roomName, store, VOICE_MODES } from '../core.js';
import { chooseAccounts, chooseRooms } from '../choose.js';
import { count, isolate, list, ltr, t } from '../i18n.js';
import { loadMediaLog, loadSnapshot } from '../live.js';
import { drawMediaLog, initMediaLog } from '../media-log.js';
import { fillMenu } from '../menu.js';
import { applyVoiceState, describeResult, runOperation } from '../operations.js';
import { accountItems, createPicker } from '../picker.js';
import { canGather, openTimedRoom } from '../timed-room.js';
import { byId, errorText, setDisabled, setText, toast, withBusy } from '../ui.js';
import { leaveRoom } from './dashboard.js';

let accounts = null;
let rooms = null;
let guildId = '';

const whereabouts = (client) => (client.voice
  ? t('voice.inRoom', { room: client.voice.channelName, server: client.voice.guildName })
  : t(`status.${accountStatus(client)}`));

export function guildOptions(guilds, chosen, placeholder) {
  const label = (guild) => {
    const inside = chosen.filter((name) => guild.accounts.has(name)).length;
    return chosen.length && inside < chosen.length ? `${isolate(guild.name)} — ${ltr(`${inside} / ${chosen.length}`)}` : guild.name;
  };
  const option = (guild) => ({ value: guild.id, label: label(guild) });
  const mine = guilds.filter((guild) => !chosen.length || chosen.some((name) => guild.accounts.has(name)));
  const others = guilds.filter((guild) => !mine.includes(guild));
  return [
    { value: '', label: placeholder, placeholder: true },
    ...mine.map(option),
    ...(others.length ? [{ heading: t('voice.otherServers') }, ...others.map(option)] : []),
  ];
}

export function roomItems(guild, chosen) {
  const inRoom = (id) => store.clients.filter((client) => client.voice?.channelId === id).map(accountTitle);
  return roomList(guild, chosen.length ? chosen : null).map((room) => {
    const inside = inRoom(room.id);
    const full = room.userLimit > 0 && room.members >= room.userLimit;
    const reach = chosen.length > room.accounts.length;
    return {
      id: room.id,
      accounts: room.accounts, // who of the chosen ones may enter
      icon: 'volume',
      title: room.name,
      subtitle: inside.length ? t('voice.accountsInside', { accounts: list(inside.slice(0, 3)) + (inside.length > 3 ? ` +${inside.length - 3}` : '') }) : '',
      tags: [
        reach && { text: t('voice.reach', { some: room.accounts.length, all: chosen.length }), tone: 'warn' },
        { text: room.userLimit ? ltr(`${room.members} / ${room.userLimit}`) : ltr(room.members), tone: full ? 'error' : 'faint' },
      ].filter(Boolean),
    };
  });
}

const join = (chosen, channelId, path = '/api/voice/join') => runOperation({
  title: t('voice.joining', { room: roomList(guildId).find((room) => room.id === channelId)?.name || '' }),
  accounts: chosen,
  run: () => post(path, { accounts: chosen, guildId, channelId }),
});
const chosenInRooms = () => accounts.value().filter((name) => findClient(name)?.voice);
const applyMode = (mode) => {
  const chosen = chosenInRooms();
  return runOperation({
    title: t('voice.applying', { mode: t(`mode.${mode}`) }),
    accounts: chosen,
    run: (update) => applyVoiceState(chosen, VOICE_MODES[mode], update),
  });
};

const chooseLeavers = () => chooseAccounts({
  title: t('voice.leaveAllTitle'),
  text: t('voice.leaveAllText'),
  action: t('voice.leaveChosen'),
  danger: true,
  chooseAll: true,
  load: async () => {
    await loadSnapshot();
    return accountItems(store.clients.filter((client) => client.voice), { subtitle: whereabouts });
  },
  // The window with the results takes over from here.
  confirm: (chosen) => { leaveRoom(chosen).finally(refresh); },
});
const spread = (chosen, channelIds) => runOperation({
  title: t('voice.spreading', { count: count(channelIds.length, 'room') }),
  accounts: chosen,
  run: () => post('/api/voice/distribute-random', { accounts: chosen, guildId, channelIds }),
  // The one answer that is not the same for every account: its room.
  describe: (result) => {
    const row = describeResult(result);
    return row.tone === 'success' ? { ...row, text: roomName(guildId, result.channelId) } : row;
  },
});
function chooseSpread() {
  const chosen = accounts.value();
  chooseRooms({
    title: t('voice.spreadTitle'),
    text: t('voice.spreadText', { count: count(chosen.length, 'account') }),
    action: t('voice.spreadConfirm'),
    atLeast: 2,
    load: async () => roomItems(guildId, chosen),
    confirm: (channelIds) => { spread(chosen, channelIds).finally(refresh); },
  });
}

export const voice = {
  init() {
    accounts = createPicker(byId('voiceAccounts'), { label: 'voice.accounts', emptyText: 'common.noAccounts', onChange: () => this.render() });
    rooms = createPicker(byId('voiceRooms'), { multiple: false, noun: 'room', label: 'voice.room', searchText: 'voice.searchRooms', emptyText: () => (guildId ? 'voice.noRooms' : 'voice.serverFirst'), onChange: () => this.render() });
    byId('voiceGuild').addEventListener('input', (event) => { guildId = event.target.value; rooms.set([]); this.render(); });
    const press = (id, action) => byId(id).addEventListener('click', (event) => withBusy(event.currentTarget, action).finally(refresh));
    press('voiceJoin', () => join(accounts.value(), rooms.value()[0]));
    press('voiceJoinAll', () => join(onlineClients().map((client) => client.name), rooms.value()[0], '/api/voice/join-all'));
    press('voiceLeave', () => leaveRoom(accounts.value()));
    byId('voiceLeaveAll').addEventListener('click', chooseLeavers);
    byId('voiceSpread').addEventListener('click', chooseSpread);
    byId('voiceTimed').addEventListener('click', () => openTimedRoom({ guildId, channelId: rooms.value()[0] }));
    for (const node of document.querySelectorAll('[data-voice-mode]')) {
      node.addEventListener('click', () => withBusy(node, () => applyMode(node.dataset.voiceMode)).finally(refresh));
    }
    initMediaLog();
  },
  show() { loadMediaLog().catch((error) => toast(errorText(error), 'error')); },
  render() {
    accounts.setItems(accountItems(store.clients, { subtitle: whereabouts, tags: (client) => (client.voice ? [{ text: t(`mode.${modeOf(client.voice)}`), tone: `mode-${modeOf(client.voice)}` }] : []) }));
    const chosen = accounts.value();
    const guilds = guildList();
    // Start where the chosen account is now; after that the choice is the person's.
    if (!guildId) {
      const current = store.clients.find((client) => chosen.includes(client.name) && client.voice)?.voice.guildId;
      guildId = guilds.length === 1 ? guilds[0].id : current || '';
    }
    fillMenu(byId('voiceGuild'), guildOptions(guilds, chosen, t(guilds.length ? 'voice.pickServer' : 'voice.noServers')), guildId);
    rooms.setItems(guildId ? roomItems(guildId, chosen) : []);

    const [channelId] = rooms.value();
    const inRooms = store.clients.filter((client) => client.voice);
    const online = onlineClients().length;
    setDisabled(byId('voiceJoin'), !chosen.length || !channelId);
    setDisabled(byId('voiceJoinAll'), !channelId || !online);
    setDisabled(byId('voiceSpread'), !chosen.length || !guildId);
    setDisabled(byId('voiceLeave'), !inRooms.some((client) => chosen.includes(client.name)));
    setDisabled(byId('voiceLeaveAll'), !inRooms.length);
    setDisabled(byId('voiceTimed'), !canGather());
    setText(byId('voiceJoin').lastElementChild, chosen.length > 1 ? t('voice.joinCount', { count: count(chosen.length, 'account') }) : t('voice.join'));
    setText(byId('voiceJoinAll').lastElementChild, t('voice.joinAll', { count: count(online, 'account') }));
    const hint = !chosen.length ? t('voice.needAccounts') : !channelId ? t('voice.needRoom') : '';
    setText(byId('voiceHint'), hint);
    byId('voiceHint').hidden = !hint;

    const modes = chosenInRooms().map((name) => modeOf(findClient(name).voice));
    for (const node of document.querySelectorAll('[data-voice-mode]')) {
      const using = modes.filter((mode) => mode === node.dataset.voiceMode).length;
      setDisabled(node, !modes.length);
      node.setAttribute('aria-pressed', String(using > 0 && using === modes.length));
      setText(node.querySelector('.mode-count'), using && using < modes.length ? ltr(using) : '');
    }
    setText(byId('modeHint'), modes.length ? t('voice.modeFor', { count: count(modes.length, 'account') }) : t('voice.modeNeedsRoom'));
    drawMediaLog();
  },
};
