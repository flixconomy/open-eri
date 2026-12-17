/** The log of the logic: types, rules, links and their reversals, one line each. */
import { createHash } from "node:crypto";
import { type Db } from "./db.js";

/** The input is not valid, or a rule stopped the action. The message says which field and why. */
export class FieldError extends Error {
  constructor(public field: string, notice: string, public missing?: { object: string; id?: string; field: string }[], public rule?: string) { super(notice); }
}

/** The object or the logic has moved on since it was read. Read again, then write. */
export class StaleRevision extends Error {
  type = "stale_revision" as const;
  constructor(public revision: number, public expected: number) {
    super(`stale_revision: expected revision ${expected}, the logic has moved on to ${revision}. Read again, then write.`);
  }
}

export interface Entry {
  seq: number; kind: string; code: string | null; content: Record<string, unknown>;
  origin: { by: string | null; checkedBy: string | null; source: string | null; reason: string | null; at: string | null };
  package: string | null; package_version: string | null; recorded: string; recorded_by: string;
}

function canonical(w: unknown): string {
  if (Array.isArray(w)) return `[${w.map(canonical).join(",")}]`;
  if (w && typeof w === "object") return `{${Object.keys(w).sort().map((k) => `${JSON.stringify(k)}:${canonical((w as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(w);
}

export const hashOf = (content: unknown) => createHash("sha256").update(canonical(content)).digest("hex");

const text = (w: unknown) => (typeof w === "string" && w.trim() ? w : null);

const object = (w: unknown): w is Record<string, unknown> => !!w && typeof w === "object" && !Array.isArray(w);

function originOf(z: Record<string, unknown>) {
  return { by: text(z.proposedBy) ?? text(z.by), checkedBy: text(z.checkedBy), source: text(z.source), reason: text(z.reason), at: text(z.at) };
}

function checkContent(content: unknown, field = "content"): Record<string, unknown> {
  if (!object(content)) throw new FieldError(field, `${field} is the log line as an object`);
  if (!text(content.kind)) throw new FieldError(`${field}.kind`, `${field}.kind is missing: every line says what it is (created, link, reverted …)`);
  return content;
}

async function revision(db: Db): Promise<number> {
  const [r] = await db.query<{ n: string | null }>("SELECT max(seq)::text AS n FROM logic_entry");
  return Number(r?.n ?? 0);
}

function asEntry(r: Record<string, unknown>): Entry {
  return {
    seq: Number(r.seq), kind: String(r.kind), code: (r.code as string) ?? null,
    content: typeof r.line === "string" ? JSON.parse(r.line) : r.content as Record<string, unknown>,
    origin: originOf(r.content as Record<string, unknown>),
    package: (r.package as string) ?? null, package_version: (r.package_version as string) ?? null,
    recorded: new Date(r.recorded as string).toISOString(), recorded_by: String(r.recorded_by),
  };
}

async function append(db: Db, content: Record<string, unknown>, code: string | null, who: string, file: string | null) {
  const h = originOf(content);
  const hash = hashOf(content);
  const fresh = await db.query<{ seq: string }>(
    `INSERT INTO logic_entry (kind, code, content, line, by, source, reason, at, hash, recorded_by, origin_file)
     VALUES ($1, $2, $3::text::jsonb, $11::text, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (hash) DO NOTHING RETURNING seq::text AS seq`,
    [content.kind, code, JSON.stringify(content), h.by, h.source, h.reason, h.at, hash, who, file, JSON.stringify(content)],
  );
  if (fresh[0]) return { seq: Number(fresh[0].seq), already_there: false };
  const [old] = await db.query<{ seq: string }>("SELECT seq::text AS seq FROM logic_entry WHERE hash = $1", [hash]);
  return { seq: Number(old!.seq), already_there: true };
}

export const LIMIT = 1000;

export async function entries(db: Db, e: { after?: unknown; limit?: unknown }) {
  const after = e.after === undefined || e.after === null ? 0 : Number(e.after);
  if (!Number.isInteger(after) || after < 0) throw new FieldError("after", "after is a seq from 0; everything after it is returned");
  const limit = e.limit === undefined || e.limit === null ? LIMIT : Number(e.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > LIMIT) throw new FieldError("limit", `limit is a whole number from 1 to ${LIMIT}`);
  const lines = await db.query("SELECT * FROM logic_entry WHERE seq > $1 ORDER BY seq LIMIT $2", [after, limit]);
  const s = await revision(db);
  const list = lines.map(asEntry);
  return { entries: list, revision: s, more: list.length > 0 && list[list.length - 1]!.seq < s };
}

export async function write(db: Db, e: { expected_seq?: unknown; code?: unknown; content?: unknown }, who: string) {
  const expected = Number(e.expected_seq);
  if (e.expected_seq === undefined || !Number.isInteger(expected) || expected < 0) throw new FieldError("expected_seq", "expected_seq is the revision the entry is based on (revision from logic.entries)");
  const content = checkContent(e.content);
  if (e.code !== undefined && e.code !== null && !text(e.code)) throw new FieldError("code", "code is a text");
  return db.transaction(async (tx) => {
    await tx.query("LOCK TABLE logic_entry IN SHARE ROW EXCLUSIVE MODE");
    const now = await revision(tx);
    const [da] = await tx.query<{ seq: string }>("SELECT seq::text AS seq FROM logic_entry WHERE hash = $1", [hashOf(content)]);
    if (da) return { seq: Number(da.seq), revision: now, already_there: true };
    if (now !== expected) throw new StaleRevision(now, expected);
    const r = await append(tx, content, text(e.code), who, null);
    return { seq: r.seq, revision: r.seq, already_there: false };
  });
}

export type LineCheck = (content: Record<string, unknown>) => string | null;

export async function applyEntries(db: Db, e: { entries?: unknown; source?: unknown }, who: string, check?: LineCheck) {
  const source = text(e.source);
  if (!source) throw new FieldError("source", "source says where the lines come from, e.g. order-to-payment.jsonl");
  if (!Array.isArray(e.entries)) throw new FieldError("entries", "entries is a list of lines (or {code, content})");
  const lines = e.entries.map((z, i) => {
    const cached = object(z) && typeof z.seq === "number" && object(z.content) && typeof z.content.kind === "string";
    const wrapped = object(z) && object(z.content) && (!("kind" in z) || cached);
    const content = checkContent(wrapped ? z.content : z, `entries[${i}]`);
    return { content, code: wrapped ? text((z as Record<string, unknown>).code) : null };
  });
  return db.transaction(async (tx) => {
    await tx.query("LOCK TABLE logic_entry IN SHARE ROW EXCLUSIVE MODE");
    if (check) for (const [i, z] of lines.entries()) {
      const [da] = await tx.query("SELECT 1 FROM logic_entry WHERE hash = $1", [hashOf(z.content)]);
      const m = da ? null : check(z.content);
      if (m) throw new FieldError(`entries[${i}]`, m);
    }
    let fresh = 0, alreadyThere = 0;
    for (const z of lines) (await append(tx, z.content, z.code, who, source)).already_there ? alreadyThere++ : fresh++;
    return { fresh, already_there: alreadyThere, revision: await revision(tx) };
  });
}

const TABLES = ["entry", "setting", "package"] as const;

type Table = (typeof TABLES)[number];

function reverted(lines: { seq: number; content: Record<string, unknown> }[]): Record<Table, Set<number>> {
  const gone: Record<Table, Set<number>> = { entry: new Set(), setting: new Set(), package: new Set() };
  for (const z of [...lines].sort((x, y) => y.seq - x.seq)) {
    if (gone.entry.has(z.seq)) continue;
    const t = z.content.table;
    if (z.content.kind === "reverted" && typeof z.content.seq === "number" && (TABLES as readonly unknown[]).includes(t)) gone[t as Table].add(z.content.seq);
  }
  return gone;
}

export function effectiveLines<Z extends { seq: number; content: Record<string, unknown> }>(lines: Z[]): Z[] {
  const gone = reverted(lines).entry;
  return gone.size ? lines.filter((z) => !gone.has(z.seq)) : lines;
}

export function effectiveLinksFrom(contents: Record<string, unknown>[]): { id?: unknown; on?: unknown; action?: unknown }[] {
  const gone = new Set<unknown>();
  const trait = perTypeWithFlow(contents);
  return [...contents].reverse().filter((x) => {
    if (x.kind === "reverted" && typeof x.id === "string") gone.add(x.id);
    return x.kind === "link" && !gone.has((x.link as { id?: unknown } | undefined)?.id);
  }).reverse().flatMap((x) => trait(x.link as { id?: unknown; on?: unknown; action?: unknown }, "id"));
}

export function perTypeWithFlow(contents: Record<string, unknown>[]): <T>(entry: T, code: keyof T & string) => T[] {
  const types = new Map<string, string | undefined>();
  const flows = new Set<string>();
  for (const x of contents) {
    const a = x.object_type as { name?: unknown; flow?: unknown } | undefined;
    if (x.kind === "object_type" && typeof a?.name === "string") types.set(a.name, typeof a.flow === "string" ? a.flow : undefined);
    const b = x.flow as { name?: unknown } | undefined;
    if (x.kind === "flow" && typeof b?.name === "string") flows.add(b.name);
  }
  const holder = new Map<string, string[]>();
  for (const [type, after] of types) if (after && flows.has(after) && !types.has(after)) holder.set(after, [...(holder.get(after) ?? []), type]);
  if (!holder.size) return (e) => [e];
  const flowIn = (s: string) => (/\s/.test(s) ? undefined : holder.has(s) ? s : holder.has(s.slice(0, s.indexOf("."))) ? s.slice(0, s.indexOf(".")) : undefined);
  const named = (v: unknown): string | undefined => (typeof v === "string" ? flowIn(v) : Array.isArray(v) ? v.map(named).find(Boolean)
    : v && typeof v === "object" ? Object.values(v).map(named).find(Boolean) : undefined);
  const substitute = (v: unknown, after: string, type: string): unknown => (typeof v === "string" ? (flowIn(v) === after ? type + v.slice(after.length) : v)
    : Array.isArray(v) ? v.map((w) => substitute(w, after, type)) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, w]) => [k, substitute(w, after, type)])) : v);
  const fold = <T>(e: T, code: keyof T & string): T[] => {
    const { [code]: k, ...rest } = e as Record<string, unknown>;
    const after = named(rest);
    if (!after) return [e];
    return holder.get(after)!.flatMap((type) => fold({ ...(substitute(rest, after, type) as object), [code]: `${String(k)}@${type}` } as T, code));
  };
  return fold;
}

