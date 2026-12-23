// Test di fumo su tutte le tab, con un portafoglio realistico: movimenti,
// storico con un buco, vendita in perdita. Serve perché ogni tab si monta solo
// quando la si apre — un errore di render in Analisi o Movimenti non si vede
// finché non ci si clicca sopra.
import "@testing-library/jest-dom";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import App from "./App";
import { apiFetch } from "./api";

global.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };

jest.mock("./api");
jest.mock("./supabaseClient", () => ({ supabase: null }));

const CONFIG = {
  version: 5,
  totalCash: 3000,
  assets: [
    { id: "a1", name: "Globale", identifier: "IE00B4L5Y983", quantity: 0, costBasis: 0,
      lastPrice: 120, targetWeight: 90, assetClass: "ETF" },
    { id: "a2", name: "Bitcoin ETP", identifier: "", quantity: 1, costBasis: 400,
      lastPrice: 500, targetWeight: 5, assetClass: "Crypto", targetOnTotal: true },
  ],
  startups: [],
  assetClasses: ["ETF", "Crypto"],
  goldEtf: { id: "gold-etf", name: "Gold ETF", identifier: "", quantity: 0, costBasis: 0, lastPrice: null,
             targetWeight: 0, assetClass: "Oro" },
  physGold: { grams: 0, pricePerGram18kt: null, lastUpdated: null },
  settings: { benchmarkKey: "globale", inflation: 2, rebalanceBand: 0 },
  transactions: [
    { id: "t1", date: "2026-01-15", assetKey: "globale", type: "buy", quantity: 10, price: 100, fee: 5 },
    { id: "t2", date: "2026-03-10", assetKey: "globale", type: "buy", quantity: 5, price: 110, fee: 5 },
    { id: "t3", date: "2026-05-10", assetKey: "globale", type: "sell", quantity: 3, price: 90, fee: 5 },
    { id: "t4", date: "2026-04-01", assetKey: "globale", type: "dividend", amount: 40, fee: 4 },
  ],
  // Due mesi identici: 2.000 di entrate, 1.200 di spese → 800 risparmiati, 40%.
  // Spesa media 1.200 × 3 mesi = 3.600 di fondo contro 3.000 di liquidità:
  // mancano 600, quindi l'investibile del mese è 800 − 600 = 200.
  cashflow: [
    { id: "c1", year: 2026, month: 1, salary: 2000, extra: 0, expenses: 1200 },
    { id: "c2", year: 2026, month: 2, salary: 2000, extra: 0, expenses: 1200 },
  ],
};

// Gen, Feb, Apr, Mag: manca marzo, il caso che nella realtà si risolveva a mano.
const SNAPSHOTS = [
  { label: "Gen 2026", year: 2026, month: 1, totalValue: 4500,
    assets: [{ id: "a1", name: "Globale", price: 100, quantity: 10, value: 1000 }] },
  { label: "Feb 2026", year: 2026, month: 2, totalValue: 4700,
    assets: [{ id: "a1", name: "Globale", price: 105, quantity: 10, value: 1050 }] },
  { label: "Apr 2026", year: 2026, month: 4, totalValue: 5200,
    assets: [{ id: "a1", name: "Globale", price: 115, quantity: 15, value: 1725 }] },
  { label: "Mag 2026", year: 2026, month: 5, totalValue: 5000,
    assets: [{ id: "a1", name: "Globale", price: 90, quantity: 12, value: 1080 }] },
];

const ok = (body) => Promise.resolve({ ok: true, status: 200, json: async () => body });

beforeEach(() => {
  jest.clearAllMocks();
  apiFetch.mockImplementation((path) => {
    if (path === "/api/config")    return ok(CONFIG);
    if (path === "/api/snapshots") return ok(SNAPSHOTS);
    return ok({});
  });
});

// user-event v13: niente setup(), si chiama direttamente.
const openTab = async (name) => {
  const buttons = await screen.findAllByRole("button", { name: new RegExp(name, "i") });
  await userEvent.click(buttons[0]);
};

test("ogni tab si monta senza errori con un portafoglio completo", async () => {
  render(<App />);
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/api/config"));

  for (const tab of ["Bilancio", "Portafoglio", "Movimenti", "Analisi", "Proiezione", "Ribilanciamento", "Impostazioni"]) {
    await openTab(tab);
    expect(document.querySelector(".tab-content")).toBeInTheDocument();
  }
});

