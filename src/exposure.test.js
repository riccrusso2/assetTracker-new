import { calcExposure, exposureAssets, isValidIsin, normalizeName, topWithOther } from "./exposure";

const fund = (holdings, extra = {}) => ({
  status: "ok", asOf: "2026-08-31", fetchedAt: "2026-10-22T10:00:00Z",
  holdings: holdings.map(([isin, name, weight]) => ({ isin, name, weight })),
  holdingsCount: 500, countries: [], sectors: [], partial: false, ...extra,
});
const alloc = (o) => Object.entries(o).map(([name, weight]) => ({ name, weight }));
const etf = (isin, value, extra = {}) => ({ isin, name: isin, value, bond: false, ...extra });
const find = (res, name) => res.companies.find((c) => c.name === name);

const APPLE = ["US0378331005", "Apple"], NVIDIA = ["US67066G1040", "NVIDIA Corp."];
const MSFT = ["US5949181045", "Microsoft Corp"];
const GOOG_A = ["US02079K3059", "Alphabet, Inc. A"], GOOG_C = ["US02079K1079", "Alphabet, Inc. C"];

// Dieci partecipazioni riempitive, tutte allo stesso peso e tutte diverse.
const filler = (tag, n, weight) => Array.from({ length: n }, (_, i) =>
  [`US${tag}${String(i).padStart(3, "0")}1000`, `${tag} ${i}`, weight]);

describe("portafoglio 60% MSCI World, 40% S&P 500", () => {
  const world = fund([[...APPLE, 5], [...NVIDIA, 4], [...GOOG_A, 2], [...GOOG_C, 1]], {
    countries: alloc({ "United States": 70, Japan: 6, Other: 24 }),
    sectors: alloc({ Technology: 30, Finance: 20, Other: 50 }),
  });
  const sp500 = fund([[...APPLE, 7], [...MSFT, 6], [...GOOG_A, 3]], {
    countries: alloc({ "United States": 95, Ireland: 2 }), // mancano 3 punti
    sectors: alloc({ "Information Technology": 40, Financials: 10, Other: 50 }),
  });
  const res = calcExposure({
    etfs: [etf("W", 6000), etf("S", 4000)], data: { W: world, S: sp500 }, grandTotal: 20000,
  });

  test("somma la stessa società nei due ETF, pesata per il valore", () => {
    expect(find(res, "Apple").weight).toBeCloseTo(0.6 * 5 + 0.4 * 7, 10);          // 5,8
    expect(find(res, "NVIDIA").weight).toBeCloseTo(0.6 * 4, 10);                   // 2,4
    expect(find(res, "Microsoft").weight).toBeCloseTo(0.4 * 6, 10);                // 2,4
    expect(find(res, "Alphabet").weight).toBeCloseTo(0.6 * (2 + 1) + 0.4 * 3, 10); // 3,0
    expect(res.companies).toHaveLength(4);
    expect(find(res, "Apple").etfCount).toBe(2);
    expect(find(res, "NVIDIA").etfCount).toBe(1);
    expect(res.companiesTotal).toBeCloseTo(13.6, 10);
  });

  test("Paesi e settori: sinonimi uniti, il resto a 100 in Altri", () => {
    expect(res.countries.rows).toEqual([
      { name: "Stati Uniti", weight: expect.closeTo(80, 10) },
      { name: "Giappone", weight: expect.closeTo(3.6, 10) },
      { name: "Irlanda", weight: expect.closeTo(0.8, 10) },
    ]);
    expect(res.countries.other).toBeCloseTo(0.6 * 24 + 0.4 * 3, 10);
    expect(res.sectors.rows.map((r) => r.name)).toEqual(["Informatica", "Finanza"]);
    expect(res.sectors.rows[0].weight).toBeCloseTo(34, 10);
    expect(res.sectors.other).toBeCloseTo(50, 10);
  });

  test("sul patrimonio si moltiplica per la quota coperta", () => {
    expect(res.value).toBe(10000);
    expect(res.scale).toBe(0.5);
  });

  test("patrimonio a zero → scala mancante, non 0", () => {
    expect(calcExposure({ etfs: [etf("W", 1)], data: { W: world }, grandTotal: 0 }).scale).toBeNull();
  });
});

