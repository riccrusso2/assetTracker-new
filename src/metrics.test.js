import {
  calcReturns, calcCAGR, calcVolatility, calcMaxDrawdown, calcSharpe, calcSortino,
  riskQuality, buildHistory, drawdownSeries, allocationOverTime,
  contributionByAsset, monthlyReturnsGrid, benchmarkSeries, closedKeys,
  MIN_OBS_RATIO,
  syntheticRows, isSynthetic, syntheticLabel, SYNTHETIC_RESIDUAL,
  sliceSnapshots, periodReturn, growthAttribution,
} from "./metrics";
import { snapKey, r2 } from "./rebalance";

const pos = (name, price, quantity, id = name) => ({ id, name, price, quantity, value: price * quantity });
const snap = (label, year, month, totalValue, assets = []) => ({ label, year, month, totalValue, assets });

// Serie di n mesi che cresce di `rate` al mese, senza versamenti.
const grow = (n, rate) => {
  const out = [];
  let v = 1000;
  for (let i = 0; i < n; i++) {
    out.push(snap(`M${i}`, 2024 + Math.floor(i / 12), (i % 12) + 1, v, [pos("etf", v / 10, 10)]));
    v *= 1 + rate;
  }
  return out;
};

// ====================== rendimenti ======================

test("i versamenti non contano come guadagno", () => {
  // Da 1000 a 2000 mettendoci 900 di tasca: il guadagno è 100, non 1000.
  // Il denominatore è il capitale mediamente investito nel mese (Dietz
  // modificato): 1000 + 900/2 = 1450, perché i 900 non hanno lavorato per
  // tutto il mese. 100/1450 = 6,9%; col solo valore iniziale sarebbe 10%,
  // cioè il rendimento che si sarebbe avuto versando l'ultimo giorno.
  const r = calcReturns([{ t: "2026-01-01", v: 1000, cf: 0 }, { t: "2026-02-01", v: 2000, cf: 900 }]);
  expect(r).toHaveLength(1);
  expect(r[0]).toBeCloseTo(100 / 1450, 10);
});

test("un mese partito da valore zero viene saltato invece di dividere per zero", () => {
  const r = calcReturns([{ t: "2026-01-01", v: 0, cf: 0 }, { t: "2026-02-01", v: 500, cf: 500 }]);
  expect(r).toEqual([]);
});

test("buildHistory identifica gli asset per nome: cancellare e riaggiungere non falsa i flussi", () => {
  // Stesso asset, stesse quantità, id diverso al secondo mese (cancellato e
  // riaggiunto). Con la chiave sull'id il flusso esterno risulterebbe pari
  // all'intera posizione e il rendimento sparirebbe.
  const hist = buildHistory([
    snap("Gen", 2026, 1, 1000, [pos("Globale", 100, 10, "vecchio-id")]),
    snap("Feb", 2026, 2, 1100, [pos("Globale", 110, 10, "nuovo-id")]),
  ]);
  expect(hist[1].cf).toBe(0);
  expect(calcReturns(hist)).toEqual([0.1]);
});

test("CAGR annualizza la crescita nel tempo effettivamente trascorso", () => {
  const hist = [{ t: "2024-01-01", v: 1000, cf: 0 }, { t: "2025-01-01", v: 1100, cf: 0 },
                { t: "2026-01-01", v: 1210, cf: 0 }];
  expect(calcCAGR(hist)).toBeCloseTo(0.1, 3);
});

test("CAGR non calcolabile con un solo punto o con storia a durata zero", () => {
  expect(calcCAGR([{ t: "2026-01-01", v: 1000 }])).toBeNull();
  expect(calcCAGR([{ t: "2026-01-01", v: 1000 }, { t: "2026-01-01", v: 1100 }])).toBeNull();
});

test("max drawdown misura la buca più profonda, non l'ultima", () => {
  const hist = [
    { t: "2026-01-01", v: 1000, cf: 0 },
    { t: "2026-02-01", v: 1200, cf: 0 },
    { t: "2026-03-01", v: 600,  cf: 0 },   // −50% dal picco
    { t: "2026-04-01", v: 1000, cf: 0 },
  ];
  expect(calcMaxDrawdown(hist)).toBeCloseTo(-0.5, 3);
});

// ====================== soglie di attendibilità ======================

