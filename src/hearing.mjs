// Hearing what was meant: speech comes back from Whisper spelled however it sounded
// ("Captain tabridge", "musicians" for Musicianist), so the ship matches by sound-alike,
// not by exact spelling.

/** Letters and digits only, lower case: "Coin-Op" and "coin op" are both "coinop". */
export const flat = (s) =>
  String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')

/** Edits (insert, delete, change a letter) from a to b. */
export function distance(a, b) {
  if (a === b) return 0
  if (!a.length) return b.length
  if (!b.length) return a.length
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const row = [i]
    for (let j = 1; j <= b.length; j++) row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    prev = row
  }
  return prev[b.length]
}

/** How many edits still count as the same word: none for short words, about one in four letters for long ones. */
const allowed = (len) => (len <= 3 ? 0 : len <= 5 ? 1 : Math.floor(len / 4))

/**
 * The name a heard word means, or null: an exact or starting match first, then the one
 * closest by sound-alike spelling, if it is close enough and clearly closer than the next.
 */
export function closest(word, names) {
  const w = flat(word)
  if (!w) return null
  const exact = names.find((n) => flat(n) === w)
  if (exact) return exact
  const starts = names.filter((n) => w.length >= 3 && flat(n).startsWith(w))
  if (starts.length === 1) return starts[0]
  const scored = names.map((n) => ({ n, d: distance(w, flat(n)) })).sort((a, b) => a.d - b.d)
  const best = scored[0]
  if (!best || best.d > allowed(Math.max(w.length, flat(best.n).length))) return null
  if (scored[1] && scored[1].d === best.d) return null // two names as close: do not guess
  return best.n
}

/** Wake phrases, as letters, and how Whisper tends to hear them. */
const WAKE = [
  { say: 'Captain to bridge', letters: 'captaintobridge' },
  { say: 'Captain to bridge', letters: 'captaintothebridge' },
  { say: 'Captain on bridge', letters: 'captainonbridge' },
  { say: 'Computer', letters: 'computer' }
]
// Real words that sound like "computer" but are not a call to the ship. Not "computers":
// Whisper writes "Computer, show…" as "Computer's show…" often enough.
const NOT_WAKE = new Set(['computing', 'computed', 'commute'])
// What people say before a wake word without meaning anything by it.
const FILLER = new Set(['hey', 'ok', 'okay', 'oh', 'uh', 'um', 'so', 'and', 'hi', 'yo', 'alright', 'right'])

/**
 * Whether what was said starts with a wake phrase, matched by sound ("Captain tabridge",
 * "compute her"), and what was said after it. Null when it does not.
 */
export function wakeOf(text) {
  const all = String(text || '').trim().split(/\s+/).filter(Boolean)
  // "Hey computer", "OK, captain to bridge": the filler is not part of the command.
  let skip = 0
  while (skip < 2 && skip < all.length - 1 && FILLER.has(flat(all[skip]))) skip++
  const tokens = all.slice(skip)
  let found = null
  for (let k = 1; k <= Math.min(5, tokens.length); k++) {
    const heard = flat(tokens.slice(0, k).join('')).replace(/s$/, (m) => (k === 1 && flat(tokens[0]).length === 9 ? '' : m)) // computer's
    if (!heard) continue
    if (k === 1 && NOT_WAKE.has(heard)) continue
    for (const w of WAKE) {
      // It starts where the phrase starts ("my computer…" is not a call); c and k sound the same.
      const sound = (ch) => (ch === 'k' ? 'c' : ch)
      if (sound(heard[0]) !== sound(w.letters[0])) continue
      const d = distance(heard, w.letters)
      // Closest wins, but a longer stretch nearly as close takes the whole phrase: "compute her"
      // is one call, not "compute" and then "her".
      if (d <= allowed(w.letters.length) && (!found || d < found.d || (k > found.k && d <= found.d + 1))) found = { k, d, wake: w.say }
    }
  }
  if (!found) return null
  const rest = tokens
    .slice(found.k)
    .join(' ')
    .replace(/^[\s,.:;!?-]+/, '')
    .trim()
  return { wake: found.wake, rest }
}