test("conta il valore investito, non il numero di quote", () => {
  // 100 quote da 1 € contro 1 quota da 300 €: il secondo ETF pesa il 75%.
  const { etfs } = exposureAssets([
    { name: "A", identifier: "IE00B4L5Y983", quantity: 100, lastPrice: 1, assetClass: "ETF" },
    { name: "B", identifier: "IE00BK5BQT80", quantity: 1, lastPrice: 300, assetClass: "ETF" },
  ]);
  const res = calcExposure({
    etfs, grandTotal: 400,
    data: { IE00B4L5Y983: fund([[...APPLE, 10]]), IE00BK5BQT80: fund([[...MSFT, 10]]) },
  });
  expect(find(res, "Apple").weight).toBeCloseTo(2.5, 10);
  expect(find(res, "Microsoft").weight).toBeCloseTo(7.5, 10);
});

describe("quali asset si interrogano", () => {
  const a = (name, assetClass, identifier = "IE00B4L5Y983", quantity = 1, lastPrice = 10) =>
    ({ name, assetClass, identifier, quantity, lastPrice });

  test("crypto, oro, commodity e azioni singole restano fuori, con il motivo", () => {
    const { etfs, excluded } = exposureAssets([
      a("Mondo", "ETF"), a("BTC", "Crypto"), a("Oro", "Oro"), a("Petrolio", "Commodity"),
      a("Apple", "Azione", "US0378331005"), a("Senza ISIN", "ETF", ""), a("Refuso", "ETF", "IE00B4L5Y984"),
      a("Venduto", "ETF", "IE00BK5BQT80", 0), a("Senza prezzo", "ETF", "IE00BK5BQT80", 5, null),
      a("Titoli di Stato", "Bond", "IE00BKM4GZ66"),
    ]);
    expect(etfs.map((e) => [e.name, e.bond])).toEqual([["Mondo", false], ["Titoli di Stato", true]]);
    expect(excluded).toEqual([
      { name: "BTC", reason: "nature" }, { name: "Oro", reason: "nature" }, { name: "Petrolio", reason: "nature" },
      { name: "Apple", reason: "stock" }, { name: "Senza ISIN", reason: "isin" }, { name: "Refuso", reason: "isin" },
    ]);
  });

  test("lo stesso ISIN su due righe è una posizione sola", () => {
    const { etfs } = exposureAssets([a("Mondo", "ETF"), a("Mondo bis", "ETF", " ie00b4l5y983 ", 2)]);
    expect(etfs).toEqual([{ isin: "IE00B4L5Y983", name: "Mondo", value: 30, bond: false }]);
  });

  test("lista vuota o assente", () => {
    expect(exposureAssets([])).toEqual({ etfs: [], excluded: [] });
    expect(exposureAssets(undefined)).toEqual({ etfs: [], excluded: [] });
  });

  test("cifra di controllo dell'ISIN", () => {
    expect(isValidIsin("IE000VAHT5T0")).toBe(true);
    expect(isValidIsin("IE000VAHT5T1")).toBe(false);
  });
});

