// exposure.js — esposizione reale del portafoglio ETF: società, settori, Paesi.
//
// Combina la composizione dei singoli ETF (da JustETF, via /api/exposure) in
// quella dell'intero portafoglio. Il peso di ogni ETF è il suo valore di mercato
// (lastPrice × quantity) sul valore degli ETF con dati, mai il numero di quote:
//
//   esposizione_k = Σ_i (V_i / ΣV) · peso_ik
//
// JustETF pubblica solo le prime 10 partecipazioni di ogni ETF. Di una società
// che manca dall'elenco non sappiamo il peso, ma sappiamo il massimo possibile:
// quello della decima. Da qui il limite superiore e l'indicazione "certa" /
// "non certa" della posizione in classifica (vedi rankCompanies).

export const TOP_N = 10;

const EPS = 1e-9;
const sum = (rows, f) => rows.reduce((s, r) => s + f(r), 0);

// ── ISIN ──────────────────────────────────────────────────────
// Stessa regola del server (server/exposure.js): formato più cifra di controllo.
// Serve per non chiedere un ISIN che tornerebbe comunque indietro con un 400.
export const isValidIsin = (isin) => {
  if (!/^[A-Z]{2}[A-Z0-9]{9}[0-9]$/.test(isin || "")) return false;
  const digits = [...isin].map((c) => parseInt(c, 36)).join("");
  let tot = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    tot += d;
  }
  return tot % 10 === 0;
};

// ── Quali asset interrogare ───────────────────────────────────
// Le asset class sono etichette modificabili dall'utente: si confrontano senza
// maiuscole e con le varianti più ovvie. Una classe sconosciuta si interroga: se
// il prodotto non ha una composizione lo dice JustETF (status "none").
const NATURE_CLASSES = ["crypto", "criptovalute", "oro", "commodity", "commodities", "materie prime"];
const STOCK_CLASSES  = ["azione", "azioni"];
const BOND_CLASSES   = ["bond", "bonds", "obbligazione", "obbligazioni"];

// → { etfs: [{ isin, name, value, bond }], excluded: [{ name, reason }] }
// `reason`: "nature" (crypto, oro, commodity), "stock" (azione singola, non
// ancora supportata), "isin" (ISIN assente o errato). Gli asset senza quantità o
// senza prezzo valgono zero e non compaiono da nessuna parte.
export const exposureAssets = (assets) => {
  const etfs = new Map(), excluded = [];
  for (const a of assets || []) {
    const value = (a.lastPrice || 0) * (a.quantity || 0);
    if (!(value > 0)) continue;
    const cls  = String(a.assetClass || "").trim().toLowerCase();
    const isin = String(a.identifier || "").trim().toUpperCase();
    const reason = NATURE_CLASSES.includes(cls) ? "nature"
      : STOCK_CLASSES.includes(cls) ? "stock"
      : !isValidIsin(isin) ? "isin" : null;
    if (reason) { excluded.push({ name: a.name, reason }); continue; }
    // Lo stesso ETF su due righe è una posizione sola.
    const same = etfs.get(isin);
    if (same) same.value += value;
    else etfs.set(isin, { isin, name: a.name, value, bond: BOND_CLASSES.includes(cls) });
  }
  return { etfs: [...etfs.values()], excluded };
};

// ── Identità di una società ───────────────────────────────────
// Società con più titoli (classi, privilegiate, ADR) che né l'ISIN né il nome
// basterebbero a riunire, o che hanno un nome corto molto più riconoscibile.
// `isins` sono prefissi; `classes` è il numero di classi che un ETF può avere
// insieme, e conta nel limite superiore anche se ne abbiamo vista una sola.
const ALIASES = [
  { key: "alphabet", label: "Alphabet", classes: 2, isins: ["US02079K"], names: ["alphabet"] },
  { key: "samsung", label: "Samsung Electronics", classes: 2, isins: ["KR700593", "US796050"], names: ["samsung electronics"] },
  { key: "tsmc", label: "TSMC", isins: ["TW0002330008", "US874039"],
    names: ["taiwan semiconductor manufacturing", "taiwan semiconductor", "tsmc"] },
  { key: "asml", label: "ASML", isins: ["NL0010273215", "USN07059"], names: ["asml", "asml holding"] },
  { key: "alibaba", label: "Alibaba", isins: ["KYG017191142", "US01609W"], names: ["alibaba", "alibaba group", "alibaba group holding"] },
  { key: "amazon", label: "Amazon", isins: ["US023135"], names: ["amazon", "amazoncom"] },
];
const aliasByIsin = (isin) => ALIASES.find((a) => a.isins.some((p) => isin.startsWith(p)));
const aliasByName = (name) => ALIASES.find((a) => a.names.includes(name));