export async function revertedSeqs(db: Db): Promise<Record<Table, Set<number>>> {
  const z = await db.query<{ seq: string; content: Record<string, unknown> }>("SELECT seq::text AS seq, content FROM logic_entry WHERE kind = 'reverted'");
  return reverted(z.map((x) => ({ seq: Number(x.seq), content: x.content })));
}

export async function revert(db: Db, e: { table?: unknown; seq?: unknown; reason?: unknown }, who: string) {
  const table = text(e.table);
  if (!table || !(TABLES as readonly string[]).includes(table)) throw new FieldError("table", `table is ${TABLES.join(", ")}: the store the change is in`);
  const seq = Number(e.seq);
  if (!Number.isInteger(seq) || seq < 1) throw new FieldError("seq", "seq is the number of the change in its store");
  const tab = { entry: "logic_entry", setting: "logic_setting", package: "logic_package_state" }[table as Table];
  return db.transaction(async (tx) => {
    await tx.query("LOCK TABLE logic_entry IN SHARE ROW EXCLUSIVE MODE");
    const [da] = await tx.query(`SELECT 1 FROM ${tab} WHERE seq = $1`, [seq]);
    if (!da) throw new FieldError("seq", `In the store ${table} there is no change ${seq}`);
    if ((await revertedSeqs(tx))[table as Table].has(seq)) throw new FieldError("seq", `The change ${seq} in the store ${table} is already reverted`);
    const content = { kind: "reverted", table, seq, by: who, reason: text(e.reason) ?? null, at: new Date().toISOString() };
    const r = await append(tx, content, null, who, null);
    return { ok: true, seq: r.seq, reverted: { table, seq } };
  });
}

export async function entriesUntil(db: Db, until: unknown) {
  const s = await revision(db);
  const b = until === undefined || until === null ? s : Number(until);
  if (!Number.isInteger(b) || b < 0) throw new FieldError("until", "until is a seq from 0");
  const lines = await db.query("SELECT * FROM logic_entry WHERE seq <= $1 ORDER BY seq", [b]);
  return { entries: effectiveLines(lines.map(asEntry)), revision: Math.min(b, s) };
}

export { revision };