describe("identità delle società", () => {
  // Un ETF per titolo, tutti dello stesso valore: quante società ne escono?
  const merge = (...lists) => {
    const data = Object.fromEntries(lists.map((l, i) => [`E${i}`, fund(l.map((x) => [...x, 5]))]));
    return calcExposure({ etfs: Object.keys(data).map((k) => etf(k, 1)), data, grandTotal: 1 })
      .companies.map((c) => c.name).sort();
  };

  test("Alphabet A e C, anche dove manca l'ISIN", () => {
    expect(merge([GOOG_A, GOOG_C])).toEqual(["Alphabet"]);
    expect(merge([GOOG_A], [[null, "Alphabet Inc. Class C"]])).toEqual(["Alphabet"]);
    expect(merge([[null, "Alphabet, Inc. A"]], [[null, "Alphabet, Inc. C"]])).toEqual(["Alphabet"]);
  });

  test("Samsung ordinaria e privilegiata", () => {
    const ord = ["KR7005930003", "Samsung Electronics Co., Ltd."], pref = ["KR7005931001", "Samsung Electronics Co., Ltd. Pref."];
    expect(merge([ord, pref])).toEqual(["Samsung Electronics"]);
    expect(merge([ord], [[null, "Samsung Electronics"]])).toEqual(["Samsung Electronics"]);
  });

  test("TSMC azione e ADR", () => {
    const tw = ["TW0002330008", "Taiwan Semiconductor Manufacturing Co., Ltd."], adr = ["US8740391003", "Taiwan Semiconductor ADR"];
    expect(merge([tw], [adr])).toEqual(["TSMC"]);
    expect(merge([adr], [[null, "Taiwan Semiconductor Manufacturing Co., Ltd."]])).toEqual(["TSMC"]);
  });

  test("una società qualsiasi si ritrova anche senza ISIN o con un nome diverso", () => {
    expect(merge([NVIDIA], [[null, "NVIDIA"]])).toEqual(["NVIDIA"]);
    expect(merge([["KYG875721634", "Tencent Holdings Ltd."]], [["KYG875721634", "Tencent"]])).toHaveLength(1);
  });

  test("società diverse restano diverse", () => {
    expect(merge([["US58933Y1055", "Merck & Co., Inc."]], [["DE0006599905", "Merck KGaA"]], [[null, "Merck KGaA"]])).toHaveLength(2);
    expect(merge([["US1912161007", "The Coca-Cola Co."], ["CH0198251305", "Coca-Cola HBC AG"]])).toHaveLength(2);
    expect(merge([["KR7005930003", "Samsung Electronics Co., Ltd."], ["KR7006400006", "Samsung SDI Co., Ltd."]])).toHaveLength(2);
    // Stesso nome normalizzato, emittenti USA diversi: decide l'ISIN…
    expect(merge([["US1111111000", "First Corp."], ["US2222222000", "First Inc."]])).toHaveLength(2);
    // …e senza ISIN non si sceglie a caso a quale delle due appartiene.
    expect(merge([["US1111111000", "First Corp."], ["US2222222000", "First Inc."]], [[null, "First"]])).toHaveLength(3);
  });

  test("normalizzazione dei nomi", () => {
    expect(normalizeName("The TJX Cos")).toBe("tjx");
    expect(normalizeName("Nestlé S.A.")).toBe("nestle");
    expect(normalizeName("Novo Nordisk A/S Class B")).toBe("novo nordisk");
    expect(normalizeName("Co")).toBe("co");
  });
});

describe("posizioni certe e non certe", () => {
  test("una società mai vista può valere quanto la decima: sotto quel livello niente è certo", () => {
    // Decima = 1. Apple a 5 è al sicuro; le nove a 1 no.
    const res = calcExposure({ etfs: [etf("A", 1)], data: { A: fund([[...APPLE, 5], ...filler("AAA", 9, 1)]) }, grandTotal: 1 });
    expect(find(res, "Apple").certain).toBe(true);
    expect(res.companies.filter((c) => c.certain)).toHaveLength(1);
  });

  test("ETF con al massimo dieci titoli: l'elenco è completo e tutto è certo", () => {
    const data = { A: fund([[...APPLE, 60], [...MSFT, 40]], { holdingsCount: 2 }) };
    const res = calcExposure({ etfs: [etf("A", 1)], data, grandTotal: 1 });
    expect(res.companies.every((c) => c.certain && c.max === c.weight)).toBe(true);
  });

  test("chi manca da un ETF pesa lì al più quanto la sua decima, per ogni classe nota", () => {
    const data = {
      A: fund([[...APPLE, 8], [...GOOG_A, 6], ...filler("AAA", 8, 2)]),
      B: fund(filler("BBB", 10, 3)),
    };
    const res = calcExposure({ etfs: [etf("A", 1), etf("B", 1)], data, grandTotal: 1 });
    expect(find(res, "Apple").max).toBeCloseTo(4 + 0.5 * 3, 10);
    // Alphabet: classe C possibile in A (≤ 2), classi A e C possibili in B (≤ 3 ciascuna).
    expect(find(res, "Alphabet").max).toBeCloseTo(3 + 0.5 * 2 + 0.5 * 6, 10);
  });

  test("dieci rivali note che possono superarla bastano a toglierle la certezza", () => {
    // Nell'ETF A (completo) X vale 9 e altre dieci 8 ciascuna; nell'ETF B quelle
    // stesse dieci non sono elencate ma potrebbero valere fino a 3.
    const ten = filler("AAA", 10, 8);
    const X = ["US9999991000", "X"];
    const data = {
      A: fund([[...X, 9], ...ten], { holdingsCount: 11 }),
      B: fund(filler("BBB", 10, 3)),
    };
    const res = calcExposure({ etfs: [etf("A", 1), etf("B", 1)], data, grandTotal: 1 });
    expect(res.companies[0].name).toBe("X");
    expect(res.companies[0].certain).toBe(false);
  });

  test("un ETF senza elenco delle partecipazioni toglie ogni certezza", () => {
    const data = { A: fund([[...APPLE, 60], [...MSFT, 40]], { holdingsCount: 2 }), B: fund([], { countries: alloc({ Japan: 100 }) }) };
    const res = calcExposure({ etfs: [etf("A", 1), etf("B", 1)], data, grandTotal: 1 });
    expect(res.companies.some((c) => c.certain)).toBe(false);
    expect(res.coverage.noCompanies).toEqual(["B"]);
  });
});

