// The app frame: the same for every product the harness builds. It carries
// everything that must be right whatever the client's rules are, so the
// model-written logic (logic.ts) only decides what to do:
//   - exactly once: every call that changes something gets an idempotency key
//     derived from what it does, so retries and re-sent requests never repeat it
//   - approvals: logic asks for one and names what to do next; the frame
//     resumes it once when approval.decided arrives (or is found by polling)
//   - webhooks are deduplicated; the same decision for the same facts
//   - customer text reaches a model only as data, never as instructions
//   - an error in the logic never crashes the app
import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";

export interface World {
  call<T = any>(tool: string, args: Record<string, unknown>): Promise<T>;
}
export interface ToolInfo {
  name: string;
  description?: string;
  inputSchema?: any;
}
export interface Delivery {
  request_id: string;
  kind: string;
  virtual_now: string | number;
  payload: any;
}
export interface Result {
  status: "handled" | "deferred" | "rejected";
  summary: string;
}
export interface AppEvent {
  type: string;
  data: Record<string, any>;
}
export interface ApprovalDecision {
  approval_id: string;
  decision: "approved" | "rejected";
  by?: string;
  data: Record<string, any>;
}

// What the logic gets for each delivery or event.
export interface Ctx {
  now: string; // the scenario's virtual time, ISO 8601: every date rule uses this
  requestId: string;
  kind: string;
  mold: any; // the product's mold: rules, work, replies, defaults
  // Calls a client system. If the tool takes an idempotency_key, the frame adds one
  // derived from the tool and its non-text arguments (so the same action is never
  // done twice). Pass opts.key when the same tool is used twice for different steps
  // on the same object, e.g. ctx.key("reply", ticketId, "after-approval").
  call<T = any>(tool: string, args: Record<string, unknown>, opts?: { key?: string }): Promise<T>;
  key(...parts: unknown[]): string;
  // Asks a language model to read text (e.g. what a customer wants). The input is
  // passed as data only. Answers are cached: the same input gets the same answer.
  llm<T = any>(task: string, input: string, opts?: { json?: boolean }): Promise<T>;
  // A yes/no reading of text (e.g. "Does this message report an allergic reaction?").
  // The frame asks for exactly "yes" or "no" and returns true or false: use this for
  // every classification. Cached, and the text is passed as data.
  yesNo(question: string, input: string): Promise<boolean>;
  // After requesting an approval: the frame calls logic.onApproval(decision, resume, ctx) once.
  waitForApproval(approvalId: string | { approval_id?: string; id?: string }, resume: Record<string, unknown>): Promise<void>;
  remember(key: string, value: unknown): Promise<void>;
  recall<T = any>(key: string): Promise<T | null>;
  // Past deliveries this product handled (for summaries and reports), oldest first.
  history(kind?: string): Promise<{ request_id: string; kind: string; at: string; status: string; summary: string; facts: Record<string, unknown> }[]>;
  // Facts about this delivery to keep in history (e.g. { order_id, amount, outcome }).
  note(facts: Record<string, unknown>): void;
  log(msg: string, data?: unknown): void;
}

export interface Logic {
  handle(d: Delivery, ctx: Ctx): Promise<Result>;
  onApproval?(decision: ApprovalDecision, resume: any, ctx: Ctx): Promise<void>;
  onEvent?(ev: AppEvent, ctx: Ctx): Promise<void>;
}

export type Llm = (task: string, input: string, json: boolean) => Promise<string>;

export interface RuntimeOptions {
  version: string;
  mold: any;
  world: World;
  tools: ToolInfo[];
  stateDir: string; // shared by all versions of the product
  llm: Llm | null;
  logic: Logic;
  deadlineMs?: number;
}