// Forma giuridica e classe di azioni, solo in coda al nome. "KGaA" resta fuori
// di proposito: è ciò che distingue Merck KGaA dalla Merck americana.
const NAME_TAIL = new Set(("inc corp corporation co company cos ltd limited plc nv sa ag se spa ab asa oyj " +
  "class cl a b c h adr gdr ads pref preferred reg registered").split(" "));
const words = (name) => String(name || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
  .replace(/\ba\/s\b/g, "").replace(/[.'’]/g, "").split(/[^\p{L}\p{N}]+/u).filter(Boolean);

export const normalizeName = (name) => {
  const w = words(name);
  if (w.length > 1 && w[0] === "the") w.shift();
  while (w.length > 1 && NAME_TAIL.has(w[w.length - 1])) w.pop();
  return w.join(" ");
};

// Nome da mostrare: quello di JustETF senza la forma giuridica in coda.
const displayName = (name) => {
  let s = String(name).trim().replace(/^The\s+/i, "");
  for (;;) {
    const next = s.replace(/[\s,&]+(?:Inc|Corp|Corporation|Co|Company|Cos|Ltd|Limited|Plc|N\.?V|S\.?A|AG|SE|S\.?p\.?A|AB|ASA|Oyj)\.?$/i, "").replace(/[\s,&]+$/, "");
    if (!next || next === s) return s;
    s = next;
  }
};

// Assegna a ogni partecipazione la chiave della società.
//   · alias noto                → quello;
//   · ISIN US/CA                → primi 8 caratteri (Paese + 6 cifre di emittente);
//   · altri ISIN                → stesso ISIN oppure stesso nome normalizzato;
//   · senza ISIN                → la società USA/CA con lo stesso nome, se è una
//                                 sola, altrimenti il nome.
// Un titolo USA e uno estero con lo stesso nome restano separati se non sono in
// tabella: meglio due righe della stessa società che due società in una riga.
const assignKeys = (entries) => {
  const fixed = entries.map((e) => {
    const isin = e.isin || "";
    const alias = aliasByIsin(isin);
    if (alias) return `alias:${alias.key}`;
    if (/^(US|CA)/.test(isin)) return `isin:${isin.slice(0, 8)}`;
    const named = aliasByName(normalizeName(e.name));
    return named ? `alias:${named.key}` : null;
  });

  // Titoli esteri: ISIN e nome portano allo stesso gruppo (union-find minimo).
  const parent = new Map();
  const find = (k) => { let r = k; while (parent.has(r)) r = parent.get(r); return r; };
  const issuersByName = new Map(), foreignNames = new Set();
  entries.forEach((e, i) => {
    const name = normalizeName(e.name);
    if (fixed[i]) issuersByName.set(name, (issuersByName.get(name) || new Set()).add(fixed[i]));
    else if (e.isin) {
      foreignNames.add(name);
      const a = find(`isin:${e.isin}`), b = find(`name:${name}`);
      if (a !== b) parent.set(a, b);
    }
  });

  return entries.map((e, i) => {
    if (fixed[i]) return fixed[i];
    const name = normalizeName(e.name);
    const issuers = issuersByName.get(name);
    if (!e.isin && issuers?.size === 1 && !foreignNames.has(name)) return [...issuers][0];
    return find(`name:${name}`);
  });
};

// ── Classifica delle società ──────────────────────────────────
// Peso massimo, in un ETF, di un titolo che non è nell'elenco: quanto l'ultimo
// elencato, e mai più di ciò che resta del fondo. Zero se l'elenco è completo.
const unseenLimit = (d) => {
  const n = d.holdings.length;
  if (!n) return 100; // elenco assente: non si può escludere niente
  if (d.holdingsCount != null && d.holdingsCount <= n) return 0;
  return Math.max(0, Math.min(...d.holdings.map((h) => h.weight), 100 - sum(d.holdings, (h) => h.weight)));
};

// `funds`: [{ w, data }], pesi che sommano a 1 insieme agli ETF obbligazionari.
const rankCompanies = (funds) => {
  const entries = funds.flatMap((f, fund) => f.data.holdings.map((h) => ({ ...h, fund })));
  const keys = assignKeys(entries);
  const byKey = new Map();
  entries.forEach((e, i) => {
    if (!byKey.has(keys[i])) byKey.set(keys[i], []);
    byKey.get(keys[i]).push(e);
  });

  const limits = funds.map((f) => f.w * unseenLimit(f.data));
  // Una società mai vista può stare appena sotto l'ultima in ogni ETF.
  const unseen = sum(limits, (x) => x);

  const rows = [...byKey].map(([key, list]) => {
    const alias = ALIASES.find((a) => `alias:${a.key}` === key);
    const perFund = funds.map((_, i) => list.filter((e) => e.fund === i).length);
    const classes = Math.max(alias?.classes || 1, ...perFund, new Set(list.map((e) => e.isin).filter(Boolean)).size);
    const weight = sum(list, (e) => funds[e.fund].w * e.weight);
    return {
      key, weight,
      name: alias?.label || displayName(list[0].name),
      securities: [...new Set(list.map((e) => e.name))],
      etfCount: perFund.filter(Boolean).length,
      // Ogni classe non elencata in un ETF può valere, lì, fino al limite.
      max: weight + sum(limits.map((l, i) => l * Math.max(0, classes - perFund[i])), (x) => x),
    };
  }).sort((a, b) => b.weight - a.weight || a.name.localeCompare(b.name));

  // Certa = nemmeno nel caso peggiore uscirebbe dalle prime 10. Le società mai
  // viste possono essere molte, quindi basta che una di loro possa superarla
  // perché la posizione non sia garantita; fra quelle note si contano le rivali.
  return rows.slice(0, TOP_N).map((r) => ({
    ...r,
    certain: r.weight > unseen + EPS &&
      rows.filter((o) => o !== r && o.max >= r.weight - EPS).length < TOP_N,
  }));
};

// ── Tassonomie ────────────────────────────────────────────────
// Nome inglese di JustETF (più le varianti note) → etichetta italiana, che è
// anche la chiave con cui si sommano gli ETF. Un nome non previsto resta com'è.
const table = (rows) => new Map(rows.flatMap(([label, ...names]) => names.map((n) => [n, label])));

const COUNTRIES = table([
  ["Stati Uniti", "united states", "united states of america", "usa", "us"],
  ["Regno Unito", "united kingdom", "uk", "great britain"],
  ["Paesi Bassi", "netherlands", "the netherlands", "holland"],
  ["Corea del Sud", "south korea", "korea", "republic of korea", "korea republic of", "korea south"],
  ["Taiwan", "taiwan", "taiwan province of china", "taiwan republic of china"],
  ["Cina", "china", "peoples republic of china"],
  ["Hong Kong", "hong kong", "hong kong sar"],
  ["Russia", "russia", "russian federation"],
  ["Repubblica Ceca", "czech republic", "czechia"],
  ["Turchia", "turkey", "turkiye"],
  ["Emirati Arabi Uniti", "united arab emirates", "uae"],
  ["Giappone", "japan"], ["Canada", "canada"], ["Svizzera", "switzerland"], ["Francia", "france"],
  ["Germania", "germany"], ["Australia", "australia"], ["India", "india"], ["Italia", "italy"],
  ["Spagna", "spain"], ["Svezia", "sweden"], ["Danimarca", "denmark"], ["Norvegia", "norway"],
  ["Finlandia", "finland"], ["Irlanda", "ireland"], ["Belgio", "belgium"], ["Austria", "austria"],
  ["Portogallo", "portugal"], ["Lussemburgo", "luxembourg"], ["Grecia", "greece"], ["Polonia", "poland"],
  ["Ungheria", "hungary"], ["Romania", "romania"], ["Israele", "israel"], ["Singapore", "singapore"],
  ["Nuova Zelanda", "new zealand"], ["Brasile", "brazil"], ["Messico", "mexico"], ["Cile", "chile"],
  ["Colombia", "colombia"], ["Perù", "peru"], ["Argentina", "argentina"], ["Sudafrica", "south africa"],
  ["Egitto", "egypt"], ["Arabia Saudita", "saudi arabia"], ["Qatar", "qatar"], ["Kuwait", "kuwait"],
  ["Indonesia", "indonesia"], ["Malesia", "malaysia"], ["Thailandia", "thailand"], ["Filippine", "philippines"],
  ["Vietnam", "vietnam"], ["Pakistan", "pakistan"], ["Bermuda", "bermuda"], ["Isole Cayman", "cayman islands"],
]);

// JustETF usa i dodici settori FactSet (i "Cyclicals"/"Non-Cyclicals"); gli altri
// nomi sono quelli GICS, che compaiono in fonti e schede meno recenti.
const SECTORS = table([
  ["Informatica", "technology", "information technology"],
  ["Finanza", "finance", "financials", "financial services"],
  ["Industria", "industrials", "industry"],
  ["Sanità", "healthcare", "health care"],
  ["Beni non ciclici", "consumer non cyclicals", "non cyclical consumer goods", "consumer staples"],
  ["Beni ciclici", "consumer cyclicals", "cyclical consumer goods", "consumer discretionary"],
  ["Servizi ai consumatori", "consumer services"],
  ["Servizi alle imprese", "business services"],
  ["Energia", "energy"],
  ["Materiali", "non energy materials", "basic materials", "materials"],
  ["Utility", "utilities"],
  ["Telecomunicazioni", "telecommunications", "telecommunication", "telecommunication services", "communication services"],
  ["Immobiliare", "real estate"],
  ["Titoli di Stato", "government", "governments", "sovereign"],
]);

const OTHER_NAMES = ["other", "others", "other countries", "other sectors", "altri", "unknown", "not classified", "unclassified"];

// Somma pesata di una ripartizione. "Other" non si ridistribuisce mai fra le voci
// note: resta a sé, e ci finisce anche quanto manca a 100 in ogni ETF.
const mixAllocation = (funds, field, labels) => {
  const named = new Map();
  let other = 0;
  for (const { w, data } of funds) {
    for (const { name, weight } of data[field]) {
      const id = words(name).join(" ");
      if (OTHER_NAMES.includes(id)) { other += w * weight; continue; }
      const label = labels.get(id) || name;
      named.set(label, (named.get(label) || 0) + w * weight);
    }
    other += w * Math.max(0, 100 - sum(data[field], (r) => r.weight));
  }
  return {
    rows: [...named].map(([name, weight]) => ({ name, weight }))
      .sort((a, b) => b.weight - a.weight || a.name.localeCompare(b.name)),
    other,
  };
};

// Prime `n` voci più "Altri", che raccoglie le minori e ciò che era già "Other".
export const topWithOther = ({ rows, other }, n) => ({
  rows: rows.slice(0, n),
  other: other + sum(rows.slice(n), (r) => r.weight),
});

// ── Calcolo ───────────────────────────────────────────────────
// `etfs` da exposureAssets, `data` = { [isin]: risposta di /api/exposure }; un
// ISIN senza risposta valida conta come "senza dati".
//
// Obbligazioni: Paesi e settori di un ETF obbligazionario sono esposizione vera e
// contano; i suoi emittenti (Tesoro USA, Germania…) non sono società possedute e
// restano fuori dalla classifica. Il peso dell'ETF resta però nel denominatore,
// quindi le percentuali delle società sono sempre sul totale degli ETF con dati.
//
// Tutti i pesi restituiti sono percentuali sul valore degli ETF con dati;
// `scale` li porta sul patrimonio (null se il patrimonio è zero: dato mancante).
export const calcExposure = ({ etfs, data, grandTotal }) => {
  const covered = [], none = [], failed = [];
  for (const e of etfs) {
    const d = data[e.isin];
    if (d?.status === "ok") covered.push({ ...e, data: d });
    else (d?.status === "none" ? none : failed).push(e.name);
  }
  const value = sum(covered, (e) => e.value);
  const funds = covered.map((e) => ({ ...e, w: value > 0 ? e.value / value : 0 }));
  const companies = rankCompanies(funds.filter((f) => !f.bond));
  const names = (test) => funds.filter(test).map((f) => f.name);
  const dates = funds.map((f) => f.data.asOf).filter(Boolean).sort();
  const read  = funds.map((f) => f.data.fetchedAt).filter(Boolean).sort();

  return {
    value,
    scale: grandTotal > 0 ? value / grandTotal : null,
    companies,
    companiesTotal: companies.length ? sum(companies, (c) => c.weight) : null,
    countries: mixAllocation(funds, "countries", COUNTRIES),
    sectors: mixAllocation(funds, "sectors", SECTORS),
    coverage: {
      total: etfs.length,
      covered: funds.length,
      none, failed,
      stale:   names((f) => f.data.stale),
      partial: names((f) => f.data.partial),
      bonds:   names((f) => f.bond),
      noCompanies: names((f) => !f.bond && !f.data.holdings.length),
      noCountries: names((f) => !f.data.countries.length),
      noSectors:   names((f) => !f.data.sectors.length),
      asOfMin: dates[0] || null, asOfMax: dates[dates.length - 1] || null,
      readAt: read[0] || null, // la lettura più vecchia
    },
  };
};
