/** Types, flows and objects: define them, create and update objects, check rules, compute fields. */
import { empty, evaluate, fieldsIn, type Condition } from "./condition.js";
import { type Db } from "./db.js";
import { FieldError, StaleRevision, effectiveLines, effectiveLinksFrom, entries, write } from "./log.js";
import { settings } from "./packages.js";
import { today } from "./time.js";
import { effectiveRules, type LogEntry } from "./rules.js";
import { matchesPattern } from "./pattern.js";
import { type Occurrence } from "./types.js";

const FIELD_TYPES = ["text", "number", "amount", "date", "reference", "computed", "properties"] as const;

type FieldType = (typeof FIELD_TYPES)[number];

type Formula =
  | { field: string }
  | { number: number }
  | { sum: { type: string; via: string; field: string; where?: Condition } }
  | { count: { type: string; via: string; where?: Condition } }
  | { count: { type: string; equals: string[]; where?: Condition } }
  | { minus: Formula[] }
  | { times: Formula[] }
  | { max0: Formula }
  | { round: { value: Formula; digits: number } };

type DefaultSource =
  | { today: true }
  | { via: string; field: string }
  | { field: string }
  | { date: string; plus_days: number | { field: string } };

type FieldDefault = { when: string[]; value: DefaultSource | DefaultSource[] };

const sources = (w: DefaultSource | DefaultSource[]): DefaultSource[] => (Array.isArray(w) ? w : [w]);

const readsOwn = (q: DefaultSource): string[] =>
  "today" in q ? [] : "date" in q ? [q.date, ...(typeof q.plus_days === "number" ? [] : [q.plus_days.field])] : "via" in q ? [q.via] : [q.field];

export const CREATE = "create";

export const NEW_TYPE = "What does not exist yet can be built: type.define proposes a new type, without commitment and with the fields you think are right; it takes effect only after type.accept.";

const NEW_FLOW = "flow.define creates a new flow.";

export const NEW_ACTION = "New actions and events come with a new type (type.define) or a new state in the flow (flow.define).";

type FieldDefinition = { name: string; title: string; description?: string; type: FieldType; unit?: string; to?: string; choosable?: string[]; required?: boolean; formula?: Formula; default?: FieldDefault };

type State = { name: string; title: string; initial?: true; final?: boolean };

export type ObjectType = { name: string; title: string; fields: FieldDefinition[]; states: State[]; initial?: string; title_fields?: string[]; columns?: string[]; symbol?: string; direct?: true; create_title?: string;
   flow?: string };

type Properties = { name: string; title: string; fields: FieldDefinition[] };

type Flow = { name: string; title: string; states: (State & { final?: boolean })[]; initial: string };

export type Notify = (event: string, object: { type: string; id: string }) => Promise<void>;

type ObjectRecord = { type: string; id: string; values: Record<string, unknown>; state: string | null; revision: number; by: string; at: string;
   created?: string };

