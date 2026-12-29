// Where the new nicknames, bios and statuses come from: the owner's own list, names
// that are made up here, or known quotes. Nothing in this file touches the page.
import { QUOTES } from './quotes.js';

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
const NICKNAMES = {
  first: [...WORDS, ...NAMES, ...LETTERS.map((letter) => `Only ${letter}`)],
  // For many accounts: only when `first` has nothing left.
  more: () => [...[...WORDS, ...NAMES].map((word) => `Only ${word}`), ...WORDS.flatMap((word) => LETTERS.map((letter) => `${word} ${letter}`))],
};
/** What a bio or a status can be made of. */
export const KINDS = Object.keys(QUOTES);
export const quotesOf = (kinds) => kinds.flatMap((kind) => QUOTES[kind]);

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
function invent({ first, more = () => [] }, number, avoid) {
  const used = new Set(avoid.map((text) => text.toLowerCase()));
  const free = (texts) => shuffled(texts.filter((text) => !used.has(text.toLowerCase())));
  const texts = free(first);
  if (texts.length < number) texts.push(...free(more()));
  while (texts.length < number) texts.push(...shuffled(first));
  return texts.slice(0, number);
}

/**
 * New texts for `number` accounts. `own` is what the owner chose from the list. Without
 * it a nickname is made up, and a bio or status is a quote of one of the `kinds`. `given`
 * stands in the other rows already, and `taken` is what accounts show now: a new text is
 * another one, as long as there are any left.
 */
export function suggestTexts(field, number, { own = [], kinds = KINDS, given = [], taken = [] } = {}) {
  if (own.length) return deal(own, number, given);
  return invent(field === 'nickname' ? NICKNAMES : { first: quotesOf(kinds) }, number, [...given, ...taken]);
}
