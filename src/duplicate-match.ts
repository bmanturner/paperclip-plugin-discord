/**
 * Likely-duplicate matching for forum intake: a new post is compared with the
 * open posts in its forum, and with recent community triage tasks, by the words
 * they share. No model call; the result is only a suggestion for the liaison,
 * who decides.
 */

/** At most this many candidates are suggested. */
export const MAX_DUPLICATE_SUGGESTIONS = 3;
/** Dice similarity a candidate needs to be suggested. */
export const DUPLICATE_SCORE_THRESHOLD = 0.35;
/** A candidate must share at least this many distinct words, so one common word never matches. */
export const MIN_SHARED_WORDS = 2;

/**
 * Words that say nothing about which problem a post describes: English
 * function words, plus what every report in a bug or feature forum says.
 */
const STOP_WORDS = new Set(
  `a about above after again against all also am an and any anyone anything are as at be because been before being
  below between both but by can cannot could did do does doing done dont down during each else even ever every few
  for from further get gets getting got had has have having he her here hers him his how i id if im in into is isnt
  it its itll itself ive just keep let like me more most my myself no nor not now of off on once only or other our
  out over own please same she should so some still such than that thats the their them then there these they this
  those through to too under until up us very was wasnt way we were what when where whether which while who why will
  with wont would yet you your yours cant couldnt didnt doesnt arent hasnt havent shouldnt werent wouldnt
  app bug bugs feature features issue issues problem problems request requests help hello hey hi thanks thank
  thx pls plz work works working`.split(/\s+/),
);

/** Strip a plural, then an -ing or -ed ending, so "crashes", "crashed" and "crash" match. */
function stem(word: string): string {
  let w = word;
  if (w.length > 4 && w.endsWith("ies")) w = `${w.slice(0, -3)}y`;
  else if (w.length > 4 && /(?:s|x|z|ch|sh)es$/.test(w)) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
  if (w.length > 5 && w.endsWith("ing")) w = w.slice(0, -3);
  else if (w.length > 4 && w.endsWith("ed")) w = w.slice(0, -2);
  return w;
}

/** The distinct meaningful words of a post: lowercased, without punctuation, stop words or one-letter words. */
export function matchWords(text: string): Set<string> {
  const words = new Set<string>();
  const normalized = text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/https?:\/\/\S+/g, " ");
  for (const raw of normalized.split(/[^\p{L}\p{N}]+/u)) {
    if (raw.length < 2 || STOP_WORDS.has(raw)) continue;
    const word = stem(raw);
    if (word.length >= 2 && !STOP_WORDS.has(word)) words.add(word);
  }
  return words;
}

/** How alike two posts' words are (Dice, 0 to 1), or null when they share too few words to count. */
export function duplicateScore(a: ReadonlySet<string>, b: ReadonlySet<string>): number | null {
  if (a.size === 0 || b.size === 0) return null;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let shared = 0;
  for (const word of small) if (large.has(word)) shared += 1;
  if (shared < MIN_SHARED_WORDS) return null;
  return (2 * shared) / (a.size + b.size);
}

export interface DuplicateCandidate<T> {
  item: T;
  score: number;
}

/**
 * The candidates at or above the threshold, highest score first, at most `max`
 * (`MAX_DUPLICATE_SUGGESTIONS`). A candidate with `titleWords` is also scored
 * title against title (`postTitle`), and keeps the better score: a short
 * summary would otherwise score low against a long post.
 */
export function rankDuplicates<T>(
  post: ReadonlySet<string>,
  others: Iterable<{ item: T; words: ReadonlySet<string>; titleWords?: ReadonlySet<string> }>,
  postTitle?: ReadonlySet<string>,
  max = MAX_DUPLICATE_SUGGESTIONS,
): DuplicateCandidate<T>[] {
  const ranked: DuplicateCandidate<T>[] = [];
  for (const other of others) {
    const whole = duplicateScore(post, other.words);
    const titles = postTitle && other.titleWords ? duplicateScore(postTitle, other.titleWords) : null;
    const score = whole === null ? titles : titles === null ? whole : Math.max(whole, titles);
    if (score !== null && score >= DUPLICATE_SCORE_THRESHOLD) ranked.push({ item: other.item, score });
  }
  return ranked.sort((x, y) => y.score - x.score).slice(0, max);
}
