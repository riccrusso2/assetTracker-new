// exposure.js — composizione degli ETF (prime 10 società, Paesi, settori) da JustETF.
//
// JustETF non ha un'API per questi dati: si legge la scheda pubblica in inglese
// (punto decimale). Gli attributi `data-testid` della pagina e le due chiamate
// Wicket che espandono Paesi e settori sono quelli documentati dalla libreria
// aperta justetf-scraping (licenza MIT, modulo etf_profile.py); qui il
// meccanismo è riscritto, non copiato.
//
// Regola di fondo: un dato dubbio è una lettura fallita. Una pagina di blocco o
// un cambio di struttura non devono mai diventare "questo ETF non ha
// partecipazioni", perché quel risultato resterebbe in archivio per una settimana.
//
// Questo file sta direttamente in server/: il Dockerfile copia solo server/*.js.
const fs = require("fs");
const { parseDocument, DomUtils } = require("htmlparser2");

const HOST     = "www.justetf.com";
const BASE_URL = `https://${HOST}/en/etf-profile.html`;

const HOUR = 3_600_000;
const TTL_MS          = 7 * 24 * HOUR; // JustETF aggiorna le composizioni una volta al mese
const REFRESH_MIN_MS  = 24 * HOUR;     // sotto quest'età `refresh=1` non rilegge
const FAILURE_TTL_MS  = 2 * 60_000;    // cache negativa: breve, solo per non martellare
const CACHE_MAX       = 500;           // voci in memoria e nel file legacy
const RECORD_VERSION  = 1;             // si alza se cambia la forma del dato salvato
const MAX_BYTES       = 5 * 1024 * 1024;

// Dopo un riavvio a freddo la card chiede tutti gli ETF insieme e il server li
// legge a due a due. Un ETF costa al massimo ETF_DEADLINE_MS (pagina + due
// espansioni), quindi con 6 ETF l'ultimo della coda risponde entro 75 s anche se
// JustETF è lentissimo: sotto i 100 s a cui i proxy degli hosting chiudono.
const MAX_PARALLEL    = 2;
const MAX_QUEUE       = 40;
const ETF_DEADLINE_MS = 25_000;
const PAGE_TIMEOUT_MS = 15_000;
const AJAX_TIMEOUT_MS = 6_000;

// ── ISIN ──────────────────────────────────────────────────────
// Oltre al formato si controlla la cifra finale (Luhn sulle lettere convertite
// in numeri): l'endpoint è pubblico e così un ISIN inventato a caso si ferma qui
// nove volte su dieci, senza una richiesta a JustETF.
function isValidIsin(isin) {
  if (!/^[A-Z]{2}[A-Z0-9]{9}[0-9]$/.test(isin || "")) return false;
  const digits = [...isin].map((c) => parseInt(c, 36)).join("");
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
}

// ── Lettura dell'HTML ─────────────────────────────────────────
const text = (el) => (el ? DomUtils.textContent(el).replace(/\s+/g, " ").trim() : "");
const testId = (el) => DomUtils.getAttributeValue(el, "data-testid") || "";
const byId = (root, id) => DomUtils.findOne((el) => testId(el) === id, root.children, true);
const byName = (root, name) => DomUtils.findOne((el) => el.name === name, root.children, true);
const allById = (root, id) => DomUtils.findAll((el) => testId(el) === id, root.children);

