// Card "Esposizione reale" nella tab Analisi: combina gli ETF, cambia base,
// regge gli errori di un singolo ETF e non offre comandi alla vista condivisa.
import "@testing-library/jest-dom";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import App from "./App";
import { apiFetch } from "./api";

global.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };

jest.mock("./api");
jest.mock("./supabaseClient", () => ({ supabase: null }));

const WORLD = "IE00B4L5Y983", SP500 = "IE00B5BMR087";
const asset = (id, name, identifier, quantity, lastPrice, assetClass = "ETF") =>
  ({ id, name, identifier, quantity, costBasis: 1, lastPrice, targetWeight: 0, assetClass });

// 6.000 € + 4.000 € di ETF su 20.000 € di patrimonio.
const CONFIG = {
  version: 5, totalCash: 9000,
  assets: [
    asset("a1", "Mondo", WORLD, 60, 100), asset("a2", "America", SP500, 10, 400),
    asset("a3", "Bitcoin ETP", "XS2940466316", 1, 1000, "Crypto"),
  ],
  startups: [], assetClasses: ["ETF", "Crypto"],
  goldEtf: { id: "gold-etf", name: "Gold ETF", identifier: "", quantity: 0, costBasis: 0, lastPrice: null, assetClass: "Oro" },
  physGold: { grams: 0, pricePerGram18kt: null, lastUpdated: null },
  settings: {}, transactions: [], cashflow: [],
};

const h = (isin, name, weight) => ({ isin, name, weight });
const base = { status: "ok", asOf: "2026-08-31", fetchedAt: "2026-10-22T10:00:00Z", holdingsCount: 500, partial: false };
const FUNDS = {
  [WORLD]: { ...base, isin: WORLD,
    holdings: [h("US0378331005", "Apple", 5), h("US67066G1040", "NVIDIA Corp.", 4), h("US88160R1014", "Tesla", 1)],
    countries: [{ name: "United States", weight: 70 }, { name: "Japan", weight: 6 }, { name: "Other", weight: 24 }],
    sectors: [{ name: "Technology", weight: 30 }, { name: "Other", weight: 70 }] },
  [SP500]: { ...base, isin: SP500,
    holdings: [h("US0378331005", "Apple", 7), h("US5949181045", "Microsoft Corp", 6)],
    countries: [{ name: "United States", weight: 95 }, { name: "Other", weight: 5 }],
    sectors: [{ name: "Technology", weight: 40 }, { name: "Other", weight: 60 }] },
};

const ok  = (body) => Promise.resolve({ ok: true, status: 200, json: async () => body });
const bad = () => Promise.resolve({ ok: false, status: 502, json: async () => ({ error: "x" }) });
const exposureCalls = () => apiFetch.mock.calls.map(([p]) => p).filter((p) => p.startsWith("/api/exposure"));

let exposure, config;
beforeEach(() => {
  jest.clearAllMocks();
  localStorage.clear(); // gli asset in cache del test prima farebbero partire letture
  window.location.hash = "";
  config = CONFIG;
  exposure = (isin) => ok(FUNDS[isin]);
  apiFetch.mockImplementation((path) => {
    if (path === "/api/config")    return ok(config);
    if (path === "/api/snapshots") return ok([]);
    if (path.startsWith("/api/public/")) return ok({ config, snapshots: [] });
    if (path.startsWith("/api/quote")) return bad();
    if (path.startsWith("/api/exposure")) return exposure(new URLSearchParams(path.split("?")[1]).get("isin"));
    return ok({});
  });
});

const openAnalysis = async (props = {}) => {
  const view = render(<App {...props} />);
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith(props.shareToken ? `/api/public/${props.shareToken}` : "/api/config"));
  await waitFor(() => expect(screen.getAllByText(/Patrimonio totale/i).length).toBeGreaterThan(0));
  await userEvent.click(screen.getAllByRole("button", { name: /Analisi/i })[0]);
  const card = (await screen.findByRole("heading", { name: "Esposizione reale" })).closest(".section-card");
  return { ...view, card };
};
const companyRow = async (card, name) =>
  (await within(card).findByText(name, { selector: ".exp-list .alloc-name" })).closest("li");

test("combina i due ETF pesati per valore, prima card anche senza snapshot", async () => {
  const { card } = await openAnalysis();
  expect(card).toBe(document.querySelector(".tab-content > .section-card"));
  expect(await companyRow(card, "Apple")).toHaveTextContent("5,80%"); // 0,6·5 + 0,4·7
  expect(await companyRow(card, "Apple")).toHaveTextContent("2 ETF");
  expect(await companyRow(card, "Stati Uniti")).toHaveTextContent("80,0%");
  expect(card).toHaveTextContent("2 ETF su 2 con dati, composizione al 31/08/2026");
  expect(card).toHaveTextContent(/Esclusi: Bitcoin ETP e liquidità/);
  // L'incertezza è scritta, non affidata al simbolo.
  expect(await companyRow(card, "Tesla")).toHaveTextContent("posizione non certa");
  // Il toast resta l'unico role="status" dell'app.
  expect(screen.queryAllByRole("status").length).toBeLessThanOrEqual(1);
});