test("Movimenti mostra il registro e i risultati che ne derivano", async () => {
  render(<App />);
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/api/config"));
  await openTab("Movimenti");

  expect(await screen.findByText(/4 registrati/i)).toBeInTheDocument();
  expect(screen.getAllByText(/Acquisto/).length).toBeGreaterThan(0);
  expect(screen.getByText(/Vendita/)).toBeInTheDocument();
  expect(screen.getByText(/Dividendo/)).toBeInTheDocument();
  expect(screen.getAllByText(/^XIRR$/).length).toBeGreaterThan(0);
});

test("la posizione mostrata viene dai movimenti, non dai campi salvati", async () => {
  // A config l'asset ha quantity 0; i movimenti dicono 10 + 5 − 3 = 12.
  render(<App />);
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/api/config"));
  await openTab("Portafoglio");

  const row = (await screen.findAllByText("Globale"))[0].closest("tr");
  expect(row).toHaveTextContent("12");
});

test("Analisi segnala il mese mancante nella serie", async () => {
  render(<App />);
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/api/config"));
  await openTab("Analisi");

  expect(await screen.findByText(/Mancano 1 mesi/i)).toBeInTheDocument();
  expect(screen.getAllByText(/Mar 2026/).length).toBeGreaterThan(0);
});

test("Analisi calcola il fisco e mostra la regola degli ETF", async () => {
  render(<App />);
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/api/config"));
  await openTab("Analisi");

  expect(await screen.findByText(/Imposta latente/i)).toBeInTheDocument();
  expect(screen.getByText(/Zainetto fiscale/i)).toBeInTheDocument();
  // Il criterio è dichiarato in chiaro: è diverso dal PMC usato altrove.
  expect(screen.getByText(/LIFO/)).toBeInTheDocument();
  // La vendita a 90 di lotti comprati a 110 è in perdita: niente da tassare,
  // ma la minusvalenza resta nello zainetto.
  expect(screen.getByText(/usabile fino al/i)).toBeInTheDocument();
});

// Il registro parte vuoto: è lo stato in cui si trova chi apre la tab per la
// prima volta, ed è quello in cui i due bug sotto erano invisibili.
describe("adozione del registro su un portafoglio senza movimenti", () => {
  const VIRGIN = {
    ...CONFIG,
    transactions: [],
    // Posizione inserita a mano, come nelle config pre-v4.
    assets: [{ id: "a1", name: "Globale", identifier: "IE00B4L5Y983", quantity: 94.164474,
               costBasis: 135.54, lastPrice: 150, targetWeight: 100, assetClass: "ETF" }],
    goldEtf: { ...CONFIG.goldEtf, identifier: "", quantity: 0 },
    settings: {},
  };

  beforeEach(() => {
    apiFetch.mockImplementation((path) => {
      if (path === "/api/config")    return ok(VIRGIN);
      if (path === "/api/snapshots") return ok(SNAPSHOTS);
      return ok({});
    });
  });

  // Regressione: `uid()` (generatore di id) era ombreggiato dentro App dalla
  // const `uid` con l'id utente. Il click lanciava "uid is not a function" e
  // non succedeva niente — nessun errore a schermo.
  test("«Genera dalle posizioni attuali» crea i movimenti", async () => {
    render(<App session={{ user: { id: "u1", email: "a@b.c" } }} />);
    await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/api/config"));
    await openTab("Movimenti");

    await userEvent.click(await screen.findByRole("button", { name: /Genera dalle posizioni/i }));

    expect(await screen.findByText(/1 registrati/i)).toBeInTheDocument();
    expect(screen.getByText("Posizione iniziale")).toBeInTheDocument();
    // La posizione non cambia: il seed riproduce quantità e PMC inseriti a mano.
    await openTab("Portafoglio");
    expect((await screen.findAllByText("Globale"))[0].closest("tr")).toHaveTextContent("94.164474");
  }, 20000);

  // Regressione: il primo movimento su un asset lo faceva passare al registro,
  // e senza la riga di partenza la posizione diventava quella del solo
  // movimento — 94 quote sostituite dalle 3 appena comprate.
  test("«Segna come eseguito» aggiunge l'acquisto, non sostituisce la posizione", async () => {
    jest.spyOn(window, "confirm").mockReturnValue(true);
    render(<App session={{ user: { id: "u1", email: "a@b.c" } }} />);
    await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/api/config"));
    await openTab("Ribilanciamento");

    await userEvent.click(await screen.findByRole("button", { name: /Segna come eseguito/i }));

    expect(await screen.findByText("Posizione iniziale")).toBeInTheDocument();
    // "Ribilanciamento" è anche il nome della tab: qui conta la nota del movimento.
    expect(screen.getAllByText("Ribilanciamento").length).toBeGreaterThan(1);

    await openTab("Portafoglio");
    const row = (await screen.findAllByText("Globale"))[0].closest("tr");
    const qty = parseFloat(row.querySelectorAll("td")[2].textContent);
    expect(qty).toBeGreaterThan(94.164474);
    window.confirm.mockRestore();
  }, 20000);
});

