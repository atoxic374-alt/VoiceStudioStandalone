// Where the new nicknames, bios and statuses come from: the owner's own list, or
// ideas that are made up here. Nothing in this file touches the page.

const WORDS = [
  'Majesty', 'Royal', 'Legacy', 'Eternal', 'Serenity', 'Destiny', 'Harmony', 'Victory', 'Noble', 'Prestige', 'Elegance', 'Infinity',
  'Mystic', 'Phantom', 'Shadow', 'Nova', 'Falcon', 'Titan', 'Eclipse', 'Orbit', 'Raven', 'Storm', 'Luna', 'Vortex', 'Aurora', 'Echo',
  'Ember', 'Frost', 'Horizon', 'Velvet', 'Onyx', 'Obsidian', 'Ivory', 'Crimson', 'Azure', 'Zenith', 'Nebula', 'Comet', 'Cosmos',
  'Solace', 'Haven', 'Mirage', 'Oasis', 'Amber', 'Jade', 'Sterling', 'Monarch', 'Regal', 'Empire', 'Dynasty', 'Sovereign', 'Paragon',
  'Cipher', 'Maverick', 'Whisper', 'Midnight', 'Twilight', 'Blaze', 'Viper', 'Ghost', 'Zero', 'Cobalt', 'Atlas', 'Orion', 'Phoenix',
  'Valor', 'Glory', 'Crown',
];
const NAMES = [
  'Mohammed', 'Ahmed', 'Abdullah', 'Khalid', 'Faisal', 'Sultan', 'Fahad', 'Saud', 'Turki', 'Nasser', 'Omar', 'Ali', 'Hassan', 'Yousef',
  'Ibrahim', 'Salman', 'Bandar', 'Majed', 'Rakan', 'Mishal', 'Nawaf', 'Talal', 'Saad', 'Waleed', 'Ziyad', 'Hamad', 'Tariq', 'Rayan',
  'Anas', 'Badr', 'Yazeed', 'Sami', 'Adel', 'Osama', 'Basel', 'Fares', 'Mansour', 'Meshari', 'Hazem', 'Karim',
];
const LETTERS = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'];
const BIOS = {
  en: [
    'Stay focused', 'Quiet, but present', 'Living one day at a time', 'Coffee first, then everything else', 'Dream big, move quietly',
    'Just here to vibe', 'Less talk, more action', 'Good things take time', 'Calm mind, clear goals', 'Here for good company',
    'Always learning', 'Keep it simple', 'Night owl', 'Music on, world off', 'Small steps, every day', 'Somewhere between games and sleep',
    'Making my own luck', 'No rush, no stress', 'Loyal to the few', 'Better every day',
  ],
  ar: [
    'هدوء وثقة', 'أحب التركيز والهدوء', 'نعيش اللحظة', 'القهوة أولًا', 'كل شيء في وقته', 'الصمت أحيانًا إجابة', 'خطوة كل يوم',
    'راحة البال أهم', 'القليل يكفي', 'أتعلم كل يوم', 'صحبة طيبة وسوالف', 'أحلام كبيرة وخطوات هادئة', 'بين السهر والقهوة',
    'البساطة أجمل', 'لا استعجال ولا قلق', 'أصنع حظي بنفسي', 'الوقت كفيل بكل شيء', 'اليوم أفضل من أمس', 'على راحتي دائمًا', 'القادم أجمل',
  ],
};
const STATUSES = {
  en: [
    'Busy building', 'Listening to music', 'Taking a break', 'Online and focused', 'In my zone', 'Be right back', 'Chilling',
    'Out for coffee', 'Deep focus', 'Half asleep', 'Good vibes only', 'Working on it', 'Gaming tonight', 'Just looking around',
    'Back later', 'Thinking', 'On the road', 'Studying', 'Weekend mode', 'Here and there',
  ],
  ar: [
    'مشغول الآن', 'في الاستراحة', 'أستمع للموسيقى', 'راجع بعد قليل', 'مع القهوة', 'مزاج رايق', 'أشتغل على شيء جديد', 'سهران',
    'وقت اللعب', 'في الطريق', 'أذاكر', 'هدوء تام', 'نص نايم', 'أفكر', 'موجود', 'إجازة', 'يوم جميل', 'على الهادي', 'بعيد عن الجوال', 'نرجع لكم',
  ],
};

// Two texts of one language in a line; both keep their reading order.
const pairs = (texts) => texts.flatMap((one) => texts.filter((other) => other !== one).map((other) => `${one} · ${other}`));
const phrases = ({ en, ar }) => ({ first: [...en, ...ar], more: () => [...pairs(en), ...pairs(ar)] });
// `more` is for many accounts: only when `first` has nothing left.
const IDEAS = {
  nickname: {
    first: [...WORDS, ...NAMES, ...LETTERS.map((letter) => `Only ${letter}`)],
    more: () => [...[...WORDS, ...NAMES].map((word) => `Only ${word}`), ...WORDS.flatMap((word) => LETTERS.map((letter) => `${word} ${letter}`))],
  },
  bio: phrases(BIOS),
  status: phrases(STATUSES),
};

function shuffled(texts) {
  const result = [...texts];
  for (let last = result.length - 1; last > 0; last -= 1) {
    const other = Math.floor(Math.random() * (last + 1));
    [result[last], result[other]] = [result[other], result[last]];
  }
  return result;
}
// A text comes again only when all the others had their turn.
function deal(own, number, given) {
  const times = new Map(own.map((text) => [text, 0]));
  const note = (text) => times.set(text, times.get(text) + 1);
  given.filter((text) => times.has(text)).forEach(note);
  return Array.from({ length: number }, () => {
    const least = Math.min(...times.values());
    const [text] = shuffled(own.filter((item) => times.get(item) === least));
    note(text);
    return text;
  });
}
function invent(field, number, avoid) {
  const used = new Set(avoid.map((text) => text.toLowerCase()));
  const free = (texts) => shuffled(texts.filter((text) => !used.has(text.toLowerCase())));
  const { first, more } = IDEAS[field];
  const texts = free(first);
  if (texts.length < number) texts.push(...free(more()));
  while (texts.length < number) texts.push(...shuffled(first));
  return texts.slice(0, number);
}

/**
 * New texts for `number` accounts. `own` is what the owner chose from the list; without
 * it the texts are made up. `given` stands in the other rows already, and `taken` is what
 * accounts show now: a made-up text is another one, as long as there are any left.
 */
export function suggestTexts(field, number, { own = [], given = [], taken = [] } = {}) {
  return own.length ? deal(own, number, given) : invent(field, number, [...given, ...taken]);
}
