/** Conditions: what a rule can ask about the objects around an action. */
import { type Effective, type Occurrence, type Resource, type Setting } from "./types.js";
import { today } from "./time.js";

type Comparison = "set" | "equals" | "not_equals" | "greater" | "less" | "contains";

type PairComparison = "less" | "greater" | "equals" | "not_equals";

export type Condition =
  | { type: "object"; object: string }
  | { type: "field"; object: string; field: string; is: Comparison; value?: string | number | boolean }
  | { type: "setting"; setting: string; is: Comparison; value?: string | number | boolean }
  | { type: "event"; event: string; object?: string }
  | { type: "deadline"; since: { event: string } | { object: string; field: string }; days: number; is: "within" | "expired" }
  | { type: "comparison"; left: { object: string; field: string }; is: PairComparison; right: { object: string; field: string }; as?: "code"; days?: number | { object: string; field: string } }
  | { type: "all"; object: string; condition: Condition }
  | { type: "none"; object: string; condition: Condition }
  | { type: "and" | "or"; parts: Condition[] }
  | { type: "not"; part: Condition };

const SHELL_KEYS = ["logic", "menu", "procedure"];

type Situation = { context: Resource[]; log: Occurrence[]; now?: number; settings?: Setting[]; settingApplies?: (e: Setting, context: Resource[]) => Effective | null;
   instanceValues?: Record<string, unknown>;
  subject?: { type: string; id?: string; values: Record<string, unknown>; references: { field: string; to: string; title: string }[] };
  };

type Lacking = { object: string; id?: string; field: string };

type Evaluation = { met: boolean; basis: string; missing?: Lacking[] };

const DAY_MS = 24 * 60 * 60 * 1000;

const COMPARISONS: Comparison[] = ["set", "equals", "not_equals", "greater", "less", "contains"];

export const empty = (w: unknown) => w == null || (typeof w === "string" && w.trim() === "") || w === false;

const PAIRS: PairComparison[] = ["less", "greater", "equals", "not_equals"];

const date = (w: unknown) => (typeof w === "string" && /^\d{4}-\d{2}-\d{2}/.test(w) && !Number.isNaN(Date.parse(w)) ? Date.parse(w) : null);

const valueIn = (r: Resource, field: string) => (field === "state" ? r.revision : field === "title" ? r.title : r.values[field]);

const number = (w: unknown) => (typeof w === "number" ? w : typeof w === "string" && w.trim() !== "" && !Number.isNaN(Number(w.replace(",", "."))) ? Number(w.replace(",", ".")) : null);

function compare(is: Comparison, w: unknown, value: unknown): boolean {
  if (is === "set") return !empty(w);
  if (is === "contains") return String(w ?? "").toLowerCase().includes(String(value ?? "").toLowerCase());
  const a = number(w), b = number(value);
  if (is === "greater" || is === "less") return a != null && b != null && (is === "greater" ? a > b : a < b);
  const equals = a != null && b != null ? a === b : String(w ?? "").toLowerCase() === String(value ?? "").toLowerCase();
  return is === "equals" ? equals : !equals;
}

const withoutObject = (type: string, situation: Situation, given = ""): Pick<Evaluation, "basis" | "missing"> => {
  const g = situation.subject;
  const emptyOnes = g && g.type !== type ? g.references.filter((b) => b.to === type && empty(g.values[b.field])) : [];
  if (emptyOnes.length) return { basis: emptyOnes.map((b) => `${b.title} is missing`).join(" and "), missing: emptyOnes.map((b) => ({ object: g!.type, ...(g!.id ? { id: g!.id } : {}), field: b.field })) };
  return { basis: missing(type, given, situation.context) };
};

const missing = (type: string, given = "", context?: Resource[]): string =>
  context && !context.some((x) => x.type === type) ? `${type} has not been read (get or search)` : given ? `${type}: ${given} ${given.includes(" and ") ? "missing" : "missing"}` : `${type} is missing`;