test("la vista condivisa non mostra la tab Movimenti", async () => {
  apiFetch.mockImplementation((path) => {
    if (path.startsWith("/api/public/")) {
      const { transactions, ...safe } = CONFIG;   // come fa il server
      return ok({ config: safe, snapshots: SNAPSHOTS });
    }
    return ok({});
  });
  render(<App shareToken={"T".repeat(32)} />);
  await waitFor(() => expect(apiFetch).toHaveBeenCalled());

  expect(screen.queryByRole("button", { name: /Movim/i })).not.toBeInTheDocument();
});

// ====================== routing e feedback ======================

test("l'hash apre direttamente la tab: il link condiviso non atterra più su Overview", async () => {
  window.location.hash = "#/analysis";
  render(<App session={{ user: { id: "u1", email: "a@b.c" } }} />);
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/api/config"));

  // Contenuto esclusivo della tab Analisi.
  expect(await screen.findByText(/Metriche di rischio/i)).toBeInTheDocument();
  window.location.hash = "";
});

test("cambiare tab scrive l'hash, così la pagina si può ricaricare e linkare", async () => {
  window.location.hash = "";
  render(<App session={{ user: { id: "u1", email: "a@b.c" } }} />);
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/api/config"));

  await openTab("Ribilanciamento");
  expect(window.location.hash).toBe("#/rebalancing");
  window.location.hash = "";
});

// Regressione: il messaggio degli snapshot era reso solo nell'header di un
// grafico in Overview, ma eliminare uno snapshot si fa dalla tab Analisi.
// L'esito dell'azione — riuscita o fallita — non arrivava mai a schermo.
test("il feedback di un'azione fatta in Analisi si vede in Analisi", async () => {
  window.location.hash = "";
  jest.spyOn(window, "confirm").mockReturnValue(true);
  render(<App session={{ user: { id: "u1", email: "a@b.c" } }} />);
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/api/config"));

  await openTab("Analisi");
  const del = (await screen.findAllByTitle(/Elimina/i))[0];
  await userEvent.click(del);

  const toast = await screen.findByRole("status");
  expect(toast).toHaveTextContent(/snapshot/i);
  window.confirm.mockRestore();
  window.location.hash = "";
});

test("il selettore di periodo restringe le analisi allo storico scelto", async () => {
  window.location.hash = "";
  render(<App session={{ user: { id: "u1", email: "a@b.c" } }} />);
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/api/config"));
  await openTab("Analisi");

  // Di default sono compresi tutti e 4 gli snapshot (Gen, Feb, Apr, Mag 2026).
  expect(await screen.findByText(/4 mesi · da Gen 2026 a Mag 2026/)).toBeInTheDocument();

  // YTD su uno storico tutto dentro l'anno corrente non cambia nulla…
  await userEvent.click(screen.getByRole("button", { name: "YTD" }));
  expect(await screen.findByText(/da Gen 2026/)).toBeInTheDocument();

  // …ma il pulsante attivo sì, ed è quello che dice all'utente dove si trova.
  expect(screen.getByRole("button", { name: "YTD" })).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("button", { name: "Tutto" })).toHaveAttribute("aria-pressed", "false");
  window.location.hash = "";
});

