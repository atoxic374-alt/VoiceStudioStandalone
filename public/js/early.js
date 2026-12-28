// Runs before the first paint so that the saved theme and language do not flash.
try {
  const root = document.documentElement;
  if (localStorage.getItem('voice-theme') === 'light') root.classList.add('light-theme');
  if (localStorage.getItem('voice-language') === 'en') { root.lang = 'en'; root.dir = 'ltr'; }
} catch {}