export function evaluate(b: Condition, situation: Situation): Evaluation {
  const now = situation.now ?? Date.now();
  if (b.type === "object") {
    const r = situation.context.find((x) => x.type === b.object);
    return r ? { met: true, basis: `${b.object} "${r.title}" is in the context` } : { met: false, ...withoutObject(b.object, situation) };
  }
  if (b.type === "field") {
    const all = situation.context.filter((x) => x.type === b.object);
    if (!all.length) { const o = withoutObject(b.object, situation); return { met: false, basis: o.basis, missing: o.missing ?? [{ object: b.object, field: b.field }] }; }
    const valueFrom = (r: Resource) => (b.field === "state" ? r.revision : b.field === "title" ? r.title : r.values[b.field]);
    const r = all.find((x) => compare(b.is, valueFrom(x), b.value));
    const shown = r ?? all[0]!;
    const emptyPresent = !r && empty(valueFrom(shown));
    return { met: !!r, basis: `${b.object} "${shown.title}": ${b.field} = ${empty(valueFrom(shown)) ? "empty" : String(valueFrom(shown))}`,
      ...(emptyPresent ? { missing: [{ object: b.object, id: shown.id, field: b.field }] } : {}) };
  }
  if (b.type === "setting") {
    const e = situation.settings?.find((x) => x.code === b.setting);
    if (!e && situation.instanceValues) {
      if (SHELL_KEYS.includes(b.setting)) return { met: false, basis: `the setting "${b.setting}" belongs to the shell, a rule does not read it` };
      const w = situation.instanceValues[b.setting];
      if (w == null) return { met: b.is === "not_equals", basis: `the setting "${b.setting}" is not set${b.is === "not_equals" ? `, so not ${String(b.value)}` : ""}` };
      const value = typeof w === "object" ? JSON.stringify(w) : (w as string | number | boolean);
      return { met: compare(b.is, value, b.value), basis: `Setting ${b.setting} = ${String(value)}` };
    }
    if (!e) return { met: false, basis: `the setting "${b.setting}" does not exist` };
    const g = situation.settingApplies?.(e, situation.context) ?? null;
    if (!g) return { met: b.is === "set" ? false : b.is === "not_equals", basis: `${e.title}: not set on any level` };
    return { met: compare(b.is, g.value, b.value), basis: `${e.title} = ${String(g.value)} (${g.level}; ${g.basis})` };
  }
  if (b.type === "comparison") {
    const sameType = b.left.object === b.right.object;
    const side = (x: { object: string; field: string }) => {
      const r = situation.context.find((y) => y.type === x.object && !empty(valueIn(y, x.field)) && (!sameType || (!empty(valueIn(y, b.left.field)) && !empty(valueIn(y, b.right.field)))));
      return r ? { r, w: valueIn(r, x.field) } : null;
    };
    const l = side(b.left), r = side(b.right);
    if (!l || !r) {
      const f = !l ? b.left : b.right; const da = situation.context.find((y) => y.type === f.object);
      const fields = sameType ? [b.left.field, b.right.field] : [f.field];
      const emptyOnes = fields.filter((field) => !da || empty(valueIn(da, field)));
      if (!da) { const o = withoutObject(f.object, situation, emptyOnes.join(" and ")); if (o.missing) return { met: false, ...o }; }
      return { met: false, basis: missing(f.object, emptyOnes.join(" and "), situation.context), missing: emptyOnes.map((field) => ({ object: f.object, ...(da ? { id: da.id } : {}), field })) };
    }
    const shown = `${b.left.object} "${l.r.title}": ${b.left.field} = ${String(l.w)}; ${b.right.object} "${r.r.title}": ${b.right.field} = ${String(r.w)}`;
    const za = number(l.w), zb = number(r.w), da = date(l.w), db = date(r.w);
    const [a, c] = za != null && zb != null ? [za, zb] : da != null && db != null ? [da, db] : [null, null];
    if (b.as === "code") {
      const codeOk = (w: unknown) => (typeof w === "string" && w.length > 0) || typeof w === "number";
      if (!codeOk(l.w) || !codeOk(r.w)) return { met: false, basis: `${shown}: not two codes` };
      const g = String(l.w) === String(r.w);
      return { met: b.is === "equals" ? g : !g, basis: shown };
    }
    if (a == null || c == null) return { met: false, basis: `${shown}: not two numbers and not two dates` };
    if (b.days != null) {
      if (da == null || db == null) return { met: false, basis: `${shown}: with days only two dates` };
      const t = typeof b.days === "number" ? { w: b.days, sentence: String(b.days) } : (() => {
        const q = b.days as { object: string; field: string }; const x = situation.context.find((y) => y.type === q.object && !empty(valueIn(y, q.field)));
        return x ? { w: number(valueIn(x, q.field)), sentence: `${q.object}.${q.field} = ${String(valueIn(x, q.field))}` } : null;
      })();
      if (!t || t.w == null || !Number.isInteger(t.w)) return { met: false, basis: `${shown}: days ${t ? `${t.sentence} is not a whole number` : "missing"}` };
      const day = (w: unknown) => Date.parse(String(w).slice(0, 10));
      const x = day(l.w), y = day(r.w) + t.w * DAY_MS;
      return { met: { less: x < y, greater: x > y, equals: x === y, not_equals: x !== y }[b.is], basis: `${shown}; plus ${t.sentence} days` };
    }
    return { met: { less: a < c, greater: a > c, equals: a === c, not_equals: a !== c }[b.is], basis: shown };
  }
  if (b.type === "event") {
    const v = situation.log.find((x) => (x.event === b.event || (b.event === "*" && !!b.object && !!x.resource && x.event !== "keep-reference")) && (!b.object || x.resource?.type === b.object || (x.details.document as { type?: string } | undefined)?.type === b.object));
    return v ? { met: true, basis: `"${v.title}" (${b.event}) on ${v.at.slice(0, 10)}` } : { met: false, basis: `${b.event}${b.object ? ` on ${b.object}` : ""} has not happened in this case` };
  }
  if (b.type === "deadline") {
    let since: number | null = null, kind = "";
    if ("event" in b.since) {
      const e = b.since.event;
      const v = situation.log.find((x) => x.event === e);
      if (v) { since = Date.parse(v.at); kind = `${e} on ${v.at.slice(0, 10)}`; } else kind = `${e} has not happened in this case`;
    } else {
      const { object: resource, field } = b.since;
      const r = situation.context.find((x) => x.type === resource && !empty(x.values[field]));
      if (r) { since = Date.parse(String(r.values[field])); kind = `${resource} "${r.title}": ${field} = ${String(r.values[field])}`; } else kind = situation.context.some((x) => x.type === resource) ? missing(resource, field, situation.context) : withoutObject(resource, situation, field).basis;
    }
    if (since == null || Number.isNaN(since)) return { met: false, basis: kind };
    const days = Math.round((Date.parse(`${today(now)}T00:00:00Z`) - Date.parse(`${today(since)}T00:00:00Z`)) / DAY_MS);
    return { met: b.is === "within" ? days <= b.days : days > b.days, basis: `${kind}, that is ${days} days (deadline ${b.days})` };
  }
  if (b.type === "not") { const a = evaluate(b.part, situation); return { met: !a.met, basis: a.basis }; }
  if (b.type === "all" || b.type === "none") {
    const all = situation.context.filter((x) => x.type === b.object);
    if (!all.length) return { met: b.type === "none", ...(b.type === "none" ? { basis: `no ${b.object} read` } : withoutObject(b.object, situation)) };
    const onlyThese = (r: Resource): Situation => ({ ...situation, context: [...situation.context.filter((x) => x.type !== b.object), r], log: situation.log.filter((x) => x.resource?.type !== b.object || x.resource.id === r.id) });
    const per = all.map((r) => ({ r, a: evaluate(b.condition, onlyThese(r)) }));
    const hits = per.filter((x) => x.a.met);
    const met = b.type === "all" ? hits.length === all.length : !hits.length;
    const show = b.type === "all" ? per.find((x) => !x.a.met) : hits[0];
    return { met, ...(show && !met && show.a.missing ? { missing: show.a.missing } : {}), basis: show ? `${b.object} "${show.r.title}": ${show.a.basis}` : `${all.length} of ${all.length} ${b.object}${b.type === "all" ? " meet it" : ": none meets it"}` };
  }
  if (b.type !== "and" && b.type !== "or") return { met: false, basis: unknown(b) };
  const parts = b.parts.map((t) => evaluate(t, situation));
  const met = b.type === "and" ? parts.every((t) => t.met) : parts.some((t) => t.met);
  const reason = parts.filter((t) => t.met === met);
  const lacking = met ? [] : parts.filter((t) => !t.met).flatMap((t) => t.missing ?? []).filter((f, i, a) => a.findIndex((x) => x.object === f.object && x.id === f.id && x.field === f.field) === i);
  return { met, basis: (reason.length ? reason : parts).map((t) => t.basis).join(b.type === "and" ? "; " : " or "), ...(lacking.length ? { missing: lacking } : {}) };
}

