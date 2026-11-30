import { useEffect, useMemo, useState } from "react";
import {
  attentionMinutes,
  rankDecisions,
  type Artifact,
  type DecisionRequest,
  type FactorySnapshot,
  type LearningLevel,
  type LedgerEvent,
  type OrderSummary,
} from "@factory/kernel";
import { api } from "./api";
import { ago, describeEvent, plural, when } from "./format";
import { store, type Range } from "./store";
import { Markdown, Sheet, toast } from "./ui";

const LETTERS = "ABCDEFGH";

// ---------------------------------------------------------------- histogram

export function bucketize(events: LedgerEvent[], range: Range, now: number) {
  const hourly = range === 1;
  const size = hourly ? 3_600_000 : 86_400_000;
  const n = hourly ? 24 : range;
  const end = new Date(now);
  if (hourly) end.setMinutes(0, 0, 0);
  else end.setHours(0, 0, 0, 0);
  const first = end.getTime() - (n - 1) * size;
  const buckets = Array.from({ length: n }, (_, i) => ({ start: first + i * size, count: 0 }));
  for (const e of events) {
    if (e.type !== "artifact.shipped" || e.at < first) continue;
    const b = buckets[Math.floor((e.at - first) / size)];
    if (b) b.count += 1;
  }
  const label = (start: number, i: number) => {
    const d = new Date(start);
    if (hourly) return i % 6 === 0 ? d.toLocaleTimeString([], { hour: "numeric" }) : "";
    if (range === 30) return i % 5 === 0 ? String(d.getDate()) : "";
    return d.toLocaleDateString([], { weekday: "narrow" });
  };
  return { buckets: buckets.map((b, i) => ({ ...b, label: label(b.start, i) })), first, size };
}

export function Histogram(props: { events: LedgerEvent[]; range: Range; now: number; cursorAt?: number }) {
  const { buckets, first, size } = bucketize(props.events, props.range, props.now);
  const max = Math.max(...buckets.map((b) => b.count), 1);
  const cursor =
    props.cursorAt !== undefined ? Math.min(Math.max((props.cursorAt - first) / (size * buckets.length), 0), 1) : undefined;
  return (
    <div className="histogram">
      {buckets.map((b, i) => (
        <div className="col" key={b.start}>
          {b.count > 0 && props.range !== 30 && props.range !== 1 && <span className="count">{b.count}</span>}
          <div className={`bar ${i === buckets.length - 1 ? "today" : ""}`} style={{ height: `${(b.count / max) * 46}px` }} />
          <span className="day">{b.label}</span>
        </div>
      ))}
      {cursor !== undefined && <div className="cursor" style={{ left: `calc(${cursor * 100}% - 1px)` }} />}
    </div>
  );
}

// ------------------------------------------------------------------- status