test("volatilità, Sharpe e Sortino tacciono sotto le 12 osservazioni", () => {
  const corta = grow(6, 0.01);      // 5 rendimenti
  expect(calcVolatility(buildHistory(corta))).toBeNull();
  expect(calcSharpe(buildHistory(corta))).toBeNull();
  expect(calcSortino(buildHistory(corta))).toBeNull();
  // …ma le metriche di andamento restano disponibili.
  expect(calcCAGR(buildHistory(corta))).not.toBeNull();
  expect(calcMaxDrawdown(buildHistory(corta))).not.toBeNull();
});

test("con storia sufficiente la volatilità si calcola", () => {
  const lunga = grow(MIN_OBS_RATIO + 2, 0.01);
  expect(calcVolatility(buildHistory(lunga))).not.toBeNull();
});

test("Sortino è nullo senza mesi negativi: non esiste rischio di ribasso da misurare", () => {
  expect(calcSortino(buildHistory(grow(20, 0.01)))).toBeNull();
});

test("riskQuality segnala quanto ci si può fidare del campione", () => {
  expect(riskQuality(5)).toBe("insufficiente");
  expect(riskQuality(18)).toBe("indicativo");
  expect(riskQuality(36)).toBe("solido");
});

// ====================== serie per i grafici ======================

test("la curva di drawdown resta a zero finché si sale e scende dopo il picco", () => {
  const snaps = [
    snap("Gen", 2026, 1, 1000, [pos("etf", 100, 10)]),
    snap("Feb", 2026, 2, 1200, [pos("etf", 120, 10)]),
    snap("Mar", 2026, 3, 900,  [pos("etf", 90, 10)]),
  ];
  const dd = drawdownSeries(snaps);
  expect(dd).toHaveLength(2);
  expect(dd[0]).toEqual({ label: "Feb", dd: 0 });
  expect(dd[1].dd).toBeCloseTo(-25, 1);
});

test("l'allocazione nel tempo è in percentuale e somma 100", () => {
  const rows = allocationOverTime([
    snap("Gen", 2026, 1, 1000, [pos("a", 60, 10), pos("b", 40, 10)]),
  ]);
  expect(rows[0].a + rows[0].b).toBeCloseTo(100, 6);
});

test("il contributo per asset separa il mercato dai versamenti e ordina per euro prodotti", () => {
  // "a" raddoppia il valore solo perché ci è stato versato dentro: non ha
  // prodotto nulla. "b" è cresciuto di prezzo.
  const rows = contributionByAsset([
    snap("Gen", 2026, 1, 2000, [pos("a", 100, 10), pos("b", 100, 10)]),
    snap("Feb", 2026, 2, 3200, [pos("a", 100, 20), pos("b", 120, 10)]),
  ]);
  expect(rows[0]).toEqual({ key: "b", gain: 200 });
  expect(rows[1]).toEqual({ key: "a", gain: 0 });
});

test("il contributo per asset richiede almeno due snapshot", () => {
  expect(contributionByAsset([snap("Gen", 2026, 1, 1000, [pos("a", 100, 10)])])).toEqual([]);
});

test("la griglia dei rendimenti raggruppa per anno e mese", () => {
  const snaps = [
    snap("Dic", 2025, 12, 1000, [pos("etf", 100, 10)]),
    snap("Gen", 2026, 1, 1100, [pos("etf", 110, 10)]),
    snap("Feb", 2026, 2, 1210, [pos("etf", 121, 10)]),
  ];
  const grid = monthlyReturnsGrid(snaps);
  expect(grid).toHaveLength(1);
  expect(grid[0].year).toBe(2026);
  expect(grid[0].months[1]).toBeCloseTo(10, 1);
  expect(grid[0].months[2]).toBeCloseTo(10, 1);
});

// Regressione: un mese a zero non produce rendimento (si dividerebbe per zero),
// quindi la serie dei rendimenti è più corta di quella degli snapshot. Chi
// indicizzava `snapshots[i + 1]` attribuiva ogni rendimento al mese sbagliato.
test("uno snapshot a zero non sposta le etichette dei mesi successivi", () => {
  const snaps = [
    snap("Gen", 2026, 1, 0,    []),
    snap("Feb", 2026, 2, 1000, [pos("etf", 100, 10)]),
    snap("Mar", 2026, 3, 1100, [pos("etf", 110, 10)]),
  ];
  const grid = monthlyReturnsGrid(snaps);
  expect(grid[0].months[3]).toBeCloseTo(10, 1);   // il +10% è di marzo
  expect(grid[0].months[2]).toBeUndefined();      // febbraio non ha un mese prima
  expect(drawdownSeries(snaps).map((d) => d.label)).toEqual(["Mar"]);
  expect(benchmarkSeries(snaps, "etf")).toEqual([]);  // niente prezzo base a gennaio
});

