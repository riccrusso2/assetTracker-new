#!/usr/bin/env node
/*
 * Test della composizione degli ETF (server/exposure.js e GET /api/exposure).
 *
 *   npm run test:exposure
 *
 * JustETF non viene mai chiamato: le risposte arrivano da un fetch finto che
 * usa i Response veri di node-fetch (così cookie e header sono quelli reali) e
 * da una scheda autentica salvata in scripts/fixtures/justetf.
 *
 * Tre parti: parser e servizio nel processo principale, poi il server vero in
 * un processo figlio per modalità, su una COPIA temporanea di server/: la
 * modalità legacy scrive in ../data e non deve toccare quella del progetto.
 */
const assert = require("assert");
const fs     = require("fs");
const os     = require("os");
const path   = require("path");

const ROOT   = path.join(__dirname, "..");
const FETCH_MOD = path.join(ROOT, "server/node_modules/node-fetch");
const { Response } = require(FETCH_MOD);
const { createExposure, isValidIsin, parseProfile, parseExpansion, parseDate } = require("../server/exposure");

const WORLD = "IE00B4L5Y983";
const PAGE  = fs.readFileSync(path.join(__dirname, "fixtures/justetf", `${WORLD}.html`), "utf8");
// Sei ISIN validi: tanti quanti ne chiede la card dopo un riavvio a freddo.
const SIX = ["IE00BK5BQT80", WORLD, "IE00BKM4GZ66", "IE00BP3QZ601", "IE00BP3QZ825", "IE00BP3QZB59"];
const GOLD = "IE00B4ND3602"; // un ETC sull'oro: scheda senza composizione

let passed = 0;
const check = async (name, fn) => {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { console.error(`  ✗ ${name}\n    ${e.message}`); process.exitCode = 1; }
};
const quiet = async (fn) => {
  const { warn, error } = console, lines = [];
  console.warn = console.error = (...a) => lines.push(a.join(" "));
  try { await fn(); } finally { Object.assign(console, { warn, error }); }
  return lines;
};

// ── JustETF finto ─────────────────────────────────────────────
const reply = (body, { status = 200, headers = {}, cookies = [] } = {}) => {
  const r = new Response(body, { status, headers });
  cookies.forEach((c) => r.headers.append("set-cookie", c));
  return r;
};
const pageFor = (isin) => PAGE.split(WORLD).join(isin);
const NONE_PAGE = (isin) => `<html><head><title>Oro fisico | GOLD | ${isin}</title></head><body>
  <table data-testid="etf-basics_data_table"><tr><td>Legal structure</td><td>ETC</td></tr></table></body></html>`;
const row = (kind, name, pct) => `<tr data-testid="etf-holdings_${kind}_row">
  <td data-testid="tl_etf-holdings_${kind}_value_name">${name}</td>
  <td><span data-testid="tl_etf-holdings_${kind}_value_percentage">${pct}%</span></td></tr>`;
const wicket = (kind, rows) => `<?xml version="1.0" encoding="UTF-8"?><ajax-response>
  <component id="id9" encoding="wicket1"><![CDATA[<div>altro [x]^]</div>]]></component>
  <component id="id46" encoding="wicket1"><![CDATA[<table data-testid="etf-holdings_${kind}_table">
  ${rows.map(([n, p]) => row(kind, n, p)).join("")}</table>]]></component></ajax-response>`;
const COUNTRIES = [["United States", "70.32"], ["Japan", "5.79"], ["United Kingdom", "3.68"], ["Canada", "3.39"],
  ["Switzerland", "2.60"], ["France", "2.55"], ["Other", "11.67"]];
const SECTORS = [["Technology", "35.71"], ["Finance", "18.01"], ["Industrials", "9.57"], ["Healthcare", "8.99"],
  ["Consumer Non-Cyclicals", "6.50"], ["Other", "21.22"]];
const REDIRECT_XML = `<?xml version="1.0"?><ajax-response><redirect><![CDATA[/en/access-denied.html]]></redirect></ajax-response>`;

