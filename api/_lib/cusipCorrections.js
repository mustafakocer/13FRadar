// Identifiers the resolver got wrong, corrected by hand.
//
// OpenFIGI answers a retired CUSIP with whatever listing it still files it
// under — often a foreign line of the same share (ALITEUR, DFSEUR) or an
// internal code (EXMOC for Exxon's CUSIP up to its 2026 holding-company
// reorganisation). A position is identified by its ticker across a change of
// CUSIP, so a wrong symbol on the old number splits one holding in two: in
// 2026 Q3 every fund that kept its Exxon shares read as having sold the old
// line and bought the new one, nine "new buys" worth $925M that never
// happened.
//
// These win over the committed table (securityMaster.js) on every read, and
// the nightly history build re-points the rows it stored under the wrong
// symbol (reticker.js). Only securities whose US symbol is not in doubt
// belong here; a symbol since reused by another company does not (Avidity's
// RNA, taken by its spin-off). `null` says the number has no US symbol today:
// the page prints the issuer's name.
export const CUSIP_CORRECTIONS = {
  // no US symbol of its own any more; the table had it as American Tower's
  // AMT, so fourteen funds' Ameritrade shares counted as American Tower
  '87236Y108': null, // TD Ameritrade, bought by Schwab in 2020
  '067901108': 'B', // Barrick, GOLD until 2025; ABX is now Abacus Global
  '30231G102': 'XOM', // Exxon Mobil Corp → ExxonMobil Holdings, 30233Q108
  '531229854': 'FWONK', // Liberty Formula One series C → 531229755
  G3421J106: 'FERG', // Ferguson plc → Ferguson Enterprises, 31488V107
  Y95308105: 'WVE', // Wave Life Sciences → 94352A104
  '46116X101': 'ITCI', // Intra-Cellular Therapies
  '03940C100': 'ACLX', // Arcellx
  '16115Q308': 'GTLS', // Chart Industries
  '254709108': 'DFS', // Discover Financial Services
  '12740C103': 'CADE', // Cadence Bank
  '03753U106': 'APLS', // Apellis Pharmaceuticals
  '01626W101': 'ALIT', // Alight
  '670703107': 'NUVL', // Nuvalent
  '26614N102': 'DD', // DuPont de Nemours
  '655664100': 'JWN', // Nordstrom
  '81211K100': 'SEE', // Sealed Air
  '85205L107': 'SWTX', // SpringWorks Therapeutics
  '29788T103': 'ETWO', // E2open
  '23954D109': 'DAWN', // Day One Biopharmaceuticals
  '68634K106': 'ORLA', // Orla Mining
  '226718104': 'CRTO', // Criteo
  '81619Q105': 'SEM', // Select Medical
  '29332G102': 'EHAB', // Enhabit
  '530307107': 'LBRDA', // Liberty Broadband series A
  '14888U101': 'CPRX', // Catalyst Pharmaceuticals
  '81686C104': 'SEMR', // Semrush
  '834203309': 'SLNO', // Soleno Therapeutics
  '073685109': 'BECN', // Beacon Roofing Supply
  '966084204': 'WSR', // Whitestone REIT
  '384313508': 'EAF', // GrafTech
  G27358103: 'DESP', // Despegar
  '29664W105': 'ESPR', // Esperion Therapeutics
  '08862E109': 'BYND', // Beyond Meat
};

// The corrected symbol, null for "none", undefined where nothing is corrected.
export const correctedTicker = (cusip) => CUSIP_CORRECTIONS[String(cusip || '').trim().toUpperCase()];
