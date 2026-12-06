// Pure game helpers (mirrors scripts/lib/mastermind.mjs).
export const PEGS = 4;
export const COLORS = 8;
export const MAX_GUESSES = 10;

export function score(code, guess) {
  let exact = 0;
  const cc = new Array(COLORS).fill(0);
  const gc = new Array(COLORS).fill(0);
  for (let i = 0; i < PEGS; i++) {
    if (code[i] === guess[i]) exact++;
    cc[code[i]]++;
    gc[guess[i]]++;
  }
  let total = 0;
  for (let c = 0; c < COLORS; c++) total += Math.min(cc[c], gc[c]);
  return { exact, misplaced: total - exact };
}

let ALL;
export function allCodes() {
  if (ALL) return ALL;
  ALL = [];
  for (let n = 0; n < COLORS ** PEGS; n++) {
    const code = [];
    let x = n;
    for (let i = 0; i < PEGS; i++) {
      code.push(x % COLORS);
      x = Math.floor(x / COLORS);
    }
    ALL.push(code);
  }
  return ALL;
}

/** How many secret codes are still consistent with the clues so far. */
export function remaining(history) {
  return allCodes().filter((c) =>
    history.every(({ guess, exact, misplaced }) => {
      const s = score(c, guess);
      return s.exact === exact && s.misplaced === misplaced;
    }),
  ).length;
}
