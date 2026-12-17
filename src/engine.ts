/** The commands of the engine and the client that calls them. */
import { AsyncLocalStorage } from "node:async_hooks";
import { FieldError, LIMIT, StaleRevision, applyEntries, entries, perTypeWithFlow, revert, type LineCheck } from "./log.js";
import { CREATE, NEW_ACTION, NEW_TYPE, UPDATED, acceptType, assignPackage, batchObjects, checkAssignment, checkObject, createObject, defineFlow, defineProperties, defineType, effectiveLinkPairs, flows, getObject, layout, listObjects, pointingToVia, properties, proposals, setupObjects, type Notify, type ObjectType, typeStaysReadable, types, updateObjectCommand, withChoosable } from "./objects.js";
import { type Db } from "./db.js";
import { checkCondition, fieldsIn, type Condition } from "./condition.js";
import { CHAT, GOAL_REACHED, GOAL_SET } from "./names.js";
import { install, list, setSetting, settings, switchPackage } from "./packages.js";

export const TOOLS = [
  {
    name: "logic.entries", title: "Read the logic", risk: "read",
    description: `Returns the entries of the logic by seq, after the given seq, at most limit (up to ${LIMIT}). revision is the highest seq; more says whether there is more to read. content is the unchanged line.`,
    parameters: { type: "object", properties: { after: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1, maximum: LIMIT } }, required: [] },
  },
  {
    name: "logic.apply", title: "Apply logic", risk: "write",
    asAction: true,
    description: "Applies lines of logic in order, repeatable: lines that are already there (same hash) count as already_there. Every line is checked first, then all are written in one transaction.",
    parameters: { type: "object", properties: { source: { type: "string" }, entries: { type: "array", items: { type: "object" } } }, required: ["source", "entries"] },
  },
  {
    name: "logic.package.list", title: "Read logic packages", risk: "read",
    description: "Per package the installed versions, whether it is on and which version applies; also the layout: which item belongs to which package and area.",
    parameters: { type: "object", properties: {}, required: [] },
  },
  {
    name: "logic.package.assign", title: "Assign items to a package", risk: "write",
    description: "Assigns items of the logic to a package and within it to an area (e.g. type:article and properties:screw to article, properties); a later assignment of the same item applies. The logic itself does not change. title: how people read package and area.",
    parameters: { type: "object", properties: { items: { type: "array", items: { type: "string" }, description: "<category>:<name>, categories type, flow, properties, setting, link, rule" }, package: { type: "string" }, area: { type: "string" }, title: { type: "object", properties: { package: { type: "string" }, area: { type: "string" } } }, reason: { type: "string" } }, required: ["items", "package", "area"] },
  },
  {
    name: "logic.package.install", title: "Install a logic package", risk: "write", switchesLogic: true,
    description: "Installs the logic of a package in a version: content is {package, origin, entries, layout?}, manifest is only stored. Without content the package is created empty, then package is required. A version never changes; the same content again is already_there. Enables nothing, your own logic stays.",
    parameters: { type: "object", properties: { package: { type: "string", description: "Required without content" }, version: { type: "string" }, title: { type: "string" }, content: { type: "object", description: "Without content: package without logic" }, manifest: { type: "object" } }, required: ["version"] },
  },
  {
    name: "logic.package.enable", title: "Enable a logic package", risk: "write", switchesLogic: true,
    description: "Enables an installed package in a version (or switches to another version). Every change is a new line.",
    parameters: { type: "object", properties: { package: { type: "string" }, version: { type: "string" }, reason: { type: "string" } }, required: ["package", "version"] },
  },
  {
    name: "logic.package.disable", title: "Disable a logic package", risk: "write", switchesLogic: true,
    description: "Disables a package; its logic is no longer in effect. It stays installed.",
    parameters: { type: "object", properties: { package: { type: "string" }, reason: { type: "string" } }, required: ["package"] },
  },
  {
    name: "logic.settings.get", title: "Read logic settings", risk: "read",
    description: "The settings in effect for this instance.",
    parameters: { type: "object", properties: {}, required: [] },
  },
  {
    name: "logic.settings.set", title: "Change a logic setting", risk: "write",
    asAction: true,
    prefill: { previousSetting: { key: "key", value: "value" } },
    store: "setting",
    description: "Sets a setting of the instance as a new line, e.g. key logic, value only-logged; value null takes it back. The value replaces the previous one completely: for an object such as menu you send the whole value, with everything that should stay; the answer names what is dropped.",
    parameters: { type: "object", properties: { key: { type: "string" }, value: {}, reason: { type: "string" } }, required: ["key", "value"] },
  },
  {
    name: "logic.link", title: "Link an action to an event", risk: "write",
    asAction: true,
    prefill: { creationsOf: "action", statesOfDirectTypes: "on" },
    description: "Links an action to an event. The action can then be chosen at that event. This is how a newly accepted type gets a place where creating it is offered, or a new state gets its actions. on and action are named <type>.<state>, <type>.create or like a logic command available as an action. Take it back with logic.revert.",
    parameters: { type: "object", properties: { on: { type: "string" }, action: { type: "string" }, reason: { type: "string" } }, required: ["on", "action"] },
  },
  {
    name: "logic.revert", title: "Revert a change to the logic", risk: "write",
    description: "Reverts a single change: table is entry (types, rules and other entries), setting or package, seq is the number of the change in that store. Afterwards the previous version of the same thing is in effect; if there was none, it is gone. Nothing is deleted: the reversal is a change itself and can be reverted too. Reverting an older version usually changes nothing visible, because the newer one is in effect. The only version of a type that has objects stays.",
    parameters: { type: "object", properties: { table: { type: "string", enum: ["entry", "setting", "package"] }, seq: { type: "number" }, reason: { type: "string" } }, required: ["table", "seq"] },
  },
  {
    name: "type.define", title: "Define an object type", risk: "write",
    asAction: true,
    description: `${NEW_TYPE} Proposes a type of object, or a new definition (for example one more field); it takes effect only after type.accept. A new definition replaces the old one completely: for an existing type, read its current definition with type.list first and send it back in full with your change (all fields, own states, flow, initial, title_fields, columns, symbol, direct, create_title), even if only the columns or one field change; the answer lists under dropped what is missing compared to the current version. The definition is an entry of the business logic. fields: {name, title (short, as a column header), description (the sentence that explains it), type (text, number, amount, date, reference, computed, properties), unit, to (for reference: the type it points to), choosable (for properties: the properties an object can choose; to allow another one, send the whole definition with a longer choosable), required, formula (for computed), default: {when: [create or states], value: {today: true} or {via: reference field, field} or {field} or {date: field, plus_days: number or {field}}} (fills an empty field on create or on change into the state)}. states: {name, title, initial: true if an object can also start there, next: [states it can move to from here; type.accept makes each one a link, without next nothing changes]}; initial: the state of a new object when none is chosen; title_fields: own fields that make up the title of an object (otherwise its code). columns: what a list of this type shows, in this order: own fields, plus _title for the title of the object and _state for its state; what is missing, the list does not show (without columns: title, state and all fields). To remove or move a column, change columns, not title_fields. symbol: the symbol of the type in the menu, a name of the user interface (activity, banknote, basket, beer, book-open, bot, box, boxes, building, cable, calculator, clipboard-list, clock, code2, contact, cpu, database, factory, fan, file-invoice, file-signature, file-text, git-branch, globe, hammer, hash, home, inbox, kanban-square, key, layers, layout-kanban, mail, map, map-pin, message-circle, package, package-open, palette, receipt, receipt-tax, settings, settings2, share2, shield-check, shopping-cart, sliders-horizontal, sparkles, target, ticket, truck, undo2, users, warehouse, workflow, zap); the same names apply to symbol on a section of the menu setting. create_title: the title of the action that creates an object of the type (otherwise "Create <title>"). direct: true if objects of the type are created in the conversation and handled there right away (such as a recognized intent); they never show up as open work, in the menu or among new events, but fully in the history. flow: the name of a flow (type.list names them); the type then has its states and its initial state, and states names only its own in addition. package and area: which package and area the item belongs to (e.g. article, properties); without them the previous assignment stays, otherwise the item has no package.`,
    parameters: { type: "object", properties: { package: { type: "string" }, area: { type: "string" }, name: { type: "string" }, title: { type: "string" }, fields: { type: "array", items: { type: "object" } }, states: { type: "array", items: { type: "object" } }, initial: { type: "string" }, title_fields: { type: "array", items: { type: "string" } }, columns: { type: "array", items: { type: "string" } }, symbol: { type: "string" }, direct: { type: "boolean" }, create_title: { type: "string" }, flow: { type: "string" }, reason: { type: "string" } }, required: ["name", "title", "fields"] },
  },
  {
    name: "type.accept", title: "Accept an object type", risk: "write",
    asAction: true,
    description: "Accepts the open proposal of a type; only then it takes effect. The caller is recorded.",
    parameters: { type: "object", properties: { name: { type: "string" }, reason: { type: "string" } }, required: ["name"] },
  },
  {
    name: "type.list", title: "Read object types", risk: "read",
    description: "All types in effect with fields and states (for a type with a flow: those of the flow, then its own), plus open proposals, the flows and the properties.",
    parameters: { type: "object", properties: {}, required: [] },
  },
  {
    name: "flow.define", title: "Define a flow", risk: "write",
    asAction: true,
    prefill: { flowOfObject: { name: "name", title: "title", initial: "initial", states: "states" } },
    description: "If a flow does not exist yet, it is created here. Defines a flow (as an action on an object with a flow, its states are prefilled; states you give replace them completely, the answer names what is dropped): states ({name, title, final: true for an end, initial: true if an object can also start there; it is then chosen on create}) and the initial state once, for all types that refer to it with flow; the own states of a type come before the first end. A new version replaces the previous one and applies at once to each of these types; a state that still holds objects is not dropped. The answer names the types that use it. package and area: which package and area the item belongs to (e.g. article, properties); without them the previous assignment stays, otherwise the item has no package.",
    parameters: { type: "object", properties: { package: { type: "string" }, area: { type: "string" }, name: { type: "string" }, title: { type: "string" }, states: { type: "array", items: { type: "object" } }, initial: { type: "string" }, reason: { type: "string" } }, required: ["name", "title", "states"] },
  },
  {
    name: "properties.define", title: "Define properties", risk: "write",
    asAction: true,
    description: "If properties do not exist yet, they are created here. Properties are named fields ({name, title, type}) that an object can carry in addition to its type, such as the dimensions of a screw on an article; objects of different types can carry the same ones. Which ones an object carries is stored in a field of the type with type properties (type.define). The same name replaces the previous version. package and area: which package and area the item belongs to (e.g. article, properties); without them the previous assignment stays, otherwise the item has no package.",
    parameters: { type: "object", properties: { package: { type: "string" }, area: { type: "string" }, name: { type: "string" }, title: { type: "string" }, fields: { type: "array", items: { type: "object" } }, reason: { type: "string" } }, required: ["name", "title", "fields"] },
  },
  {
    name: "object.create", title: "Create an object", risk: "write",
    description: "Creates an object of a defined type with values for its fields, checked against the definition. The id is <type>-<running number>.",
    parameters: { type: "object", properties: { type: { type: "string" }, values: { type: "object" }, state: { type: "string" } }, required: ["type"] },
  },
  {
    name: "object.update", title: "Update an object", risk: "write",
    description: "Sets values and or the state of an object; the other values stay, the old revision stays in the history. expected_revision is the revision from object.get; if the object has moved on, the error is stale_revision (409). A new state is the event <type>.<state>.",
    parameters: { type: "object", properties: { type: { type: "string" }, id: { type: "string" }, expected_revision: { type: "integer", minimum: 1 }, values: { type: "object" }, state: { type: "string" } }, required: ["type", "id", "expected_revision"] },
  },
  {
    name: "object.batch", title: "Create and update objects in one step", risk: "write",
    description: "Several object.create and object.update steps, all or nothing: if one step is refused, nothing is written. Each step is checked as if alone and sees the steps before it. {\"from\": n} refers to the object of step n: its id as a field value and id, its revision as expected_revision.",
    parameters: { type: "object", properties: { steps: { type: "array", items: { type: "object", properties: { command: { type: "string", enum: ["object.create", "object.update"] }, input: { type: "object" } }, required: ["command", "input"] } } }, required: ["steps"] },
  },
  {
    name: "object.get", title: "Read an object", risk: "read",
    description: "An object with the definition of its type; with history: true also all earlier revisions. fields: compute only these computed fields (stored values always come; [] computes none); all if left out.",
    parameters: { type: "object", properties: { type: { type: "string" }, id: { type: "string" }, history: { type: "boolean" }, fields: { type: "array", items: { type: "string" } } }, required: ["type", "id"] },
  },
  {
    name: "object.check", title: "Check changes", risk: "read",
    description: "Whether changes to an object would be possible right now, checked as on execution, without writing: change names states, \"updated\" (change values) or \"create\" (a new object of the type, without id). values are the values to check with. For each change possible, otherwise sentence, rule and missing.",
    parameters: { type: "object", properties: { type: { type: "string" }, id: { type: "string" }, change: { type: "array", items: { type: "string" } }, values: { type: "object" } }, required: ["type", "change"] },
  },
  {
    name: "object.list", title: "List objects", risk: "read",
    description: "All objects of a type in their latest revision. fields: compute only these computed fields (stored values always come; [] computes none); all if left out.",
    parameters: { type: "object", properties: { type: { type: "string" }, fields: { type: "array", items: { type: "string" } } }, required: ["type"] },
  },
] as const;