// Finge una sessione Wicket: l'espansione risponde solo a chi rimanda i cookie.
function fakeJustEtf({ latency = 0 } = {}) {
  const state = { calls: [], down: false, active: new Map(), maxParallel: 0, page: null, ajax: null };
  state.fetch = async (url, opts) => {
    const u = new URL(url);
    const isin = u.searchParams.get("isin");
    state.calls.push({ url, cookie: opts.headers.Cookie || null });
    state.active.set(isin, (state.active.get(isin) || 0) + 1);
    state.maxParallel = Math.max(state.maxParallel, state.active.size);
    if (latency) await new Promise((r) => setTimeout(r, latency));
    try {
      if (state.down) throw new Error("ECONNRESET");
      const kind = /loadMoreCountries/.test(url) ? "countries" : /loadMoreSectors/.test(url) ? "sectors" : null;
      if (kind) {
        if (state.ajax) return state.ajax(kind, isin);
        if (!/JSESSIONID=abc/.test(opts.headers.Cookie || "") || opts.headers["Wicket-Ajax"] !== "true") return reply(REDIRECT_XML);
        return reply(wicket(kind, kind === "countries" ? COUNTRIES : SECTORS));
      }
      if (state.page) return state.page(isin, url);
      if (isin === GOLD) return reply(NONE_PAGE(isin));
      return reply(pageFor(isin), { cookies: ["JSESSIONID=abc; Path=/; HttpOnly", "locale=en; Path=/"] });
    } finally {
      const n = state.active.get(isin) - 1;
      if (n) state.active.set(isin, n); else state.active.delete(isin);
    }
  };
  return state;
}

const DAY = 86_400_000;
const clock = () => { const c = { t: Date.parse("2026-10-22T10:00:00Z") }; c.now = () => c.t; return c; };
const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "exposure-")), "exposure.json");
const writeJsonAtomic = (file, data) => { fs.writeFileSync(`${file}.tmp`, JSON.stringify(data)); fs.renameSync(`${file}.tmp`, file); };
const service = (up, extra = {}) => createExposure({ fetch: up.fetch, file: tmpFile(), writeJsonAtomic, ...extra });

// ── Parser ────────────────────────────────────────────────────
async function testParser() {
  console.log("\n▶ Parser");

  await check("scheda reale: società, Paesi, settori, data, numero di titoli", () => {
    const { rec, more } = parseProfile(PAGE, WORLD);
    assert.strictEqual(rec.status, "ok");
    assert.strictEqual(rec.name, "iShares Core MSCI World UCITS ETF USD (Acc)");
    assert.strictEqual(rec.asOf, "2026-08-31");
    assert.strictEqual(rec.holdings.length, 10);
    assert.deepStrictEqual(rec.holdings[0], { name: "NVIDIA Corp.", isin: "US67066G1040", weight: 5.53 });
    assert.strictEqual(rec.holdingsTotal, 26.64);
    assert.strictEqual(rec.holdingsCount, 1252);
    assert.deepStrictEqual(rec.countries[0], { name: "United States", weight: 70.32 });
    assert.deepStrictEqual(rec.sectors.at(-1), { name: "Other", weight: 27.72 });
    assert.deepStrictEqual(more, ["countries", "sectors"]);
  });

  await check("una società senza link resta, con ISIN nullo", () => {
    const html = PAGE.replace(/<a data-testid="tl_etf-holdings_top-holdings_link_name" href="[^"]*" title="Apple">([\s\S]*?)<\/a>/, "$1");
    assert.deepStrictEqual(parseProfile(html, WORLD).rec.holdings[1], { name: "Apple", isin: null, weight: 5.07 });
  });

  await check("ETC senza partecipazioni → none", () =>
    assert.strictEqual(parseProfile(NONE_PAGE(GOLD), GOLD).rec.status, "none"));

  const rejects = {
    "pagina di blocco": "<html><head><title>Access denied</title></head><body>Checking your browser</body></html>",
    "scheda di un altro ISIN": pageFor("IE00BK5BQT80"),
    "pagina di ricerca che cita l'ISIN nel titolo": `<html><head><title>Search | ${WORLD}</title></head><body></body></html>`,
    "pagina vuota": "",
    "sezione presente ma righe rinominate": PAGE.replace(/etf-holdings_top-holdings_row/g, "etf-holdings_top-holdings_line"),
    "sezione esposizione rinominata per intero": PAGE.replace(/etf-holdings/g, "etf-exposure"),
    "peso delle prime 10 che non torna": PAGE.replace(/5\.53%/g, "7.53%"),
    "percentuale con la virgola": PAGE.replace("5.53%", "5,53%"),
    "percentuale oltre 100": PAGE.replace("70.32%", "170.32%"),
    "Paesi che non fanno 100": PAGE.replace("70.32%", "40.32%"),
  };
  for (const [name, html] of Object.entries(rejects))
    await check(`${name} → errore, mai "none"`, () => assert.throws(() => parseProfile(html, WORLD)));

  await check("XML Wicket: tabella trovata qualunque sia l'id dell'elemento", () => {
    const rows = parseExpansion(wicket("countries", COUNTRIES), "countries");
    assert.strictEqual(rows.length, 7);
    assert.deepStrictEqual(rows[4], { name: "Switzerland", weight: 2.6 });
  });
  await check("XML Wicket: redirect o testo qualunque → errore", () => {
    assert.throws(() => parseExpansion(REDIRECT_XML, "countries"));
    assert.throws(() => parseExpansion("non è xml", "sectors"));
  });

  await check("date nei formati noti; illeggibile o impossibile → null", () => {
    assert.strictEqual(parseDate("As of 31/10/2026"), "2026-10-31");
    assert.strictEqual(parseDate("31.10.2026"), "2026-10-31");
    assert.strictEqual(parseDate("As of 3 October 2026"), "2026-10-03");
    assert.strictEqual(parseDate("2026-10-31"), "2026-10-31");
    assert.strictEqual(parseDate("31/02/2026"), null);
    assert.strictEqual(parseDate("As of -"), null);
  });
  await check("ISIN: conta la cifra di controllo", () => {
    for (const i of [...SIX, GOLD, "IE000VAHT5T0", "US0378331005"]) assert.ok(isValidIsin(i), i);
    for (const i of ["IE00B4L5Y984", "XXXXXXXXXXXX", "IE00B4L5Y98", "", null]) assert.ok(!isValidIsin(i), String(i));
  });
}