// ====================== benchmark ======================

test("benchmark: patrimonio e riferimento partono entrambi da 100", () => {
  const snaps = [
    snap("Gen", 2026, 1, 1000, [pos("Globale", 100, 10)]),
    snap("Feb", 2026, 2, 1100, [pos("Globale", 110, 10)]),
  ];
  const s = benchmarkSeries(snaps, "globale");
  expect(s[0]).toEqual({ label: "Gen", portfolio: 100, benchmark: 100 });
  expect(s[1].portfolio).toBeCloseTo(110, 1);
  expect(s[1].benchmark).toBeCloseTo(110, 1);
});

test("benchmark: un versamento alza il patrimonio ma non il confronto", () => {
  // Prezzo fermo, quantità raddoppiata: il patrimonio cresce, il rendimento no.
  // È il senso del confronto — misura la bravura, non il risparmio.
  const snaps = [
    snap("Gen", 2026, 1, 1000, [pos("Globale", 100, 10)]),
    snap("Feb", 2026, 2, 2000, [pos("Globale", 100, 20)]),
  ];
  const s = benchmarkSeries(snaps, "globale");
  expect(s[1].portfolio).toBeCloseTo(100, 6);
  expect(s[1].benchmark).toBeCloseTo(100, 6);
});

test("benchmark assente o senza prezzo iniziale: nessuna serie invece di una sbagliata", () => {
  const snaps = [
    snap("Gen", 2026, 1, 1000, [pos("Globale", 100, 10)]),
    snap("Feb", 2026, 2, 1100, [pos("Globale", 110, 10)]),
  ];
  expect(benchmarkSeries(snaps, "inesistente")).toEqual([]);
  expect(benchmarkSeries(snaps, null)).toEqual([]);
  expect(benchmarkSeries([], "globale")).toEqual([]);
});

test("benchmark: un mese in cui il riferimento manca resta un buco, non uno zero", () => {
  const snaps = [
    snap("Gen", 2026, 1, 1000, [pos("Globale", 100, 10)]),
    snap("Feb", 2026, 2, 1100, [pos("Altro", 50, 22)]),
  ];
  expect(benchmarkSeries(snaps, "globale")[1].benchmark).toBeNull();
});

// ====================== proiezione ======================
import { projectionScenarios, projectionCapital, depletionYear } from "./metrics";

test("proiezione: senza rendimento il capitale cresce solo dei versamenti", () => {
  const d = projectionScenarios({ start: 1000, monthly: 100, baseReturn: 0, years: 1 });
  expect(d.at(-1).base).toBe(2200);   // 1000 + 12 × 100
});

test("proiezione: la banda pessimistico-ottimistico contiene lo scenario base", () => {
  const d = projectionScenarios({ start: 10000, monthly: 500, baseReturn: 7, years: 10 });
  const last = d.at(-1);
  expect(last.pessimistic).toBeLessThan(last.base);
  expect(last.optimistic).toBeGreaterThan(last.base);
});

test("proiezione: il valore reale sconta l'inflazione e col 2% è nettamente sotto il nominale", () => {
  const d = projectionScenarios({ start: 10000, monthly: 0, baseReturn: 7, years: 20, inflation: 2 });
  const last = d.at(-1);
  expect(last.real).toBeLessThan(last.base);
  // 20 anni al 2%: circa un terzo di potere d'acquisto in meno.
  expect(last.real / last.base).toBeCloseTo(1 / Math.pow(1.02 / 1, 20), 1);
});

test("proiezione: senza inflazione nominale e reale coincidono", () => {
  const d = projectionScenarios({ start: 5000, monthly: 100, baseReturn: 5, years: 5 });
  expect(d.at(-1).real).toBe(d.at(-1).base);
});

