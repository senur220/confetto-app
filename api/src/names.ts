/** Words of a name, made comparable: lower case, diacritics removed, anything that is not a letter or digit is a separator. */
export function nameWords(s: string): string[] {
  return s
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/**
 * The typed name matches the holder when every word of the shorter name is among the words of the longer one (any order),
 * and the shorter name has at least two words, or exactly as many words as the holder (a one-word holder).
 */
export function namesMatch(typed: string, holder: string): boolean {
  const a = nameWords(typed);
  const h = nameWords(holder);
  const [short, long] = a.length <= h.length ? [a, h] : [h, a];
  if (!short.length || !short.every((w) => long.includes(w))) return false;
  return short.length >= 2 || short.length === h.length;
}