export function StatusPanel(props: {
  factories: FactorySnapshot[];
  events: LedgerEvent[];
  range: Range;
  now: number;
  onCommission: () => void;
  onPlayback: () => void;
  onOpenOrder: (o: OrderSummary) => void;
  onClearSelection?: () => void;
  title: string;
}) {
  const { factories, events, range, now } = props;
  const since = now - range * 86_400_000;
  const inRange = events.filter((e) => e.at >= since);
  const shipped = inRange.filter((e) => e.type === "artifact.shipped").length;
  const ordersInRange = inRange.filter((e) => e.type === "order.created").length;
  const machines = factories.flatMap((f) => f.machines);
  const open = factories.flatMap((f) => f.orders).filter((o) => o.status === "running" || o.status === "waiting");
  const decisions = factories.flatMap((f) => f.decisions).filter((d) => d.status === "open");
  const spent = factories.reduce((n, f) => n + f.spentTodayUsd, 0);

  const busiest = useMemo(() => {
    const runs = new Map<string, number>();
    for (const e of inRange) if (e.type === "job.completed" && e.machineId) runs.set(e.machineId, (runs.get(e.machineId) ?? 0) + 1);
    const top = [...runs.entries()].sort((a, b) => b[1] - a[1])[0];
    if (!top) return null;
    const m = machines.find((x) => x.id === top[0]);
    return m ? `${m.name} did the most work, with ${plural(top[1], "completed run")}.` : null;
  }, [inRange, machines]);

  const rangeWord = range === 1 ? "today" : range === 3 ? "in the last three days" : range === 7 ? "this week" : "this month";
  const summary =
    ordersInRange === 0 && shipped === 0
      ? `Nothing was commissioned ${rangeWord}. Start a work order and the floor will show every step as it happens.`
      : `${plural(ordersInRange, "work order")} commissioned and ${plural(shipped, "artifact")} shipped ${rangeWord}. ${
          busiest ?? ""
        } ${decisions.length ? `${plural(decisions.length, "decision")} waiting on you.` : "Nothing is waiting on you."}`;

  return (
    <>
      <div className="panel-head">
        <div>
          <h2>★ {props.title}</h2>
          <div className="sub">
            {shipped} shipped {rangeWord} · {plural(open.length, "open order")} · ${spent.toFixed(2)} today
          </div>
        </div>
        {props.onClearSelection && (
          <button className="close" onClick={props.onClearSelection} aria-label="Show all factories">
            ×
          </button>
        )}
      </div>
      <p className="prose">{summary}</p>
      <div className="meta">Written from {plural(inRange.length, "ledger event")} · {when(now, now)}</div>
      <Histogram events={events} range={range} now={now} />

      {open.length > 0 && (
        <>
          <div className="section-title">
            <span>Still open</span>
            <span>{open.length}</span>
          </div>
          <div className="list">
            {open.slice(0, 8).map((o, i) => {
              const f = factories.find((x) => x.spec.id === o.factoryId);
              const line = f?.spec.lines.find((l) => l.id === o.lineId);
              return (
                <button className="row" key={o.id} onClick={() => props.onOpenOrder(o)}>
                  <span className="n">{i + 1}</span>
                  <span className="body">
                    <span className="title">{o.title}</span>
                    <span className="detail">
                      <span className={`status-${o.status}`}>{o.status === "waiting" ? "Waiting on you" : "In production"}</span> ·{" "}
                      {line?.name} · {ago(o.createdAt, now)} ago
                    </span>
                  </span>
                  <span className="tag">{f?.spec.name}</span>
                </button>
              );
            })}
          </div>
        </>
      )}

      <div className="actions">
        <button className="btn btn--primary" onClick={props.onCommission}>
          New work order
        </button>
        <button className="btn" onClick={props.onPlayback} disabled={!inRange.length}>
          Play back
        </button>
      </div>
    </>
  );
}

// ---------------------------------------------------------------- decisions

export function DecisionsPanel({ factories, now }: { factories: FactorySnapshot[]; now: number }) {
  const [tab, setTab] = useState<"open" | "deferred" | "resolved">("open");
  const all = factories.flatMap((f) => f.decisions);
  const open = rankDecisions(all, now);
  const list =
    tab === "open" ? open : all.filter((d) => d.status === tab).sort((a, b) => (b.resolvedAt ?? b.createdAt) - (a.resolvedAt ?? a.createdAt));
  const outputs = factories.flatMap((f) => f.artifacts).filter((a) => a.status === "shipped").length;
  return (
    <>
      <div className="stats">
        <div className="stat">
          <b>{outputs}</b>
          <span>Outputs ready</span>
        </div>
        <div className="stat">
          <b>{open.length}</b>
          <span>Decisions</span>
        </div>
        <div className="stat">
          <b>{attentionMinutes(all)}m</b>
          <span>Attention needed</span>
        </div>
      </div>
      <div className="segmented">
        {(["open", "deferred", "resolved"] as const).map((t) => (
          <button key={t} className={`chip ${tab === t ? "chip--on" : ""}`} onClick={() => setTab(t)}>
            {t === "open" ? "Needs you" : t === "deferred" ? "Deferred" : "Closed"}
          </button>
        ))}
      </div>
      {list.length === 0 && (
        <div className="center-screen" style={{ padding: "40px 10px" }}>
          <div>
            <h1 style={{ fontSize: 18 }}>{tab === "open" ? "Nothing needs you" : "Nothing here"}</h1>
            <div className="sub">{tab === "open" ? "Factories will ask when they reach a judgment only you can make." : ""}</div>
          </div>
        </div>
      )}
      {list.map((d, i) => (
        <DecisionCard key={d.id} d={d} index={i} total={list.length} />
      ))}
    </>
  );
}