const OBJECT_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS object_revision (
    seq bigserial PRIMARY KEY,
    type text NOT NULL,
    id text NOT NULL,
    values jsonb NOT NULL,
    state text,
    by text NOT NULL,
    at timestamptz NOT NULL DEFAULT now()
  )`,
  "CREATE INDEX IF NOT EXISTS object_revision_type_id ON object_revision (type, id, seq)",
  "DROP TRIGGER IF EXISTS object_revision_append_only ON object_revision",
  "CREATE TRIGGER object_revision_append_only BEFORE UPDATE OR DELETE ON object_revision FOR EACH ROW EXECUTE FUNCTION logic_entry_append_only()",
  "DROP TRIGGER IF EXISTS object_revision_no_truncate ON object_revision",
  "CREATE TRIGGER object_revision_no_truncate BEFORE TRUNCATE ON object_revision FOR EACH STATEMENT EXECUTE FUNCTION logic_entry_append_only()",
];

export async function setupObjects(db: Db): Promise<void> {
  for (const s of OBJECT_SCHEMA) await db.query(s);
}

const NAME = /^[a-z][a-z0-9_-]*$/;

const COLUMN_TITLE = "_title", COLUMN_STATE = "_state";

const KEIN_FELD: readonly unknown[] = [COLUMN_TITLE, COLUMN_STATE];

export const UPDATED = "updated";

const text = (w: unknown) => (typeof w === "string" && w.trim() ? w.trim() : undefined);

const isObject = (w: unknown): w is Record<string, unknown> => !!w && typeof w === "object" && !Array.isArray(w);

const name = (w: unknown, field: string) => {
  const n = text(w);
  if (!n || !NAME.test(n)) throw new FieldError(field, `${field} is a name of lower case letters, digits, _ and - (starting with a letter)`);
  return n;
};

type Cached = { lines: { seq: number; content: Record<string, unknown> }[]; all: Record<string, unknown>[]; after: number; count: number };

const CACHE = new WeakMap<Db, Cached>();

const cached = (lines: Cached["lines"], after: number): Cached => ({ lines, all: effectiveLines(lines).map((z) => z.content), after, count: lines.length });

async function allEntries(db: Db) { return (await cachedFor(db)).all; }

async function cachedFor(db: Db): Promise<Cached> {
  const [k] = await db.query<{ count: string; highest: string | null }>("SELECT count(*)::text AS count, max(seq)::text AS highest FROM logic_entry");
  const count = Number(k?.count ?? 0), highest = Number(k?.highest ?? 0);
  const g = CACHE.get(db) ?? (db.outside ? CACHE.get(db.outside) : undefined);
  if (g && g.count === count && g.after === highest) return g;
  const initial = !g || g.count > count || g.after > highest ? { lines: [], after: 0 } : g;
  const n = await readFrom(db, initial.lines, initial.after);
  if (n.count !== count) return allEntriesFresh(db);
  if (!db.outside) CACHE.set(db, n);
  return n;
}

async function readFrom(db: Db, already: Cached["lines"], after: number) {
  const lines = [...already];
  for (;;) {
    const r = await entries(db, { after, limit: 1000 });
    for (const e of r.entries) { lines.push({ seq: e.seq, content: e.content as Record<string, unknown> }); after = e.seq; }
    if (!r.more) break;
  }
  return cached(lines, after);
}

async function allEntriesFresh(db: Db) {
  const n = await readFrom(db, [], 0);
  if (!db.outside) CACHE.set(db, n);
  return n;
}

const TYPES = new WeakMap<object, Map<string, ObjectType>>();

export async function types(db: Db): Promise<Map<string, ObjectType>> {
  const list = await allEntries(db);
  const already = TYPES.get(list);
  if (already) return new Map(already);
  const m = new Map<string, ObjectType>();
  for (const z of list) {
    if (z.kind === "object_type" && isObject(z.object_type)) m.set(String(z.object_type.name), z.object_type as unknown as ObjectType);
    if (z.kind === "reverted" && typeof z.id === "string" && z.id.startsWith("object_type:")) m.delete(z.id.slice("object_type:".length));
  }
  const after = flowsFrom(list);
  for (const [n, a] of m) m.set(n, withSingleInitial(withFlow(a, after)));
  TYPES.set(list, m);
  return new Map(m);
}

function flowsFrom(list: Record<string, unknown>[]): Map<string, Flow> {
  const m = new Map<string, Flow>();
  for (const z of list) if (z.kind === "flow" && isObject(z.flow)) m.set(String(z.flow.name), z.flow as unknown as Flow);
  return m;
}

export async function flows(db: Db): Promise<Map<string, Flow>> { return flowsFrom(await allEntries(db)); }

export async function properties(db: Db): Promise<Map<string, Properties>> {
  const m = new Map<string, Properties>();
  for (const z of await allEntries(db)) if (z.kind === "properties" && isObject(z.properties)) m.set(String(z.properties.name), z.properties as unknown as Properties);
  return m;
}

const carried = (def: ObjectType, values: Record<string, unknown>): string[] =>
  [...new Set(def.fields.filter((f) => f.type === "properties").flatMap((f) => (Array.isArray(values[f.name]) ? (values[f.name] as unknown[]).filter((x): x is string => typeof x === "string") : [])))];

export function withChoosable(def: ObjectType, props: Map<string, Properties>): ObjectType {
  const extra = def.fields.flatMap((f) => (f.choosable ?? []).flatMap((x) => props.get(x)?.fields ?? []));
  return extra.length ? { ...def, fields: [...def.fields, ...extra.filter((f, i) => extra.findIndex((y) => y.name === f.name) === i && !def.fields.some((y) => y.name === f.name))] } : def;
}

function withProperties(def: ObjectType, values: Record<string, unknown>, props: Map<string, Properties>): ObjectType {
  const extra: FieldDefinition[] = [];
  for (const n of carried(def, values)) for (const f of props.get(n)?.fields ?? []) if (!def.fields.some((x) => x.name === f.name) && !extra.some((x) => x.name === f.name)) extra.push(f);
  return extra.length ? { ...def, fields: [...def.fields, ...extra] } : def;
}

function withSingleInitial(a: ObjectType): ObjectType {
  const marked = a.initial ? [] : a.states.filter((z) => z.initial);
  return marked.length === 1 ? { ...a, initial: marked[0]!.name } : a;
}

function withFlow(a: ObjectType, after: Map<string, Flow>): ObjectType {
  const x = a.flow ? after.get(a.flow) : undefined;
  if (!x) return a;
  const flow = x.states.map(({ name, title, initial, final }) => ({ name, title, ...(initial ? { initial } : {}), ...(final ? { final } : {}) }));
  const ownFields = a.states.filter((z) => !flow.some((y) => y.name === z.name));
  const spot = x.states.findIndex((z) => z.final);
  const states = spot < 0 ? [...flow, ...ownFields] : [...flow.slice(0, spot), ...ownFields, ...flow.slice(spot)];
  return { ...a, states, initial: a.initial ?? x.initial };
}

async function noObjectsIn(db: Db, types: string[], gone: string[], field: string) {
  if (!gone.length || !types.length) return;
  const [t] = await db.query<{ da: string | null }>("SELECT to_regclass('object_revision')::text AS da");
  if (!t?.da) return;
  for (const a of types) {
    const [c] = await db.query<{ n: string }>(`SELECT count(*)::text AS n FROM object_revision s WHERE s.type = $1 AND s.state = ANY($2::text[]) AND ${LATEST}`, [a, gone]);
    if (Number(c?.n ?? 0) > 0) throw new FieldError(field, `${c!.n} objects of type ${a} are in ${gone.join(", ")}; without these states they could not be read`);
  }
}

export async function defineFlow(db: Db, e: Record<string, unknown>, who: string) {
  const n = name(e.name, "name");
  const title = text(e.title);
  if (!title) throw new FieldError("title", "title is the name of the flow as people read it");
  if (!Array.isArray(e.states) || !e.states.length) throw new FieldError("states", "states is a list of {name, title}");
  const states: Flow["states"] = checkStates(e.states).map((z, i) => ((e.states as Record<string, unknown>[])[i]!.final === true ? { ...z, final: true } : z));
  const initial = name(e.initial ?? states[0]!.name, "initial");
  if (states.find((z) => z.name === initial)?.final) throw new FieldError("initial", `${initial} is a final state of the flow and cannot be the initial one`);
  const finalAsInitial = states.find((z) => z.final && z.initial);
  if (finalAsInitial) throw new FieldError("states", `${finalAsInitial.name} is a final state of the flow and cannot be an initial one`);
  if (!states.some((z) => z.name === initial)) throw new FieldError("initial", `The state ${initial} is not in states`);
  const old = (await flows(db)).get(n);
  const gone = (old?.states ?? []).filter((z) => !states.some((y) => y.name === z.name)).map((z) => z.name);
  const users = [...(await types(db)).values()].filter((a) => a.flow === n);
  await noObjectsIn(db, users.map((a) => a.name), gone, "states");
  const content = { kind: "flow", flow: { name: n, title, states, initial }, by: who, reason: text(e.reason) ?? "", source: "command", at: new Date().toISOString() };
  const r = await appendEntry(db, `flow:${n}`, content, who);
  return { ok: true, flow: content.flow, seq: r.seq, replaces: !!old, types: users.map((a) => a.name), ...(gone.length ? { dropped: { states: gone } } : {}) };
}

function checkTarget(fields: FieldDefinition[], da: Map<string, ObjectType>, selbst?: string) {
  for (const f of fields) if (f.type === "reference" && f.to !== selbst && !da.has(f.to!)) throw new FieldError(`fields.${f.name}.to`, `The type ${f.to} does not exist. ${NEW_TYPE}`);
}

export async function defineProperties(db: Db, e: Record<string, unknown>, who: string) {
  const n = name(e.name, "name");
  const title = text(e.title);
  if (!title) throw new FieldError("title", "title is the name of the properties as people read it");
  const fields = checkFields(e.fields);
  if (!fields.length) throw new FieldError("fields", "Properties have at least one field");
  fields.forEach((f, i) => {
    if (f.type === "computed" || f.type === "properties") throw new FieldError(`fields.${i}.type`, `Properties carry stored values; ${f.type} is not possible here`);
    if (f.default) throw new FieldError(`fields.${i}.default`, "Properties have no default; a default belongs to the states of a type");
  });
  checkTarget(fields, await types(db));
  const old = (await properties(db)).get(n);
  const content = { kind: "properties", properties: { name: n, title, fields }, by: who, reason: text(e.reason) ?? "", source: "command", at: new Date().toISOString() };
  const r = await appendEntry(db, `properties:${n}`, content, who);
  const gone = (old?.fields ?? []).filter((f) => !fields.some((x) => x.name === f.name)).map((f) => f.name);
  return { ok: true, properties: content.properties, seq: r.seq, replaces: !!old, ...(gone.length ? { dropped: { fields: gone } } : {}) };
}

type Assignment = { package: string; area: string };

type Layout = { items: Record<string, Assignment>; title: { packages: Record<string, string>; areas: Record<string, string> } };

const ITEM_CATEGORIES = ["type", "flow", "properties", "setting", "link", "rule"] as const;

export async function layout(db: Db): Promise<Layout> {
  const e: Layout = { items: {}, title: { packages: {}, areas: {} } };
  for (const z of await allEntries(db)) {
    if (z.kind !== "assignment" || !isObject(z.assignment)) continue;
    const { package: package_, area, items } = z.assignment as Assignment & { items: string[] };
    for (const x of items) e.items[x] = { package: package_, area };
    const t = isObject(z.title) ? z.title : {};
    if (text(t.package)) e.title.packages[package_] = text(t.package)!;
    if (text(t.area)) e.title.areas[`${package_}/${area}`] = text(t.area)!;
  }
  return e;
}

export function checkAssignment(e: Record<string, unknown>): Assignment & { title?: { package?: string; area?: string } } {
  const package_ = name(e.package, "package"), area = name(e.area, "area");
  if (e.title !== undefined && !isObject(e.title)) throw new FieldError("title", "title is {package?, area?}: how people read package and area");
  const t = isObject(e.title) ? { ...(text(e.title.package) ? { package: text(e.title.package)! } : {}), ...(text(e.title.area) ? { area: text(e.title.area)! } : {}) } : {};
  return { package: package_, area, ...(Object.keys(t).length ? { title: t } : {}) };
}

export async function assignPackage(db: Db, e: Record<string, unknown>, who: string, vorhanden = true) {
  const z = checkAssignment(e);
  if (!Array.isArray(e.items) || !e.items.length || e.items.some((x) => typeof x !== "string")) throw new FieldError("items", `items is a list like ["type:article", "properties:screw"]; categories: ${ITEM_CATEGORIES.join(", ")}`);
  const items = [...new Set(e.items as string[])];
  if (vorhanden) {
    const all = await allEntries(db);
    const da = new Set<string>([...(await types(db)).keys(), ...(await proposals(db)).keys()].map((n) => `type:${n}`));
    for (const n of (await flows(db)).keys()) da.add(`flow:${n}`);
    for (const n of (await properties(db)).keys()) da.add(`properties:${n}`);
    for (const n of Object.keys(await settings(db))) da.add(`setting:${n}`);
    for (const x of effectiveLinksFrom(all)) if (typeof x.id === "string") da.add(`link:${x.id}`);
    for (const x of all) if (x.kind === "rule" && isObject(x.rule) && typeof x.rule.code === "string") da.add(`rule:${x.rule.code}`);
    const missing = items.filter((x) => !da.has(x));
    if (missing.length) throw new FieldError("items", `These items do not exist: ${missing.join(", ")}. An item is written <category>:<name>, categories: ${ITEM_CATEGORIES.join(", ")}`);
  }
  const now = await layout(db);
  const before = Object.fromEntries(items.filter((x) => now.items[x]).map((x) => [x, now.items[x]!]));
  const equals = items.every((x) => now.items[x]?.package === z.package && now.items[x]?.area === z.area)
    && (!z.title?.package || now.title.packages[z.package] === z.title.package) && (!z.title?.area || now.title.areas[`${z.package}/${z.area}`] === z.title.area);
  if (equals) return { ok: true, package: z.package, area: z.area, items, already_so: true };
  const content = { kind: "assignment", assignment: { items, package: z.package, area: z.area }, ...(z.title ? { title: z.title } : {}), by: who, reason: text(e.reason) ?? "", source: "command", at: new Date().toISOString() };
  const r = await appendEntry(db, `assignment:${z.package}/${z.area}`, content, who);
  return { ok: true, package: z.package, area: z.area, items, seq: r.seq, ...(Object.keys(before).length ? { before } : {}) };
}

export async function proposals(db: Db): Promise<Map<string, { object_type: ObjectType; by: string; reason: string; source: string; transitions?: Transition[] }>> {
  const m = new Map<string, { object_type: ObjectType; by: string; reason: string; source: string; transitions?: Transition[] }>();
  for (const { content: z } of (await cachedFor(db)).lines) {
    if (z.kind === "object_type_proposal" && isObject(z.object_type)) m.set(String(z.object_type.name), { object_type: z.object_type as unknown as ObjectType, by: String(z.by), reason: String(z.reason ?? ""), source: String(z.source ?? ""), ...(Array.isArray(z.transitions) && z.transitions.length ? { transitions: z.transitions as Transition[] } : {}) });
    if (z.kind === "object_type" && isObject(z.object_type)) m.delete(String(z.object_type.name));
  }
  return m;
}

export async function typeStaysReadable(db: Db, e: { table?: unknown; seq?: unknown }) {
  if (e.table !== "entry") return;
  const seq = Number(e.seq);
  const g = await cachedFor(db);
  const z = g.lines.find((x) => x.seq === seq)?.content;
  if (z?.kind === "flow" && isObject(z.flow)) {
    const n = String(z.flow.name);
    const mention = [...(await types(db)).values()].filter((a) => a.flow === n).map((a) => a.name);
    const preceding = effectiveLines(g.lines).filter((x) => x.seq !== seq && x.content.kind === "flow" && isObject(x.content.flow) && x.content.flow.name === n).at(-1);
    if (preceding) {
      const remains = ((preceding.content.flow as Flow).states ?? []).map((x) => x.name);
      await noObjectsIn(db, mention, ((z.flow as unknown as Flow).states ?? []).map((x) => x.name).filter((x) => !remains.includes(x)), "seq");
      return;
    }
    if (mention.length) throw new FieldError("seq", `The flow ${n} is used by the types ${mention.join(", ")}. Without this version it would be gone, and they would lose its states.`);
    return;
  }
  if (!z || z.kind !== "object_type" || !isObject(z.object_type)) return;
  const name = String(z.object_type.name);
  if (effectiveLines(g.lines).some((x) => x.seq !== seq && x.content.kind === "object_type" && isObject(x.content.object_type) && x.content.object_type.name === name)) return;
  const [t] = await db.query<{ da: string | null }>("SELECT to_regclass('object_revision')::text AS da");
  if (!t?.da) return;
  const [n] = await db.query<{ n: string }>("SELECT count(DISTINCT id)::text AS n FROM object_revision WHERE type = $1", [name]);
  if (Number(n?.n ?? 0) > 0) throw new FieldError("seq", `Of type ${name} there are ${n!.n} objects. Without this version the type would be gone, and the objects could not be read.`);
}

async function appendEntry(db: Db, code: string, content: Record<string, unknown>, who: string) {
  const { revision } = await entries(db, { after: 0, limit: 1 });
  return write(db, { expected_seq: revision, code, content }, who);
}

type Transition = { on: string; action: string };

function transitionsFrom(list: unknown, type: string, names: string[]): Transition[] {
  if (!Array.isArray(list)) return [];
  return list.flatMap((z, i): Transition[] => {
    if (!isObject(z) || z.next === undefined) return [];
    if (!Array.isArray(z.next) || z.next.some((w) => typeof w !== "string")) throw new FieldError(`states.${i}.next`, "next is a list of names of the states that can follow from here");
    const by = String(z.name).trim();
    return [...new Set((z.next as string[]).map((w) => w.trim()))].map((following) => {
      if (!names.includes(following)) throw new FieldError(`states.${i}.next`, `The state ${following} does not exist on type ${type}; there are ${names.join(", ")}`);
      if (following === by) throw new FieldError(`states.${i}.next`, `${following} is the same state; next names where it goes from ${by}.`);
      return { on: `${type}.${by}`, action: `${type}.${following}` };
    });
  });
}

export async function effectiveLinkPairs(db: Db): Promise<Set<string>> {
  return new Set(effectiveLinksFrom(await allEntries(db)).map((z) => `${String(z.on)}>${String(z.action)}`));
}

function checkStates(list: unknown[]): State[] {
  const seen = new Set<string>();
  return list.map((z, i): State => {
    if (!isObject(z)) throw new FieldError(`states.${i}`, "a state is {name, title}");
    const t = text(z.title);
    if (!t) throw new FieldError(`states.${i}.title`, "title is missing");
    const n = name(z.name, `states.${i}.name`);
    if (n === UPDATED) throw new FieldError(`states.${i}.name`, `${UPDATED} is the action of a value change and not a state`);
    if (seen.has(n)) throw new FieldError(`states.${i}.name`, `The state ${n} exists twice`);
    seen.add(n);
    if (z.initial !== undefined && typeof z.initial !== "boolean") throw new FieldError(`states.${i}.initial`, "initial is true or false: whether an object can start in this state");
    return { name: n, title: t, ...(z.initial === true ? { initial: true as const } : {}) };
  });
}

function checkDefinition(e: Record<string, unknown>): ObjectType {
  const type = name(e.name, "name");
  const title = text(e.title);
  if (!title) throw new FieldError("title", "title is the name of the type as people read it");
  const fields = checkFields(e.fields);
  const states = checkStates(Array.isArray(e.states) ? e.states : []);
  return checkRest(e, type, title, fields, states);
}

function checkFields(list: unknown): FieldDefinition[] {
  if (!Array.isArray(list)) throw new FieldError("fields", "fields is a list of {name, title, type}");
  const seen = new Set<string>();
  return list.map((f, i): FieldDefinition => {
    if (!isObject(f)) throw new FieldError(`fields.${i}`, "a field is {name, title, type}");
    const n = name(f.name, `fields.${i}.name`);
    if (seen.has(n)) throw new FieldError(`fields.${i}.name`, `The field ${n} is listed twice`);
    if (n === "state" || n === "revision") throw new FieldError(`fields.${i}.name`, `${n} is the state of the object, kept by the shell; the field needs another name`);
    seen.add(n);
    const t = text(f.title);
    if (!t) throw new FieldError(`fields.${i}.title`, "title is missing");
    if (!FIELD_TYPES.includes(f.type as FieldType)) throw new FieldError(`fields.${i}.type`, `type is one of: ${FIELD_TYPES.join(", ")}`);
    const d: FieldDefinition = { name: n, title: t, type: f.type as FieldType };
    if (text(f.unit)) d.unit = text(f.unit)!;
    if (f.description !== undefined && typeof f.description !== "string") throw new FieldError(`fields.${i}.description`, "description is a sentence (text)");
    if (text(f.description)) d.description = text(f.description)!;
    if (f.type === "reference") d.to = name(f.to, `fields.${i}.to`);
    if (f.type === "properties") {
      if (!Array.isArray(f.choosable) || !f.choosable.length) throw new FieldError(`fields.${i}.choosable`, "choosable names the properties an object of the type can choose, e.g. [\"screw\"]");
      d.choosable = f.choosable.map((x, j) => name(x, `fields.${i}.choosable.${j}`));
      if (new Set(d.choosable).size !== d.choosable.length) throw new FieldError(`fields.${i}.choosable`, "Each property appears in choosable once");
    }
    if (f.type === "computed") d.formula = checkFormula(f.formula, `fields.${i}.formula`);
    if (f.required === true && f.type !== "computed") d.required = true;
    if (f.default !== undefined) {
      if (f.type === "computed") throw new FieldError(`fields.${i}.default`, "A computed field has no default; it is computed when read");
      d.default = checkDefault(f.default, `fields.${i}.default`);
    }
    return d;
  });
}

function checkRest(e: Record<string, unknown>, type: string, title: string, fields: FieldDefinition[], states: State[]): ObjectType {
  const def: ObjectType = { name: type, title, fields, states };
  for (const f of fields) for (const b of f.default?.when ?? []) if (b !== CREATE && !states.some((z) => z.name === b)) throw new FieldError(`fields.${f.name}.default.when`, `when names ${CREATE} or states of the type; ${b} does not exist`);
  if (e.title_fields !== undefined) {
    if (!Array.isArray(e.title_fields) || !e.title_fields.length) throw new FieldError("title_fields", "title_fields is a list of the type's own fields that make up the title of an object");
    def.title_fields = e.title_fields.map((x, i) => {
      const n = name(x, `title_fields.${i}`);
      const f = fields.find((y) => y.name === n);
      if (!f) throw new FieldError(`title_fields.${i}`, `The field ${n} does not exist on the type`);
      if (f.type === "computed") throw new FieldError(`title_fields.${i}`, `${n} is computed; the title is made of stored fields`);
      return n;
    });
  }
  if (e.columns !== undefined) {
    if (!Array.isArray(e.columns) || !e.columns.length) throw new FieldError("columns", `columns is a list of own fields that a list of this type shows, in this order; ${COLUMN_TITLE} is the title of the object, ${COLUMN_STATE} its state`);
    def.columns = e.columns.map((x, i) => {
      if ((e.columns as unknown[]).indexOf(x) !== i) throw new FieldError(`columns.${i}`, `${String(x)} is listed twice in columns`);
      if (KEIN_FELD.includes(x)) return x as string;
      const n = name(x, `columns.${i}`);
      if (!fields.some((y) => y.name === n)) throw new FieldError(`columns.${i}`, `The field ${n} does not exist on the type`);
      if ((e.columns as unknown[]).indexOf(x) !== i) throw new FieldError(`columns.${i}`, `${n} is listed twice in columns`);
      return n;
    });
  }
  if (e.symbol !== undefined) {
    const s = text(e.symbol);
    if (!s || s.length > 40) throw new FieldError("symbol", "symbol is the name of an icon, a short text");
    def.symbol = s;
  }
  if (e.create_title !== undefined) {
    const s = text(e.create_title);
    if (!s || s.length > 60) throw new FieldError("create_title", "create_title is the title of the action that creates an object of this type, a short text");
    def.create_title = s;
  }
  if (e.direct !== undefined) {
    if (typeof e.direct !== "boolean") throw new FieldError("direct", "direct is true or false: whether objects of this type arise in a conversation and never count as open work");
    if (e.direct) def.direct = true;
  }
  if (e.initial !== undefined) {
    const a = name(e.initial, "initial");
    if (!states.some((z) => z.name === a)) throw new FieldError("initial", `The state ${a} is not in states`);
    def.initial = a;
  }
  if (states.length && !def.initial) {
    const marked = states.filter((z) => z.initial);
    if (marked.length !== 1) throw new FieldError("initial", "Name initial, the state an object starts in; initial: true on a state only makes it available");
    def.initial = marked[0]!.name;
  }
  return def;
}

function checkDefault(v: unknown, path: string): FieldDefault {
  const wrong = () => new FieldError(`${path}.value`, "value is one of {today: true}, {via, field}, {field}, {date, plus_days: number or {field}}");
  if (!isObject(v)) throw new FieldError(path, "default is {when: [create or states], value}");
  if (!Array.isArray(v.when) || !v.when.length) throw new FieldError(`${path}.when`, `when is a list: ${CREATE} or states of the type`);
  const when = v.when.map((x, i) => name(x, `${path}.when.${i}`));
  const source = (w: unknown, q: string): DefaultSource => {
    if (!isObject(w)) throw wrong();
    if (w.today === true) return { today: true };
    if (typeof w.via === "string") return { via: name(w.via, `${q}.via`), field: name(w.field, `${q}.field`) };
    if (typeof w.date === "string") {
      const p = w.plus_days;
      const plus = typeof p === "number" && Number.isInteger(p) ? p : isObject(p) ? { field: name(p.field, `${q}.plus_days.field`) } : null;
      if (plus === null) throw new FieldError(`${q}.plus_days`, "plus_days is a whole number or {field}");
      return { date: name(w.date, `${q}.date`), plus_days: plus };
    }
    if (typeof w.field === "string") return { field: name(w.field, `${q}.field`) };
    throw wrong();
  };
  if (!Array.isArray(v.value)) return { when, value: source(v.value, `${path}.value`) };
  if (!v.value.length) throw new FieldError(`${path}.value`, "A list of sources names at least one");
  return { when, value: v.value.map((w, i) => source(w, `${path}.value.${i}`)) };
}

const fits = (z: FieldDefinition, q?: FieldDefinition) => {
  const numeric = (x: FieldDefinition) => ["number", "amount", "computed"].includes(x.type);
  if (!q) return false;
  if (numeric(z)) return numeric(q);
  return z.type === q.type && (z.type !== "reference" || z.to === q.to);
};

function checkDefaults(def: ObjectType, da: Map<string, ObjectType>, readsFrom?: string) {
  const own = (n: string) => def.fields.find((x) => x.name === n);
  for (const f of def.fields) for (const w of f.default ? sources(f.default.value) : []) {
    const failure = (s: string) => readsFrom
      ? new FieldError("fields", `The default of ${f.name} of type ${def.name} reads from ${readsFrom}: ${s}`)
      : new FieldError(`fields.${f.name}.default.value`, s);
    if ("today" in w) { if (f.type !== "date") throw failure("today only fits into a date field"); continue; }
    if ("date" in w) {
      if (f.type !== "date" || own(w.date)?.type !== "date") throw failure(`date plus days: ${f.name} and ${w.date} are date fields of type ${def.name}`);
      const p = w.plus_days;
      if (typeof p !== "number" && !["number", "computed"].includes(own(p.field)?.type ?? "")) throw failure(`plus_days names the number field ${p.field}; type ${def.name} does not have it`);
      continue;
    }
    if ("via" in w) {
      const b = own(w.via);
      if (b?.type !== "reference") throw failure(`via names a reference field of type ${def.name}; ${w.via} is not one`);
      const target = b.to === def.name ? def : da.get(b.to!);
      if (!fits(f, target?.fields.find((x) => x.name === w.field))) throw failure(`The field ${w.field} of type ${b.to} does not exist, or its value does not fit into ${f.name} (${f.type})`);
      continue;
    }
    if (w.field === f.name || !fits(f, own(w.field))) throw failure(`The field ${w.field} of type ${def.name} does not exist, or its value does not fit into ${f.name} (${f.type})`);
  }
}

const plusDays = (d: string, n: number) => { const x = new Date(`${d.slice(0, 10)}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };

async function fillDefaults(tx: Db, def: ObjectType, o: { id: string; values: Record<string, unknown> }, occasions: string[]): Promise<Record<string, unknown>> {
  const fields = def.fields.filter((f) => f.default && f.default.when.some((b) => occasions.includes(b)));
  if (!fields.length) return o.values;
  const l = await openReading(tx);
  const values = { ...o.values };
  const own = (n: string) => fieldValue(l, { type: def.name, id: o.id, values }, n);
  const from = async (w: DefaultSource): Promise<unknown> => {
    if ("today" in w) return today(Date.now());
    if ("date" in w) {
      const d = await own(w.date);
      const n = typeof w.plus_days === "number" ? w.plus_days : await own(w.plus_days.field);
      return typeof d === "string" && !Number.isNaN(Date.parse(d)) && typeof n === "number" && Number.isFinite(n) ? plusDays(d, Math.trunc(n)) : undefined;
    }
    if ("via" in w) {
      const b = def.fields.find((x) => x.name === w.via)!;
      const id = text(values[w.via]);
      const target = id ? await l.latest(b.to!, id) : null;
      return target ? fieldValue(l, target, w.field) : undefined;
    }
    return own(w.field);
  };
  let open = fields.filter((f) => empty(values[f.name]));
  const computed = new Set(def.fields.filter((x) => x.type === "computed").map((x) => x.name));
  const readsComputed = (f: FieldDefinition) => sources(f.default!.value).some((q) => readsOwn(q).some((n) => computed.has(n)));
  for (let strict = true; open.length;) {
    let filled = false;
    const order = strict ? open : [...open.filter((f) => !readsComputed(f)), ...open.filter(readsComputed)];
    for (const f of order) {
      for (const q of sources(f.default!.value)) {
        if (strict && readsOwn(q).some((n) => n !== f.name && (computed.has(n) ? open.some((x) => x.name !== f.name) : empty(values[n]) && open.some((x) => x.name === n)))) break;
        const fresh = await from(q);
        if (!empty(fresh)) { values[f.name] = fresh; filled = true; break; }
      }
      if (filled && !strict) break;
    }
    open = open.filter((f) => empty(values[f.name]));
    if (filled) strict = true;
    else if (strict) strict = false;
    else break;
  }
  return values;
}