// ── Servizio ──────────────────────────────────────────────────
async function testService() {
  console.log("\n▶ Servizio");

  await check("espande Paesi e settori rimandando i cookie della prima pagina", async () => {
    const up = fakeJustEtf();
    const rec = await service(up)(WORLD);
    assert.strictEqual(up.calls.length, 3);
    assert.strictEqual(up.calls[0].cookie, null);
    assert.strictEqual(up.calls[1].cookie, "JSESSIONID=abc; locale=en");
    assert.strictEqual(rec.countries.length, 7);
    assert.strictEqual(rec.sectors.length, 6);
    assert.strictEqual(rec.partial, false);
  });

  await check("espansione fallita → righe visibili e partial: true, ritentata dopo un giorno", async () => {
    const up = fakeJustEtf(), c = clock();
    up.ajax = () => reply(REDIRECT_XML);
    const get = service(up, { now: c.now });
    await quiet(async () => {
      const rec = await get(WORLD);
      assert.strictEqual(rec.partial, true);
      assert.strictEqual(rec.countries.length, 5);
      up.ajax = null;
      c.t += 2 * DAY;
      assert.strictEqual((await get(WORLD)).partial, false);
    });
  });

  await check("segue i redirect di JustETF tenendo i cookie, rifiuta quelli verso fuori", async () => {
    const up = fakeJustEtf();
    up.page = (isin, url) => (url.includes("?0&")
      ? reply(pageFor(isin))
      : reply("", { status: 302, headers: { location: `/en/etf-profile.html?0&isin=${isin}` }, cookies: ["JSESSIONID=abc"] }));
    const rec = await service(up)(WORLD);
    assert.strictEqual(rec.partial, false);
    assert.strictEqual(up.calls[1].cookie, "JSESSIONID=abc");

    up.page = () => reply("", { status: 302, headers: { location: "https://example.com/" } });
    await assert.rejects(service(up)(WORLD), /redirect non atteso/);
    assert.ok(up.calls.every((x) => new URL(x.url).hostname === "www.justetf.com"));
  });

  await check("TTL 7 giorni; refresh rilegge solo oltre le 24 ore", async () => {
    const up = fakeJustEtf(), c = clock(), get = service(up, { now: c.now });
    await get(WORLD);
    await get(WORLD, { refresh: true });
    c.t += 6 * DAY;
    await get(WORLD);
    assert.strictEqual(up.calls.length, 3);
    await get(WORLD, { refresh: true });
    assert.strictEqual(up.calls.length, 6);
    c.t += 8 * DAY;
    await get(WORLD);
    assert.strictEqual(up.calls.length, 9);
  });

  await check("guasto a monte → ultimo dato valido con stale, poi torna normale", async () => {
    const up = fakeJustEtf(), c = clock(), get = service(up, { now: c.now });
    await get(WORLD);
    c.t += 8 * DAY;
    up.down = true;
    await quiet(async () => {
      const old = await get(WORLD);
      assert.strictEqual(old.stale, true);
      assert.strictEqual(old.holdings.length, 10);
      const n = up.calls.length;
      assert.strictEqual((await get(WORLD)).stale, true);
      assert.strictEqual(up.calls.length, n, "la cache negativa doveva evitare la richiesta");
      up.down = false;
      c.t += 3 * 60_000;
      assert.strictEqual((await get(WORLD)).stale, undefined);
    });
  });

  await check("una composizione che sparisce è un guasto, non un \"none\"", async () => {
    const up = fakeJustEtf(), c = clock(), get = service(up, { now: c.now });
    await get(WORLD);
    c.t += 8 * DAY;
    up.page = (isin) => reply(NONE_PAGE(isin));
    await quiet(async () => {
      const rec = await get(WORLD);
      assert.strictEqual(rec.status, "ok");
      assert.strictEqual(rec.stale, true);
    });
  });

  await check("una pagina di blocco non finisce in archivio", async () => {
    const up = fakeJustEtf(), file = tmpFile();
    up.page = () => reply("<html><head><title>Just a moment…</title></head></html>");
    await assert.rejects(createExposure({ fetch: up.fetch, file, writeJsonAtomic })(WORLD));
    assert.ok(!fs.existsSync(file));
  });

  await check("il file legacy sopravvive al riavvio", async () => {
    const up = fakeJustEtf(), file = tmpFile();
    await createExposure({ fetch: up.fetch, file, writeJsonAtomic })(WORLD);
    const rec = await createExposure({ fetch: up.fetch, file, writeJsonAtomic })(WORLD);
    assert.strictEqual(up.calls.length, 3);
    assert.strictEqual(rec.holdings.length, 10);
  });

  await check("richieste contemporanee sullo stesso ISIN → una sola lettura", async () => {
    const up = fakeJustEtf({ latency: 5 }), get = service(up);
    await Promise.all([get(WORLD), get(WORLD), get(WORLD, { refresh: true })]);
    assert.strictEqual(up.calls.length, 3);
  });

  await check("a freddo: 6 ETF × 3 richieste, tutti ok, mai più di 2 ETF insieme", async () => {
    const up = fakeJustEtf({ latency: 20 }), get = service(up);
    const recs = await Promise.all(SIX.map((i) => get(i)));
    assert.ok(recs.every((r, i) => r.status === "ok" && r.isin === SIX[i] && !r.partial));
    assert.strictEqual(up.calls.length, 18);
    assert.strictEqual(up.maxParallel, 2);
  });

  await check("un ETF che fallisce libera il posto agli altri in coda", async () => {
    const up = fakeJustEtf({ latency: 5 }), get = service(up);
    up.page = (isin) => (isin === SIX[0] || isin === SIX[1] ? reply("", { status: 503 }) : reply(pageFor(isin), { cookies: ["JSESSIONID=abc"] }));
    const res = await Promise.allSettled(SIX.map((i) => get(i)));
    assert.deepStrictEqual(res.map((r) => r.status), ["rejected", "rejected", ...Array(4).fill("fulfilled")]);
  });

  await check("tabella Supabase assente: funziona in memoria, avvisa una volta, poi salva da solo", async () => {
    const up = fakeJustEtf(), c = clock();
    const rows = new Map();
    let missing = true;
    const err = { code: "PGRST205", message: "Could not find the table 'public.etf_exposure'" };
    const supabase = { from: () => {
      let isin;
      const api = {
        select: () => api, eq: (_c, v) => { isin = v; return api; },
        maybeSingle: async () => (missing ? { data: null, error: err } : { data: rows.get(isin) ?? null, error: null }),
        upsert: async (r) => { if (missing) return { error: err }; rows.set(r.isin, r); return { error: null }; },
      };
      return api;
    } };
    const get = createExposure({ fetch: up.fetch, supabase, now: c.now });
    const lines = await quiet(async () => {
      for (const i of SIX) assert.strictEqual((await get(i)).status, "ok");
      for (const i of SIX) await get(i);
    });
    assert.strictEqual(up.calls.length, 18, "la memoria doveva bastare al secondo giro");
    assert.strictEqual(lines.length, 1, lines.join("\n"));
    assert.match(lines[0], /schema\.sql/);
    missing = false;
    c.t += 11 * 60_000;
    await get(WORLD);
    assert.strictEqual(rows.get(WORLD).as_of, "2026-08-31");
    assert.strictEqual(up.calls.length, 18);
  });
}