test("la concentrazione nomina la posizione che pesa di più", async () => {
  window.location.hash = "";
  render(<App session={{ user: { id: "u1", email: "a@b.c" } }} />);
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/api/config"));
  await openTab("Analisi");

  expect(await screen.findByText(/Posizione maggiore/i)).toBeInTheDocument();
  // Globale: 12 quote da 120 = 1440; Bitcoin 1×500. Patrimonio = 1440+500+3000.
  expect(screen.getByText(/da sola vale il/i)).toHaveTextContent("Globale");
  window.location.hash = "";
});

// ====================== bilancio mensile ======================

test("Bilancio calcola risparmio e tasso, e prende il versato dai movimenti", async () => {
  window.location.hash = "";
  render(<App session={{ user: { id: "u1", email: "a@b.c" } }} />);
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/api/config"));
  await openTab("Bilancio");

  const riga = (await screen.findByText(/^Gen 2026$/)).closest("tr");
  // jsdom formatta gli euro senza separatore di migliaia: si confronta il numero.
  const euro = (i) => parseFloat(
    riga.querySelectorAll("td")[i].textContent.replace(/[^\d,-]/g, "").replace(",", "."));
  expect(euro(3)).toBe(1200);                 // spese
  expect(euro(4)).toBe(800);                  // risparmio
  expect(riga.querySelectorAll("td")[5].textContent).toBe("40%");
  // Versato di gennaio: 10 × 100 + 5 di commissione, dal registro movimenti.
  expect(euro(6)).toBe(1005);
});

test("il fondo di sicurezza è dimensionato sulla spesa media e dice quanto manca", async () => {
  window.location.hash = "";
  render(<App session={{ user: { id: "u1", email: "a@b.c" } }} />);
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/api/config"));
  await openTab("Bilancio");

  expect(await screen.findByText(/Fondo di sicurezza/i)).toBeInTheDocument();
  // 1.200 di spesa media × 3 mesi = 3.600, contro 3.000 di liquidità.
  expect(screen.getByText(/Mancano/)).toHaveTextContent(/600,00/);
});

// Il ponte fra finanza personale e portafoglio: il budget del ribilanciamento
// smette di essere un numero inventato nelle impostazioni.
test("il budget del ribilanciamento si prende dall'investibile del mese", async () => {
  window.location.hash = "";
  render(<App session={{ user: { id: "u1", email: "a@b.c" } }} />);
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/api/config"));
  await openTab("Ribilanciamento");

  const btn = await screen.findByRole("button", { name: /Usa l'investibile del mese/i });
  expect(btn).toHaveTextContent(/200,00/);    // 800 di risparmio − 600 al fondo
  await userEvent.click(btn);

  const input = document.querySelector('input[type="number"]');
  expect(input).toHaveValue(200);
}, 20000);

test("la vista condivisa non mostra la tab Bilancio", async () => {
  window.location.hash = "";
  apiFetch.mockImplementation((path) => {
    if (path.startsWith("/api/public/")) {
      const { transactions, cashflow, ...safe } = CONFIG;   // come fa il server
      return ok({ config: safe, snapshots: SNAPSHOTS });
    }
    return ok({});
  });
  render(<App shareToken={"T".repeat(32)} />);
  await waitFor(() => expect(apiFetch).toHaveBeenCalled());

  expect(screen.queryByRole("button", { name: /Bilancio/i })).not.toBeInTheDocument();
});

test("il grafico base 100 non mostra gli asset usciti dal portafoglio", async () => {
  const em = (quantity) => ({ id: "x9", name: "iShares MSCI EM IMI", price: 30, quantity, value: 30 * quantity });
  const snaps = SNAPSHOTS.map((s, i) => (i < 2 ? { ...s, assets: [em(10), ...s.assets] } : s));
  apiFetch.mockImplementation((path) => {
    if (path === "/api/config")    return ok(CONFIG);
    if (path === "/api/snapshots") return ok(snaps);
    return ok({});
  });
  window.location.hash = "";
  render(<App />);
  await openTab("Overview");
  await waitFor(() => expect(document.querySelectorAll(".snapshot-legend .legend-item")).toHaveLength(1));
  expect(document.querySelector(".snapshot-legend")).toHaveTextContent("Globale");
});
