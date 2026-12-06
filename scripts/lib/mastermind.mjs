// Pure Mastermind helpers shared by the E2E script (the frontend has its own copy in src/).
export const PEGS = 4;
export const COLORS = 8;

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

export function allCodes() {
  const out = [];
  for (let n = 0; n < COLORS ** PEGS; n++) {
    const code = [];
    let x = n;
    for (let i = 0; i < PEGS; i++) {
      code.push(x % COLORS);
      x = Math.floor(x / COLORS);
    }
    out.push(code);
  }
  return out;
}

/** Codes still consistent with every (guess, clue) pair seen so far. */
export function consistent(history, pool = allCodes()) {
  return pool.filter((c) =>
    history.every(({ guess, exact, misplaced }) => {
      const s = score(c, guess);
      return s.exact === exact && s.misplaced === misplaced;
    }),
  );
}