function checkFormula(r: unknown, path: string): Formula {
  const wrong = () => new FieldError(path, "formula is one of {field}, {number}, {sum: {type, via, field, where?}}, {count: {type, via, where?}}, {count: {type, equals: [fields], where?}}, {minus: [..]}, {times: [..]}, {max0: ..}, {round: {value, digits}}");
  if (!isObject(r)) throw wrong();
  if (typeof r.field === "string") return { field: name(r.field, `${path}.field`) };
  if (typeof r.number === "number" && Number.isFinite(r.number)) return { number: r.number };
  const via = (x: Record<string, unknown>, w: string) => ({ type: name(x.type, `${path}.${w}.type`), via: name(x.via, `${path}.${w}.via`), ...(isObject(x.where) ? { where: x.where as unknown as Condition } : {}) });
  if (isObject(r.sum)) return { sum: { ...via(r.sum, "sum"), field: name(r.sum.field, `${path}.sum.field`) } };
  if (isObject(r.count) && Array.isArray(r.count.equals)) {
    const equals = r.count.equals.map((x, i) => name(x, `${path}.count.equals.${i}`));
    if (!equals.length) throw new FieldError(`${path}.count.equals`, "equals names at least one field");
    return { count: { type: name(r.count.type, `${path}.count.type`), equals, ...(isObject(r.count.where) ? { where: r.count.where as unknown as Condition } : {}) } };
  }
  if (isObject(r.count)) return { count: via(r.count, "count") };
  if (Array.isArray(r.minus) && r.minus.length) return { minus: r.minus.map((x, i) => checkFormula(x, `${path}.minus.${i}`)) };
  if (Array.isArray(r.times) && r.times.length) return { times: r.times.map((x, i) => checkFormula(x, `${path}.times.${i}`)) };
  if (r.max0 !== undefined) return { max0: checkFormula(r.max0, `${path}.max0`) };
  if (isObject(r.round)) {
    const s = r.round.digits;
    if (typeof s !== "number" || !Number.isInteger(s) || s < 0 || s > DIGITS) throw new FieldError(`${path}.round.digits`, `digits is a whole number from 0 to ${DIGITS} (cents: 2)`);
    return { round: { value: checkFormula(r.round.value, `${path}.round.value`), digits: s } };
  }
  throw wrong();
}

function counted(r: Formula): { type: string; via: string }[] {
  if ("sum" in r) return [r.sum];
  if ("count" in r) return "via" in r.count ? [r.count] : [];
  if ("minus" in r) return r.minus.flatMap(counted);
  if ("times" in r) return r.times.flatMap(counted);
  if ("max0" in r) return counted(r.max0);
  if ("round" in r) return counted(r.round.value);
  return [];
}