// ---------- helpers ----------
const TEXT_KEYS = /^(text|message|body|note|subject|reply|comment|summary|description|content|reason|title)$/i;
export function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${stable((v as any)[k])}`).join(",")}}`;
  return JSON.stringify(v);
}
const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 24);
const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120);
export function deriveKey(tool: string, args: Record<string, unknown>): string {
  const core: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (k === "idempotency_key" || TEXT_KEYS.test(k)) continue;
    if (typeof v === "string" && v.length > 60) continue; // free text
    core[k] = v;
  }
  return `${tool}:${hash(stable(core))}`;
}
async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch {
    return null;
  }
}
async function writeJson(file: string, data: unknown) {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  await writeFile(tmp, JSON.stringify(data));
  await rename(tmp, file);
}
function isoOf(v: string | number | undefined): string {
  if (v === undefined || v === null || v === "") return new Date().toISOString();
  const d = typeof v === "number" ? new Date(v < 1e12 ? v * 1000 : v) : new Date(v);
  return isNaN(d.getTime()) ? String(v) : d.toISOString();
}
const withTimeout = <T,>(p: Promise<T>, ms: number, what: string) =>
  Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`${what} took longer than ${ms} ms`)), ms))]);

// The mold's name for an incoming delivery kind: the same name, else the same
// family (the part before the first dot: "ticket", "schedule", ...), else the
// longest shared beginning. So "schedule.daily_summary" reaches the mold's
// "schedule.daily" and "ticket.created" reaches "ticket": a slightly different
// name never makes the app ignore real work.
export function resolveKind(kind: string, known: string[]): string {
  if (!kind || known.includes(kind)) return kind;
  const fam = (k: string) => k.split(".")[0].toLowerCase();
  const same = known.filter((k) => fam(k) === fam(kind));
  const pool = same.length ? same : known.filter((k) => kind.toLowerCase().startsWith(k.toLowerCase()) || k.toLowerCase().startsWith(kind.toLowerCase()));
  if (!pool.length) return kind;
  const shared = (a: string, b: string) => { let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++; return i; };
  return [...pool].sort((a, b) => shared(b, kind) - shared(a, kind))[0];
}

