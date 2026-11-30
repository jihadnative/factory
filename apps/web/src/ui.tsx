import { useEffect, useState, type ReactNode } from "react";
import type { MachineStatus } from "@factory/kernel";
import { ago } from "./format";

export function Sheet({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <>
      <div className="sheet-backdrop" onClick={onClose} />
      <div className="sheet" role="dialog">
        <div className="grab" />
        {children}
      </div>
    </>
  );
}

let pushToast: (msg: string) => void = () => {};
export const toast = (msg: string) => pushToast(msg);

export function Toaster() {
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    let t: number;
    pushToast = (m) => {
      setMsg(m);
      clearTimeout(t);
      t = window.setTimeout(() => setMsg(null), 2600);
    };
  }, []);
  return msg ? <div className="toast">{msg}</div> : null;
}

/** Small line drawings of each machine form, for the machine strip. */
export function MachineGlyph({ form, color, active }: { form: MachineStatus["form"]; color: string; active: boolean }) {
  const stroke = active ? color : "#55534d";
  const fill = active ? `${color}33` : "none";
  const common = { stroke, fill, strokeWidth: 1.4, strokeLinejoin: "round" as const };
  return (
    <svg viewBox="0 0 80 34">
      <path d="M8 30 L40 22 L72 30" stroke="#2c2c29" fill="none" />
      {form === "scout" && <path d="M40 4 L54 26 L26 26 Z M40 4 L40 26" {...common} />}
      {form === "press" && <path d="M28 10 L40 6 L52 10 L52 24 L40 28 L28 24 Z M28 10 L40 14 L52 10 M40 14 L40 28" {...common} />}
      {form === "loom" && <path d="M22 12 L58 12 L58 26 L22 26 Z M22 18 L58 18 M30 6 L30 12 M50 6 L50 12" {...common} />}
      {form === "lens" && <><ellipse cx="40" cy="9" rx="11" ry="4" {...common} /><path d="M29 9 L29 24 A11 4 0 0 0 51 24 L51 9" {...common} /></>}
      {form === "crane" && <path d="M36 28 L36 6 L60 6 L60 14 M36 10 L44 6 M30 28 L44 28" {...common} />}
      {form === "kiln" && <path d="M30 28 L34 8 L46 8 L50 28 Z M36 20 L44 20" {...common} />}
    </svg>
  );
}

export function machineState(m: MachineStatus, now: number): { text: string; cls: string } {
  if (m.state === "running") return { text: `Running ${m.since ? ago(m.since, now) : ""}`, cls: "running" };
  if (m.state === "queued") return { text: "Queued", cls: "queued" };
  return { text: "Idle", cls: "" };
}

/** A deliberately small Markdown renderer: headings, lists, links, emphasis, code. */
export function Markdown({ source }: { source: string }) {
  const html = toHtml(source);
  return <div className="reader" dangerouslySetInnerHTML={{ __html: html }} />;
}

function esc(s: string) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function inline(s: string) {
  return esc(s)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\*([^*]+)\*/g, "<em>$1</em>")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>')
    .replace(/(^|\s)(https?:\/\/[^\s<]+)/g, '$1<a href="$2" target="_blank" rel="noreferrer">$2</a>');
}

function toHtml(src: string): string {
  const trimmed = src.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return renderJson(JSON.parse(trimmed));
    } catch {
      /* not JSON */
    }
  }
  const out: string[] = [];
  let list: "ul" | "ol" | null = null;
  let code = false;
  const close = () => {
    if (list) out.push(`</${list}>`);
    list = null;
  };
  for (const raw of src.split("\n")) {
    if (raw.startsWith("```")) {
      close();
      out.push(code ? "</pre>" : "<pre>");
      code = !code;
      continue;
    }
    if (code) {
      out.push(esc(raw));
      continue;
    }
    const h = raw.match(/^(#{1,3})\s+(.*)/);
    const ul = raw.match(/^\s*[-*]\s+(.*)/);
    const ol = raw.match(/^\s*\d+[.)]\s+(.*)/);
    if (h) {
      close();
      out.push(`<h${h[1]!.length}>${inline(h[2]!)}</h${h[1]!.length}>`);
    } else if (ul || ol) {
      const kind = ul ? "ul" : "ol";
      if (list !== kind) {
        close();
        out.push(`<${kind}>`);
        list = kind;
      }
      out.push(`<li>${inline((ul ?? ol)![1]!)}</li>`);
    } else if (!raw.trim()) {
      close();
    } else {
      close();
      out.push(`<p>${inline(raw)}</p>`);
    }
  }
  close();
  return out.join("\n");
}

/** Structured outputs (e.g. the three questions) render as readable lists. */
function renderJson(v: unknown): string {
  if (Array.isArray(v)) return `<ol>${v.map((x) => `<li>${renderJson(x)}</li>`).join("")}</ol>`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (typeof o.question === "string") {
      return `<strong>${inline(o.question)}</strong>${o.why ? `<p>${inline(String(o.why))}</p>` : ""}`;
    }
    return Object.entries(o)
      .map(([k, x]) => `<h3>${esc(k)}</h3>${typeof x === "string" ? `<p>${inline(x)}</p>` : renderJson(x)}`)
      .join("");
  }
  return inline(String(v));
}