export async function defineType(db: Db, e: Record<string, unknown>, who: string) {
  const after = e.flow === undefined ? undefined : (await flows(db)).get(name(e.flow, "flow"));
  if (e.flow !== undefined && !after) throw new FieldError("flow", `The flow ${String(e.flow)} does not exist; there are ${[...(await flows(db)).keys()].join(", ") || "none"}. ${NEW_FLOW}`);
  const ownFields = Array.isArray(e.states) ? e.states.filter((z) => !(isObject(z) && after?.states.some((y) => y.name === z.name))) : e.states;
  const withStages = after ? withFlow({ name: "", title: "", fields: [], states: (Array.isArray(ownFields) ? ownFields : []) as State[], flow: after.name }, new Map([[after.name, after]])).states : [];
  const def = checkDefinition(after ? { ...e, states: withStages, initial: e.initial ?? after.initial } : e);
  const stored: ObjectType = after ? { ...def, flow: after.name, states: def.states.filter((z) => !after.states.some((y) => y.name === z.name)) } : def;
  if (after && e.initial === undefined) delete stored.initial;
  const da = await types(db);
  checkTarget(def.fields, da, def.name);
  const props = def.fields.some((f) => f.choosable) ? await properties(db) : new Map<string, Properties>();
  for (const f of def.fields) for (const x of f.choosable ?? []) {
    if (!props.has(x)) throw new FieldError(`fields.${f.name}.choosable`, `The properties ${x} does not exist; there are ${[...props.keys()].join(", ") || "nothing"}. New ones are created with properties.define.`);
    const duplicate = props.get(x)!.fields.find((y) => def.fields.some((z) => z.name === y.name));
    if (duplicate) throw new FieldError(`fields.${f.name}.choosable`, `The field ${duplicate.name} of the properties ${x} already exists on the type ${def.name}`);
  }
  for (const f of def.fields) for (const g of f.formula ? counted(f.formula) : []) {
    const type = g.type === def.name ? def : da.get(g.type);
    if (!type?.fields.some((x) => x.name === g.via && x.type === "reference" && x.to === def.name)) throw new FieldError(`fields.${f.name}.formula`, `Counting goes through a reference field ${g.via} of type ${g.type} to ${def.name}; it does not exist`);
  }
  for (const f of def.fields) for (const g of f.formula ? countedByFields(f.formula) : []) {
    if (g.type !== def.name) throw new FieldError(`fields.${f.name}.formula`, `count with equals counts within its own type ${def.name}, not in ${g.type}`);
    for (const n of g.equals) if (!def.fields.some((x) => x.name === n && x.type !== "computed")) throw new FieldError(`fields.${f.name}.formula`, `equals names the field ${n}; type ${def.name}, which does not exist (or is computed)`);
  }
  const numeric = (x?: FieldDefinition) => !!x && ["number", "amount", "computed"].includes(x.type);
  for (const f of def.fields) for (const [on, field] of f.formula ? calculated(def.name, f.formula) : []) {
    const type = on === def.name ? def : da.get(on);
    if (!numeric(type?.fields.find((x) => x.name === field))) throw new FieldError(`fields.${f.name}.formula`, `The formula uses the field ${field} of type ${on}; it does not exist as number, amount or computed`);
  }
  checkDefaults(def, da);
  const afterwards = new Map(da).set(def.name, def);
  for (const a of afterwards.values()) if (a.name !== def.name) checkDefaults(a, afterwards, def.name);
  const cycle = loop(da, def);
  if (cycle) throw new FieldError("fields", `Computed fields depend on each other in a cycle: ${cycle}`);
  const transitions = transitionsFrom(e.states, def.name, def.states.map((z) => z.name));
  const content = { kind: "object_type_proposal", object_type: stored, ...(transitions.length ? { transitions } : {}), by: who, reason: text(e.reason) ?? "", source: "command", at: new Date().toISOString() };
  const r = await appendEntry(db, `object_type_proposal:${def.name}`, content, who);
  const old = da.get(def.name);
  const without = (a: string[] | undefined, b: string[] | undefined) => (a ?? []).filter((x) => !(b ?? []).includes(x));
  const dropped = old ? Object.fromEntries(Object.entries({
    fields: without(old.fields.map((f) => f.name), def.fields.map((f) => f.name)), states: without(old.states.map((z) => z.name), def.states.map((z) => z.name)),
    title_fields: without(old.title_fields, def.title_fields), columns: without(old.columns, def.columns), ...(old.initial && !def.initial ? { initial: [old.initial] } : {}),
    ...(old.symbol && !def.symbol ? { symbol: [old.symbol] } : {}), ...(old.direct && !def.direct ? { direct: ["direct"] } : {}),
    ...(old.create_title && !def.create_title ? { create_title: [old.create_title] } : {}),
  }).filter(([, v]) => v.length)) : {};
  const initial = def.states.find((z) => z.name === def.initial);
  return { ok: true, proposed: def, ...(initial ? { initial: `${initial.title} (${initial.name})` } : {}), ...(after ? { flow: after.name } : {}), ...(transitions.length ? { transitions } : {}), seq: r.seq, replaces: !!old, applies: false, ...(Object.keys(dropped).length ? { dropped } : {}) };
}

export async function acceptType(db: Db, e: Record<string, unknown>, who: string) {
  const n = name(e.name, "name");
  if (e.by !== undefined) throw new FieldError("by", "by is not accepted: the caller is recorded");
  const by = who;
  const v = (await proposals(db)).get(n);
  if (!v) throw new FieldError("name", `For type ${n} there is no open proposal`);
  const content = { kind: "object_type", object_type: v.object_type, proposedBy: v.by, checkedBy: by, reason: text(e.reason) ?? v.reason, source: v.source, at: new Date().toISOString() };
  const r = await appendEntry(db, `object_type:${n}`, content, who);
  return { ok: true, type: v.object_type, seq: r.seq, ...(v.transitions ? { transitions: v.transitions } : {}) };
}

async function definition(db: Db, type: unknown): Promise<ObjectType> {
  const n = name(type, "type");
  const d = (await types(db)).get(n);
  if (!d) throw new FieldError("type", `The type ${n} is not defined. ${NEW_TYPE}`);
  return d;
}

async function meant(db: Db, type: string, text: string): Promise<string> {
  const glatt = (x: unknown) => String(x).toLowerCase().replace(/\s+/g, " ").trim();
  const def = (await types(db)).get(type);
  const titleFields = def?.title_fields ?? def?.fields.filter((f) => f.type === "text").map((f) => f.name) ?? [];
  const title = (o: ObjectRecord) => titleFields.map((n) => o.values[n]).filter((x) => x != null && x !== "").join(" ");
  const t = glatt(text);
  const hits = (await (await openReading(db)).allOf(type)).filter((o) => glatt(title(o)) === t || titleFields.some((n) => o.values[n] != null && glatt(o.values[n]) === t));
  const name_ = (o: ObjectRecord) => `${o.id} ("${title(o)}")`;
  if (hits.length === 1) return `You probably mean ${name_(hits[0]!)}: set the code ${hits[0]!.id}.`;
  if (hits.length > 1) return `The text matches ${hits.length} objects ${type}, e.g. ${hits.slice(0, 5).map(name_).join(", ")}; set the code of the one you mean.`;
  return `No object ${type} matches "${text}" by its title. The field wants the code of an object ${type}; object.create with type ${type} creates a new one.`;
}

async function latest(db: Db, type: string, id: string): Promise<ObjectRecord | null> {
  const [r] = await db.query<Record<string, unknown>>(
    "SELECT seq::text AS seq, type, id, values, state, by, at FROM object_revision WHERE type = $1 AND id = $2 ORDER BY object_revision.seq DESC LIMIT 1", [type, id]);
  return r ? asObject(r) : null;
}

const asObject = (r: Record<string, unknown>): ObjectRecord => ({
  type: String(r.type), id: String(r.id), values: (typeof r.values === "string" ? JSON.parse(r.values) : r.values) as Record<string, unknown>,
  state: (r.state as string) ?? null, revision: Number(r.seq), by: String(r.by), at: new Date(r.at as string).toISOString(),
  ...(r.created != null ? { created: new Date(r.created as string).toISOString() } : {}),
});

async function checkValues(db: Db, def: ObjectType, values: Record<string, unknown>) {
  for (const [n, w] of Object.entries(values)) {
    const f = def.fields.find((x) => x.name === n);
    if (!f) throw new FieldError(`values.${n}`, `The type ${def.name} has no field ${n}; there are ${def.fields.map((x) => x.name).join(", ") || "no fields"}`);
    if (f.type === "computed") throw new FieldError(`values.${n}`, `${f.title} is computed and not written`);
    if (w === null) continue;
    const wrong = (wanted: string) => new FieldError(`values.${n}`, `${f.title} is ${wanted}`);
    if ((f.type === "number" || f.type === "amount") && (typeof w !== "number" || !Number.isFinite(w))) throw wrong("a number");
    if (f.type === "text" && typeof w !== "string") throw wrong("a text");
    if (f.type === "date" && (typeof w !== "string" || Number.isNaN(Date.parse(w)))) throw wrong("a date");
    if (f.type === "properties") {
      if (!Array.isArray(w) || w.some((x) => typeof x !== "string") || new Set(w).size !== w.length) throw wrong("a list of names of properties, each once");
      const props = await properties(db);
      const missing = (w as string[]).filter((x) => !props.has(x));
      if (missing.length) throw new FieldError(`values.${n}`, `The properties ${missing.join(", ")} does not exist; there are ${[...props.keys()].join(", ") || "nothing"}. New ones are created with properties.define.`);
      const not = (w as string[]).filter((x) => !(f.choosable ?? []).includes(x));
      if (not.length) throw new FieldError(`values.${n}`, `${f.title} does not allow ${not.join(", ")}; choosable are ${(f.choosable ?? []).join(", ") || "nothing"}. To allow more, use type.define with choosable on the field ${f.name} shut.`);
      const da = new Map(((await types(db)).get(def.name) ?? def).fields.map((x) => [x.name, `the type ${def.name}`]));
      for (const e of w as string[]) for (const y of props.get(e)!.fields) {
        const already = da.get(y.name);
        if (already) throw new FieldError(`values.${n}`, `The field ${y.name} of the properties ${e} already exists on ${already}`);
        da.set(y.name, `the properties ${e}`);
      }
    }
    if (f.type === "reference") {
      if (typeof w !== "string") throw wrong(`the id of an object of type ${f.to}`);
      if (!(await latest(db, f.to!, w))) throw new FieldError(`values.${n}`, `An object ${f.to} ${w} does not exist. ${await meant(db, f.to!, w)}`);
    }
  }
}

function checkState(def: ObjectType, z: unknown): string | null {
  if (z === undefined || z === null) return null;
  const n = name(z, "state");
  if (!def.states.some((x) => x.name === n)) throw new FieldError("state", `The type ${def.name} does not have the state ${n}; there are ${def.states.map((x) => x.name).join(", ") || "no states"}`);
  return n;
}

const requiredMissing = (def: ObjectType, values: Record<string, unknown>) => {
  const f = def.fields.find((x) => x.required && empty(values[x.name]));
  if (f) throw new FieldError(`values.${f.name}`, `${f.title} is required`);
};

export async function createObject(db: Db, e: Record<string, unknown>, who: string, notify?: Notify) {
  const g = await db.transaction(async (tx) => { await tx.query(LOCK); return insertObject(tx, e, who); });
  return notified(g.object, g.before, notify);
}

const LOCK = "LOCK TABLE object_revision IN SHARE ROW EXCLUSIVE MODE";

type Written = { object: ObjectRecord; before: string | null };