// ── Endpoint, con il server vero ──────────────────────────────
async function testEndpoint(mode) {
  console.log(`\n▶ GET /api/exposure — modalità ${mode}`);
  const dir = process.env.TEST_DIR;
  const up = fakeJustEtf({ latency: 10 });
  const id = require.resolve(FETCH_MOD);
  require.cache[id] = { id, filename: id, loaded: true, exports: up.fetch, children: [], paths: [] };
  const port = mode === "supabase" ? 4721 : 4722;
  process.env.PORT = String(port);
  if (mode === "supabase") {
    process.env.SUPABASE_URL = "http://stub.local";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "stub-service-role-key";
    // Database senza la tabella: è lo stato del primo deploy.
    const gone = { data: null, error: { code: "42P01", message: "relation does not exist" } };
    const api = { select: () => api, eq: () => api, maybeSingle: async () => gone, upsert: async () => gone };
    const mod = path.join(dir, "server/supabase.js");
    require.cache[mod] = { id: mod, filename: mod, loaded: true, exports: { from: () => api, auth: {} }, children: [], paths: [] };
  } else {
    // Vuote e non cancellate: dotenv non sovrascrive le variabili già definite.
    process.env.SUPABASE_URL = process.env.SUPABASE_SERVICE_ROLE_KEY = "";
  }
  require(path.join(dir, "server/server.js"));
  await new Promise((r) => setTimeout(r, 300));
  const get = async (q) => {
    const r = await globalThis.fetch(`http://127.0.0.1:${port}/api/exposure${q}`);
    return { status: r.status, body: await r.json() };
  };

  await check("a freddo i sei ETF rispondono tutti 200, senza login", async () => {
    const res = await Promise.all(SIX.map((i) => get(`?isin=${i}`)));
    assert.deepStrictEqual(res.map((r) => r.status), Array(6).fill(200));
    assert.strictEqual(res[1].body.holdings[0].name, "NVIDIA Corp.");
    assert.ok(!("v" in res[0].body));
    assert.ok(up.maxParallel <= 2);
  });
  await check("ETC sull'oro → 200 con status none", async () => {
    const r = await get(`?isin=${GOLD}`);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.status, "none");
  });
  await check("ISIN mancante, malformato o con cifra di controllo errata → 400 senza chiamare JustETF", async () => {
    const n = up.calls.length;
    for (const q of ["", "?isin=abc", "?isin=IE00B4L5Y984", "?isin=../../etc/pas"]) assert.strictEqual((await get(q)).status, 400, q);
    assert.strictEqual(up.calls.length, n);
  });
  await check("niente in archivio e JustETF irraggiungibile → 502 generico in italiano", async () => {
    up.down = true;
    await quiet(async () => {
      for (let i = 0; i < 2; i++) { // la seconda dalla cache negativa
        const r = await get("?isin=IE000VAHT5T0");
        assert.strictEqual(r.status, 502);
        assert.match(r.body.error, /non disponibile/);
        assert.ok(!/ECONNRESET/.test(JSON.stringify(r.body)));
      }
    });
    up.down = false;
  });
  if (mode === "legacy") await check("il dato finisce in data/exposure.json, solo se valido", () => {
    const saved = JSON.parse(fs.readFileSync(path.join(dir, "data/exposure.json"), "utf8"));
    assert.deepStrictEqual(Object.keys(saved).sort(), [...SIX, GOLD].sort());
  });
}