test("proiezione: dopo l'inizio dei prelievi si smette di versare e il capitale cala", () => {
  const d = projectionScenarios({
    start: 100000, monthly: 1000, baseReturn: 0, years: 4,
    withdrawAfter: 2, withdrawMonthly: 2000,
  });
  expect(d[2].base).toBe(124000);            // 2 anni di versamenti
  expect(d[4].base).toBe(76000);             // 2 anni di prelievi
});

test("proiezione: il capitale si esaurisce a zero, non va in negativo", () => {
  const d = projectionScenarios({
    start: 10000, monthly: 0, baseReturn: 0, years: 5,
    withdrawAfter: 0, withdrawMonthly: 1000,
  });
  expect(d.at(-1).base).toBe(0);
  expect(Math.min(...d.map((x) => x.base))).toBe(0);
  expect(depletionYear(d)).toBe(1);
});

test("proiezione: senza prelievi il capitale non si esaurisce mai", () => {
  const d = projectionScenarios({ start: 1000, monthly: 100, baseReturn: 5, years: 10 });
  expect(depletionYear(d)).toBeNull();
});

test("proiezione a zero anni: solo il punto di partenza", () => {
  const d = projectionScenarios({ start: 1000, monthly: 100, baseReturn: 7, years: 0 });
  expect(d).toEqual([{ year: 0, base: 1000, pessimistic: 1000, optimistic: 1000, real: 1000 }]);
});

// ====================== perimetro dello snapshot ======================
// `totalValue` è sempre stato il patrimonio intero, mentre `assets[]` conteneva
// le sole posizioni quotate. Con i due perimetri disallineati il flusso esterno
// risultava sbagliato nei due versi, e da lì passano CAGR, volatilità, Sharpe,
// Sortino, drawdown, heatmap e benchmark.

const ret1 = (snaps) => calcReturns(buildHistory(snaps));

test("comprare con la liquidità già in portafoglio non è una perdita", () => {
  // 1000 di ETF + 1000 di cassa. Il mese dopo la cassa è diventata ETF: il
  // patrimonio non si è mosso, quindi il rendimento è zero.
  const before = snap("M0", 2026, 1, 2000, [
    pos("etf", 100, 10), ...syntheticRows({ totalCash: 1000 }),
  ]);
  const after = snap("M1", 2026, 2, 2000, [pos("etf", 100, 20)]);
  expect(ret1([before, after])).toEqual([0]);
});

test("un versamento in liquidità non è un guadagno", () => {
  const before = snap("M0", 2026, 1, 2000, [
    pos("etf", 100, 10), ...syntheticRows({ totalCash: 1000 }),
  ]);
  const after = snap("M1", 2026, 2, 4000, [
    pos("etf", 100, 10), ...syntheticRows({ totalCash: 3000 }),
  ]);
  expect(ret1([before, after])).toEqual([0]);
});

test("snapshot vecchi: la parte non quotata si ricostruisce dal totale", () => {
  // Nessuna riga sintetica, com'era prima: 1000 di ETF su 2000 di patrimonio.
  // I 1000 mancanti devono comportarsi come la cassa del test sopra.
  const before = snap("M0", 2026, 1, 2000, [pos("etf", 100, 10)]);
  const after  = snap("M1", 2026, 2, 2000, [pos("etf", 100, 20)]);
  expect(ret1([before, after])).toEqual([0]);
});

test("il mese di transizione al nuovo formato non inventa un flusso", () => {
  // Prima l'oro fisico stava solo dentro totalValue, poi diventa una riga.
  const legacy = snap("M0", 2026, 1, 1500, [pos("etf", 100, 10)]);
  const nuovo  = snap("M1", 2026, 2, 1500, [
    pos("etf", 100, 10),
    ...syntheticRows({ physGoldGrams: 10, physGoldPricePerGram: 50 }),
  ]);
  expect(ret1([legacy, nuovo])).toEqual([0]);
});

test("l'oro fisico che si rivaluta è rendimento, non un versamento", () => {
  const gold = (price) => syntheticRows({ physGoldGrams: 10, physGoldPricePerGram: price });
  const before = snap("M0", 2026, 1, 1500, [pos("etf", 100, 10), ...gold(50)]);
  const after  = snap("M1", 2026, 2, 1600, [pos("etf", 100, 10), ...gold(60)]);
  const [r] = ret1([before, after]);
  expect(r).toBeCloseTo(100 / 1500, 10);
});