function unknown(b: unknown): string {
  return `The condition "${String((b as { type?: unknown }).type)}" is unknown to the shell; it cannot be evaluated.`;
}

export function checkCondition(x: unknown, known?: { types?: string[]; events?: string[]; settings?: string[] }, path = "condition"): string | null {
  const m = checkConditionParts(x, known, path);
  const type = x && typeof x === "object" ? String((x as { type?: unknown }).type ?? "") : "";
  return m && CONDITION_HELP[type] && !m.includes("Form:") && !m.includes("does not exist") ? `${m} Form: ${CONDITION_HELP[type]}` : m;
}

function checkConditionParts(x: unknown, known?: { types?: string[]; events?: string[]; settings?: string[] }, path = "condition"): string | null {
  if (!x || typeof x !== "object") return `${path}: not a condition. There are: object, field, comparison, setting, event, deadline, all, none, and, or, not.`;
  const b = x as Record<string, unknown>;
  const text = (n: string) => (typeof b[n] === "string" && b[n] ? null : `${path}: "${n}" is missing.`);
  const type = (n: string, w: unknown) => (known?.types && typeof w === "string" && !known.types.includes(w) ? `${path}: The type "${w}" does not exist (${n}). There are: ${known.types.join(", ")}.` : null);
  const event = (w: unknown) => (known?.events && typeof w === "string" && !known.events.includes(w) ? `${path}: The event "${w}" does not exist.` : null);
  if (b.type === "object") return text("object") ?? type("object", b.object);
  if (b.type === "field") return text("object") ?? text("field") ?? type("object", b.object) ?? (COMPARISONS.includes(b.is as Comparison) ? null : `${path}: "is" has to be one of ${COMPARISONS.join(", ")}.`) ?? (b.is !== "set" && b.value == null ? `${path}: "value" is missing.` : null);
  if (b.type === "setting" && SHELL_KEYS.includes(String(b.setting))) return `${path}: The setting "${String(b.setting)}" belongs to the shell; a rule does not read it. Set a value for rules under your own key with logic.settings.set.`;
  if (b.type === "setting") return text("setting") ?? (known?.settings && !known.settings.includes(String(b.setting)) ? `${path}: The setting "${String(b.setting)}" does not exist. There are: ${known.settings.join(", ")}.` : null)
    ?? (COMPARISONS.includes(b.is as Comparison) ? null : `${path}: "is" has to be one of ${COMPARISONS.join(", ")}.`) ?? (b.is !== "set" && b.value == null ? `${path}: "value" is missing.` : null);
  if (b.type === "comparison") {
    const side = (n: "left" | "right") => { const x = b[n] as Record<string, unknown> | undefined; return !x || typeof x !== "object" || typeof x.object !== "string" || !x.object || typeof x.field !== "string" || !x.field ? `${path}: "${n}" names object and field.` : type(`${n}.object`, x.object); };
    return side("left") ?? side("right") ?? (PAIRS.includes(b.is as PairComparison) ? null : `${path}: "is" has to be one of ${PAIRS.join(", ")}.`)
      ?? (b.as == null ? null : b.as !== "code" ? `${path}: "as" is "code" or left out.` : b.is === "equals" || b.is === "not_equals" ? null : `${path}: With "as": "code" only equals or not_equals work.`)
      ?? (b.days == null ? null : b.as != null ? `${path}: "days" and "as" do not go together.` : typeof b.days === "number" ? (Number.isInteger(b.days) ? null : `${path}: "days" is a whole number or {object, field}.`)
        : typeof b.days === "object" && typeof (b.days as Record<string, unknown>).object === "string" && typeof (b.days as Record<string, unknown>).field === "string" ? type("days.object", (b.days as Record<string, unknown>).object) : `${path}: "days" is a whole number or {object, field}.`);
  }
  if (b.type === "event") return text("event") ?? event(b.event) ?? (b.object != null ? type("object", b.object) : null);
  if (b.type === "deadline") {
    const s = b.since as Record<string, unknown> | undefined;
    if (!s || typeof s !== "object" || !(typeof s.event === "string" || (typeof s.object === "string" && typeof s.field === "string"))) return `${path}: "since" names an event, or object and field.`;
    return (Number.isInteger(b.days) ? null : `${path}: "days" is a whole number; negative counts before the date (expired -1 means: the date has been reached).`) ?? (b.is === "within" || b.is === "expired" ? null : `${path}: "is" has to be within or expired.`) ?? (typeof s.event === "string" ? event(s.event) : type("since", s.object));
  }
  if (b.type === "not") return checkCondition(b.part, known, `${path}.not`);
  if (b.type === "all" || b.type === "none") return text("object") ?? type("object", b.object) ?? (b.condition && typeof b.condition === "object" ? checkCondition(b.condition, known, `${path}.${b.type}`) : `${path}: "condition" is missing.`);
  if (b.type === "and" || b.type === "or") {
    if (!Array.isArray(b.parts) || b.parts.length < 2) return `${path}: "${b.type}" needs at least two parts.`;
    for (const [i, t] of b.parts.entries()) { const m = checkCondition(t, known, `${path}.${b.type}[${i}]`); if (m) return m; }
    return null;
  }
  return `${path}: The condition "${String(b.type)}" does not exist. There are: object, field, comparison, setting, event, deadline, all, none, and, or, not.`;
}