const REMEMBER: { id: LearningLevel | "once"; label: string; hint: string }[] = [
  { id: "once", label: "Just this once", hint: "Applies to this decision only." },
  { id: "preference", label: "Preference", hint: "Machines in this factory will take it into account from now on." },
  { id: "policy", label: "Policy", hint: "Recorded as a standing rule for this factory. It does not widen permissions by itself." },
  { id: "principle", label: "Principle", hint: "An inviolable constraint passed to every machine in this factory." },
];

function DecisionCard({ d, index, total }: { d: DecisionRequest; index: number; total: number }) {
  const [text, setText] = useState("");
  const [remember, setRemember] = useState<LearningLevel | "once">("once");
  const [busy, setBusy] = useState(false);
  const done = d.status === "resolved";

  const resolve = async (optionId?: string) => {
    setBusy(true);
    try {
      const learn = d.options.length > 0 && text.trim() ? remember : "once";
      await api.resolve(d, { optionId, text: text.trim() || undefined, remember: learn });
      toast(learn !== "once" ? `Decided, and recorded as a ${learn}` : "Decided");
      store.refreshSoon();
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="decision">
      <div className="crumb">
        {d.factoryName ?? d.factoryId} / {d.orderTitle ?? d.orderId}
        {d.status === "open" ? ` · ${index + 1} of ${total}` : ""}
      </div>
      <h3>{d.question}</h3>
      {d.why && <div className="why">{d.why}</div>}
      {d.context && (
        <details>
          <summary>Context</summary>
          <pre>{d.context}</pre>
        </details>
      )}
      {d.options.map((o, i) => (
        <button
          key={o.id}
          className={`option ${d.resolution?.optionId === o.id ? "option--chosen" : ""}`}
          disabled={busy || done}
          onClick={() => resolve(o.id)}
        >
          <span className="letter">{LETTERS[i]}</span>
          <span>
            {o.label}
            {o.consequence && <small>{o.consequence}</small>}
          </span>
        </button>
      ))}
      {!done && (
        <>
          {d.allowFreeText && (
            <div style={{ marginTop: 10 }}>
              <textarea
                className="field"
                rows={2}
                placeholder={d.options.length ? "Say why once (optional)" : "Your answer"}
                value={text}
                onChange={(e) => setText(e.target.value)}
              />
              {text.trim() && d.options.length > 0 && (
                <>
                  <div className="remember">
                    {REMEMBER.map((r) => (
                      <button key={r.id} className={`chip ${remember === r.id ? "chip--on" : ""}`} onClick={() => setRemember(r.id)}>
                        {r.label}
                      </button>
                    ))}
                  </div>
                  <div className="hint">{REMEMBER.find((r) => r.id === remember)?.hint}</div>
                </>
              )}
            </div>
          )}
          <div className="btn-row" style={{ marginTop: 10 }}>
            {!d.options.length && (
              <button className="btn btn--primary" disabled={busy || !text.trim()} onClick={() => resolve()}>
                Answer
              </button>
            )}
            {d.status === "open" && (
              <button
                className="btn"
                disabled={busy}
                onClick={async () => {
                  await api.defer(d);
                  store.refreshSoon();
                }}
              >
                Defer
              </button>
            )}
            <span className="meta" style={{ alignSelf: "center", marginLeft: "auto" }}>
              ~{d.estimatedMinutes} min · {d.method}
            </span>
          </div>
        </>
      )}
      {done && d.resolution?.text && <div className="hint">You said: “{d.resolution.text}”</div>}
    </div>
  );
}

// ------------------------------------------------------------------- orders

export function OrdersPanel(props: { factories: FactorySnapshot[]; now: number; onOpen: (o: OrderSummary) => void }) {
  const orders = props.factories.flatMap((f) => f.orders).sort((a, b) => b.createdAt - a.createdAt);
  if (!orders.length) return <Empty title="No work orders yet" sub="Commission one from the Status tab." />;
  return (
    <div className="list" style={{ marginTop: 10 }}>
      {orders.map((o) => {
        const f = props.factories.find((x) => x.spec.id === o.factoryId);
        return (
          <button className="row" key={o.id} onClick={() => props.onOpen(o)}>
            <span className="body">
              <span className="title">{o.title}</span>
              <span className="detail">
                <span className={`status-${o.status}`}>{o.status}</span> · {f?.spec.name} · {ago(o.createdAt, props.now)} ago
                {o.artifacts.length ? ` · ${plural(o.artifacts.length, "artifact")}` : ""}
              </span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

export function OrderSheet(props: { order: OrderSummary; factories: FactorySnapshot[]; events: LedgerEvent[]; now: number; onClose: () => void; onOpenArtifact: (a: Artifact) => void }) {
  const f = props.factories.find((x) => x.spec.id === props.order.factoryId);
  const live = f?.orders.find((o) => o.id === props.order.id) ?? props.order;
  const line = f?.spec.lines.find((l) => l.id === live.lineId);
  const events = props.events.filter((e) => e.orderId === live.id);
  const visited = new Set(events.filter((e) => e.type === "station.completed").map((e) => e.stationId));
  const current = new Set(
    events.filter((e) => e.type === "station.entered").map((e) => e.stationId).filter((s) => s && !visited.has(s)),
  );
  const artifacts = f?.artifacts.filter((a) => a.orderId === live.id) ?? [];
  const machineName = (id: string) => f?.spec.machines.find((m) => m.id === id)?.name ?? id;
  return (
    <Sheet onClose={props.onClose}>
      <div className="panel-head" style={{ marginTop: 0 }}>
        <div>
          <h2>{live.title}</h2>
          <div className="sub">
            {f?.spec.name} · {line?.name} · <span className={`status-${live.status}`}>{live.status}</span>
          </div>
        </div>
        <button className="close" onClick={props.onClose}>
          ×
        </button>
      </div>
      {live.failure && <p className="prose status-failed">{live.failure}</p>}
      <div className="stations">
        {line?.stations.map((s) => (
          <span
            key={s.id}
            className={`station-pill ${current.has(s.id) && (live.status === "running" || live.status === "waiting") ? "station-pill--active" : visited.has(s.id) ? "station-pill--done" : ""}`}
          >
            {s.label ?? s.id}
          </span>
        ))}
      </div>
      {artifacts.length > 0 && (
        <>
          <div className="section-title">Output</div>
          <div className="list">
            {artifacts.map((a) => (
              <button className="row" key={a.id} onClick={() => props.onOpenArtifact(a)}>
                <span className="body">
                  <span className="title">{a.title}</span>
                  <span className="detail">
                    {a.kind} · {a.status}
                  </span>
                </span>
              </button>
            ))}
          </div>
        </>
      )}
      <div className="section-title">
        <span>Record</span>
        <span>{events.length} events</span>
      </div>
      <div className="list">
        {events
          .filter((e) => e.type !== "station.entered" && e.type !== "station.completed")
          .slice(-40)
          .reverse()
          .map((e) => {
            const d = describeEvent(e, machineName);
            return (
              <div className="row" key={`${e.factoryId}-${e.seq}`}>
                <span className="body">
                  <span className="title">
                    <b>{d.tag}</b>
                    {d.text}
                  </span>
                  <span className="detail">{when(e.at, props.now)}</span>
                </span>
              </div>
            );
          })}
      </div>
      {(live.status === "running" || live.status === "waiting") && (
        <div className="actions">
          <button
            className="btn btn--danger"
            onClick={async () => {
              await api.cancel(live.factoryId, live.id);
              store.refreshSoon();
              props.onClose();
            }}
          >
            Cancel work order
          </button>
        </div>
      )}
    </Sheet>
  );
}

// ------------------------------------------------------------------- output

export function OutputPanel(props: { factories: FactorySnapshot[]; now: number; onOpen: (a: Artifact) => void }) {
  const artifacts = props.factories.flatMap((f) => f.artifacts).sort((a, b) => b.createdAt - a.createdAt);
  if (!artifacts.length) return <Empty title="No output yet" sub="Shipped artifacts collect here and in the warehouse on the floor." />;
  return (
    <div className="list" style={{ marginTop: 10 }}>
      {artifacts.map((a) => (
        <button className="row" key={a.id} onClick={() => props.onOpen(a)}>
          <span className="body">
            <span className="title">
              <span className="sq" style={{ background: a.status === "accepted" ? "var(--moss)" : a.status === "rejected" ? "var(--red)" : "var(--text)" }} />
              {a.title}
            </span>
            <span className="detail">
              {a.kind} · {a.status === "shipped" ? "ready for review" : a.status} · {ago(a.createdAt, props.now)} ago
            </span>
          </span>
        </button>
      ))}
    </div>
  );
}

export function ArtifactSheet({ artifact, onClose }: { artifact: Artifact; onClose: () => void }) {
  const [full, setFull] = useState<Artifact | null>(null);
  const [note, setNote] = useState("");
  useEffect(() => {
    api.artifact(artifact.factoryId, artifact.id).then(setFull, (e) => toast((e as Error).message));
  }, [artifact]);
  const review = async (verdict: "accepted" | "rejected") => {
    await api.review(artifact, verdict, note.trim() || undefined);
    toast(verdict === "accepted" ? "Accepted" : "Sent back");
    store.refreshSoon();
    onClose();
  };
  return (
    <Sheet onClose={onClose}>
      <div className="panel-head" style={{ marginTop: 0 }}>
        <div>
          <h2>{artifact.title}</h2>
          <div className="sub">
            {artifact.kind} · {artifact.status}
          </div>
        </div>
        <button className="close" onClick={onClose}>
          ×
        </button>
      </div>
      {full ? <Markdown source={full.content ?? ""} /> : <p className="meta">Loading…</p>}
      {artifact.status === "shipped" && (
        <>
          <textarea className="field" rows={2} placeholder="Note for the factory (optional)" value={note} onChange={(e) => setNote(e.target.value)} style={{ marginTop: 16 }} />
          <div className="actions">
            <button className="btn btn--primary" onClick={() => review("accepted")}>
              Accept
            </button>
            <button className="btn" onClick={() => review("rejected")}>
              Reject
            </button>
          </div>
        </>
      )}
    </Sheet>
  );
}

// ---------------------------------------------------------------- factories

export function FactoriesPanel({ factories }: { factories: FactorySnapshot[] }) {
  const [templates, setTemplates] = useState<string[]>([]);
  useEffect(() => {
    api.templates().then((r) => setTemplates(r.templates), () => {});
  }, []);
  const installed = new Set(factories.map((f) => f.spec.id));
  return (
    <>
      {factories.map((f) => (
        <div className="decision" key={f.spec.id}>
          <div className="crumb">
            v{f.version} · {plural(f.spec.machines.length, "machine")} · {plural(f.spec.lines.length, "line")} · ${f.spec.budget.dailyUsd}/day
          </div>
          <h3>{f.spec.name}</h3>
          <div className="why">{f.spec.charter}</div>
          <div className="stations">
            {f.spec.machines.map((m) => (
              <span className="station-pill" key={m.id}>
                <span className="sq" style={{ background: m.color }} />
                {m.name}
              </span>
            ))}
          </div>
          {f.learnings.length > 0 && (
            <>
              <div className="section-title">What it has learned</div>
              {f.learnings.map((l) => (
                <div className="hint" key={l.id}>
                  <b>{l.level}</b> · {l.statement}
                </div>
              ))}
            </>
          )}
        </div>
      ))}
      {templates.filter((t) => !installed.has(t)).length > 0 && (
        <>
          <div className="section-title">Templates</div>
          <div className="btn-row">
            {templates
              .filter((t) => !installed.has(t))
              .map((t) => (
                <button
                  key={t}
                  className="btn"
                  onClick={async () => {
                    const r = await api.installTemplate(t);
                    toast(r.ok ? "Factory built" : (r.issues?.[0]?.message ?? "Could not install"));
                    store.refreshSoon();
                  }}
                >
                  Build {t.replace(/-/g, " ")}
                </button>
              ))}
          </div>
        </>
      )}
    </>
  );
}

// --------------------------------------------------------------- commission

export function CommissionSheet({ factories, initial, onClose }: { factories: FactorySnapshot[]; initial?: string; onClose: () => void }) {
  const [factoryId, setFactoryId] = useState(initial ?? factories[0]?.spec.id ?? "");
  const f = factories.find((x) => x.spec.id === factoryId);
  const [lineId, setLineId] = useState(f?.spec.lines[0]?.id ?? "");
  const line = f?.spec.lines.find((l) => l.id === lineId) ?? f?.spec.lines[0];
  const [input, setInput] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const ready = line?.inputs.every((i) => !i.required || input[i.id]?.trim());

  const submit = async () => {
    if (!f || !line) return;
    setBusy(true);
    try {
      await api.commission(f.spec.id, line.id, input);
      toast("Commissioned. Watch the floor.");
      store.refreshSoon();
      onClose();
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (!factories.length) {
    return (
      <Sheet onClose={onClose}>
        <h2>No factories yet</h2>
        <p className="prose">Build one from a template on the Factories tab first.</p>
      </Sheet>
    );
  }

  return (
    <Sheet onClose={onClose}>
      <h2>New work order</h2>
      <div className="segmented">
        {factories.map((x) => (
          <button
            key={x.spec.id}
            className={`chip ${x.spec.id === factoryId ? "chip--on" : ""}`}
            onClick={() => {
              setFactoryId(x.spec.id);
              setLineId(x.spec.lines[0]?.id ?? "");
            }}
          >
            {x.spec.name}
          </button>
        ))}
      </div>
      {f && f.spec.lines.length > 1 && (
        <div className="segmented" style={{ marginTop: 0 }}>
          {f.spec.lines.map((l) => (
            <button key={l.id} className={`chip ${l.id === line?.id ? "chip--on" : ""}`} onClick={() => setLineId(l.id)}>
              {l.name}
            </button>
          ))}
        </div>
      )}
      {line && <div className="sub">{line.description}</div>}
      {line?.inputs.map((field) => (
        <label className="input" key={field.id}>
          <span>
            {field.label}
            {!field.required && " (optional)"}
          </span>
          {field.kind === "longtext" ? (
            <textarea className="field" rows={3} value={input[field.id] ?? ""} onChange={(e) => setInput({ ...input, [field.id]: e.target.value })} />
          ) : (
            <input className="field" value={input[field.id] ?? ""} onChange={(e) => setInput({ ...input, [field.id]: e.target.value })} />
          )}
        </label>
      ))}
      <div className="actions">
        <button className="btn btn--primary" disabled={!ready || busy} onClick={submit}>
          Commission
        </button>
      </div>
    </Sheet>
  );
}

function Empty({ title, sub }: { title: string; sub: string }) {
  return (
    <div className="center-screen" style={{ padding: "50px 10px" }}>
      <div>
        <h1 style={{ fontSize: 18 }}>{title}</h1>
        <div className="sub">{sub}</div>
      </div>
    </div>
  );
}