test("una posizione liquidata del tutto è un prelievo, non una perdita", () => {
  // Regressione: buildHistory iterava sulle sole chiavi del mese corrente, e
  // un asset sparito non produceva flusso — il suo valore evaporava nel
  // rendimento.
  const before = snap("M0", 2026, 1, 1500, [pos("a", 100, 10), pos("b", 50, 10)]);
  const after  = snap("M1", 2026, 2, 1000, [pos("a", 100, 10)]);
  expect(ret1([before, after])).toEqual([0]);
});

test("le righe sintetiche si riconoscono per id e per chiave risolta", () => {
  const rows = syntheticRows({
    totalCash: 100, physGoldGrams: 5, physGoldPricePerGram: 60, startupsValue: 300,
  });
  expect(rows).toHaveLength(3);
  expect(rows.every(isSynthetic)).toBe(true);
  // I grafici ragionano per chiave, non per oggetto.
  expect(rows.every((a) => isSynthetic(snapKey(a)))).toBe(true);
  expect(rows.map((a) => syntheticLabel(snapKey(a))))
    .toEqual(["Liquidità", "Oro fisico", "Startup"]);
  expect(isSynthetic("etf")).toBe(false);
  // Le voci a zero non producono righe.
  expect(syntheticRows({ totalCash: 0, startupsValue: 0 })).toEqual([]);
});

test("la composizione nel tempo copre tutto il patrimonio, anche sugli snapshot vecchi", () => {
  const legacy = snap("M0", 2026, 1, 2000, [pos("etf", 100, 10)]);
  const nuovo  = snap("M1", 2026, 2, 2000, [
    pos("etf", 100, 10), ...syntheticRows({ totalCash: 1000 }),
  ]);
  const [a, b] = allocationOverTime([legacy, nuovo]);
  // Prima: metà quotato, metà "non quotato" — non 100% di ETF.
  expect(a.etf).toBe(50);
  expect(a[SYNTHETIC_RESIDUAL]).toBe(50);
  expect(b.etf).toBe(50);
  expect(b[snapKey({ id: "__cash__", name: "Liquidità" })]).toBe(50);
});

// ====================== finestra temporale ======================

describe("sliceSnapshots / periodReturn", () => {
  // Gen 2024 → Ago 2026, un punto al mese.
  const serie = [];
  for (let y = 2024; y <= 2026; y++) {
    for (let m = 1; m <= 12; m++) {
      if (y === 2026 && m > 8) break;
      serie.push(snap(`${m}/${y}`, y, m, 1000, [pos("etf", 100, 10)]));
    }
  }
  const NOW = new Date(2026, 7, 15);   // 15 agosto 2026

  test("«Tutto» non taglia niente", () => {
    expect(sliceSnapshots(serie, "all", NOW)).toBe(serie);
    expect(sliceSnapshots(serie, undefined, NOW)).toBe(serie);
  });

  test("YTD parte da gennaio dell'anno corrente e tiene il mese base", () => {
    const s = sliceSnapshots(serie, "ytd", NOW);
    // Gen–Ago 2026 sono 8 mesi, più dicembre 2025 come punto di partenza.
    expect(s).toHaveLength(9);
    expect(s[0]).toMatchObject({ year: 2025, month: 12 });
    expect(s.at(-1)).toMatchObject({ year: 2026, month: 8 });
  });

  test("1 anno copre 12 mesi di rendimento", () => {
    const s = sliceSnapshots(serie, "1y", NOW);
    expect(s).toHaveLength(13);            // 12 rendimenti + base
    expect(s[0]).toMatchObject({ year: 2025, month: 8 });
    expect(calcReturns(buildHistory(s))).toHaveLength(12);
  });

  test("3 anni su uno storico più corto restituisce quello che c'è", () => {
    const s = sliceSnapshots(serie, "3y", NOW);
    expect(s).toEqual(serie);              // il taglio cade prima del primo mese
  });

  test("periodo interamente successivo allo storico: nessun punto, non un errore", () => {
    const vecchi = [snap("1/2010", 2010, 1, 1000, [pos("etf", 100, 10)])];
    expect(sliceSnapshots(vecchi, "1y", NOW)).toEqual([]);
    expect(periodReturn([])).toBeNull();
  });

  test("il rendimento di periodo compone i mesi al netto dei versamenti", () => {
    // +10% netto, poi 110 di guadagno su 1.100 con 100 versati a metà mese:
    // 110/1.150 = 9,57%. Composto: 1,10 × 1,0957 − 1 = 20,52%. Non 21%: quel
    // numero presuppone che i 100 siano entrati l'ultimo giorno del mese.
    const s = [
      snap("M0", 2026, 1, 1000, [pos("etf", 100, 10)]),
      snap("M1", 2026, 2, 1100, [pos("etf", 110, 10)]),
      snap("M2", 2026, 3, 1310, [pos("etf", 121, 10), ...syntheticRows({ totalCash: 100 })]),
    ];
    expect(periodReturn(s)).toBeCloseTo(1.1 * (1 + 110 / 1150) - 1, 10);
  });
});