// ── Runner ────────────────────────────────────────────────────
async function main() {
  if (process.env.TEST_MODE) return testEndpoint(process.env.TEST_MODE);
  await testParser();
  await testService();
  const { spawnSync } = require("child_process");
  for (const mode of ["supabase", "legacy"]) {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "exposure-server-")));
    fs.mkdirSync(path.join(dir, "server"));
    for (const f of fs.readdirSync(path.join(ROOT, "server")).filter((x) => x.endsWith(".js")))
      fs.copyFileSync(path.join(ROOT, "server", f), path.join(dir, "server", f));
    fs.symlinkSync(path.join(ROOT, "server/node_modules"), path.join(dir, "server/node_modules"));
    const r = spawnSync(process.execPath, [__filename], { cwd: dir, stdio: "inherit", env: { ...process.env, TEST_MODE: mode, TEST_DIR: dir } });
    if (r.status !== 0) process.exitCode = 1;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().then(
  () => {
    console.log(`  → ${passed} assert ok`);
    if (!process.env.TEST_MODE) console.log(process.exitCode ? "\n✗ Alcuni test sono falliti" : "\n✓ Tutti i test dell'esposizione sono passati");
    process.exit(process.exitCode || 0);
  },
  (e) => { console.error(e); process.exit(1); },
);