async function insertObject(tx: Db, e: Record<string, unknown>, who: string, checkOnly = false): Promise<Written> {
  const input = isObject(e.values) ? e.values : {};
  const def = withProperties(await definition(tx, e.type), input, await properties(tx));
  await checkValues(tx, def, input);
  const named = checkState(def, e.state);
  const state = named ?? def.initial ?? null;
  if (!state && def.states.length) throw new FieldError("state", `The type ${def.name} has no initial state; name state, one of: ${def.states.filter((z) => z.initial).map((z) => z.name).join(", ") || def.states.map((z) => z.name).join(", ")}`);
  const values = await fillDefaults(tx, def, { id: "(new)", values: input }, state ? [CREATE, state] : [CREATE]);
  if (!checkOnly) requiredMissing(def, values);
  if (state) await changeAllowed(tx, def, await rulesFor(tx, `${def.name}.${state}`), { type: def.name, id: "(new)", values, state: state === def.initial ? null : def.initial ?? null });
  const [n] = await tx.query<{ n: string }>("SELECT count(DISTINCT id)::text AS n FROM object_revision WHERE type = $1", [def.name]);
  const id = `${def.name}-${Number(n?.n ?? 0) + 1}`;
  const [r] = await tx.query<Record<string, unknown>>(
    "INSERT INTO object_revision (type, id, values, state, by) VALUES ($1, $2, $3::text::jsonb, $4, $5) RETURNING seq::text AS seq, type, id, values, state, by, at",
    [def.name, id, JSON.stringify(values), state, who]);
  return { object: asObject(r!), before: null };
}

export async function batchObjects(db: Db, e: Record<string, unknown>, who: string, notify?: Notify) {
  const steps = Array.isArray(e.steps) ? e.steps : [];
  if (!steps.length) throw new FieldError("steps", "steps is a list of {command: object.create or object.update, input: {…}}");
  const done = await db.transaction(async (tx) => {
    await tx.query(LOCK);
    const g: Written[] = [];
    for (const [i, s] of steps.entries()) {
      try {
        const command = isObject(s) ? s.command : undefined;
        const input = fromEarlier(isObject(s) && isObject(s.input) ? s.input : {}, g, i);
        if (command === "object.create") g.push(await insertObject(tx, input, who));
        else if (command === "object.update") g.push(await updateObject(tx, input, who));
        else throw new FieldError("command", "command is object.create or object.update");
      } catch (f) {
        if (f instanceof FieldError) throw new FieldError(`steps.${i}.${f.field}`, `Step ${i}: ${f.message}`);
        throw f;
      }
    }
    return g;
  });
  const result = [];
  for (const x of done) result.push(await notified(x.object, x.before, notify));
  return { ok: true, steps: result };
}

function fromEarlier(e: Record<string, unknown>, g: Written[], i: number): Record<string, unknown> {
  const earlier = (w: unknown, kind: "id" | "revision") => {
    if (!isObject(w) || !("from" in w)) return w;
    const n = w.from;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n >= i) throw new FieldError("from", `from names an earlier step${i ? ` (0 to ${i - 1})` : "; step 0 has none"}`);
    return g[n]!.object[kind];
  };
  return {
    ...e,
    ...(e.id !== undefined ? { id: earlier(e.id, "id") } : {}),
    ...(e.expected_revision !== undefined ? { expected_revision: earlier(e.expected_revision, "revision") } : {}),
    ...(isObject(e.values) ? { values: Object.fromEntries(Object.entries(e.values).map(([k, w]) => [k, earlier(w, "id")])) } : {}),
  };
}

async function notified(o: ObjectRecord, before: string | null, notify?: Notify) {
  const event = o.state && o.state !== before ? `${o.type}.${o.state}` : null;
  if (event && notify) await notify(event, { type: o.type, id: o.id });
  return { ok: true, object: o, event };
}

const RULES = new WeakMap<object, ReturnType<typeof effectiveRules>>();

async function rulesFor(db: Db, action: string) {
  const list = await allEntries(db);
  let all = RULES.get(list);
  if (!all) {
    const entries = list as unknown as LogEntry[];
    all = effectiveRules(entries);
    RULES.set(list, all);
  }
  return all.filter((r) => r.actions.some((m) => matchesPattern(m, action)));
}

const asResource = (o: Pick<ObjectRecord, "type" | "id" | "values" | "state">) => ({ type: o.type, id: o.id, title: `${o.type} ${o.id}`, values: o.values, ...(o.state ? { revision: o.state } : {}) });

async function contextOf(l: Reading, def: ObjectType, o: Pick<ObjectRecord, "type" | "id" | "values" | "state">, reads: Map<string, Set<string>>) {
  const given = async (x: Pick<ObjectRecord, "type" | "id" | "values" | "state">) => asResource({ ...x, values: await computeFields(l, x, { type: o.type, id: o.id }, reads.get(x.type) ?? new Set()) });
  const context = [await given(o)];
  for (const f of def.fields) {
    const target = f.type === "reference" && f.to && f.to !== def.name ? text(o.values[f.name]) : undefined;
    const z = target ? await l.latest(f.to!, target) : null;
    if (z) context.push(await given(z));
  }
  if (o.id !== "(new)") {
    for (const a of l.all.values()) {
      if (a.name === def.name) continue;
      for (const f of a.fields.filter((x) => x.type === "reference" && x.to === def.name)) for (const z of await l.pointingTo(a.name, f.name, o.id)) context.push(await given(z));
    }
  }
  return context;
}

const clean = (w: unknown) => (w === undefined || w === null ? "" : String(w).trim());

const COLUMNS = "seq::text AS seq, type, id, values, state, by, at";

const LATEST = "s.seq = (SELECT max(t.seq) FROM object_revision t WHERE t.type = s.type AND t.id = s.id)";

const key = (...t: string[]) => t.join("\u0000");

class Reading {
  private revision = new Map<string, ObjectRecord | null>();
  private whole = new Map<string, ObjectRecord[]>();
  private pointsTo = new Map<string, ObjectRecord[]>();
  private index = new Map<string, Map<string, ObjectRecord[]>>();
  private value = new Map<string, unknown>();
  private cached = new WeakSet<object>();
  constructor(readonly db: Db, readonly all: Map<string, ObjectType>, readonly own: Map<string, Properties> = new Map()) {}
  private instance?: Promise<Record<string, unknown>>;
  instanceValues() { return (this.instance ??= settings(this.db)); }
  private remember(r: Record<string, unknown>): ObjectRecord { const o = asObject(r); this.cached.add(o.values); this.revision.set(key(o.type, o.id), o); return o; }
  fromDb(values: object) { return this.cached.has(values); }
  async allOf(type: string): Promise<ObjectRecord[]> {
    const da = this.whole.get(type);
    if (da) return da;
    const list = (await this.db.query<Record<string, unknown>>(`SELECT ${COLUMNS}, created FROM (SELECT ${COLUMNS}, first_seq, created,
      row_number() OVER (PARTITION BY id ORDER BY seq DESC) AS rank FROM (SELECT object_revision.*, min(seq) OVER (PARTITION BY id) AS first_seq,
      min(at) OVER (PARTITION BY id) AS created FROM object_revision WHERE type = $1) a) b WHERE rank = 1 ORDER BY first_seq`, [type])).map((r) => this.remember(r));
    this.whole.set(type, list);
    return list;
  }
  async preload(type: string, ids: string[]): Promise<void> {
    const missing = [...new Set(ids)].filter((id) => !this.revision.has(key(type, id)));
    if (!missing.length || this.whole.has(type)) return;
    for (const r of await this.db.query<Record<string, unknown>>(`SELECT ${COLUMNS} FROM object_revision s WHERE s.type = $1 AND s.id = ANY($2::text[]) AND ${LATEST}`, [type, missing])) this.remember(r);
    for (const id of missing) if (!this.revision.has(key(type, id))) this.revision.set(key(type, id), null);
  }
  async latest(type: string, id: string): Promise<ObjectRecord | null> {
    const k = key(type, id);
    if (!this.revision.has(k)) {
      const whole = this.whole.get(type);
      if (whole) return whole.find((o) => o.id === id) ?? null;
      await this.preload(type, [id]);
    }
    return this.revision.get(k) ?? null;
  }
  async pointingToMany(type: string, via: string, ids: string[]): Promise<void> {
    const missing = [...new Set(ids)].filter((id) => !this.pointsTo.has(key(type, via, id)));
    if (!missing.length) return;
    const whole = this.whole.get(type);
    const lines = whole ?? (await this.db.query<Record<string, unknown>>(`SELECT ${COLUMNS} FROM object_revision s WHERE s.type = $1 AND s.values->>$2 = ANY($3::text[]) AND ${LATEST} ORDER BY s.id`, [type, via, missing])).map((r) => this.remember(r));
    const following = new Map<string, ObjectRecord[]>(missing.map((id) => [id, []]));
    for (const o of lines) { const w = o.values[via]; if (typeof w === "string" && following.has(w)) following.get(w)!.push(o); }
    for (const [id, l] of following) this.pointsTo.set(key(type, via, id), l);
  }
  async pointingTo(type: string, via: string, id: string): Promise<ObjectRecord[]> {
    await this.pointingToMany(type, via, [id]);
    return this.pointsTo.get(key(type, via, id))!;
  }
  async sameValues(type: string, equals: string[], o: Pick<ObjectRecord, "id" | "values">): Promise<ObjectRecord[]> {
    const values = equals.map((f) => clean(o.values[f]));
    if (values.some((w) => w === "")) return [];
    const k = key(type, ...equals);
    let groups = this.index.get(k);
    if (!groups && !this.whole.has(type)) {
      const cond = equals.map((_, i) => `position($${2 * i + 3} in coalesce(s.values->>$${2 * i + 2}, '')) > 0`).join(" AND ");
      const lines = await this.db.query<Record<string, unknown>>(`SELECT ${COLUMNS} FROM object_revision s WHERE s.type = $1 AND ${cond} AND ${LATEST}`, [type, ...equals.flatMap((f, i) => [f, values[i]])]);
      return lines.map((r) => this.remember(r)).filter((x) => x.id !== o.id && equals.every((f, i) => clean(x.values[f]) === values[i]));
    }
    if (!groups) {
      groups = new Map();
      for (const x of await this.allOf(type)) { const g = key(...equals.map((f) => clean(x.values[f]))); groups.set(g, [...(groups.get(g) ?? []), x]); }
      this.index.set(k, groups);
    }
    return (groups.get(key(...values)) ?? []).filter((x) => x.id !== o.id);
  }
  async remembered(o: Pick<ObjectRecord, "type" | "id" | "values">, field: string, without: { type: string; id: string } | undefined, compute: () => Promise<unknown>): Promise<unknown> {
    if (!this.fromDb(o.values)) return compute();
    const k = key(o.type, o.id, field, without?.type ?? "", without?.id ?? "");
    if (!this.value.has(k)) this.value.set(k, await compute());
    return this.value.get(k);
  }
}

