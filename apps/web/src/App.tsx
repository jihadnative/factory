import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { deriveFloor, type Artifact, type FactorySnapshot, type OrderSummary } from "@factory/kernel";
import { token } from "./api";
import { describeEvent, MEANINGFUL, when } from "./format";
import {
  ArtifactSheet,
  CommissionSheet,
  DecisionsPanel,
  FactoriesPanel,
  Histogram,
  OrderSheet,
  OrdersPanel,
  OutputPanel,
  StatusPanel,
} from "./panels";
import { sound } from "./sound";
import { store, useClock, useStore, type Range } from "./store";
import { machineState, MachineGlyph, Toaster } from "./ui";

const FloorView = lazy(() => import("./floor/Floor").then((m) => ({ default: m.FloorView })));

type Tab = "status" | "decisions" | "orders" | "output" | "factories";
const RANGES: { id: Range; label: string }[] = [
  { id: 1, label: "Day" },
  { id: 3, label: "3 days" },
  { id: 7, label: "Week" },
  { id: 30, label: "Month" },
];

export function App() {
  const s = useStore();
  const now = useClock(15_000);
  const [tab, setTab] = useState<Tab>("status");
  const [selected, setSelected] = useState<string | undefined>();
  const [commission, setCommission] = useState(false);
  const [order, setOrder] = useState<OrderSummary | null>(null);
  const [artifact, setArtifact] = useState<Artifact | null>(null);
  const [playback, setPlayback] = useState<{ index: number; playing: boolean } | null>(null);
  const [soundOn, setSoundOn] = useState(sound.enabled);

  useEffect(() => {
    void store.load();
  }, []);

  const scoped: FactorySnapshot[] = useMemo(
    () => (selected ? s.factories.filter((f) => f.spec.id === selected) : s.factories),
    [s.factories, selected],
  );
  const scopedEvents = useMemo(
    () => (selected ? s.events.filter((e) => e.factoryId === selected) : s.events),
    [s.events, selected],
  );
  const timeline = useMemo(() => scopedEvents.filter((e) => MEANINGFUL.has(e.type)), [scopedEvents]);
  const cursor = playback ? timeline[playback.index] : undefined;
  const specs = useMemo(() => s.factories.map((f) => f.spec), [s.factories]);
  const floor = useMemo(() => deriveFloor(specs, s.events, cursor?.at ?? Infinity), [specs, s.events, cursor]);

  useEffect(() => {
    if (!playback?.playing) return;
    const t = setInterval(() => {
      setPlayback((p) => {
        if (!p) return p;
        if (p.index >= timeline.length - 1) return { ...p, playing: false };
        return { ...p, index: p.index + 1 };
      });
    }, 700);
    return () => clearInterval(t);
  }, [playback?.playing, timeline.length]);

  useEffect(() => {
    if (cursor && playback?.playing) sound.forEvent(cursor);
  }, [cursor, playback?.playing]);

  if (s.status === "unauthorized") return <Login />;
  if (s.status === "loading") return <div className="center-screen">Opening the floor…</div>;
  if (s.status === "error")
    return (
      <div className="center-screen">
        <div>
          <h1>Can't reach the control plane</h1>
          <div className="sub">{s.error}</div>
          <button className="btn" style={{ marginTop: 16 }} onClick={() => store.load()}>
            Try again
          </button>
        </div>
      </div>
    );

  const machines = scoped
    .flatMap((f) => {
      const fi = s.factories.findIndex((x) => x.spec.id === f.spec.id);
      return f.machines.map((m) => ({ ...m, factoryColor: factoryColor(fi), key: `${f.spec.id}:${m.id}` }));
    })
    .sort((a, b) => rank(b.state) - rank(a.state));
  const openDecisions = s.factories.flatMap((f) => f.decisions).filter((d) => d.status === "open").length;
  const selectedName = selected ? s.factories.find((f) => f.spec.id === selected)?.spec.name : undefined;
  const machineName = (id: string) => s.factories.flatMap((f) => f.spec.machines).find((m) => m.id === id)?.name ?? id;

  return (
    <div className="app" onPointerDown={() => soundOn && sound.unlock()}>
      <Toaster />
      <div className="topbar">
        <div className="scope">
          <button className={`chip ${!selected ? "chip--on" : ""}`} onClick={() => setSelected(undefined)}>
            All
          </button>
          {s.factories.length > 1 &&
            s.factories.map((f, i) => (
              <button key={f.spec.id} className={`chip ${selected === f.spec.id ? "chip--on" : ""}`} onClick={() => setSelected(f.spec.id)}>
                <i className="dot" style={{ background: factoryColor(i) }} />
                {f.spec.name}
              </button>
            ))}
        </div>
        <span className={`live ${s.live ? "live--on" : ""}`}>
          <i />
          {s.live ? "Live" : "Offline"}
        </span>
        <button className="icon-btn" aria-label="Toggle sound" onClick={() => setSoundOn(sound.toggle())}>
          {soundOn ? "♪" : "–"}
        </button>
      </div>
      <div className="ranges">
        {RANGES.map((r) => (
          <button key={r.id} className={`chip ${s.range === r.id ? "chip--on" : ""}`} onClick={() => store.setRange(r.id)}>
            {r.label}
          </button>
        ))}
      </div>

      <div className="floor">
        {s.factories.length ? (
          <Suspense fallback={null}>
            <FloorView floor={floor} snapshots={s.factories} selected={selected} onSelect={(id) => setSelected(id)} now={now} />
          </Suspense>
        ) : (
          <div className="floor-empty">
            No factories yet.
            <br />
            Build one from the Factories tab.
          </div>
        )}
      </div>

      {playback ? (
        <div className="panel">
          <div className="panel-head">
            <div>
              <h2>★ {selectedName ?? "All factories"}</h2>
              <div className="sub">Playing back the {s.range === 1 ? "day" : s.range === 30 ? "month" : s.range === 7 ? "week" : "last three days"}</div>
            </div>
            <button className="close" onClick={() => setPlayback(null)}>
              ×
            </button>
          </div>
          <Histogram events={scopedEvents} range={s.range} now={s.now} cursorAt={cursor?.at} />
          {cursor && (
            <>
              <div className="section-title">
                <span>{when(cursor.at, s.now)}</span>
                <span>
                  {playback.index + 1} of {timeline.length}
                </span>
              </div>
              {(() => {
                const d = describeEvent(cursor, machineName);
                const f = s.factories.find((x) => x.spec.id === cursor.factoryId);
                return (
                  <p className="prose" style={{ fontSize: 17 }}>
                    <b>{d.tag}</b> {d.text}
                    <br />
                    <span className="meta">{f?.spec.name}</span>
                  </p>
                );
              })()}
            </>
          )}
          <input
            type="range"
            min={0}
            max={Math.max(timeline.length - 1, 0)}
            value={playback.index}
            onChange={(e) => setPlayback({ index: Number(e.target.value), playing: false })}
            style={{ width: "100%", accentColor: "#ece8dc" }}
          />
          <div className="actions">
            <button className="btn btn--primary" onClick={() => setPlayback({ ...playback, playing: !playback.playing })}>
              {playback.playing ? "Pause" : playback.index >= timeline.length - 1 ? "Replay" : "Play"}
            </button>
            <button className="btn" onClick={() => setPlayback(null)}>
              Done
            </button>
          </div>
        </div>
      ) : (
        <div className="panel">
          {(tab === "status" || tab === "orders") && machines.length > 0 && (
            <>
              <div className="machines">
                {machines.map((m) => {
                  const st = machineState(m, now);
                  return (
                    <div className="machine-card" key={m.key} title={m.mandate}>
                      <MachineGlyph form={m.form} color={m.color} active={m.state !== "idle"} />
                      <b>
                        {s.factories.length > 1 && <i className="sq" style={{ background: m.factoryColor }} />}
                        {m.name}
                      </b>
                      <small className={st.cls}>{st.text}</small>
                      {m.note && m.state === "running" && <small className="note">{m.note}</small>}
                    </div>
                  );
                })}
              </div>
              {!selected && s.factories.length > 1 && (
                <div className="legend">
                  {s.factories.map((f, i) => (
                    <span key={f.spec.id}>
                      <i style={{ background: factoryColor(i) }} />
                      {f.spec.name}
                    </span>
                  ))}
                </div>
              )}
            </>
          )}
          {tab === "status" && (
            <StatusPanel
              title={selectedName ?? "All factories"}
              factories={scoped}
              events={scopedEvents}
              range={s.range}
              now={s.now}
              onCommission={() => setCommission(true)}
              onPlayback={() => setPlayback({ index: 0, playing: true })}
              onOpenOrder={setOrder}
              onClearSelection={selected ? () => setSelected(undefined) : undefined}
            />
          )}
          {tab === "decisions" && <DecisionsPanel factories={s.factories} now={now} />}
          {tab === "orders" && <OrdersPanel factories={scoped} now={now} onOpen={setOrder} />}
          {tab === "output" && <OutputPanel factories={scoped} now={now} onOpen={setArtifact} />}
          {tab === "factories" && <FactoriesPanel factories={s.factories} />}
        </div>
      )}

      {!playback && (
        <nav className="tabbar">
          {(
            [
              ["status", "Status"],
              ["decisions", "Decisions"],
              ["orders", "Orders"],
              ["output", "Output"],
              ["factories", "Factories"],
            ] as [Tab, string][]
          ).map(([id, label]) => (
            <button key={id} className={`tab ${tab === id ? "tab--on" : ""}`} onClick={() => setTab(id)}>
              {label}
              {id === "decisions" && openDecisions > 0 && <span className="badge">{openDecisions}</span>}
            </button>
          ))}
        </nav>
      )}

      {commission && <CommissionSheet factories={s.factories} initial={selected} onClose={() => setCommission(false)} />}
      {order && (
        <OrderSheet
          order={order}
          factories={s.factories}
          events={s.events}
          now={now}
          onClose={() => setOrder(null)}
          onOpenArtifact={(a) => {
            setOrder(null);
            setArtifact(a);
          }}
        />
      )}
      {artifact && <ArtifactSheet artifact={artifact} onClose={() => setArtifact(null)} />}
    </div>
  );
}

const factoryColor = (i: number) => ["#6f8fd8", "#b58ad6", "#d07aa0", "#8fd4ac"][i % 4]!;

function rank(state: string) {
  return state === "running" ? 2 : state === "queued" ? 1 : 0;
}

function Login() {
  const [value, setValue] = useState("");
  return (
    <div className="center-screen">
      <form
        style={{ width: "100%", maxWidth: 320 }}
        onSubmit={(e) => {
          e.preventDefault();
          token.set(value.trim());
          void store.load();
        }}
      >
        <h1>Factory</h1>
        <div className="sub" style={{ marginBottom: 16 }}>
          Enter your owner token.
        </div>
        <input className="field" type="password" value={value} onChange={(e) => setValue(e.target.value)} autoFocus />
        <button className="btn btn--primary" style={{ width: "100%", marginTop: 10 }}>
          Open
        </button>
      </form>
    </div>
  );
}