type Call = (db: Db, e: Record<string, unknown>, who: string, notify?: Notify) => Promise<unknown>;

async function withPackage(db: Db, e: Record<string, unknown>, who: string, category: "type" | "flow" | "properties", definiere: () => Promise<Record<string, unknown>>) {
  const named = e.package !== undefined || e.area !== undefined;
  const angabe = { package: e.package, area: e.area };
  if (named) checkAssignment(angabe);
  const r = await definiere();
  const item = `${category}:${String(e.name).trim()}`;
  const now = await layout(db);
  if (named) {
    const z = await assignPackage(db, { ...angabe, items: [item], reason: e.reason }, who, false);
    return withHints({ ...r, package: { package: z.package, area: z.area, ...("seq" in z ? { seq: z.seq } : {}) } });
  }
  const da = now.items[item];
  return withHints({ ...r, package: da ?? null, ...(da ? {} : { without_package: `Without package and area, ${item} has no package. The packages are: ${[...new Set(Object.values(now.items).map((x) => x.package))].sort().join(", ") || "none yet"}.` }) });
}

const ruleCheck = (allTypes: Map<string, ObjectType>, allFlows: Map<string, { name: string }> = new Map()): LineCheck => (content) => {
  if (content.kind === "rule" && allFlows.size) {
    const trait = perTypeWithFlow([...[...allTypes.values()].map((object_type) => ({ kind: "object_type", object_type })), ...[...allFlows.values()].map((flow) => ({ kind: "flow", flow }))]);
    const per = trait(content.rule as { code: string }, "code");
    if (per.length > 1 || per[0] !== content.rule) {
      for (const r of per) { const m = ruleCheck(allTypes)({ ...content, rule: r }); if (m) return `${m} (to ${String(r.code).split("@").at(-1)})`; }
      return null;
    }
  }
  const knownTypes = [...allTypes.keys()];
  if (content.kind === "relation") return relationCheck(allTypes);
  if (content.kind === "reverted") return allTypes.size ? LEGACY_REVERT : null;
  if (content.kind !== "rule") return null;
  const r = content.rule as Record<string, unknown> | undefined;
  if (!r || typeof r !== "object") return "rule is missing: code, message, actions and condition";
  if (typeof r.code !== "string" || !r.code) return "rule.code is missing";
  if (typeof r.message !== "string" || !r.message) return "rule.message is missing: the sentence a person reads";
  if (!Array.isArray(r.actions) || !r.actions.length || r.actions.some((h) => typeof h !== "string" || !h)) return "rule.actions is a list of actions (or \"prefix.*\") it applies to";
  if (!knownTypes.length) return checkCondition(r.condition, undefined, "rule.condition");
  const events = [...allTypes.values()].flatMap((a) => a.states.map((z) => `${a.name}.${z.name}`));
  const form = checkCondition(r.condition, { types: knownTypes, events }, "rule.condition");
  if (form) return form;
  for (const h of r.actions as string[]) {
    const [type, rest] = [h.slice(0, h.indexOf(".")), h.slice(h.indexOf(".") + 1)];
    const def = h.includes(".") ? allTypes.get(type) : undefined;
    if (!def) return `rule.actions: "${h}" names no type that exists. There are: ${knownTypes.join(", ")}.`;
    if (rest !== "*" && rest !== UPDATED && rest !== CREATE && !def.states.some((z) => z.name === rest))
      return `rule.actions: The state "${rest}" does not exist on ${type}. There are: ${def.states.map((z) => z.name).join(", ")}, also ${UPDATED}, ${CREATE} and *.`;
  }
  for (const { object, field } of fieldsIn(r.condition as Condition)) {
    const def = allTypes.get(object);
    if (def && field !== "state" && field !== "id" && !def.fields.some((f) => f.name === field))
      return `rule.condition: The field "${field}" does not exist on ${object}. There are: ${def.fields.map((f) => f.name).join(", ")}.`;
  }
  return null;
};

