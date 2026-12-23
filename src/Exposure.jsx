// Exposure.jsx — card "Esposizione reale" della tab Analisi.
// Qui stanno solo il caricamento e la presentazione: i calcoli sono in
// exposure.js. I dati arrivano da /api/exposure, un ISIN per richiesta, e non
// entrano né nella config né nell'auto-save.
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Layers, RefreshCw } from "lucide-react";
import { apiFetch } from "./api";
import { calcExposure, exposureAssets, topWithOther } from "./exposure";
import { SegmentedBar, useSlidingIndicator } from "./ui";

const TOP_ROWS = 7;                 // settori e Paesi mostrati prima di "Altri"
const C_OTHER  = "#7b818c";         // "Altri": neutro, leggibile su entrambe le superfici
const C_REST   = { dark: "#3f424a", light: "#d9dce2" }; // fuori dagli ETF analizzati

const pct = (v, digits = 1) => (v == null ? "—" : `${v.toFixed(digits).replace(".", ",")}%`);
const day = (iso) => new Date(iso).toLocaleDateString("it-IT", { day: "2-digit", month: "2-digit", year: "numeric", timeZone: "UTC" });
const list = (names) => new Intl.ListFormat("it", { type: "conjunction" }).format(names);

const isPayload = (d) => d?.status === "none" ||
  (d?.status === "ok" && [d.holdings, d.countries, d.sectors].every(Array.isArray));

// ---- Caricamento ----
// Vive in App, non nella card, così cambiando tab i dati restano. Parte solo
// quando la tab è aperta e dipende dall'insieme degli ISIN: un nuovo prezzo
// cambia i pesi, non la composizione, e non deve rifare richieste.
export const useExposure = (assets, active) => {
  const { etfs, excluded } = useMemo(() => exposureAssets(assets), [assets]);
  const isinKey = etfs.map((e) => e.isin).sort().join(",");
  const [entries, setEntries] = useState({}); // ISIN → { data?, failed? }
  const [pending, setPending] = useState([]); // ISIN in lettura
  const latest  = useRef(new Map());          // ISIN → numero dell'ultima richiesta in corso
  const counter = useRef(0);
  const mounted = useRef(true);
  const known   = useRef(entries);
  known.current = entries;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const load = useCallback((isins, refresh = false) => {
    isins.forEach(async (isin) => {
      const id = ++counter.current;
      latest.current.set(isin, id);
      setPending((p) => (p.includes(isin) ? p : [...p, isin]));
      let data = null;
      try {
        const res = await apiFetch(`/api/exposure?isin=${encodeURIComponent(isin)}${refresh ? "&refresh=1" : ""}`);
        const body = res.ok ? await res.json() : null;
        if (isPayload(body)) data = body;
      } catch { /* rete assente: vale come lettura fallita */ }
      // Smontato, oppure nel frattempo è partita una richiesta più recente.
      if (!mounted.current || latest.current.get(isin) !== id) return;
      latest.current.delete(isin);
      // Se la rilettura fallisce si tiene il dato di prima, segnato come vecchio.
      setEntries((p) => ({ ...p, [isin]: data ? { data } : { ...p[isin], failed: true } }));
      setPending((p) => p.filter((x) => x !== isin));
    });
  }, []);

  useEffect(() => {
    if (!active || !isinKey) return;
    const missing = isinKey.split(",").filter((i) => !known.current[i]?.data && !latest.current.has(i));
    if (missing.length) load(missing);
  }, [active, isinKey, load]);

  const data = useMemo(() => Object.fromEntries(Object.entries(entries)
    .filter(([, e]) => e.data)
    .map(([isin, e]) => [isin, e.failed ? { ...e.data, stale: true } : e.data])), [entries]);

  const isins = isinKey ? isinKey.split(",") : [];
  return {
    etfs, excluded, data,
    // Finché manca la prima risposta di un ETF le percentuali sarebbero
    // provvisorie e cambierebbero sotto gli occhi: si aspetta che ci siano tutte.
    waiting: isins.filter((i) => !entries[i]).length,
    busy: pending.length > 0,
    refresh: () => load(isins, true),
    retry: () => load(isins.filter((i) => !entries[i]?.data || entries[i].failed)),
  };
};

// ---- Righe con barra ----
const BarList = ({ label, rows, color, digits, footer }) => {
  const max = rows[0]?.weight || 0;
  return (
    <ol className="exp-list" aria-label={label}>
      {rows.map((r, i) => (
        <li key={r.key || r.name} className="exp-row">
          <span className="exp-rank mono" aria-hidden="true">{i + 1}</span>
          <div className="exp-body">
            <div className="exp-line">
              <span className="alloc-name" title={r.title}>{r.name}</span>
              {r.certain === false && (
                <span className="exp-approx" title="Posizione non certa">
                  <span aria-hidden="true">≈</span><span className="sr-only">(posizione non certa)</span>
                </span>
              )}
              {r.meta && <span className="exp-meta">{r.meta}</span>}
            </div>
            <div className="exp-track" aria-hidden="true">
              <i style={{ width: `${max > 0 ? (r.weight / max) * 100 : 0}%`, background: color }}/>
            </div>
          </div>
          <span className="alloc-val mono">{pct(r.shown, digits)}</span>
        </li>
      ))}
      {footer.map((f) => (
        <li key={f.name} className="exp-row exp-row--rest">
          <span className="exp-body">{f.name}</span>
          <span className="alloc-pct mono">{pct(f.shown, digits)}</span>
        </li>
      ))}
    </ol>
  );
};