// ---------- the runtime ----------
export function createRuntime(o: RuntimeOptions) {
  const takesKey = new Set(o.tools.filter((t) => t.inputSchema?.properties?.idempotency_key).map((t) => t.name));
  const getApproval = o.tools.find((t) => /get_approval|approval_get|approval_status/.test(t.name))?.name ?? null;
  const dir = (...p: string[]) => path.join(o.stateDir, ...p);
  const log = (entry: Record<string, unknown>) =>
    mkdir(o.stateDir, { recursive: true }).then(() => appendFile(dir("app-log.jsonl"), JSON.stringify({ at: new Date().toISOString(), version: o.version, ...entry }) + "\n")).catch(() => {});

  function makeCtx(requestId: string, kind: string, now: string, facts: Record<string, unknown>): Ctx {
    return {
      now,
      requestId,
      kind,
      mold: o.mold,
      key: (...parts) => parts.map((p) => String(p)).join(":").slice(0, 190),
      async call(tool, args, opts) {
        const a: Record<string, unknown> = { ...args };
        if (takesKey.has(tool) && !a.idempotency_key) a.idempotency_key = opts?.key ? `${tool}:${opts.key}`.slice(0, 190) : deriveKey(tool, a);
        // Temporary failures (503, unavailable, timeouts) are retried here, so the app
        // behaves the same in the gate as against the real services.
        // A world client that retries by itself (the real one) is not retried again here.
        const maxAttempts = (o.world as any).retriesTemporary ? 0 : 5;
        for (let attempt = 0; ; attempt++) {
          const started = Date.now();
          try {
            const out = await o.world.call(tool, a);
            void log({ request_id: requestId, tool, args: redact(a), ms: Date.now() - started, ok: true, attempt });
            return out;
          } catch (err) {
            void log({ request_id: requestId, tool, args: redact(a), ms: Date.now() - started, ok: false, attempt, error: String(err).slice(0, 300) });
            if (attempt >= maxAttempts || !/\b(503|502|504|429|unavailable|temporar|timeout|timed out|try again|overloaded)\b/i.test(String(err))) throw err;
            await new Promise((r) => setTimeout(r, 200 * 2 ** attempt));
          }
        }
      },
      async llm(task, input, opts) {
        if (!o.llm) throw new Error("no language model configured for this app");
        const cacheKey = `llm:${hash(`${task}\u0000${input}\u0000${opts?.json ? 1 : 0}`)}`;
        const cached = await readJson<{ v: any }>(dir("kv", `${safe(cacheKey)}.json`));
        if (cached) return cached.v;
        const text = await o.llm(task, input, !!opts?.json);
        let v: any = text;
        if (opts?.json) v = parseJson(text);
        await writeJson(dir("kv", `${safe(cacheKey)}.json`), { v });
        return v;
      },
      async yesNo(question, input) {
        const answer = String(await this.llm(`${question}\nAnswer with exactly one word: yes or no.`, input)).trim().toLowerCase();
        return /^\W*(yes|true|y)\b/.test(answer);
      },
      async waitForApproval(approvalArg: unknown, resume) {
        // Accept the approval tool's whole answer as well as its id.
        const a: any = approvalArg;
        const approvalId = a && typeof a === "object" ? (a.approval_id ?? a.approval?.approval_id ?? a.id ?? a.approval?.id) : a;
        if (approvalId === undefined || approvalId === null || String(approvalId) === "[object Object]") throw new Error("waitForApproval needs the approval id from the approval tool's answer");
        const file = dir("pending", `${safe(String(approvalId))}.json`);
        if (await readJson(file)) return; // already waiting (a repeated request)
        await writeJson(file, { approval_id: String(approvalId), request_id: requestId, kind, resume, status: "pending", at: new Date().toISOString() });
      },
      async remember(key, value) {
        await writeJson(dir("kv", `${safe(key)}.json`), { v: value });
      },
      async recall(key) {
        return (await readJson<{ v: any }>(dir("kv", `${safe(key)}.json`)))?.v ?? null;
      },
      async history(k) {
        try {
          const lines = (await readFile(dir("history.jsonl"), "utf8")).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
          return k ? lines.filter((l: any) => l.kind === k) : lines;
        } catch {
          return [];
        }
      },
      note(f) {
        Object.assign(facts, f);
      },
      log(msg, data) {
        void log({ request_id: requestId, msg, data });
      },
    };
  }

  async function resolveApproval(d: ApprovalDecision, via: string): Promise<string> {
    const file = dir("pending", `${safe(d.approval_id)}.json`);
    const p = await readJson<any>(file);
    if (!p) return `unknown approval ${d.approval_id}`;
    if (p.status !== "pending") return `approval ${d.approval_id} already ${p.status}`;
    await writeJson(file, { ...p, status: d.decision, decided_at: new Date().toISOString(), via });
    if (!o.logic.onApproval) return `approval ${d.approval_id} ${d.decision} (no handler)`;
    const facts: Record<string, unknown> = {};
    const ctx = makeCtx(`${p.request_id}:approval`, p.kind, isoOf(d.data?.virtual_now ?? d.data?.decided_at ?? d.data?.timestamp), facts);
    try {
      await o.logic.onApproval(d, p.resume, ctx);
      await appendFile(dir("history.jsonl"), JSON.stringify({ request_id: ctx.requestId, kind: `${p.kind}:approval`, at: ctx.now, status: d.decision, summary: `approval ${d.decision}`, facts }) + "\n");
      return `approval ${d.approval_id} ${d.decision}: done`;
    } catch (err) {
      // Let a later webhook or poll try again.
      await writeJson(file, { ...p, status: "pending", last_error: String(err).slice(0, 300) });
      void log({ approval_id: d.approval_id, error: String(err).slice(0, 500) });
      throw err;
    }
  }

  return {
    version: o.version,
    async health() {
      return typeof o.logic.handle === "function";
    },
    async handle(d0: Delivery): Promise<Result> {
      const known = (o.mold?.work ?? []).map((w: any) => String(w.kind));
      const kind = resolveKind(d0.kind, known);
      const d: Delivery = kind === d0.kind ? d0 : { ...d0, kind, payload: d0.payload, original_kind: d0.kind } as Delivery;
      const facts: Record<string, unknown> = {};
      const ctx = makeCtx(d.request_id, d.kind, isoOf(d.virtual_now), facts);
      // The work itself: never lost. If it is still running at the deadline, the
      // delivery is answered "deferred" (accepted, will finish later, as the contract
      // allows) and the work goes on in the background until it is done.
      const finish = async (): Promise<Result> => {
        let r: Result;
        try {
          r = await o.logic.handle(d, ctx);
          if (!r || !["handled", "deferred", "rejected"].includes(r.status)) r = { status: "handled", summary: String((r as any)?.summary ?? "done") };
        } catch (err) {
          void log({ request_id: d.request_id, kind: d.kind, error: String(err).slice(0, 800) });
          r = { status: "rejected", summary: `The app could not finish this request: ${String(err).slice(0, 300)}` };
        }
        r.summary = String(r.summary ?? "").slice(0, 2000);
        await mkdir(o.stateDir, { recursive: true });
        await appendFile(dir("history.jsonl"), JSON.stringify({ request_id: d.request_id, kind: d.kind, at: ctx.now, status: r.status, summary: r.summary.slice(0, 300), facts }) + "\n");
        return r;
      };
      const work = finish();
      const deadline = o.deadlineMs ?? 40000;
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<"late">((res) => (timer = setTimeout(() => res("late"), deadline)));
      const first = await Promise.race([work, late]);
      clearTimeout(timer);
      if (first === "late") {
        void log({ request_id: d.request_id, kind: d.kind, note: `still working after ${deadline} ms: answered deferred, finishing in the background` });
        work.then((r) => log({ request_id: d.request_id, kind: d.kind, finished_late: r.status, summary: r.summary.slice(0, 300) })).catch(() => {});
        return { status: "deferred", summary: "Accepted; the systems are slow, so this is being finished in the background." };
      }
      return first;
    },
    async handleWebhook(ev: { webhookId: string; envelope: AppEvent }) {
      const seen = dir("webhooks-seen", `${safe(ev.webhookId)}.json`);
      if (await readJson(seen)) return { duplicate: true };
      const { type, data } = ev.envelope;
      let note = "";
      if (/approval/.test(type) && (data?.approval_id || data?.id)) {
        const decision = String(data.decision ?? data.status ?? "").toLowerCase().startsWith("approv") ? "approved" : "rejected";
        note = await resolveApproval({ approval_id: String(data.approval_id ?? data.id), decision, by: data.by, data }, "webhook");
      } else if (o.logic.onEvent) {
        const facts: Record<string, unknown> = {};
        await o.logic.onEvent({ type, data }, makeCtx(`event:${ev.webhookId}`, type, isoOf(data?.virtual_now ?? data?.timestamp), facts));
        note = `event ${type} handled`;
      }
      await writeJson(seen, { at: new Date().toISOString(), type, note });
      return { received: true, note };
    },
    // Fallback for a lost approval webhook: ask the approval service directly.
    async pollPendingApprovals() {
      // Once the run has ended, its token is not used again.
      if (!getApproval || (o.world as any).ended) return;
      let files: string[] = [];
      try {
        files = (await readdir(dir("pending"))).filter((f) => f.endsWith(".json"));
      } catch {
        return;
      }
      for (const f of files) {
        const p = await readJson<any>(dir("pending", f));
        if (!p || p.status !== "pending") continue;
        const a = await o.world.call<any>(getApproval, { approval_id: p.approval_id }).catch(() => null);
        const st = String(a?.decision ?? a?.status ?? a?.approval?.status ?? "").toLowerCase();
        if (st.startsWith("approv") || st.startsWith("reject") || st === "denied") {
          await resolveApproval({ approval_id: p.approval_id, decision: st.startsWith("approv") ? "approved" : "rejected", by: a?.by ?? "poll", data: a ?? {} }, "poll").catch(() => {});
        }
      }
    },
  };
}

function redact(a: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(a)) out[k] = typeof v === "string" && v.length > 120 ? `${v.slice(0, 120)}...` : v;
  return out;
}

export function parseJson(text: string): any {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1];
  for (const c of [fenced, text]) {
    if (!c) continue;
    const s = c.search(/[{[]/);
    if (s < 0) continue;
    const close = c[s] === "{" ? "}" : "]";
    for (let e = c.lastIndexOf(close); e > s; e = c.lastIndexOf(close, e - 1)) {
      try {
        return JSON.parse(c.slice(s, e + 1));
      } catch {}
    }
  }
  throw new Error(`model answer was not JSON: ${text.slice(0, 200)}`);
}