test("il selettore porta le percentuali sul patrimonio e dichiara il resto", async () => {
  const { card } = await openAnalysis();
  await companyRow(card, "Apple");
  await userEvent.click(within(card).getByRole("button", { name: "Sul patrimonio" }));
  expect(within(card).getByRole("button", { name: "Sul patrimonio" })).toHaveAttribute("aria-pressed", "true");
  expect(await companyRow(card, "Apple")).toHaveTextContent("2,90%");
  expect(await companyRow(card, "Stati Uniti")).toHaveTextContent("40,0%");
  expect(within(card).getAllByText("Fuori dagli ETF analizzati")).toHaveLength(2); // settori e Paesi
  expect(within(card).getByRole("img", { name: /Settori/ })).toHaveAccessibleName(/Fuori dagli ETF analizzati 50\.0%/);
});

test("legge solo ad Analisi aperta, un ISIN per richiesta, e non rilegge tornando sulla tab", async () => {
  render(<App />);
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/api/config"));
  await waitFor(() => expect(screen.getAllByText(/Patrimonio totale/i).length).toBeGreaterThan(0));
  expect(exposureCalls()).toHaveLength(0);
  await userEvent.click(screen.getAllByRole("button", { name: /Analisi/i })[0]);
  await screen.findByText("Microsoft");
  expect(exposureCalls().sort()).toEqual([`/api/exposure?isin=${WORLD}`, `/api/exposure?isin=${SP500}`].sort());
  await userEvent.click(screen.getAllByRole("button", { name: /Proiezione/i })[0]);
  await userEvent.click(screen.getAllByRole("button", { name: /Analisi/i })[0]);
  await screen.findByText("Microsoft");
  expect(exposureCalls()).toHaveLength(2);
});

test("mentre gli ETF sono in coda mostra il caricamento, non un errore", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  exposure = (isin) => (isin === WORLD ? ok(FUNDS[isin]) : gate.then(() => ok(FUNDS[isin])));
  const { card } = await openAnalysis();
  expect(await within(card).findByText(/1 di 2 ETF/)).toBeInTheDocument();
  expect(within(card).queryByText("Apple")).not.toBeInTheDocument();
  expect(within(card).queryByText(/Non è stato possibile|Senza dati/)).not.toBeInTheDocument();
  await act(async () => { release(); });
  expect(await companyRow(card, "Apple")).toHaveTextContent("5,80%");
});

test("un ETF in errore non rompe la tab: resta fuori ed è dichiarato, poi si riprova", async () => {
  exposure = (isin) => (isin === SP500 ? bad() : ok(FUNDS[isin]));
  const { card } = await openAnalysis();
  expect(await companyRow(card, "Apple")).toHaveTextContent("5,00%");
  expect(card).toHaveTextContent(/Senza dati, quindi fuori dalle percentuali: America/);
  expect(screen.getByText(/Storico snapshot/)).toBeInTheDocument();

  exposure = (isin) => ok(FUNDS[isin]);
  await userEvent.click(within(card).getByRole("button", { name: "Riprova" }));
  await waitFor(() => expect(card).toHaveTextContent("5,80%"));
  expect(card).not.toHaveTextContent(/Senza dati/);
  expect(exposureCalls()).toHaveLength(3); // solo quello mancante
});

test("tutti gli ETF in errore: messaggio con Riprova", async () => {
  exposure = () => Promise.reject(new Error("rete"));
  const { card } = await openAnalysis();
  expect(await within(card).findByText(/Non è stato possibile leggere/)).toBeInTheDocument();
  exposure = (isin) => ok(FUNDS[isin]);
  await userEvent.click(within(card).getByRole("button", { name: "Riprova" }));
  expect(await companyRow(card, "Apple")).toBeInTheDocument();
});

test("«Aggiorna dati» forza la rilettura; se fallisce tiene i dati e lo dice", async () => {
  const { card } = await openAnalysis();
  await companyRow(card, "Apple");
  exposure = (isin) => (isin === WORLD ? bad() : ok(FUNDS[isin]));
  await userEvent.click(within(card).getByRole("button", { name: /Aggiorna dati/ }));
  await waitFor(() => expect(card).toHaveTextContent(/JustETF non risponde per Mondo/));
  expect(exposureCalls().filter((p) => p.endsWith("&refresh=1"))).toHaveLength(2);
  expect(await companyRow(card, "Apple")).toHaveTextContent("5,80%");
});

test("vista condivisa: la card c'è, «Aggiorna dati» no", async () => {
  const { card } = await openAnalysis({ shareToken: "T".repeat(32) });
  expect(await companyRow(card, "Apple")).toHaveTextContent("5,80%");
  expect(within(card).queryByRole("button", { name: /Aggiorna dati/ })).not.toBeInTheDocument();
});

test("nessun ETF: lo dice e non chiede niente al server", async () => {
  config = { ...CONFIG, assets: [CONFIG.assets[2]] };
  const { card } = await openAnalysis();
  expect(within(card).getByText(/Nessun ETF da analizzare/)).toBeInTheDocument();
  expect(exposureCalls()).toHaveLength(0);
});

test("uscire dall'app a metà lettura non lascia aggiornamenti in sospeso", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  exposure = (isin) => gate.then(() => ok(FUNDS[isin]));
  const errors = jest.spyOn(console, "error").mockImplementation(() => {});
  const { unmount } = await openAnalysis();
  const before = errors.mock.calls.length;
  unmount();
  await act(async () => { release(); });
  expect(errors.mock.calls.length).toBe(before);
  errors.mockRestore();
});