// ====================== attribuzione della crescita ======================

describe("growthAttribution", () => {
  test("separa i versamenti dal mercato", () => {
    const snaps = [
      snap("Gen", 2026, 1, 1000, [pos("a", 100, 10)]),
      // +5 quote a 110 → versamento 550; mercato: 10 quote × (110−100) = 100
      snap("Feb", 2026, 2, 1650, [pos("a", 110, 15)]),
    ];
    const rows = growthAttribution(snaps);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({ label: "Feb", contrib: 550, market: 100 });
  });

  // Regressione: quando le righe non quotate sono comparse per la prima volta
  // (liquidità, oro fisico, startup), il mese di transizione le leggeva come
  // posizioni appena acquistate — sul portafoglio reale ~21.000 € di versamenti
  // inventati in un mese in cui ne erano entrati 1.500.
  test("il mese in cui compaiono le righe non quotate non inventa un versamento", () => {
    const nonQuotato = { totalCash: 10_150, physGoldGrams: 55.93,
                         physGoldPricePerGram: 88.04, startupsValue: 4_748 };
    const nonQuotatoTot = 10_150 + 55.93 * 88.04 + 4_748;   // 19.821,87

    // Luglio, formato vecchio: le voci non quotate stanno solo dentro il totale.
    const lug = snap("Lug", 2026, 7, r2(14_971.44 + nonQuotatoTot),
      [pos("FTSE All-World", 159, 94.16)]);
    // Agosto, formato nuovo: le stesse voci diventano righe. L'unico movimento
    // reale del mese è l'acquisto di 9,44 quote di ETF, cioè 1.500,96 €.
    const ago = snap("Ago", 2026, 8, r2(16_472.4 + nonQuotatoTot), [
      pos("FTSE All-World", 159, 103.6),
      ...syntheticRows(nonQuotato),
    ]);

    const [row] = growthAttribution([lug, ago]);
    expect(row.contrib).toBeCloseTo(1_500.96, 1);
    expect(row.market).toBeCloseTo(0, 1);
    // Prima della correzione qui comparivano 21.322,83 € di versamenti, cioè
    // l'intero blocco non quotato letto come se fosse stato comprato quel mese.
    expect(row.contrib).toBeLessThan(2_000);
  });

  test("è coerente con i rendimenti: mercato = variazione − flussi", () => {
    const snaps = [
      snap("M0", 2026, 1, 2000, [pos("etf", 100, 10), ...syntheticRows({ totalCash: 1000 })]),
      // Comprati 1000 di ETF con la cassa: nessun versamento, nessun mercato.
      snap("M1", 2026, 2, 2000, [pos("etf", 100, 20)]),
    ];
    const [row] = growthAttribution(snaps);
    expect(row.contrib).toBe(0);
    expect(row.market).toBe(0);
    expect(periodReturn(snaps)).toBe(0);
  });
});


// ====================== regressioni sulle metriche di rischio ======================