const relationCheck = (allTypes: Map<string, ObjectType>): string | null => allTypes.size
  ? "relation: relations do not work on objects yet."
  : null;

const LEGACY_REVERT = "Reverting works with logic.revert {table, seq}.";

const EMPTY_SETTING = "To take a setting back to its previous value, use logic.revert {table: setting, seq}; setting it to empty is not possible here.";

function withHints<R extends Record<string, unknown>>(r: R): R & { hints?: string[] } {
  const w = r.dropped as Record<string, string[]> | undefined;
  const u = r.transitions as { not_set?: string } | undefined;
  const hints = [
    ...(typeof r.initial === "string" ? [`Initial state of the type: ${r.initial}.`] : []),
    ...(w && Object.keys(w).length ? [`Compared to the version in effect, this is dropped: ${Object.entries(w).map(([k, v]) => `${k} ${v.join(", ")}`).join("; ")}.`] : []),
    ...(typeof u?.not_set === "string" ? [u.not_set] : []),
    ...(typeof r.create === "string" ? [r.create] : []),
    ...(typeof r.menu === "string" ? [r.menu] : []),
  ];
  return hints.length ? { ...r, hints } : r;
}

const EXECUTE: Record<(typeof TOOLS)[number]["name"], Call> = {
  "logic.entries": (db, e) => entries(db, e),
  "logic.apply": async (db, e, who) => {
    const props = await properties(db);
    const all = new Map([...(await types(db))].map(([n, a]) => [n, withChoosable(a, props)]));
    return applyEntries(db, e, who, ruleCheck(all, await flows(db)));
  },
  "logic.link": async (db, e, who) => {
    const all = await types(db);
    const commands = new Set<string>(TOOLS.filter((w) => "asAction" in w && w.asAction).map((w) => w.name));
    const exists = (k: string, asAction: boolean) => {
      if (commands.has(k)) return true;
      const def = all.get(k.slice(0, k.indexOf(".")));
      const rest = k.slice(k.indexOf(".") + 1);
      return !!def && (def.states.some((z) => z.name === rest) || (asAction && (rest === CREATE || rest === UPDATED)));
    };
    const on = typeof e.on === "string" ? e.on.trim() : "";
    const action = typeof e.action === "string" ? e.action.trim() : "";
    if (!on || (on !== CHAT && !exists(on, false))) throw new FieldError("on", `An event "${on}" does not exist; on is named <type>.<state>, ${CHAT} or like a logic command available as an action. ${NEW_ACTION}`);
    if (!action || !exists(action, true)) throw new FieldError("action", `An action "${action}" does not exist; it is named <type>.<state>, <type>.${CREATE} or like a logic command available as an action. ${NEW_ACTION}`);
    const line = { kind: "link", by: who, reason: typeof e.reason === "string" ? e.reason : "", at: new Date().toISOString(), link: { id: `${on}>${action}`, on, action } };
    return applyEntries(db, { source: "logic.link", entries: [line] }, who, ruleCheck(all));
  },
  "logic.package.list": async (db) => ({ ...(await list(db)), layout: await layout(db) }),
  "logic.package.assign": (db, e, who) => assignPackage(db, e, who),
  "logic.package.install": (db, e, who) => install(db, e, who),
  "logic.package.enable": (db, e, who) => switchPackage(db, e, true, who),
  "logic.package.disable": (db, e, who) => switchPackage(db, e, false, who),
  "logic.settings.get": async (db) => ({ settings: await settings(db) }),
  "logic.settings.set": async (db, e, who) => {
    if ((e.value === null || e.value === "") && (await types(db)).size) throw new FieldError("value", EMPTY_SETTING);
    return setSetting(db, e, who);
  },
  "logic.revert": async (db, e, who) => { await typeStaysReadable(db, e); return revert(db, e, who); },
  "type.define": async (db, e, who) => {
    const taken = new Set([...TOOLS.filter((w) => "asAction" in w && w.asAction).map((w) => w.name), GOAL_REACHED, GOAL_SET].map((n) => n.slice(0, n.indexOf("."))));
    if (typeof e.name === "string" && taken.has(e.name.trim()))
      throw new FieldError("name", `The name ${e.name.trim()} belongs to the commands or nodes of the shell (${[...taken].join(", ")}); choose another one.`);
    return withPackage(db, e, who, "type", () => defineType(db, e, who));
  },
  "type.accept": async (db, e, who) => {
    const accepted = await acceptType(db, e, who);
    const da = await effectiveLinkPairs(db);
    const fresh = (accepted.transitions ?? []).filter((u) => !da.has(`${u.on}>${u.action}`));
    let link: { revision: unknown } | undefined, notSet: string | undefined;
    if (fresh.length) try {
      link = await applyEntries(db, { source: "type.accept", entries: fresh.map((u) => ({ kind: "link", by: who, reason: `Transition of type ${accepted.type.name}`, at: new Date().toISOString(), link: { id: `${u.on}>${u.action}`, ...u } })) }, who, ruleCheck(await types(db)));
    } catch (x) { notSet = `Type accepted, transitions not set: ${x instanceof Error ? x.message : String(x)}`; }
    const r = { ...accepted, ...(accepted.transitions ? { transitions: notSet ? { not_set: notSet } : { set: fresh.map((u) => `${u.on}>${u.action}`), already_there: accepted.transitions.length - fresh.length, ...(link ? { revision: link.revision } : {}) } } : {}) };
    const create = `${accepted.type.name}.${CREATE}`;
    const withCreate = [...da, ...fresh.map((u) => `${u.on}>${u.action}`)].some((p) => p.endsWith(`>${create}`));
    const directOnes = withCreate ? [] : [...(await types(db)).values()].filter((a) => a.direct);
    const finals = withCreate ? new Set<string>() : new Set([...(await flows(db)).values()].flatMap((x) => x.states.filter((z) => z.final).map((z) => `${x.name}.${z.name}`)));
    const choice = directOnes.flatMap((a) => a.states.filter((z) => !(a.flow && finals.has(`${a.flow}.${z.name}`))).map((z) => `${z.title} (${a.name}.${z.name})`));
    const withoutCreate = withCreate ? {} : { create: `Creating ${accepted.type.title} is not linked to any event; without a link no object can be offered for creation. Link it with logic.link (action ${create})${
      choice.length ? ` on a state of ${directOnes.map((a) => a.title).join(" or ")}, the event at which someone wants to create such an object: ${choice.join("; ")}` : " on the event at which someone wants to create such an object"}.` };
    const m = (await settings(db)).menu as { sections?: { title?: unknown; types?: unknown }[] } | undefined;
    const sections = Array.isArray(m?.sections) ? m!.sections : null;
    if (!sections || sections.some((a) => Array.isArray(a?.types) && a.types.includes(e.name))) return withHints({ ...r, ...withoutCreate });
    return withHints({ ...r, ...withoutCreate, menu: `The type is not in the menu: the setting menu does not name it in any section (${sections.map((a) => String(a?.title ?? "")).join(", ")}). Add it with logic.settings.set menu.` });
  },
  "flow.define": (db, e, who) => withPackage(db, e, who, "flow", () => defineFlow(db, e, who)),
  "type.list": async (db) => ({ ok: true, flows: [...(await flows(db)).values()], properties: [...(await properties(db)).values()], types: [...(await types(db)).values()], proposals: [...(await proposals(db)).values()] }),
  "properties.define": (db, e, who) => withPackage(db, e, who, "properties", () => defineProperties(db, e, who)),
  "object.create": async (db, e, who, notify) => createObject(await withObjects(db), e, who, notify),
  "object.update": async (db, e, who, notify) => updateObjectCommand(await withObjects(db), e, who, notify),
  "object.batch": async (db, e, who, notify) => batchObjects(await withObjects(db), e, who, notify),
  "object.get": async (db, e) => getObject(await withObjects(db), e),
  "object.list": async (db, e) => listObjects(await withObjects(db), e),
  "object.check": async (db, e) => checkObject(await withObjects(db), e),
};

