// A line's weight in a book — the one definition.
//
//   weight% = value / the shares' value × 100
//
// The shares' value is the book less its PUT/CALL lines, the figure every
// page prints as the portfolio. A 13F states an option line at the market
// value of the shares the contract is written on, so a total that counts them
// is not money the fund has invested: on Citadel's 2026 Q3 filing it is $900B
// around a $182B book, and weights taken on it made NVDA a fifth of what it is
// next to the portfolio value printed above it. An option line is put on the
// same base — its notional against the portfolio — and can pass 100%.
//
// A book of options alone has no shares to divide by; its lines are weighed
// on their own total. Pure.
export const optionNotional = (positions) => (positions || []).reduce((s, p) => s + (p.putCall ? p.value || 0 : 0), 0);

export const weightBase = (aum, putCallValue = 0) => {
  const shares = (aum || 0) - (putCallValue || 0);
  // the two totals are rounded apart: a cent of "shares" is not a book
  return shares > 1 ? shares : aum || 0;
};

export const weightOf = (value, base) => (base > 0 ? ((value || 0) / base) * 100 : 0);

// Sets `weight` on every line, in place. aum: the filing's total (all lines).
export function setWeights(positions, aum = null) {
  const total = aum ?? (positions || []).reduce((s, p) => s + (p.value || 0), 0);
  const base = weightBase(total, optionNotional(positions));
  for (const p of positions || []) p.weight = weightOf(p.value, base);
  return positions;
}
