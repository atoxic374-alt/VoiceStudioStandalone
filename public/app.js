// Starts the page: login, sections, theme and language.
import { initChooser } from './js/choose.js';
import { emit, on, onlineClients, post, refresh, roomName, setLoginHandler, store } from './js/core.js';
import { applyTranslations, count, getLanguage, ltr, serverText, setLanguage, t } from './js/i18n.js';
import { connectLive, keepFresh, loadAll } from './js/live.js';
import { accounts } from './js/sections/accounts.js';
import { activity } from './js/sections/activity.js';
import { automation } from './js/sections/automation.js';
import { commands } from './js/sections/commands.js';
import { dashboard } from './js/sections/dashboard.js';
import { playing } from './js/sections/playing.js';
import { profile } from './js/sections/profile.js';
import { resources } from './js/sections/resources.js';
import { voice } from './js/sections/voice.js';
import { byId, countdown, errorText, feedback, forgetDrawn, h, icon, initDialogs, renderList, setText, startCountdowns, toast, withBusy } from './js/ui.js';

const sections = { dashboard, accounts, profile, voice, automation, playing, commands, activity, resources };
let current = '';

// --- Sections --------------------------------------------------------------
function openSection() {
  const wanted = location.hash.slice(1);
  const next = Object.hasOwn(sections, wanted) ? wanted : current || 'dashboard';
  if (next === current) return;
  if (current) sections[current].hide?.();
  current = next;
  for (const name of Object.keys(sections)) byId(name).hidden = name !== next;
  for (const link of document.querySelectorAll('.nav a')) {
    if (link.hash !== `#${next}`) { link.removeAttribute('aria-current'); continue; }
    link.setAttribute('aria-current', 'page');
    link.scrollIntoView({ block: 'nearest', inline: 'center' });
  }
  window.scrollTo(0, 0);
  sections[next].show?.();
  emit('render');
}

// While the `time` command holds the accounts in one room, the server refuses
// to move them. That has to be known in every section, before trying it.
function drawTimedRoom() {
  const { timedRoom } = store.commands;
  const notices = timedRoom ? [{ accounts: timedRoom.accounts.length, room: roomName(timedRoom.guildId, timedRoom.channelId), endsAt: timedRoom.endsAt }] : [];
  renderList(byId('notices'), notices, {
    key: () => 'time',
    render: ({ accounts: held, room, endsAt }) => h('div', { class: 'notice' }, icon('clock'),
      h('p', {}, t('timed.notice', { count: count(held, 'account'), room })),
      h('span', { class: 'notice-time' }, t('timed.left'), ' ', countdown(endsAt))),
  });
}

function drawShell() {
  const title = current[0].toUpperCase() + current.slice(1);
  setText(byId('sectionTitle'), title);
  setText(byId('sectionNote'), t(`section.${current}`));
  document.title = `${title} — Voice Studio`;
  const live = byId('liveState');
  live.dataset.state = store.live;
  setText(live.lastElementChild, t(`shell.${store.live}`));
  byId('logoutButton').hidden = !store.login.required || !store.login.authenticated;
  drawTimedRoom();
  const online = onlineClients();
  const counts = {
    accounts: online.length,
    rooms: online.filter((client) => client.voice).length,
    tasks: store.rotations.length + store.cycles.length,
    playing: store.playing.filter((session) => session.active).length,
  };
  for (const node of document.querySelectorAll('[data-count]')) {
    node.hidden = !counts[node.dataset.count];
    setText(node, ltr(counts[node.dataset.count]));
  }
}

// --- Theme and language ----------------------------------------------------
function showTheme() {
  const light = document.documentElement.classList.contains('light-theme');
  const toggle = byId('themeButton');
  toggle.replaceChildren(icon(light ? 'moon' : 'sun'));
  toggle.title = t(light ? 'shell.toDark' : 'shell.toLight');
  toggle.setAttribute('aria-label', toggle.title);
  document.querySelector('meta[name="theme-color"]').content = light ? '#f6f3ed' : '#0b0a09';
}
function toggleTheme() {
  const light = document.documentElement.classList.toggle('light-theme');
  try { localStorage.setItem('voice-theme', light ? 'light' : 'dark'); } catch {}
  showTheme();
}
function showLanguage() {
  const english = getLanguage() === 'en';
  document.documentElement.lang = english ? 'en' : 'ar';
  document.documentElement.dir = english ? 'ltr' : 'rtl';
  const toggle = byId('languageButton');
  toggle.textContent = english ? 'ع' : 'EN';
  toggle.title = t(english ? 'shell.toArabic' : 'shell.toEnglish');
  toggle.setAttribute('aria-label', toggle.title);
  applyTranslations();
  showTheme();
}
function toggleLanguage() {
  setLanguage(getLanguage() === 'en' ? 'ar' : 'en');
  showLanguage();
  forgetDrawn();
  emit('render');
}

// --- Login -----------------------------------------------------------------
async function logIn(password) {
  if (!password) return t('login.missing');
  try {
    const response = await fetch('/api/auth', {
      method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Voice-Studio': '1' }, body: JSON.stringify({ password }),
    });
    const answer = await response.json().catch(() => ({}));
    if (!response.ok || answer.success === false) return serverText(answer.error) || t('error.http', { status: response.status });
    const status = await fetch('/api/auth/status', { credentials: 'same-origin', cache: 'no-store' });
    store.login = await status.json();
    refresh();
    return store.login.authenticated ? '' : t('login.noCookie');
  } catch { return t('error.network'); }
}
async function logOut() {
  try {
    await post('/api/auth/logout');
    location.reload();
  } catch (error) { toast(errorText(error), 'error'); }
}

// Requests that were refused wait for the same login and then continue.
let login = null;
function askForLogin() {
  login ||= new Promise((resolve) => {
    const dialog = byId('loginDialog');
    const input = byId('loginPassword');
    const note = byId('loginFeedback');
    let finished = false;
    input.value = '';
    feedback(note);
    byId('loginForm').onsubmit = (event) => {
      event.preventDefault();
      withBusy(byId('loginButton'), async () => {
        feedback(note, t('login.checking'), 'pending');
        const problem = await logIn(input.value);
        if (problem) { feedback(note, problem, 'error'); input.select(); return; }
        finished = true;
        dialog.close();
        resolve();
      });
    };
    // Without a login there is nothing to go back to.
    dialog.onclose = () => { if (!finished) dialog.showModal(); };
    dialog.showModal();
    input.focus();
  }).finally(() => { login = null; });
  return login;
}

async function start() {
  setLoginHandler(askForLogin);
  showLanguage();
  initDialogs();
  initChooser();
  for (const section of Object.values(sections)) section.init();
  on('render', () => { drawShell(); sections[current].render(); });
  byId('themeButton').addEventListener('click', toggleTheme);
  byId('languageButton').addEventListener('click', toggleLanguage);
  byId('logoutButton').addEventListener('click', (event) => withBusy(event.currentTarget, logOut));
  document.querySelector('.skip-link').addEventListener('click', (event) => { event.preventDefault(); byId('main').focus(); });
  window.addEventListener('hashchange', openSection);
  openSection();
  startCountdowns();
  try { await loadAll(); } catch (error) { toast(errorText(error), 'error'); }
  refresh();
  connectLive();
  keepFresh();
}

start();