test("Sortino: la semideviazione si divide per tutte le osservazioni, non per le sole negative", () => {
  // 24 mesi, 22 a +1% e 2 a −10%. Dividendo per i 2 mesi negativi la
  // semideviazione usciva 0,3464 invece di 0,1000: 3,5 volte troppo grande, e
  // con numeratore negativo faceva sembrare il Sortino migliore del vero.
  const r = [...Array(24)].map((_, i) => (i === 5 || i === 17 ? -0.10 : 0.01));
  let v = 100000;
  const hist = [{ t: "2024-01-01", v, cf: 0 }];
  r.forEach((x, i) => {
    v *= 1 + x;
    const mese = (i + 1) % 12 + 1, anno = 2024 + Math.floor((i + 1) / 12);
    hist.push({ t: `${anno}-${String(mese).padStart(2, "0")}-01`, v, cf: 0 });
  });

  const neg     = r.filter((x) => x < 0);
  const downDev = Math.sqrt((neg.reduce((a, b) => a + b ** 2, 0) / r.length) * 12);
  expect(downDev).toBeCloseTo(0.1, 6);
  expect(calcSortino(hist, 0.03)).toBeCloseTo((calcCAGR(hist) - 0.03) / downDev, 10);

  // Stesso numeratore di Sharpe: cambia solo il denominatore.
  const k = calcSharpe(hist, 0.03) / calcSortino(hist, 0.03);
  expect(k).toBeCloseTo(downDev / calcVolatility(hist), 10);
});

test("proiezione: lo scenario pessimistico può essere negativo, non viene azzerato", () => {
  // Con base 2% il pavimento a zero rendeva la banda asimmetrica (0/2/5).
  const d = projectionScenarios({ start: 1000, monthly: 0, baseReturn: 2, years: 1 });
  expect(d.at(-1).pessimistic).toBeLessThan(1000);
  // La serie è arrotondata al centesimo, quindi il confronto è al centesimo.
  expect(d.at(-1).pessimistic).toBeCloseTo(1000 * Math.pow(1 - 0.01 / 12, 12), 2);
});

describe("projectionCapital", () => {
  test("senza prelievi è capitale iniziale più versamenti", () => {
    const c = projectionCapital({ start: 100000, monthly: 500, years: 10 });
    expect(c.contributed).toBe(160000);
    expect(c.withdrawn).toBe(0);
    expect(c.netInvested).toBe(160000);
  });

  test("coi prelievi i versamenti si fermano e i prelievi escono", () => {
    // Regressione: il guadagno previsto si misurava su 10 anni di versamenti
    // anche quando dal quinto si passava a prelevare, e usciva negativo su una
    // proiezione ampiamente in guadagno.
    const c = projectionCapital({
      start: 100000, monthly: 500, years: 10,
      withdrawAfter: 5, withdrawMonthly: 1500,
    });
    expect(c.contributed).toBe(130000);   // 100.000 + 500 × 12 × 5
    expect(c.withdrawn).toBe(90000);      // 1.500 × 12 × 5
    expect(c.netInvested).toBe(40000);

    const finale = projectionScenarios({
      start: 100000, monthly: 500, baseReturn: 7, years: 10,
      withdrawAfter: 5, withdrawMonthly: 1500,
    }).at(-1).base;
    expect(finale - c.netInvested).toBeGreaterThan(0);
  });

  test("prelievo che parte oltre l'orizzonte: nessun prelievo conteggiato", () => {
    const c = projectionCapital({
      start: 1000, monthly: 100, years: 5, withdrawAfter: 8, withdrawMonthly: 500,
    });
    expect(c.contributed).toBe(7000);
    expect(c.withdrawn).toBe(0);
  });
});

// ====================== posizioni chiuse ======================

test("chiuso è ciò che si possedeva e nell'ultimo snapshot non c'è più", () => {
  const snaps = [
    snap("Gen", 2026, 1, 0, [pos("Tenuto", 10, 1), pos("Rimosso", 10, 1), pos("Venduto", 10, 1), pos("Tracker", 10, 0)]),
    snap("Feb", 2026, 2, 0, [pos("Tenuto", 11, 1), pos("Venduto", 11, 0), pos("Tracker", 11, 0), pos("Nuovo", 5, 1)]),
  ];
  expect([...closedKeys(snaps)].sort()).toEqual(["rimosso", "venduto"]);
  expect(closedKeys([]).size).toBe(0);
});

test("un asset venduto e ricomprato non è chiuso, e le righe sintetiche non contano", () => {
  const snaps = [
    snap("Gen", 2026, 1, 0, [pos("A", 10, 1), ...syntheticRows({ totalCash: 100 })]),
    snap("Feb", 2026, 2, 0, []),
    snap("Mar", 2026, 3, 0, [pos("A", 12, 2)]),
  ];
  expect(closedKeys(snaps).size).toBe(0);
});