const prepared = new WeakSet<Db>();

async function withObjects(db: Db) {
  if (!prepared.has(db)) { await setupObjects(db); prepared.add(db); }
  return db;
}

const withStatus = (f: unknown, status: number) => Object.assign(f instanceof Error ? f : new Error(String(f)), { status });

const ON_BEHALF = new AsyncLocalStorage<string>();

/** Runs f so that every change is recorded under the given name. */
export const onBehalfOf = <T,>(who: string, f: () => Promise<T>) => ON_BEHALF.run(who, f);

export type EngineTool = { name: string; title?: string; description?: string; risk?: string; parameters?: Record<string, unknown> };

export type EngineClient = {
  tools(): Promise<EngineTool[]>;
  call(tool: string, input: Record<string, unknown>): Promise<Record<string, unknown>>;
  pointingTo(paths: { type: string; via: string }[], id: string): Promise<{ type: string; id: string; values: Record<string, unknown> }[][]>;
};

/** A client for the engine. Every change is recorded with `who`; `notify` is told about every event on an object. */
export function connect(db: () => Promise<Db>, who = "eri-shell", notify?: Notify): EngineClient {
  return {
    tools: async () => TOOLS as never,
    pointingTo: async (paths, id) => pointingToVia(await db(), paths, id),
    async call(tool, input) {
      const w = TOOLS.find((x) => x.name === tool);
      if (!w) throw withStatus(new Error(`Tool ${tool} does not exist; there are ${TOOLS.map((x) => x.name).join(", ")}`), 404);
      const remembered = REQUEST.getStore();
      if (!remembered) return w.risk === "read" ? execute(w, input) : writeEntry(w, input);
      if (w.risk !== "read") return writeEntry(w, input);
      const perDb = remembered.get(db) ?? remembered.set(db, new Map()).get(db)!;
      const k = JSON.stringify([tool, input ?? {}]);
      let r = perDb.get(k);
      if (!r) { r = execute(w, input).then(CHECKING ? freezeDeep : (x) => x); perDb.set(k, r); r.catch(() => { if (perDb.get(k) === r) perDb.delete(k); }); }
      return r;
    },
  };
  async function writeEntry(w: (typeof TOOLS)[number], input: Record<string, unknown> | undefined): Promise<Record<string, unknown>> {
    for (const m of RUNNING) m.clear();
    try { return await execute(w, input); } finally { for (const m of RUNNING) m.clear(); }
  }
  async function execute(w: (typeof TOOLS)[number], input: Record<string, unknown> | undefined): Promise<Record<string, unknown>> {
      try {
        return (await EXECUTE[w.name](await db(), (input ?? {}) as Record<string, unknown>, ON_BEHALF.getStore() ?? who, notify)) as Record<string, unknown>;
      } catch (f) {
        if (f instanceof StaleRevision) throw withStatus(f, 409);
        if (f instanceof FieldError) throw withStatus(f, 400);
        throw withStatus(f, 500);
      }
  }
}

const REQUEST = new AsyncLocalStorage<Map<() => Promise<Db>, Map<string, Promise<Record<string, unknown>>>>>();

const CHECKING = !!process.env.VITEST || process.env.ERI_FREEZE_READS === "on";

if (CHECKING && !process.env.VITEST) console.log("readOnce: freezing is on (ERI_FREEZE_READS=on); changing a remembered result throws.");

function freezeDeep<T>(x: T): T {
  if (x && typeof x === "object" && !Object.isFrozen(x)) { Object.freeze(x); for (const v of Object.values(x)) freezeDeep(v); }
  return x;
}

/** Runs f as one request: within it, the same reading command hits the database at most once. */
export const readOnce = async <T>(f: () => Promise<T>): Promise<T> => {
  const m: Map<() => Promise<Db>, Map<string, Promise<Record<string, unknown>>>> = new Map();
  RUNNING.add(m);
  try { return await REQUEST.run(m, f); } finally { RUNNING.delete(m); }
};

const RUNNING = new Set<Map<() => Promise<Db>, Map<string, Promise<Record<string, unknown>>>>>();