export function fieldsIn(b: Condition): { object: string; field: string }[] {
  if (b.type === "field") return [{ object: b.object, field: b.field }];
  if (b.type === "comparison") return [b.left, b.right, ...(b.days && typeof b.days === "object" ? [b.days] : [])].map((x) => ({ object: x.object, field: x.field }));
  if (b.type === "and" || b.type === "or") return b.parts.flatMap(fieldsIn);
  if (b.type === "not") return fieldsIn(b.part);
  if (b.type === "all" || b.type === "none") return fieldsIn(b.condition);
  const since = (b as { since?: { object?: unknown; field?: unknown } }).since;
  return since && typeof since.object === "string" && typeof since.field === "string" ? [{ object: since.object, field: since.field }] : [];
}

const CONDITION_HELP: Record<string, string> = {
  object: "{\"type\":\"object\",\"object\":\"<type, e.g. customer>\"}: an object of this type is in the context",
  field: "{\"type\":\"field\",\"object\":\"<type>\",\"field\":\"<field, also state or title>\",\"is\":\"set|equals|not_equals|greater|less|contains\",\"value\":<left out with set>}: a field of an object in the context",
  setting: "{\"type\":\"setting\",\"setting\":\"<key of the setting>\",\"is\":\"set|equals|not_equals|greater|less|contains\",\"value\":<left out with set>}: the value of a setting, set with logic.settings.set (not logic and menu, those belong to the shell). A value on a customer or document is a field there, read it with field.",
  event: "{\"type\":\"event\",\"event\":\"<code of the event>\",\"object\":\"<type, optional>\"}: the event has happened in this case; for rules on objects an event is named <type>.<state> and means that an object in the context changed to that state",
  deadline: "{\"type\":\"deadline\",\"since\":{\"event\":\"<code>\"} or {\"object\":\"<type>\",\"field\":\"<date field>\"},\"days\":<number>,\"is\":\"within|expired\"}: since an event counts from the latest one; if an object returns to the state, the deadline starts again",
  comparison: "{\"type\":\"comparison\",\"left\":{\"object\":\"<type>\",\"field\":\"<field>\"},\"is\":\"less|greater|equals|not_equals\",\"right\":{\"object\":\"<type>\",\"field\":\"<field>\"}}: two fields from the context, compared as numbers or dates; with \"as\":\"code\" only equals or not_equals, compared exactly; with \"days\": <whole number> or {\"object\",\"field\"} left against right plus that many calendar days (dates only); if a value is missing, it is not met. Same type left and right: the same object (the first with both fields); wrap it in \"all\" to check each one",
  and: "{\"type\":\"and\",\"parts\":[<at least two conditions>]}",
  or: "{\"type\":\"or\",\"parts\":[<at least two conditions>]}",
  not: "{\"type\":\"not\",\"part\":<one condition>}",
  all: "{\"type\":\"all\",\"object\":\"<type>\",\"condition\":<condition>}: every object of this type in the context meets the condition (none there: not met)",
  none: "{\"type\":\"none\",\"object\":\"<type>\",\"condition\":<condition>}: no object of this type meets the condition (none there: met)",
};