// Percentuale in formato inglese. Tutto ciò che non le somiglia (trattini,
// virgola decimale, celle vuote) è un errore e non uno zero.
function parsePercent(value) {
  const m = /^(\d{1,3}(?:\.\d+)?)\s*%$/.exec(value || "");
  const n = m ? Number(m[1]) : NaN;
  if (!Number.isFinite(n) || n < 0 || n > 100) throw new Error(`percentuale non leggibile: "${value}"`);
  return n;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

// "As of 31/08/2026", "31.08.2026", "31 August 2026", "2026-08-31" → "2026-08-31".
// Una data illeggibile non invalida la composizione: resta null.
function parseDate(value) {
  const s = String(value || "");
  let y, m, d, hit;
  if ((hit = /(\d{4})-(\d{2})-(\d{2})/.exec(s))) [, y, m, d] = hit;
  else if ((hit = /(\d{1,2})[/.](\d{1,2})[/.](\d{4})/.exec(s))) [, d, m, y] = hit;
  else if ((hit = /(\d{1,2})\s+([a-z]{3})[a-z]*\.?,?\s+(\d{4})/i.exec(s))) {
    [, d, m, y] = hit;
    m = MONTHS.indexOf(m.toLowerCase()) + 1;
  } else return null;
  const iso = `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  const t = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(t.getTime()) && t.toISOString().startsWith(iso) ? iso : null;
}

// Righe di Paesi o settori. `kind` è "countries" o "sectors": nella pagina e
// nelle risposte Wicket i nomi degli attributi sono gli stessi.
function parseAllocation(doc, kind) {
  return allById(doc, `etf-holdings_${kind}_row`).map((row) => {
    const name = text(byId(row, `tl_etf-holdings_${kind}_value_name`));
    if (!name) throw new Error(`riga senza nome in ${kind}`);
    return { name, weight: parsePercent(text(byId(row, `tl_etf-holdings_${kind}_value_percentage`))) };
  });
}

function parseHoldings(doc) {
  return allById(doc, "etf-holdings_top-holdings_row").map((row) => {
    const link = byId(row, "tl_etf-holdings_top-holdings_link_name");
    // Senza scheda del titolo il nome può non essere un link: vale la prima cella.
    const name = text(link || byName(row, "td"));
    if (!name) throw new Error("partecipazione senza nome");
    const href = (link && DomUtils.getAttributeValue(link, "href")) || "";
    const isin = (/\/stock-profiles\/([A-Z0-9]{12})(?![A-Z0-9])/.exec(href) || [])[1] || null;
    return { name, isin, weight: parsePercent(text(byId(row, "tl_etf-holdings_top-holdings_value_percentage"))) };
  });
}

const sumOf = (rows) => rows.reduce((s, r) => s + r.weight, 0);

// Paesi e settori coprono tutto il fondo ("Other" compreso), quindi la somma è
// circa 100. Sopra 100 si tollera solo l'arrotondamento; sotto si lascia più
// margine perché liquidità e derivati a volte non sono elencati — il calcolo
// mette comunque ciò che manca in "Altri", non lo ridistribuisce.
const allocationOk = (rows) => { const s = sumOf(rows); return s >= 95 && s <= 101; };

// Pagina → dato, oppure eccezione. `more` dice quali elenchi hanno "Show more".
function parseProfile(html, isin) {
  const doc = parseDocument(html);
  const ids = new Set(DomUtils.findAll((el) => !!testId(el), doc.children).map(testId));
  const hasSection = (s) => [...ids].some((id) => id.replace(/^(tl|hl)_/, "").startsWith(s));

  // Segnale positivo che questa è davvero la scheda di quell'ISIN: titolo
  // "Nome | Ticker | ISIN" più la tabella dei dati di base. Pagine di blocco,
  // captcha, ricerca e home non hanno entrambe le cose.
  const title = text(byName(doc, "title")).split("|").map((s) => s.trim());
  if (!title.includes(isin) || !hasSection("etf-basics_"))
    throw new Error(`la pagina ricevuta non è la scheda di ${isin}`);

  const rec = {
    v: RECORD_VERSION, isin, status: "ok", name: title[0], asOf: null,
    holdings: [], holdingsTotal: null, holdingsCount: null,
    countries: [], sectors: [], partial: false,
  };

  if (!hasSection("etf-holdings")) {
    // ETC sull'oro, ETP Bitcoin: scheda vera, nessuna composizione. Se però
    // restano link a schede di titoli, la sezione c'è e ha cambiato nome.
    if (html.includes("/stock-profiles/")) throw new Error("struttura della pagina cambiata");
    return { rec: { ...rec, status: "none" }, more: [] };
  }

  rec.holdings  = parseHoldings(doc);
  rec.countries = parseAllocation(doc, "countries");
  rec.sectors   = parseAllocation(doc, "sectors");
  // Una sezione può mancare (molti ETF obbligazionari non hanno tutto), ma se
  // c'è deve avere righe: vuota vuol dire che non la sappiamo più leggere.
  for (const [section, rows] of [
    ["top-holdings", rec.holdings], ["countries", rec.countries], ["sectors", rec.sectors],
  ]) {
    if (hasSection(`etf-holdings_${section}`) && !rows.length)
      throw new Error(`struttura della pagina cambiata: ${section} senza righe`);
  }
  if (!rec.holdings.length && !rec.countries.length && !rec.sectors.length)
    throw new Error("struttura della pagina cambiata: nessuna riga leggibile");
  for (const kind of ["countries", "sectors"]) {
    if (rec[kind].length && !allocationOk(rec[kind]))
      throw new Error(`${kind}: la somma è ${sumOf(rec[kind]).toFixed(2)}%`);
  }

  if (rec.holdings.length) {
    const sum = sumOf(rec.holdings);
    if (sum > 101) throw new Error(`le partecipazioni sommano ${sum.toFixed(2)}%`);
    const declared = text(byId(doc, "tl_etf-holdings_top-holdings_weight"));
    if (declared) rec.holdingsTotal = parsePercent(declared);
    // Undici cifre arrotondate al centesimo possono scostarsi di 0,055 punti.
    if (rec.holdingsTotal != null && Math.abs(sum - rec.holdingsTotal) > 0.1)
      throw new Error(`le partecipazioni sommano ${sum.toFixed(2)}%, la pagina dichiara ${rec.holdingsTotal}%`);
    const count = /(\d[\d,.]*)$/.exec(text(byId(doc, "tl_etf-holdings_top-holdings_count"))); // "out of 1,252"
    if (count) rec.holdingsCount = Number(count[1].replace(/[,.]/g, "")) || null;
  }
  rec.asOf = parseDate(text(byId(doc, "tl_etf-holdings_reference-date")));

  return { rec, more: ["countries", "sectors"].filter((k) => ids.has(`etf-holdings_${k}_load-more_link`)) };
}

// Risposta Wicket: XML con un <component> per frammento, HTML nel CDATA.
// L'id dell'elemento è dinamico, quindi la tabella si cerca dal data-testid.
function parseExpansion(xml, kind) {
  const doc = parseDocument(xml, { xmlMode: true });
  for (const c of DomUtils.findAll((el) => el.name === "component", doc.children)) {
    let html = DomUtils.textContent(c);
    // Con encoding="wicket1" ogni "]" del contenuto arriva come "]^".
    if (/^wicket/.test(DomUtils.getAttributeValue(c, "encoding") || "")) html = html.replace(/\]\^/g, "]");
    if (html.includes(`data-testid="etf-holdings_${kind}_table"`)) return parseAllocation(parseDocument(html), kind);
  }
  throw new Error(`nessuna tabella ${kind} nella risposta Wicket`); // vale anche per <redirect>
}

// ── Scaricamento ──────────────────────────────────────────────
// node-fetch v2 non conserva i cookie, e Wicket lega l'espansione alla sessione
// aperta dalla prima pagina: si raccolgono da ogni risposta e si rimandano a mano.
function absorbCookies(jar, res) {
  for (const line of res.headers.raw()["set-cookie"] || []) {
    const pair = line.split(";")[0];
    const i = pair.indexOf("=");
    if (i > 0) jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
  }
}

async function readEtf(fetch, isin) {
  // `timeout` vale per la singola attesa, il segnale per l'ETF intero. Se scatta
  // durante un'espansione restano le righe già lette (vedi il catch in fondo).
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), ETF_DEADLINE_MS);
  try { return await readPages(fetch, isin, deadline.signal); }
  finally { clearTimeout(timer); }
}

async function readPages(fetch, isin, signal) {
  const jar = new Map();
  const request = async (url, headers, timeout) => {
    const res = await fetch(url, {
      timeout, signal, size: MAX_BYTES, redirect: "manual",
      headers: {
        "User-Agent": "Mozilla/5.0", "Accept-Language": "en",
        ...(jar.size ? { Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") } : {}),
        ...headers,
      },
    });
    absorbCookies(jar, res);
    return res;
  };

  // I redirect si seguono a mano: per non perdere i cookie dati lungo la strada
  // e per non uscire mai da JustETF.
  let url = `${BASE_URL}?isin=${isin}`;
  let res;
  for (let hop = 0; ; hop++) {
    res = await request(url, { Accept: "text/html" }, PAGE_TIMEOUT_MS);
    if (res.status < 300 || res.status >= 400) break;
    const next = new URL(res.headers.get("location") || "", url);
    if (hop >= 3 || next.protocol !== "https:" || next.hostname !== HOST)
      throw new Error(`redirect non atteso verso ${next.hostname}${next.pathname}`);
    url = next.href;
  }
  if (!res.ok) throw new Error(`JustETF ha risposto ${res.status}`);
  const { rec, more } = parseProfile(await res.text(), isin);

  // Una alla volta: sono due azioni sulla stessa pagina della stessa sessione.
  for (const kind of more) {
    try {
      const action = kind === "countries" ? "loadMoreCountries" : "loadMoreSectors";
      const r = await request(
        `${BASE_URL}?0-1.0-holdingsSection-${kind}-${action}&isin=${isin}&_wicket=1`,
        {
          "X-Requested-With": "XMLHttpRequest", "Wicket-Ajax": "true",
          "Wicket-Ajax-BaseURL": `en/etf-profile.html?isin=${isin}`,
          Accept: "application/xml, text/xml, */*; q=0.01",
          Referer: `${BASE_URL}?isin=${isin}`,
        }, AJAX_TIMEOUT_MS);
      if (r.status !== 200) throw new Error(`stato ${r.status}`);
      const rows = parseExpansion(await r.text(), kind);
      if (rows.length < rec[kind].length || !allocationOk(rows)) throw new Error("elenco espanso non coerente");
      rec[kind] = rows;
    } catch (err) {
      // Le righe visibili sono già valide e hanno il loro "Other": bastano.
      rec.partial = true;
      console.warn(`[exposure] ${isin}: ${kind} non espansi (${err.message})`);
    }
  }
  return rec;
}

// ── Archivio ──────────────────────────────────────────────────
// Mappa con tetto: esce la voce più vecchia (Map itera in ordine d'inserimento).
function putCapped(map, key, value) {
  map.delete(key);
  while (map.size >= CACHE_MAX) map.delete(map.keys().next().value);
  map.set(key, value);
}

const isRecord = (r, isin) =>
  !!r && r.v === RECORD_VERSION && r.isin === isin && (r.status === "ok" || r.status === "none") &&
  Number.isFinite(Date.parse(r.fetchedAt)) &&
  [r.holdings, r.countries, r.sectors].every(Array.isArray);

function supabaseBackend(supabase) {
  const unwrap = ({ data, error }) => { if (error) throw error; return data; };
  return {
    get: async (isin) => unwrap(await supabase
      .from("etf_exposure").select("data").eq("isin", isin).maybeSingle())?.data ?? null,
    // Qui non serve un tetto: si salvano solo ISIN di cui JustETF ha davvero la
    // scheda, quindi la tabella non può superare il loro catalogo.
    set: async (isin, rec) => { unwrap(await supabase.from("etf_exposure").upsert(
      { isin, data: rec, as_of: rec.asOf, fetched_at: rec.fetchedAt }, { onConflict: "isin" })); },
  };
}

function fileBackend(file, writeJsonAtomic) {
  const read = () => {
    try { return new Map(Object.entries(JSON.parse(fs.readFileSync(file, "utf8")))); }
    catch { return new Map(); }
  };
  return {
    get: async (isin) => read().get(isin) ?? null,
    set: async (isin, rec) => {
      const all = read();
      putCapped(all, isin, rec);
      writeJsonAtomic(file, Object.fromEntries(all));
    },
  };
}

// L'archivio non è mai indispensabile: davanti c'è la memoria, e se la tabella
// non esiste ancora (deploy arrivato prima di schema.sql) o il database non
// risponde si va avanti con quella. Si avvisa una volta sola e si riprova ogni
// tanto, così creare la tabella basta: non serve riavviare il server.
const BACKEND_RETRY_MS = 10 * 60_000;
function createStore(backend, now) {
  const memory = new Map();
  const unsaved = new Set(); // letti mentre l'archivio era spento
  let offUntil = 0, warned = false;
  const guarded = async (fn) => {
    if (now() < offUntil) return undefined;
    try { return await fn(); }
    catch (err) {
      offUntil = now() + BACKEND_RETRY_MS;
      if (!warned) {
        const missing = err?.code === "42P01" || err?.code === "PGRST205";
        console.warn(missing
          ? "[exposure] tabella etf_exposure assente: uso la memoria. Per conservare i dati tra i riavvii esegui supabase/schema.sql."
          : `[exposure] archivio non disponibile, uso la memoria: ${err?.message || err}`);
      }
      warned = true;
      return undefined;
    }
  };
  const save = async (isin) => {
    unsaved.add(isin);
    const rec = memory.get(isin);
    const done = await guarded(async () => { await backend.set(isin, rec); return true; });
    if (done) unsaved.delete(isin);
  };
  return {
    async get(isin) {
      if (memory.has(isin)) {
        // Archivio tornato: ciò che era rimasto solo in memoria ci finisce ora.
        if (unsaved.has(isin) && now() >= offUntil) await save(isin);
        return memory.get(isin) ?? null;
      }
      const rec = await guarded(() => backend.get(isin));
      if (!isRecord(rec, isin)) return null;
      putCapped(memory, isin, rec);
      return rec;
    },
    async set(isin, rec) {
      putCapped(memory, isin, rec);
      await save(isin);
    },
  };
}

// ── Servizio ──────────────────────────────────────────────────
function createExposure({ fetch, supabase, file, writeJsonAtomic, now = Date.now }) {
  const store = createStore(
    supabase ? supabaseBackend(supabase) : fileBackend(file, writeJsonAtomic), now);
  const failures = new Map(); // ISIN → quando è fallito
  const inflight = new Map(); // ISIN → lettura in corso

  // Al massimo MAX_PARALLEL letture verso JustETF, le altre in coda.
  let running = 0;
  const queue = [];
  const limited = async (fn) => {
    if (running >= MAX_PARALLEL) {
      if (queue.length >= MAX_QUEUE) throw Object.assign(new Error("troppe letture in coda"), { busy: true });
      await new Promise((resolve) => queue.push(resolve)); // eredita il posto di chi esce
    } else running++;
    try { return await fn(); }
    finally { const next = queue.shift(); if (next) next(); else running--; }
  };

  const read = async (isin, previous) => {
    try {
      const rec = await limited(() => readEtf(fetch, isin));
      // Un fondo che aveva una composizione non la perde: è la pagina a essere cambiata.
      if (rec.status === "none" && previous?.status === "ok")
        throw new Error("composizione sparita dalla scheda");
      rec.fetchedAt = new Date(now()).toISOString();
      failures.delete(isin);
      await store.set(isin, rec);
      return rec;
    } catch (err) {
      if (!err.busy) putCapped(failures, isin, now());
      throw err;
    }
  };

  // → dato, con `stale: true` se è l'ultimo valido ma la rilettura è fallita.
  // Lancia solo se non c'è proprio niente da mostrare; `err.known` dice che il
  // guasto è già nei log (cache negativa).
  return async function getExposure(isin, { refresh = false } = {}) {
    const rec = await store.get(isin);
    if (rec) {
      const age = now() - Date.parse(rec.fetchedAt);
      // Un elenco incompleto si ritenta dopo un giorno, non dopo una settimana.
      if (age < (refresh || rec.partial ? REFRESH_MIN_MS : TTL_MS)) return rec;
    }
    const failedAt = failures.get(isin);
    if (failedAt != null && now() - failedAt < FAILURE_TTL_MS) {
      if (rec) return { ...rec, stale: true };
      throw Object.assign(new Error("lettura fallita da poco"), { known: true });
    }
    let job = inflight.get(isin);
    if (!job) {
      job = read(isin, rec).finally(() => inflight.delete(isin));
      inflight.set(isin, job);
    }
    try { return await job; }
    catch (err) {
      if (!rec) throw err;
      console.warn(`[exposure] ${isin}: rilettura fallita, servo l'ultimo dato valido (${err.message})`);
      return { ...rec, stale: true };
    }
  };
}

module.exports = { createExposure, isValidIsin, parseProfile, parseExpansion, parseDate };