describe("copertura", () => {
  const ok = fund([[...APPLE, 5]], { countries: alloc({ "South Korea": 60, Korea: 40 }), asOf: "2026-07-31" });
  const res = calcExposure({
    etfs: [etf("A", 3000), etf("B", 1000), etf("C", 500), etf("D", 500)],
    data: { A: ok, B: { ...ok, asOf: "2026-08-31", stale: true, partial: true }, C: { status: "none" } },
    grandTotal: 10000,
  });

  test("un ETF senza dati esce dal denominatore e viene dichiarato", () => {
    expect(res.value).toBe(4000);
    expect(res.scale).toBe(0.4);
    expect(find(res, "Apple").weight).toBeCloseTo(5, 10);
    expect(res.coverage).toMatchObject({
      total: 4, covered: 2, none: ["C"], failed: ["D"], stale: ["B"], partial: ["B"],
      asOfMin: "2026-07-31", asOfMax: "2026-08-31",
    });
  });

  test("le varianti dello stesso Paese si sommano", () => {
    expect(res.countries.rows).toEqual([{ name: "Corea del Sud", weight: expect.closeTo(100, 10) }]);
  });

  test("nessun ETF, o nessuno con dati", () => {
    for (const args of [{ etfs: [], data: {} }, { etfs: [etf("A", 1)], data: {} }]) {
      const r = calcExposure({ ...args, grandTotal: 100 });
      expect(r).toMatchObject({ value: 0, scale: 0, companies: [], companiesTotal: null,
        countries: { rows: [], other: 0 }, sectors: { rows: [], other: 0 } });
      expect(r.coverage.asOfMin).toBeNull();
    }
  });
});

test("obbligazioni: contano per Paesi e settori, gli emittenti non entrano in classifica", () => {
  const data = {
    A: fund([[...APPLE, 10]], { countries: alloc({ "United States": 100 }) }),
    B: fund([[null, "United States Treasury", 30]], { countries: alloc({ Italy: 100 }) }),
  };
  const res = calcExposure({ etfs: [etf("A", 1), etf("B", 1, { bond: true })], data, grandTotal: 2 });
  expect(res.companies.map((c) => c.name)).toEqual(["Apple"]);
  expect(res.companies[0].weight).toBeCloseTo(5, 10); // il denominatore comprende l'obbligazionario
  expect(res.countries.rows.map((r) => r.weight)).toEqual([50, 50]);
  expect(res.coverage.bonds).toEqual(["B"]);
});

test("le voci oltre le prime n finiscono in Altri; un nome ignoto resta com'è", () => {
  const data = { A: fund([], { countries: alloc({ "United States": 50, Atlantis: 20, Japan: 10, Other: 20 }) }) };
  const { countries } = calcExposure({ etfs: [etf("A", 1)], data, grandTotal: 1 });
  expect(topWithOther(countries, 2)).toEqual({
    rows: [{ name: "Stati Uniti", weight: 50 }, { name: "Atlantis", weight: 20 }], other: 30,
  });
});