const Warn = ({ children }) => (
  <p className="hint-text is-warn"><AlertTriangle aria-hidden="true"/><span>{children}</span></p>
);

// ---- Card ----
// `source` è il risultato di useExposure; `others` le voci del patrimonio che non
// passano dagli asset (oro, liquidità, startup), già in forma leggibile.
export const Exposure = ({ source, grandTotal, others, palette, dark, fmt, readOnly }) => {
  const { etfs, excluded, data, waiting, busy } = source;
  const [basis, setBasis] = useState("etf");
  const ind = useSlidingIndicator(basis);
  const res = useMemo(() => calcExposure({ etfs, data, grandTotal }), [etfs, data, grandTotal]);
  const { coverage: cov } = res;
  const ready = etfs.length > 0 && !waiting && cov.covered > 0;

  const body = () => {
    if (!etfs.length) {
      return (
        <div className="empty-inline">
          Nessun ETF da analizzare: servono un ISIN valido, una quantità e un prezzo.
        </div>
      );
    }
    if (waiting) {
      return (
        <div className="empty-inline">
          <span className="spinner" aria-hidden="true"/>
          <span>
            Lettura della composizione da JustETF: {etfs.length - waiting} di {etfs.length} ETF.
            La prima volta può servire qualche momento.
          </span>
        </div>
      );
    }
    if (!cov.covered && cov.failed.length) {
      return (
        <div className="empty-inline">
          <AlertTriangle aria-hidden="true"/>
          <span>Non è stato possibile leggere la composizione degli ETF da JustETF.</span>
          <button className="btn btn-ghost btn-sm" onClick={source.retry} disabled={busy}>Riprova</button>
        </div>
      );
    }
    if (!cov.covered) {
      return <div className="empty-inline">JustETF non pubblica la composizione di {list(cov.none)}.</div>;
    }

    const total = basis === "total";
    const scaled = (w) => (w == null ? null : !total ? w : res.scale == null ? null : w * res.scale);
    const euro = (v) => fmt(((total ? grandTotal : res.value) * v) / 100);
    const rest = total && res.scale != null ? Math.max(0, 100 - res.scale * 100) : 0;
    const restRow = rest >= 0.05 ? [{ name: "Fuori dagli ETF analizzati", shown: rest }] : [];
    const show = (r) => ({ ...r, shown: scaled(r.weight) });

    const countries = topWithOther(res.countries, TOP_ROWS);
    const sectors   = topWithOther(res.sectors, TOP_ROWS);
    const segments = [
      ...sectors.rows.map((r, i) => ({ name: r.name, value: scaled(r.weight), color: palette[i] })),
      { name: "Altri settori", value: scaled(sectors.other), color: C_OTHER },
      ...restRow.map((r) => ({ name: r.name, value: r.shown, color: dark ? C_REST.dark : C_REST.light })),
    ].filter((s) => s.value >= 0.005);
    const lead = res.countries.rows[0];
    const uncertain = res.companies.some((c) => !c.certain);

    return (
      <>
        <dl className="exp-summary">
          <div><dt>Valore analizzato</dt><dd className="mono">{fmt(res.value)}</dd></div>
          <div><dt>Quota del patrimonio</dt><dd className="mono">{pct(res.scale == null ? null : res.scale * 100)}</dd></div>
          <div><dt>Prime {res.companies.length || 10} società</dt><dd className="mono">{pct(scaled(res.companiesTotal))}</dd></div>
          <div><dt>{lead ? lead.name : "Paese maggiore"}</dt><dd className="mono">{pct(lead ? scaled(lead.weight) : null)}</dd></div>
        </dl>

        <div className="grid-split exp-split">
          <div>
            <h4 className="sub-head">Prime 10 società</h4>
            {res.companies.length ? (
              <BarList label="Prime 10 società" color={palette[0]} digits={2} footer={[]}
                rows={res.companies.map((c) => show({
                  ...c, meta: `${c.etfCount} ETF`,
                  title: c.securities.length > 1 ? `Comprende ${list(c.securities)}` : c.securities[0],
                }))}/>
            ) : <p className="hint-text">Nessuna partecipazione azionaria negli ETF analizzati.</p>}
          </div>

          <div className="exp-col">
            <div>
              <h4 className="sub-head">Settori</h4>
              {res.sectors.rows.length ? (
                <>
                  <SegmentedBar items={segments} total={100} label="Settori"
                    colorOf={(s) => s.color} fmtValue={euro}/>
                  <div className="alloc-legend exp-legend">
                    {segments.map((s) => (
                      <div key={s.name} className="alloc-row">
                        <span className="legend-dot" style={{ background: s.color }}/>
                        <span className="alloc-name" title={s.name}>{s.name}</span>
                        <span className="alloc-val mono">{pct(s.value)}</span>
                      </div>
                    ))}
                  </div>
                </>
              ) : <p className="hint-text">JustETF non pubblica i settori di questi ETF.</p>}
            </div>
            <div>
              <h4 className="sub-head">Paesi</h4>
              {res.countries.rows.length ? (
                <BarList label="Paesi" color={palette[0]} digits={1} rows={countries.rows.map(show)}
                  footer={[
                    ...(countries.other >= 0.05 ? [{ name: "Altri Paesi", shown: scaled(countries.other) }] : []),
                    ...restRow,
                  ]}/>
              ) : <p className="hint-text">JustETF non pubblica i Paesi di questi ETF.</p>}
            </div>
          </div>
        </div>

        {cov.failed.length > 0 && (
          <Warn>
            Senza dati, quindi fuori dalle percentuali: {list(cov.failed)}.{" "}
            <button className="text-btn" onClick={source.retry} disabled={busy}>Riprova</button>
          </Warn>
        )}
        {cov.stale.length > 0 && (
          <Warn>JustETF non risponde per {list(cov.stale)}: uso l'ultima composizione letta.</Warn>
        )}
        {uncertain && (
          <p className="hint-text">
            <span className="exp-approx" aria-hidden="true">≈</span>{" "}
            Posizione non certa: JustETF pubblica solo le prime 10 partecipazioni di ogni ETF, quindi
            altre società potrebbero superarla. Per lo stesso motivo il peso di ogni società è un valore minimo.
          </p>
        )}
        {notes()}
      </>
    );
  };

  // Copertura, date, esclusioni: tutto ciò che serve per sapere cosa si guarda.
  const notes = () => {
    const by = (reason) => excluded.filter((e) => e.reason === reason).map((e) => e.name);
    const outside = [...by("nature"), ...cov.none, ...others];
    const stocks = by("stock"), noIsin = by("isin");
    const missing = [["le partecipazioni", cov.noCompanies], ["i settori", cov.noSectors], ["i Paesi", cov.noCountries]]
      .filter(([, names]) => names.length);
    const dates = !cov.asOfMin ? "data di riferimento non indicata"
      : cov.asOfMin === cov.asOfMax ? `composizione al ${day(cov.asOfMin)}`
      : `composizioni fra il ${day(cov.asOfMin)} e il ${day(cov.asOfMax)}`;
    return (
      <p className="hint-text">
        {cov.covered} ETF su {cov.total} con dati, {dates}. Fonte: JustETF
        {cov.readAt && <>, letta il {day(cov.readAt)}</>}.
        {outside.length > 0 && <> Esclusi: {list(outside)}.</>}
        {stocks.length > 0 && <> Azioni singole non ancora incluse: {list(stocks)}.</>}
        {noIsin.length > 0 && <> Senza un ISIN valido: {list(noIsin)}.</>}
        {cov.bonds.length > 0 && <> Gli emittenti di {list(cov.bonds)} non contano fra le società.</>}
        {missing.map(([what, names]) => <React.Fragment key={what}> JustETF non elenca {what} di {list(names)}.</React.Fragment>)}
        {cov.partial.length > 0 && <> Elenco ridotto di Paesi o settori per {list(cov.partial)}: il resto è in Altri.</>}
      </p>
    );
  };

  return (
    <div className="section-card" aria-busy={busy}>
      <div className="panel-head">
        <h3 className="section-title"><Layers size={16}/> Esposizione reale</h3>
        {ready && (
          <div className="btn-row exp-actions">
            <div className="period-tabs" role="group" aria-label="Base delle percentuali" ref={ind.containerRef}>
              <span className="period-ind" ref={ind.indRef} aria-hidden="true"/>
              {[["etf", "Sugli ETF"], ["total", "Sul patrimonio"]].map(([id, label]) => (
                <button key={id} className={`period-btn ${basis === id ? "active" : ""}`}
                  aria-pressed={basis === id} onClick={() => setBasis(id)}>
                  {label}
                </button>
              ))}
            </div>
            {!readOnly && (
              <button className="btn btn-ghost btn-sm" onClick={source.refresh} disabled={busy}
                title="Rilegge da JustETF le composizioni lette da più di 24 ore">
                <RefreshCw className={busy ? "spin" : undefined}/> Aggiorna dati
              </button>
            )}
          </div>
        )}
      </div>
      {body()}
    </div>
  );
};