async function openReading(db: Db): Promise<Reading> { return new Reading(db, await types(db), await properties(db)); }

export async function pointingToVia(db: Db, paths: { type: string; via: string }[], id: string): Promise<ObjectRecord[][]> {
  if (!paths.length) return [];
  const l = await openReading(db);
  const lines = await db.query<Record<string, unknown>>(`SELECT w.i::int AS i, ${COLUMNS.split(", ").map((x) => `s.${x}`).join(", ")} FROM
    unnest($1::text[], $2::text[]) WITH ORDINALITY AS w(type, via, i) JOIN object_revision s ON s.type = w.type AND s.values->>w.via = $3
    WHERE ${LATEST} ORDER BY w.i, (SELECT min(t.seq) FROM object_revision t WHERE t.type = s.type AND t.id = s.id)`, [paths.map((w) => w.type), paths.map((w) => w.via), id]);
  const per: ObjectRecord[][] = paths.map(() => []);
  for (const r of lines) { const o = asObject(r); per[Number(r.i) - 1]!.push({ ...o, values: await computeFields(l, o, undefined, new Set()) }); }
  return per;
}

async function computeFields(l: Reading, o: Pick<ObjectRecord, "type" | "id" | "values">, without?: { type: string; id: string }, only?: Set<string>): Promise<Record<string, unknown>> {
  const type = l.all.get(o.type);
  const def = type && l.own.size ? withProperties(type, o.values, l.own) : type;
  if (def && Object.keys(o.values).some((n) => !def.fields.some((f) => f.name === n))) o = { ...o, values: Object.fromEntries(Object.entries(o.values).filter(([n]) => def.fields.some((f) => f.name === n))) };
  const fields = def?.fields.filter((f) => f.type === "computed" && f.formula && (!only || only.has(f.name))) ?? [];
  if (!fields.length) return o.values;
  const values = { ...o.values };
  for (const f of fields) values[f.name] = await fieldValue(l, o, f.name, without);
  return values;
}

async function fieldValue(l: Reading, o: Pick<ObjectRecord, "type" | "id" | "values">, field: string, without?: { type: string; id: string }): Promise<unknown> {
  const f = l.all.get(o.type)?.fields.find((x) => x.name === field);
  if (f?.type !== "computed" || !f.formula) return o.values[field];
  return l.remembered(o, field, without, () => computeField(l, o, f.formula!, without));
}

async function computeField(l: Reading, o: Pick<ObjectRecord, "type" | "id" | "values">, formula: Formula, without?: { type: string; id: string }): Promise<unknown> {
  const all = l.all;
  const number = (w: unknown) => (typeof w === "number" && Number.isFinite(w) ? w : 0);
  const countedOnes = async (g: { type: string; via: string; where?: Condition } | { type: string; equals: string[]; where?: Condition }) => {
    const raw = "via" in g ? await l.pointingTo(g.type, g.via, o.id) : await l.sameValues(g.type, g.equals, o);
    const list = raw.filter((x) => !(without && x.type === without.type && x.id === without.id));
    if (!g.where) return list;
    const named = new Set(typesIn(g.where));
    const references = (all.get(g.type)?.fields ?? []).filter((b) => b.type === "reference" && b.to && named.has(b.to));
    for (const b of references) await l.preload(b.to!, list.flatMap((x) => text(x.values[b.name]) ?? []));
    const whereF = whereFields(g.where);
    for (const n of whereF.filter((k) => k.startsWith(`${g.type}.`))) await preloadFor(l, list, g.type, n.slice(g.type.length + 1));
    const applies = [];
    for (const x of list) {
      const sources: ObjectRecord[] = [x];
      for (const b of references) { const z = text(x.values[b.name]) ? await l.latest(b.to!, text(x.values[b.name])!) : null; if (z) sources.push(z); }
      const context = [];
      for (const a of sources) {
        const extra: Record<string, unknown> = {};
        for (const n of whereF.filter((k) => k.startsWith(`${a.type}.`))) extra[n.slice(a.type.length + 1)] = await fieldValue(l, a, n.slice(a.type.length + 1), without);
        context.push(asResource({ ...a, values: { ...a.values, ...extra } }));
      }
      if (evaluate(g.where, { context, log: readsEvents(g.where) ? await contextHistory(l.db, context) : [], instanceValues: await l.instanceValues() }).met) applies.push(x);
    }
    return applies;
  };
  const compute = async (r: Formula): Promise<bigint> => {
    if ("field" in r) return exact(number(await fieldValue(l, o, r.field, without)));
    if ("number" in r) return exact(r.number);
    if ("count" in r) return exact((await countedOnes(r.count)).length);
    if ("sum" in r) {
      let s = 0n;
      const xs = await countedOnes(r.sum);
      await preloadFor(l, xs, r.sum.type, r.sum.field);
      for (const x of xs) s += exact(number(await fieldValue(l, x, r.sum.field, without)));
      return s;
    }
    if ("minus" in r) { const [a, ...b] = await Promise.all(r.minus.map(compute)); return b.reduce((x, y) => x - y, a ?? 0n); }
    if ("times" in r) { const [a, ...b] = await Promise.all(r.times.map(compute)); return b.reduce((x, y) => timesExact(x, y), a ?? 0n); }
    if ("round" in r) return roundExact(await compute(r.round.value), r.round.digits);
    const w = await compute(r.max0);
    return w > 0n ? w : 0n;
  };
  return asNumber(await compute(formula));
}

function typesIn(b: unknown): string[] {
  if (Array.isArray(b)) return b.flatMap(typesIn);
  if (!b || typeof b !== "object") return [];
  const o = b as Record<string, unknown>;
  return [...(typeof o.object === "string" ? [o.object] : []), ...Object.values(o).flatMap(typesIn)];
}

async function preloadFor(l: Reading, xs: Pick<ObjectRecord, "id">[], type: string, field: string) {
  const f = l.all.get(type)?.fields.find((x) => x.name === field);
  if (xs.length < 2 || f?.type !== "computed" || !f.formula) return;
  for (const g of counted(f.formula)) await l.pointingToMany(g.type, g.via, xs.map((x) => x.id));
}

const DIGITS = 9;

function exact(n: number): bigint {
  if (Math.abs(n) >= 1e21) throw new FieldError("formula", `The number ${n} is too large to compute with (at most 1e21)`);
  const s = n === 0 || (Math.abs(n) >= 1e-6 && Math.abs(n) < 1e21) ? String(n) : n.toFixed(DIGITS);
  const [whole, raw = ""] = s.split(".");
  const part = raw.slice(0, DIGITS);
  const sign = whole!.startsWith("-") ? -1n : 1n;
  return sign * (BigInt(whole!.replace("-", "")) * 10n ** BigInt(DIGITS) + BigInt(part.padEnd(DIGITS, "0")));
}

function timesExact(x: bigint, y: bigint): bigint {
  const g = 10n ** BigInt(DIGITS); const p = x * y; const neg = p < 0n; const a = neg ? -p : p;
  const q = (a + g / 2n) / g;
  return neg ? -q : q;
}

function roundExact(x: bigint, digits: number): bigint {
  const g = 10n ** BigInt(DIGITS - digits); const neg = x < 0n; const a = neg ? -x : x;
  const q = ((a + g / 2n) / g) * g;
  return neg ? -q : q;
}

function asNumber(b: bigint): number {
  const neg = b < 0n; const a = neg ? -b : b; const g = 10n ** BigInt(DIGITS);
  return Number(`${neg ? "-" : ""}${a / g}.${(a % g).toString().padStart(DIGITS, "0")}`);
}

const whereFields = (b: unknown): string[] => whereFieldsIn(b);

function whereFieldsIn(b: unknown): string[] {
  if (Array.isArray(b)) return b.flatMap(whereFieldsIn);
  if (!b || typeof b !== "object") return [];
  const o = b as Record<string, unknown>;
  const here = typeof o.object === "string" && typeof o.field === "string" ? [`${o.object}.${o.field}`] : [];
  return [...here, ...Object.values(o).flatMap(whereFieldsIn)];
}

function countedByFields(r: Formula): { type: string; equals: string[] }[] {
  if ("count" in r) return "equals" in r.count ? [r.count] : [];
  if ("minus" in r) return r.minus.flatMap(countedByFields);
  if ("times" in r) return r.times.flatMap(countedByFields);
  if ("max0" in r) return countedByFields(r.max0);
  if ("round" in r) return countedByFields(r.round.value);
  return [];
}

function calculated(type: string, r: Formula): Array<[string, string]> {
  if ("field" in r) return [[type, r.field]];
  if ("sum" in r) return [[r.sum.type, r.sum.field]];
  if ("minus" in r) return r.minus.flatMap((x) => calculated(type, x));
  if ("times" in r) return r.times.flatMap((x) => calculated(type, x));
  if ("max0" in r) return calculated(type, r.max0);
  if ("round" in r) return calculated(type, r.round.value);
  return [];
}

function reads(type: string, r: Formula): string[] {
  if ("field" in r) return [`${type}.${r.field}`];
  if ("count" in r) return whereFields(r.count.where);
  if ("sum" in r) return [`${r.sum.type}.${r.sum.field}`, ...whereFields(r.sum.where)];
  if ("minus" in r) return r.minus.flatMap((x) => reads(type, x));
  if ("times" in r) return r.times.flatMap((x) => reads(type, x));
  if ("max0" in r) return reads(type, r.max0);
  if ("round" in r) return reads(type, r.round.value);
  return [];
}