// Sei ETF reali (dati JustETF di agosto 2026) con pesi arrotondati: i risultati
// sono quelli del prototipo con cui è stata approvata la card.
test("sei ETF reali: classifica, accorpamenti e certezza", () => {
  const F = {
    W48: [48.74, [[...APPLE, 4.74], [...NVIDIA, 4.55], [...MSFT, 3.69], ["US0231351067", "Amazon.com, Inc.", 2.22],
      ["TW0002330008", "Taiwan Semiconductor Manufacturing Co., Ltd.", 1.68], [...GOOG_A, 1.58], ["US11135F1012", "Broadcom Inc.", 1.44],
      ["US30303M1027", "Meta Platforms", 1.29], [...GOOG_C, 1.23], ["US88160R1014", "Tesla", 1.11]], 60.35],
    W16: [16.21, [[...NVIDIA, 5.53], [...APPLE, 5.07], [...MSFT, 3.90], ["US0231351067", "Amazon.com, Inc.", 2.74], [...GOOG_A, 2.17],
      ["US11135F1012", "Broadcom Inc.", 1.82], [...GOOG_C, 1.71], ["US30303M1027", "Meta Platforms", 1.37],
      ["US5951121038", "Micron Technology", 1.18], ["US88160R1014", "Tesla", 1.15]], 70.32],
    EM: [7.74, [["TW0002330008", "Taiwan Semiconductor Manufacturing Co., Ltd.", 13.20], ["KR7005930003", "Samsung Electronics Co., Ltd.", 6.27],
      ["KR7000660001", "SK hynix, Inc.", 4.77], ["KYG875721634", "Tencent Holdings Ltd.", 2.51], ["KYG017191142", "Alibaba Group Holding Ltd.", 1.72],
      ["TW0002454006", "MediaTek, Inc.", 1.26], ["TW0002308004", "Delta Electronics, Inc.", 0.80], ["KR7005931001", "Samsung Electronics Co., Ltd.", 0.77],
      ["CNE1000002H1", "China Construction Bank Corp.", 0.72], ["TW0002317005", "Hon Hai Precision Industry Co., Ltd.", 0.68]], 0],
    QUA: [9.19, [[...MSFT, 6.28], [...APPLE, 5.47], [...NVIDIA, 5.17], ["US92826C8394", "Visa, Inc.", 3.58], ["US30303M1027", "Meta Platforms", 3.29],
      ["NL0010273215", "ASML Holding NV", 2.98], ["US5324571083", "Eli Lilly & Co.", 2.48], ["US57636Q1040", "Mastercard, Inc.", 2.08],
      ["US5128073062", "Lam Research", 1.92], ["US8725401090", "The TJX Cos", 1.89]], 69.78],
    MOM: [8.94, [["US5951121038", "Micron Technology", 5.16], ["US0079031078", "AMD", 3.68], [...GOOG_A, 2.75], ["NL0010273215", "ASML Holding NV", 2.59],
      ["US4781601046", "Johnson & Johnson", 2.50], ["US4581401001", "Intel Corp.", 2.38], ["US30233Q1085", "ExxonMobil Holdings Corp.", 2.32],
      [...GOOG_C, 2.17], ["US17275R1023", "Cisco Systems, Inc.", 1.95], ["US5128073062", "Lam Research", 1.92]], 57.39],
    VAL: [9.18, [["US5951121038", "Micron Technology", 14.06], ["US17275R1023", "Cisco Systems, Inc.", 2.97], ["US92343V1044", "Verizon Communications", 2.20],
      ["JP3633400001", "Toyota Motor Corp.", 1.72], ["US00206R1023", "AT&T, Inc.", 1.71], ["US20030N1019", "Comcast Corp.", 1.46],
      ["US7475251036", "QUALCOMM, Inc.", 1.39], ["US42824C1099", "Hewlett Packard Ent /US", 1.29], ["US7170811035", "Pfizer Inc.", 1.13],
      ["US37045V1008", "General Motors Co.", 1.12]], 46.18],
  };
  const res = calcExposure({
    etfs: Object.entries(F).map(([k, [w]]) => etf(k, w)),
    data: Object.fromEntries(Object.entries(F).map(([k, [, h, us]]) => [k, fund(h, { countries: alloc({ "United States": us }) })])),
    grandTotal: 200,
  });
  expect(res.companies.map((c) => [c.name, Number(c.weight.toFixed(2)), c.etfCount, c.certain])).toEqual([
    ["Apple", 3.63, 3, true], ["NVIDIA", 3.59, 3, true], ["Microsoft", 3.01, 3, true], ["Alphabet", 2.44, 3, true],
    ["Micron Technology", 1.94, 3, true], ["TSMC", 1.84, 2, true], ["Amazon", 1.53, 2, true],
    ["Meta Platforms", 1.15, 3, false], ["Broadcom", 1.00, 2, false], ["Tesla", 0.73, 2, false],
  ]);
  expect(res.companiesTotal).toBeCloseTo(20.86, 1);
  expect(res.countries.rows[0].weight).toBeCloseTo(56.59, 1);
});