function loop(da: Map<string, ObjectType>, def: ObjectType): string | null {
  const all = new Map(da); all.set(def.name, def);
  const formula = (k: string) => { const [a, f] = k.split("."); return all.get(a!)?.fields.find((x) => x.name === f && x.type === "computed")?.formula; };
  const visited = new Set<string>();
  const walk = (k: string, gone: string[]): string | null => {
    if (gone.includes(k)) return [...gone.slice(gone.indexOf(k)), k].join(" → ");
    if (visited.has(k)) return null;
    const r = formula(k);
    if (!r) return null;
    for (const n of reads(k.split(".")[0]!, r)) { const s = walk(n, [...gone, k]); if (s) return s; }
    visited.add(k);
    return null;
  };
  for (const f of def.fields.filter((x) => x.type === "computed")) { const s = walk(`${def.name}.${f.name}`, []); if (s) return s; }
  return null;
}

async function contextHistory(db: Db, context: { type: string; id?: string }[]): Promise<Occurrence[]> {
  const targets = context.filter((r): r is { type: string; id: string } => !!r.id && r.id !== "(new)");
  if (!targets.length) return [];
  const lines = await db.query<{ type: string; id: string; state: string | null; at: string; seq: string }>(
    "SELECT type, id, state, at, seq::text AS seq FROM object_revision WHERE (type, id) IN (SELECT * FROM unnest($1::text[], $2::text[])) ORDER BY seq",
    [targets.map((r) => r.type), targets.map((r) => r.id)]);
  const before = new Map<string, string | null>(), from: Occurrence[] = [];
  for (const z of lines) {
    const k = `${z.type} ${z.id}`;
    if (z.state && z.state !== (before.get(k) ?? null)) {
      const at = new Date(z.at).toISOString();
      from.push({ id: `revision-${z.seq}`, event: `${z.type}.${z.state}`, title: `${z.type} ${z.id}: ${z.state}`, caseId: `${z.type} ${z.id}`, resource: { type: z.type, id: z.id }, at, open: false, details: {} });
    }
    before.set(k, z.state);
  }
  return from.reverse();
}

const readsEvents = (b: unknown) => JSON.stringify(b).includes("\"event\"");

async function changeAllowed(db: Db, def: ObjectType, rules: Awaited<ReturnType<typeof rulesFor>>, old: Pick<ObjectRecord, "type" | "id" | "values" | "state">) {
  if (!rules.length) return;
  const reads = new Map<string, Set<string>>();
  for (const r of rules) for (const f of fieldsIn(r.condition)) reads.set(f.object, (reads.get(f.object) ?? new Set()).add(f.field));
  const context = await contextOf(await openReading(db), def, old, reads);
  const subject = { type: def.name, ...(old.id === "(new)" ? {} : { id: old.id }), values: old.values, references: def.fields.flatMap((f) => (f.type === "reference" && f.to ? [{ field: f.name, to: f.to, title: f.title }] : [])) };
  let history: Promise<Occurrence[]> | undefined;
  const log = () => (rules.some((r) => readsEvents(r.condition)) ? (history ??= contextHistory(db, context)) : Promise.resolve([]));
  for (const r of rules) {
    const w = evaluate(r.condition, { context, log: await log(), subject, instanceValues: await settings(db) });
    if (!w.met) throw new FieldError("state", `${r.message} (${w.basis})`, w.missing, r.message);
  }
}

export async function updateObjectCommand(db: Db, e: Record<string, unknown>, who: string, notify?: Notify) {
  const g = await db.transaction(async (tx) => { await tx.query(LOCK); return updateObject(tx, e, who); });
  return notified(g.object, g.before, notify);
}

async function updateObject(tx: Db, e: Record<string, unknown>, who: string): Promise<Written> {
  const typeDef = await definition(tx, e.type);
  const id = text(e.id);
  if (!id) throw new FieldError("id", "id is the id of the object");
  const expected = Number(e.expected_revision);
  if (e.expected_revision === undefined || !Number.isInteger(expected) || expected < 1) throw new FieldError("expected_revision", "expected_revision is the revision of the object the change is based on (revision from object.get)");
  const fresh = isObject(e.values) ? e.values : {};
  const old = await latest(tx, typeDef.name, id);
  if (!old) throw new FieldError("id", `An object ${typeDef.name} ${id} does not exist`);
  const props = await properties(tx);
  const def = withProperties(typeDef, { ...old.values, ...fresh }, props);
  const dropped = withProperties(typeDef, old.values, props).fields.filter((f) => !def.fields.some((x) => x.name === f.name));
  await checkValues(tx, dropped.length ? { ...def, fields: [...def.fields, ...dropped] } : def, fresh);
  const filled = dropped.filter((f) => !empty({ ...old.values, ...fresh }[f.name]));
  if (filled.length) throw new FieldError(`values.${filled[0]!.name}`, `Without these properties, fields that still hold values would be dropped: ${filled.map((f) => f.name).join(", ")}; set them to null in the same call`);
  const newState = e.state === undefined ? undefined : checkState(def, e.state);
  if (old.revision !== expected) throw new StaleRevision(old.revision, expected);
  const combined = { ...old.values, ...fresh };
  const values = newState ? await fillDefaults(tx, def, { id, values: combined }, [newState]) : combined;
  if (Object.keys(fresh).length) await changeAllowed(tx, def, await rulesFor(tx, `${def.name}.${UPDATED}`), { ...old, values });
  if (newState) await changeAllowed(tx, def, await rulesFor(tx, `${def.name}.${newState}`), { ...old, values });
  requiredMissing(def, values);
  const state = newState !== undefined ? newState : old.state;
  if (state !== null && !def.states.some((z) => z.name === state)) throw new FieldError("state", `The state ${state} does not exist on type ${def.name} any more; give a valid one: ${def.states.map((z) => z.name).join(", ") || "no states"}`);
  const [r] = await tx.query<Record<string, unknown>>(
    "INSERT INTO object_revision (type, id, values, state, by) VALUES ($1, $2, $3::text::jsonb, $4, $5) RETURNING seq::text AS seq, type, id, values, state, by, at",
    [def.name, id, JSON.stringify(values), state, who]);
  const o = asObject(r!);
  return { object: { ...o, values: Object.fromEntries(Object.entries(o.values).filter(([n]) => def.fields.some((f) => f.name === n))) }, before: old.state };
}

export async function checkObject(db: Db, e: Record<string, unknown>) {
  const change = Array.isArray(e.change) ? e.change.map(text) : [];
  const values = isObject(e.values) ? e.values : undefined;
  const id = text(e.id);
  const result: { change: string; possible: boolean; sentence?: string; rule?: string; missing?: { object: string; id?: string; field: string }[] }[] = [];
  for (const w of change) {
    if (!w) continue;
    try {
      await db.transaction(async (tx) => {
        if (w === CREATE) await insertObject(tx, { type: e.type, ...(values ? { values } : {}) }, "check", true);
        else {
          const def = await definition(tx, e.type);
          const old = id ? await latest(tx, def.name, id) : null;
          if (id && !old) throw new FieldError("id", `An object ${def.name} ${id} does not exist`);
          await updateObject(tx, { type: def.name, id, ...(old ? { expected_revision: old.revision } : {}), values: values ?? old?.values ?? {}, ...(w === UPDATED ? {} : { state: w }) }, "check");
        }
        throw REVERT_ALIASES;
      });
    } catch (f) {
      if (f instanceof FieldError) { result.push({ change: w, possible: false, sentence: f.message, ...(f.rule ? { rule: f.rule } : {}), ...(f.missing?.length ? { missing: f.missing } : {}) }); continue; }
      if (f !== REVERT_ALIASES) throw f;
    }
    result.push({ change: w, possible: true });
  }
  return { ok: true, change: result };
}

const REVERT_ALIASES = new Error("back");

export async function getObject(db: Db, e: Record<string, unknown>) {
  const def = await definition(db, e.type);
  const id = text(e.id);
  if (!id) throw new FieldError("id", "id is the id of the object");
  const o = await latest(db, def.name, id);
  if (!o) throw new FieldError("id", `An object ${def.name} ${id} does not exist`);
  const history = e.history === true
    ? (await db.query<Record<string, unknown>>("SELECT seq::text AS seq, type, id, values, state, by, at FROM object_revision WHERE type = $1 AND id = $2 ORDER BY object_revision.seq", [def.name, id])).map(asObject)
    : undefined;
  const l = await openReading(db);
  const itsType = withProperties(def, o.values, l.own);
  return { ok: true, type: itsType, object: { ...o, values: await computeFields(l, o, undefined, onlyFields(itsType, e.fields)) }, ...(history ? { history } : {}) };
}

function onlyFields(def: ObjectType, fields: unknown): Set<string> | undefined {
  if (fields === undefined) return undefined;
  if (!Array.isArray(fields) || fields.some((f) => typeof f !== "string")) throw new FieldError("fields", "fields is a list of field names of the type");
  const unknown = fields.filter((f) => !def.fields.some((x) => x.name === f));
  if (unknown.length) throw new FieldError("fields", `The type ${def.name} has no field ${unknown.join(", ")}; there are ${def.fields.map((x) => x.name).join(", ")}`);
  return new Set(fields as string[]);
}

export async function listObjects(db: Db, e: Record<string, unknown>) {
  const def = await definition(db, e.type);
  const l = await openReading(db);
  const only = onlyFields(def, e.fields);
  const list = await l.allOf(def.name);
  for (const f of def.fields) if (f.type === "computed" && (!only || only.has(f.name))) await preloadFor(l, list, def.name, f.name);
  const objects = [];
  for (const o of list) objects.push({ ...o, values: await computeFields(l, o, undefined, only) });
  return { ok: true, type: def, objects };
}
