import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { openDb, type Db } from "../src/db.js";
import { setup } from "../src/schema.js";
import { readCommands, runCommands } from "../src/commands.js";
import { TOOLS, connect } from "../src/engine.js";
import { NEW_ACTION, NEW_TYPE } from "../src/objects.js";

let empty: Db;

let db: Db;

beforeAll(async () => { empty = await openDb("pglite:memory"); await setup(empty); }, 60_000);

beforeEach(async () => { await empty.query("DROP SCHEMA public CASCADE"); await empty.query("CREATE SCHEMA public"); await setup(empty); db = { ...empty, close: async () => {} }; });

afterAll(async () => { await empty.close(); });

const COMMANDS = `
# on empty database, commands only
{"command":"type.define","input":{"name":"a","title":"A","fields":[{"name":"t","title":"T","type":"text","required":true}],"states":[{"name":"x","title":"X"},{"name":"y","title":"Y"}],"initial":"x"}}
{"command":"type.accept","input":{"name":"a"}}
{"command":"type.define","input":{"name":"b","title":"B","fields":[{"name":"shut","title":"To A","type":"reference","to":"a"},{"name":"n","title":"N","type":"number","unit":"kg"}]}}
{"command":"type.accept","input":{"name":"b"}}
{"command":"object.create","input":{"type":"a","values":{"t":"one"}}}
{"command":"object.create","input":{"type":"b","values":{"shut":"a-1","n":2.5}}}
{"command":"object.update","input":{"type":"a","id":"a-1","expected_revision":1,"state":"y"}}
`;

describe("Types and objects by command, on an empty database", () => {
  it("a command file builds types and objects, repeatable on any empty database", async () => {
    const r = await runCommands(db, readCommands(COMMANDS));
    expect(r.ok).toBe(true);
    const z = connect(async () => db);
    const a = (await z.call("object.get", { type: "a", id: "a-1", history: true })) as { object: { state: string; values: unknown }; history: unknown[] };
    expect(a.object).toMatchObject({ state: "y", values: { t: "one" } });
    expect(a.history).toHaveLength(2);
    expect(((await z.call("object.list", { type: "b" })) as { objects: unknown[] }).objects).toEqual([expect.objectContaining({ id: "b-1", values: { shut: "a-1", n: 2.5 }, state: null })]);
    const second = await openDb("pglite:memory");
    try { await setup(second); expect((await runCommands(second, readCommands(COMMANDS))).ok).toBe(true); } finally { await second.close(); }
  }, 60_000);
  it("one more field on a type: define it again, then object.create and object.update accept it", async () => {
    await runCommands(db, readCommands(COMMANDS));
    const z = connect(async () => db);
    await expect(z.call("object.update", { type: "b", id: "b-1", expected_revision: 2, values: { l: 120 } })).rejects.toMatchObject({ status: 400 });
    await z.call("type.define", { name: "b", title: "B", fields: [{ name: "shut", title: "To A", type: "reference", to: "a" }, { name: "n", title: "N", type: "number", unit: "kg" },
      { name: "l", title: "L", type: "number", unit: "mm" }] });
    await expect(z.call("object.update", { type: "b", id: "b-1", expected_revision: 2, values: { l: 120 } })).rejects.toMatchObject({ status: 400 });
    await z.call("type.accept", { name: "b" });
    expect(((await z.call("object.update", { type: "b", id: "b-1", expected_revision: 2, values: { l: 120 } })) as { object: { values: unknown } }).object.values).toEqual({ shut: "a-1", n: 2.5, l: 120 });
  });
  it("checked only against the definition: type, field, value, reference, state, required", async () => {
    await runCommands(db, readCommands(COMMANDS));
    const z = connect(async () => db);
    const failure = async (command: string, e: Record<string, unknown>) => (await z.call(command, e).then(() => null, (f: Error & { status?: number }) => [f.status, f.message]));
    expect(await failure("object.create", { type: "c" })).toEqual([400, `The type c is not defined. ${NEW_TYPE}`]);
    expect((await failure("object.create", { type: "a", values: {} }))?.[1]).toBe("T is required");
    expect((await failure("object.create", { type: "a", values: { t: " " } }))?.[1]).toBe("T is required");
    expect((await failure("object.create", { type: "b", values: { n: "two" } }))?.[1]).toBe("N is a number");
    expect((await failure("type.define", { name: "c", title: "C", fields: [{ name: "v", title: "V", type: "yesno" }] }))?.[1]).toBe("type is one of: text, number, amount, date, reference, computed, properties");
    expect((await failure("object.create", { type: "b", values: { shut: "a-9" } }))?.[1]).toBe("An object a a-9 does not exist. No object a matches \"a-9\" by its title. The field wants the code of an object a; object.create with type a creates a new one.");
    expect((await failure("object.update", { type: "a", id: "a-1", expected_revision: 3, state: "z" }))?.[1]).toBe("The type a does not have the state z; there are x, y");
    expect((await failure("type.define", { name: "c", title: "C", fields: [{ name: "v", title: "V", type: "reference", to: "d" }] }))?.[1]).toBe(`The type d does not exist. ${NEW_TYPE}`);
    expect((await failure("type.accept", { name: "c" }))?.[1]).toBe("For type c there is no open proposal");
    expect((await failure("type.accept", { name: "a", by: "maria" }))?.[1]).toBe("by is not accepted: the caller is recorded");
  });
  it("a definition takes effect only once accepted; the acceptance names who proposed and who accepted", async () => {
    const z = connect(async () => db, "ai");
    expect(await z.call("type.define", { name: "a", title: "A", fields: [] })).toMatchObject({ applies: false });
    await expect(z.call("object.create", { type: "a" })).rejects.toMatchObject({ status: 400 });
    expect(((await z.call("type.list", {})) as { types: unknown[]; proposals: unknown[] })).toMatchObject({ types: [], proposals: [expect.objectContaining({ by: "ai" })] });
    await connect(async () => db, "maria").call("type.accept", { name: "a" });
    const [e] = await db.query<{ content: Record<string, unknown> }>("SELECT content FROM logic_entry WHERE kind = 'object_type'");
    expect(e!.content).toMatchObject({ proposedBy: "ai", checkedBy: "maria" });
    expect(await z.call("object.create", { type: "a" })).toMatchObject({ ok: true });
    expect(((await z.call("type.list", {})) as { proposals: unknown[] }).proposals).toEqual([]);
  });
  it("a new state is the event <type>.<state>, sent to notify; the same state sends nothing", async () => {
    const notified: string[] = [];
    await runCommands(db, readCommands(COMMANDS.split("\n").filter((z) => !z.includes("object.")).join("\n")));
    const z = connect(async () => db, "shell", async (event, o) => { notified.push(`${event} ${o.id}`); });
    expect(await z.call("object.create", { type: "a", values: { t: "one" } })).toMatchObject({ event: "a.x" });
    await z.call("object.create", { type: "b" });
    await z.call("object.update", { type: "a", id: "a-1", expected_revision: 1, values: { t: "two" } });
    expect(await z.call("object.update", { type: "a", id: "a-1", expected_revision: 3, state: "y" })).toMatchObject({ event: "a.y" });
    expect(notified).toEqual(["a.x a-1", "a.y a-1"]);
  });
  it("two changes on the same revision: the second is refused (409) instead of overwriting the first", async () => {
    await runCommands(db, readCommands(COMMANDS));
    const z = connect(async () => db);
    await z.call("object.update", { type: "b", id: "b-1", expected_revision: 2, values: { n: 3 } });
    await expect(z.call("object.update", { type: "b", id: "b-1", expected_revision: 2, values: { n: 4 } })).rejects.toMatchObject({ status: 409 });
    await expect(z.call("object.update", { type: "b", id: "b-1" })).rejects.toMatchObject({ status: 400 });
  });
  it("if a new definition drops a field or state, it stays in the history; it is not read, and after a reversal its value is back", async () => {
    await runCommands(db, readCommands(COMMANDS));
    const z = connect(async () => db);
    await z.call("type.define", { name: "b", title: "B", fields: [{ name: "shut", title: "To A", type: "reference", to: "a" }] });
    await z.call("type.accept", { name: "b" });
    expect(((await z.call("object.update", { type: "b", id: "b-1", expected_revision: 2, values: {} })) as { object: { values: unknown } }).object.values).toEqual({ shut: "a-1" });
    expect(((await z.call("object.get", { type: "b", id: "b-1", history: true })) as { history: { values: unknown }[] }).history[0]!.values).toEqual({ shut: "a-1", n: 2.5 });
    expect(((await z.call("object.get", { type: "b", id: "b-1" })) as { object: { values: unknown } }).object.values).toEqual({ shut: "a-1" });
    await z.call("type.define", { name: "b", title: "B", fields: [{ name: "shut", title: "To A", type: "reference", to: "a" }, { name: "n", title: "N", type: "number" }] });
    await z.call("type.accept", { name: "b" });
    expect(((await z.call("object.get", { type: "b", id: "b-1" })) as { object: { values: unknown } }).object.values).toEqual({ shut: "a-1", n: 2.5 });
    await z.call("type.define", { name: "a", title: "A", fields: [{ name: "t", title: "T", type: "text", required: true }], states: [{ name: "x", title: "X" }], initial: "x" });
    await z.call("type.accept", { name: "a" });
    await expect(z.call("object.update", { type: "a", id: "a-1", expected_revision: 3, values: { t: "three" } })).rejects.toThrow("The state y does not exist on type a any more; give a valid one: x");
    expect(await z.call("object.update", { type: "a", id: "a-1", expected_revision: 3, values: { t: "three" }, state: "x" })).toMatchObject({ object: { state: "x" } });
  });
  it("a rule on <type>.<state> stops the change until it is met; its message says why", async () => {
    await runCommands(db, readCommands(COMMANDS));
    const z = connect(async () => db);
    const revision = async (id: string) => ((await z.call("object.get", { type: "a", id })) as { object: { revision: number } }).object.revision;
    const updateObject = async (id: string, e: Record<string, unknown>) => z.call("object.update", { type: "a", id, expected_revision: await revision(id), ...e });
    const failure = async (id: string, e: Record<string, unknown>) => updateObject(id, e).then(() => null, (f: Error & { status?: number }) => [f.status, f.message]);
    await z.call("logic.apply", { source: "test", entries: [{ kind: "rule", rule: { code: "to-y-only-from-x", message: "To y only from x",
      origin: "test", actions: ["a.y"], condition: { type: "field", object: "a", field: "state", is: "equals", value: "x" } }, by: "person", reason: "test", at: "2026-12-14T00:00:00Z" }] });
    await z.call("object.create", { type: "a", values: { t: "two" } });
    expect(((await updateObject("a-2", { state: "y" })) as { event: string }).event).toBe("a.y");
    expect(await failure("a-2", { state: "y" })).toEqual([400, "To y only from x (a \"a a-2\": state = y)"]);
    await updateObject("a-2", { values: { t: "three" } });
    await updateObject("a-2", { state: "x" });
    expect(((await updateObject("a-2", { state: "y" })) as { event: string }).event).toBe("a.y");
    await z.call("logic.apply", { source: "test", entries: [{ kind: "rule", rule: { code: "to-x-only-with-t", message: "To x only if t equals ok",
      origin: "test", actions: ["a.*"], condition: { type: "field", object: "a", field: "t", is: "equals", value: "ok" } }, by: "person", reason: "test", at: "2026-12-14T00:00:01Z" }] });
    const before = await revision("a-1");
    expect(await failure("a-1", { state: "x" })).toEqual([400, "To x only if t equals ok (a \"a a-1\": t = one)"]);
    expect(await revision("a-1")).toBe(before);
    const check = async (e: Record<string, unknown>) => ((await z.call("object.check", { type: "a", ...e })) as { change: unknown[] }).change;
    expect(await check({ id: "a-1", change: ["x", "updated"] })).toEqual([
      { change: "x", possible: false, sentence: "To x only if t equals ok (a \"a a-1\": t = one)", rule: "To x only if t equals ok" }, { change: "updated", possible: false, sentence: "To x only if t equals ok (a \"a a-1\": t = one)", rule: "To x only if t equals ok" }]);
    expect(await check({ id: "a-1", change: ["x"], values: { t: "ok" } })).toEqual([{ change: "x", possible: true }]);
    expect(await check({ change: ["create"] })).toEqual([{ change: "create", possible: false, sentence: "To x only if t equals ok (a \"a (new)\": t = empty)", rule: "To x only if t equals ok", missing: [{ object: "a", id: "(new)", field: "t" }] }]);
    for (const e of [{ id: "a-1", change: ["unicorn"] }, { id: "never-there", change: ["x"] }, { change: ["x"] }])
      expect(await check(e)).toMatchObject([{ possible: false, sentence: expect.any(String) }]);
    expect(await check({ id: "never-there", change: ["x"] })).toMatchObject([{ possible: false, sentence: "An object a never-there does not exist" }]);
    expect(await revision("a-1")).toBe(before);
    expect(((await z.call("object.list", { type: "a" })) as { objects: unknown[] }).objects).toHaveLength(2);
    expect(await failure("a-1", { values: { t: "no" }, state: "x" })).toEqual([400, "To x only if t equals ok (a \"a a-1\": t = no)"]);
    await expect(updateObject("a-1", { values: { t: "ok" }, state: "x" })).resolves.toMatchObject({ event: "a.x" });
    await expect(updateObject("a-1", { values: { t: "no" }, state: "x" })).rejects.toThrow("To x only if t equals ok (a \"a a-1\": t = no)");
    const fresh = (values: Record<string, unknown>) => z.call("object.create", { type: "a", values, state: "y" }).then(() => null, (f: Error & { status?: number }) => [f.status, f.message]);
    expect(await fresh({ t: "no" })).toEqual([400, "To x only if t equals ok (a \"a (new)\": t = no)"]);
    expect(await fresh({ t: "ok" })).toBeNull();
    const inInitial = (e: Record<string, unknown>) => z.call("object.create", { type: "a", ...e }).then(() => null, (f: Error & { status?: number }) => [f.status, f.message]);
    expect(await inInitial({ values: { t: "no" } })).toEqual([400, "To x only if t equals ok (a \"a (new)\": t = no)"]);
    await z.call("logic.apply", { source: "test", entries: [{ kind: "rule", rule: { code: "not-back-to-x", message: "Not back to x",
      origin: "test", actions: ["a.x"], condition: { type: "not", part: { type: "field", object: "a", field: "state", is: "set" } } }, by: "person", reason: "test", at: "2026-12-14T00:00:01Z" }] });
    expect(await inInitial({ values: { t: "ok" } })).toBeNull();
    expect(await inInitial({ values: { t: "ok" }, state: "x" })).toBeNull();
    expect(await failure("a-1", { state: "x" })).toEqual([400, "Not back to x (a \"a a-1\": state = x)"]);
    const lines = ((await z.call("logic.entries", {})) as { entries: { seq: number; content: { kind: string; rule?: { code: string } } }[] }).entries;
    for (const k of ["to-x-only-with-t", "not-back-to-x"]) await z.call("logic.revert", { table: "entry", seq: lines.find((x) => x.content.rule?.code === k)!.seq });
    await updateObject("a-2", { state: "x" });
    expect(await revision("a-2")).toBeGreaterThan(0);
  });
  it("the context of a rule holds the objects one reference away, in both directions, without objects of the same type", async () => {
    await runCommands(db, readCommands(COMMANDS));
    const z = connect(async () => db);
    const revision = async (type: string, id: string) => ((await z.call("object.get", { type, id })) as { object: { revision: number } }).object.revision;
    const updateObject = async (type: string, id: string, e: Record<string, unknown>) => z.call("object.update", { type, id, expected_revision: await revision(type, id), ...e })
      .then(() => null, (f: Error & { status?: number }) => [f.status, f.message]);
    const rule = (code: string, actions: string[], condition: unknown) => z.call("logic.apply", { source: "test", entries: [{ kind: "rule",
      rule: { code, message: code, origin: "test", actions, condition }, by: "person", reason: "test", at: "2026-12-14T00:00:00Z" }] });
    await z.call("type.define", { name: "b", title: "B", fields: [{ name: "shut", title: "To A", type: "reference", to: "a" }, { name: "n", title: "N", type: "number" }], states: [{ name: "p", title: "P" }, { name: "q", title: "Q" }], initial: "p" });
    await z.call("type.accept", { name: "b" });
    await rule("a-x-without-big-b", ["a.x"], { type: "none", object: "b", condition: { type: "field", object: "b", field: "n", is: "greater", value: 2 } });
    expect((await updateObject("a", "a-1", { state: "x" }))?.[0]).toBe(400);
    await updateObject("b", "b-1", { values: { n: 1 } });
    expect(await updateObject("a", "a-1", { state: "x" })).toBeNull();
    await rule("b-q-only-if-a-x", ["b.q"], { type: "field", object: "a", field: "state", is: "equals", value: "x" });
    expect(await updateObject("b", "b-1", { state: "q" })).toBeNull();
    await z.call("object.create", { type: "a", values: { t: "other" } });
    const b2 = (await z.call("object.create", { type: "b", values: { shut: "a-2" } })) as { object: { id: string } };
    expect(await updateObject("a", "a-2", { state: "y" })).toBeNull();
    expect((await updateObject("b", b2.object.id, { state: "q" }))?.[1]).toBe("b-q-only-if-a-x (a \"a a-2\": state = y)");
    await z.call("type.define", { name: "a", title: "A", fields: [{ name: "t", title: "T", type: "text", required: true }, { name: "prior", title: "Prior", type: "reference", to: "a" }],
      states: [{ name: "x", title: "X" }, { name: "y", title: "Y" }], initial: "x" });
    await z.call("type.accept", { name: "a" });
    await rule("a-y-only-from-x", ["a.y"], { type: "field", object: "a", field: "state", is: "equals", value: "x" });
    await updateObject("a", "a-1", { values: { prior: "a-2" } });
    await updateObject("a", "a-1", { state: "x" });
    await updateObject("a", "a-2", { values: { prior: "a-1" } });
    expect((await updateObject("a", "a-2", { state: "y" }))?.[0]).toBe(400);
  });
  it("object.batch writes several steps or none; a step refers to the object of an earlier one with from", async () => {
    await runCommands(db, readCommands(COMMANDS));
    const notified: string[] = [];
    const z = connect(async () => db, "test", async (event) => { notified.push(event); });
    const count = async (type: string) => ((await z.call("object.list", { type })) as { objects: unknown[] }).objects.length;
    const failure = (steps: unknown[]) => z.call("object.batch", { steps }).then(() => null, (f: Error & { status?: number }) => [f.status, f.message]);
    await z.call("type.define", { name: "b", title: "B", fields: [{ name: "shut", title: "To A", type: "reference", to: "a" }, { name: "n", title: "N", type: "number" }], states: [{ name: "p", title: "P" }], initial: "p" });
    await z.call("type.accept", { name: "b" });
    await z.call("logic.apply", { source: "test", entries: [{ kind: "rule", rule: { code: "b-only-on-a-in-y", message: "b only on a in y",
      origin: "test", actions: ["b.p"], condition: { type: "field", object: "a", field: "state", is: "equals", value: "y" } }, by: "person", reason: "test", at: "2026-12-14T00:00:00Z" }] });
    notified.length = 0;
    const [a0, b0] = [await count("a"), await count("b")];
    expect(await failure([
      { command: "object.create", input: { type: "a", values: { t: "head" } } },
      { command: "object.create", input: { type: "b", values: { shut: { from: 0 }, n: 1 } } },
    ])).toEqual([400, "Step 1: b only on a in y (a \"a a-2\": state = x)"]);
    expect([await count("a"), await count("b"), notified]).toEqual([a0, b0, []]);
    const r = (await z.call("object.batch", { steps: [
      { command: "object.create", input: { type: "a", values: { t: "head" } } },
      { command: "object.update", input: { type: "a", id: { from: 0 }, expected_revision: { from: 0 }, state: "y" } },
      { command: "object.create", input: { type: "b", values: { shut: { from: 0 }, n: 1 } } },
      { command: "object.create", input: { type: "b", values: { shut: { from: 1 }, n: 2 } } },
    ] })) as { steps: { object: { id: string; values: Record<string, unknown> } }[] };
    expect(r.steps.map((s) => s.object.id)).toEqual(["a-2", "a-2", "b-2", "b-3"]);
    expect(r.steps[3]!.object.values).toEqual({ shut: "a-2", n: 2 });
    expect(notified).toEqual(["a.x", "a.y", "b.p", "b.p"]);
    expect(await failure([{ command: "object.create", input: { type: "b", values: { shut: { from: 0 } } } }])).toEqual([400, "Step 0: from names an earlier step; step 0 has none"]);
    expect((await failure([{ command: "type.define", input: {} }]))?.[1]).toBe("Step 0: command is object.create or object.update");
  });
  it("a computed field counts the objects that reference it when read; a rule compares with it", async () => {
    const z = connect(async () => db, "test");
    const call = (w: string, e: Record<string, unknown>) => z.call(w, e).then((x) => x as Record<string, unknown>, (f: Error & { status?: number }) => ({ failure: [f.status, f.message] }));
    const type = async (e: Record<string, unknown>) => { await z.call("type.define", e); await z.call("type.accept", { name: e.name }); };
    const readFrom = async (a: string, id: string) => ((await z.call("object.get", { type: a, id })) as { object: { values: Record<string, unknown>; revision: number } }).object;
    await type({ name: "k", title: "K", fields: [], states: [{ name: "v", title: "V" }, { name: "w", title: "W" }], initial: "v" });
    await type({ name: "p", title: "P", fields: [{ name: "quantity", title: "Quantity", type: "number" }] });
    await type({ name: "q", title: "Q", fields: [{ name: "shut", title: "To", type: "reference", to: "p" }, { name: "head", title: "Head", type: "reference", to: "k" }, { name: "quantity", title: "Quantity", type: "number" }], states: [{ name: "fresh", title: "New" }], initial: "fresh" });
    const notW = { type: "not", part: { type: "field", object: "k", field: "state", is: "equals", value: "w" } };
    await type({ name: "p", title: "P", fields: [{ name: "quantity", title: "Quantity", type: "number" },
      { name: "open", title: "Open", type: "computed", formula: { max0: { minus: [{ field: "quantity" }, { sum: { type: "q", via: "shut", field: "quantity", where: notW } }] } } },
      { name: "parts", title: "Parts", type: "computed", formula: { count: { type: "q", via: "shut" } } }] });
    await z.call("logic.apply", { source: "test", entries: [{ kind: "rule", rule: { code: "q-at-most-open", message: "At most what is open",
      origin: "test", actions: ["q.fresh"], condition: { type: "not", part: { type: "comparison", left: { object: "q", field: "quantity" }, is: "greater", right: { object: "p", field: "open" } } } }, by: "person", reason: "test", at: "2026-12-14T00:00:00Z" }] });
    await z.call("object.create", { type: "p", values: { quantity: 5 } });
    await z.call("object.create", { type: "k", values: {} });
    expect((await readFrom("p", "p-1")).values).toEqual({ quantity: 5, open: 5, parts: 0 });
    expect(await call("object.create", { type: "q", values: { shut: "p-1", head: "k-1", quantity: 3 } })).toMatchObject({ ok: true });
    expect((await readFrom("p", "p-1")).values).toEqual({ quantity: 5, open: 2, parts: 1 });
    expect((await call("object.create", { type: "q", values: { shut: "p-1", head: "k-1", quantity: 3 } })).failure).toEqual([400, "At most what is open (q \"q (new)\": quantity = 3; p \"p p-1\": open = 2)"]);
    await z.call("object.update", { type: "k", id: "k-1", expected_revision: (await readFrom("k", "k-1")).revision, state: "w" });
    expect((await readFrom("p", "p-1")).values).toEqual({ quantity: 5, open: 5, parts: 1 });
    expect((await call("object.update", { type: "p", id: "p-1", expected_revision: (await readFrom("p", "p-1")).revision, values: { open: 1 } })).failure).toEqual([400, "Open is computed and not written"]);
    expect((await call("type.define", { name: "k", title: "K", fields: [{ name: "s", title: "S", type: "computed", formula: { count: { type: "q", via: "shut" } } }] })).failure)
      .toEqual([400, "Counting goes through a reference field shut of type q to k; it does not exist"]);
  });
  it("round rounds half away from zero to the given digits; type.define refuses wrong digits", async () => {
    const z = connect(async () => db, "test");
    const call = (w: string, e: Record<string, unknown>) => z.call(w, e).then((x) => x as Record<string, unknown>, (f: Error & { status?: number }) => ({ failure: [f.status, f.message] }));
    await z.call("type.define", { name: "r", title: "R", fields: [{ name: "x", title: "X", type: "amount" },
      { name: "z", title: "Z", type: "computed", formula: { round: { value: { times: [{ field: "x" }, { number: 1.19 }] }, digits: 2 } } },
      { name: "g", title: "G", type: "computed", formula: { round: { value: { field: "x" }, digits: 0 } } }] });
    await z.call("type.accept", { name: "r" });
    const values = async (x: number) => { const o = (await z.call("object.create", { type: "r", values: { x } })) as { object: { id: string } };
      return ((await z.call("object.get", { type: "r", id: o.object.id })) as { object: { values: Record<string, unknown> } }).object.values; };
    expect(await values(6142.23)).toEqual({ x: 6142.23, z: 7309.25, g: 6142 });
    expect(await values(0.105)).toMatchObject({ z: 0.12, g: 0 });
    expect(await values(-2.5)).toMatchObject({ z: -2.98, g: -3 });
    expect(await values(2.5)).toMatchObject({ z: 2.98, g: 3 });
    for (const digits of [-1, 1.5, 10, "2"]) expect((await call("type.define", { name: "r2", title: "R2", fields: [{ name: "x", title: "X", type: "number" },
      { name: "z", title: "Z", type: "computed", formula: { round: { value: { field: "x" }, digits } } }] })).failure).toEqual([400, "digits is a whole number from 0 to 9 (cents: 2)"]);
  });
  it("fields on object.get and object.list computes only the named computed fields; stored values always come", async () => {
    const z = connect(async () => db, "test");
    const call = (w: string, e: Record<string, unknown>) => z.call(w, e).then((x) => x as Record<string, unknown>, (f: Error & { status?: number }) => ({ failure: [f.status, f.message] }));
    await z.call("type.define", { name: "f", title: "F", fields: [{ name: "w", title: "W", type: "number" }] });
    await z.call("type.accept", { name: "f" });
    await z.call("type.define", { name: "g", title: "G", fields: [{ name: "shut", title: "To", type: "reference", to: "f" }] });
    await z.call("type.accept", { name: "g" });
    await z.call("type.define", { name: "f", title: "F", fields: [{ name: "w", title: "W", type: "number" }, { name: "n", title: "N", type: "computed", formula: { count: { type: "g", via: "shut" } } },
      { name: "d", title: "D", type: "computed", formula: { times: [{ field: "w" }, { number: 2 }] } }] });
    await z.call("type.accept", { name: "f" });
    await z.call("object.create", { type: "f", values: { w: 3 } });
    await z.call("object.create", { type: "g", values: { shut: "f-1" } });
    const values = async (e: Record<string, unknown>) => ((await z.call("object.get", { type: "f", id: "f-1", ...e })) as { object: { values: Record<string, unknown> } }).object.values;
    expect(await values({})).toEqual({ w: 3, n: 1, d: 6 });
    expect(await values({ fields: [] })).toEqual({ w: 3 });
    expect(await values({ fields: ["d"] })).toEqual({ w: 3, d: 6 });
    expect(((await z.call("object.list", { type: "f", fields: ["n"] })) as { objects: { values: Record<string, unknown> }[] }).objects[0]!.values).toEqual({ w: 3, n: 1 });
    expect((await call("object.get", { type: "f", id: "f-1", fields: ["x"] })).failure).toEqual([400, "The type f has no field x; there are w, n, d"]);
    expect((await call("object.list", { type: "f", fields: "d" })).failure).toEqual([400, "fields is a list of field names of the type"]);
  });
  it("a sum over an ordinary field recomputes nothing, even in a deep chain; type.define refuses a loop", async () => {
    const z = connect(async () => db, "test");
    await z.call("type.define", { name: "h", title: "H", fields: [{ name: "parents", title: "Parents", type: "reference", to: "h" }, { name: "w", title: "W", type: "number" },
      { name: "s", title: "S", type: "computed", formula: { sum: { type: "h", via: "parents", field: "w" } } }] });
    await z.call("type.accept", { name: "h" });
    await z.call("object.create", { type: "h", values: { w: 1 } });
    for (let i = 2; i <= 8; i++) await z.call("object.create", { type: "h", values: { parents: `h-${i - 1}`, w: i } });
    const s = ((await z.call("object.list", { type: "h" })) as { objects: { id: string; values: { s: number } }[] }).objects.map((o) => [o.id, o.values.s]);
    expect(s).toEqual([["h-1", 2], ["h-2", 3], ["h-3", 4], ["h-4", 5], ["h-5", 6], ["h-6", 7], ["h-7", 8], ["h-8", 0]]);
    await expect(z.call("type.define", { name: "h", title: "H", fields: [{ name: "parents", title: "Parents", type: "reference", to: "h" },
      { name: "s", title: "S", type: "computed", formula: { sum: { type: "h", via: "parents", field: "s" } } }] })).rejects.toThrow("Computed fields depend on each other in a cycle: h.s → h.s");
  });
  it("where sees computed fields of the counted objects and their neighbours; type.define refuses a loop through where", { timeout: 30_000 }, async () => {
    const z = connect(async () => db, "test");
    const type = async (e: Record<string, unknown>) => { await z.call("type.define", { title: String(e.name), states: [], ...e }); await z.call("type.accept", { name: e.name }); };
    const F = (name: string, a: string, x: Record<string, unknown> = {}) => ({ name, title: name, type: a, ...x });
    await type({ name: "r", fields: [F("gross", "number")] });
    await type({ name: "z", fields: [F("r", "reference", { to: "r" }), F("amount", "number")] });
    await type({ name: "r", fields: [F("gross", "number"), F("open", "computed", { formula: { minus: [{ field: "gross" }, { sum: { type: "z", via: "r", field: "amount" } }] } })] });
    await type({ name: "m", fields: [] });
    await type({ name: "p", fields: [F("m", "reference", { to: "m" }), F("r", "reference", { to: "r" })] });
    await type({ name: "m", fields: [F("open_ones", "computed", { formula: { count: { type: "p", via: "m", where: { type: "field", object: "r", field: "open", is: "greater", value: 0 } } } })] });
    const fresh = async (a: string, values: object) => ((await z.call("object.create", { type: a, values })) as { object: { id: string } }).object.id;
    const r1 = await fresh("r", { gross: 100 }); const r2 = await fresh("r", { gross: 50 }); const m = await fresh("m", {});
    await fresh("p", { m, r: r1 }); await fresh("p", { m, r: r2 }); await fresh("z", { r: r2, amount: 50 });
    const open_ones = async () => ((await z.call("object.get", { type: "m", id: m })) as { object: { values: { open_ones: number } } }).object.values.open_ones;
    expect(await open_ones()).toBe(1);
    await type({ name: "m", fields: [F("open_ones", "computed", { formula: { count: { type: "p", via: "m", where: { type: "field", object: "r", field: "open", is: "greater", value: 0 } } } })] });
    expect(await open_ones()).toBe(1);
    const r3 = await fresh("r", { gross: 165.38 }); await fresh("z", { r: r3, amount: 25.52 });
    expect(((await z.call("object.get", { type: "r", id: r3 })) as { object: { values: { open: number } } }).object.values.open).toBe(139.86);
    const r4 = await fresh("r", { gross: 91423860.18 }); await fresh("z", { r: r4, amount: 2969498.35 });
    expect(((await z.call("object.get", { type: "r", id: r4 })) as { object: { values: { open: number } } }).object.values.open).toBe(88454361.83);
    const r5 = await fresh("r", { gross: 300 }); for (let i = 0; i < 1000; i++) await fresh("z", { r: r5, amount: 0.3 });
    expect(((await z.call("object.get", { type: "r", id: r5 })) as { object: { values: { open: number } } }).object.values.open).toBe(0);
    await type({ name: "q", fields: [F("quantity", "number"), F("price", "number"), F("discount", "number"), F("amount", "computed", { formula: { times: [{ field: "quantity" }, { field: "price" }, { minus: [{ number: 1 }, { times: [{ field: "discount" }, { number: 0.01 }] }] }] } })] });
    const amount = async (w: object) => ((await z.call("object.get", { type: "q", id: await fresh("q", w) })) as { object: { values: { amount: number } } }).object.values.amount;
    expect(await amount({ quantity: 1, price: 1.5, discount: 33 })).toBe(1.005);
    expect(await amount({ quantity: 2, price: 9.99, discount: 10 })).toBe(17.982);
    expect(await amount({ quantity: -3, price: 0.1 })).toBe(-0.3);
    await expect(z.call("type.define", { name: "q2", title: "q2", fields: [F("quantity", "number"), F("b", "computed", { formula: { times: [{ field: "quantity" }, { field: "missing" }] } })] })).rejects.toThrow("field missing of type q2");
    await expect(z.call("type.define", { name: "q2", title: "q2", fields: [F("name", "text"), F("b", "computed", { formula: { field: "name" } })] })).rejects.toThrow("field name of type q2");
    await z.call("type.define", { name: "inv", title: "inv", states: [{ name: "there", title: "there" }, { name: "gone", title: "gone" }], initial: "there", fields: [F("supplier", "text"), F("ref_no", "text"),
      F("duplicates", "computed", { formula: { count: { type: "inv", equals: ["supplier", "ref_no"], where: { type: "field", object: "inv", field: "state", is: "equals", value: "there" } } } })] }); await z.call("type.accept", { name: "inv" });
    await z.call("logic.apply", { source: "test", entries: [{ kind: "rule", rule: { code: "inv-once", message: "once per supplier and number", origin: "test", actions: ["inv.there", "inv.updated"], condition: { type: "field", object: "inv", field: "duplicates", is: "equals", value: 0 } }, by: "person", reason: "test", at: "2026-12-15T00:00:00Z" }] });
    const e1 = ((await z.call("object.create", { type: "inv", values: { supplier: "L", ref_no: "7" } })) as { object: { id: string; revision: number } }).object;
    await expect(z.call("object.create", { type: "inv", values: { supplier: "L", ref_no: "7" } })).rejects.toThrow("once per supplier and number");
    await expect(z.call("object.create", { type: "inv", values: { supplier: " L", ref_no: "7 " } })).rejects.toThrow("once per supplier and number");
    await z.call("object.create", { type: "inv", values: { supplier: "T", ref_no: "9\t" } });
    await expect(z.call("object.create", { type: "inv", values: { supplier: "T", ref_no: "9" } })).rejects.toThrow("once per supplier and number");
    await expect(z.call("object.create", { type: "inv", values: { supplier: "T", ref_no: "9 " } })).rejects.toThrow("once per supplier and number");
    const e2 = ((await z.call("object.create", { type: "inv", values: { supplier: "L", ref_no: "8" } })) as { object: { id: string; revision: number } }).object;
    await expect(z.call("object.update", { type: "inv", id: e2.id, expected_revision: e2.revision, values: { ref_no: "7" } })).rejects.toThrow("once per supplier and number");
    await z.call("object.update", { type: "inv", id: e1.id, expected_revision: e1.revision, state: "gone" });
    await expect(z.call("object.create", { type: "inv", values: { supplier: "L", ref_no: "7" } })).resolves.toBeTruthy();
    await expect(z.call("object.create", { type: "inv", values: { supplier: "L" } })).resolves.toBeTruthy();
    await expect(z.call("object.create", { type: "inv", values: { supplier: "L" } })).resolves.toBeTruthy();
    await expect(z.call("type.define", { name: "inv2", title: "inv2", fields: [F("a", "text"), F("d", "computed", { formula: { count: { type: "inv2", equals: ["missing"] } } })] })).rejects.toThrow("equals names the field missing");
    await z.call("type.define", { name: "q", title: "q", states: [{ name: "there", title: "there" }], initial: "there", fields: [F("quantity", "number"), F("price", "number"), F("amount", "computed", { formula: { times: [{ field: "quantity" }, { field: "price" }] } })] }); await z.call("type.accept", { name: "q" });
    await z.call("logic.apply", { source: "test", entries: [{ kind: "rule", rule: { code: "q-at-most-100", message: "at most 100", origin: "test", actions: ["q.there"], condition: { type: "not", part: { type: "field", object: "q", field: "amount", is: "greater", value: 100 } } }, by: "person", reason: "test", at: "2026-12-15T00:00:00Z" }] });
    await expect(z.call("object.create", { type: "q", values: { quantity: 3, price: 40 } })).rejects.toThrow("at most 100 (q \"q (new)\": amount = 120)");
    await expect(z.call("object.create", { type: "q", values: { quantity: 2, price: 40 } })).resolves.toBeTruthy();
    const r6 = await fresh("r", { gross: 2e21 });
    await expect(z.call("object.get", { type: "r", id: r6 })).rejects.toThrow("too large to compute with");
    await expect(z.call("type.define", { name: "r", title: "r", states: [], fields: [F("gross", "number"), F("open", "computed", { formula: { count: { type: "z", via: "r", where: { type: "field", object: "r", field: "open", is: "greater", value: 0 } } } })] })).rejects.toThrow("in a cycle");
  });
  it("a plain value change runs <type>.updated; rules on it see the old state with the new values", async () => {
    await runCommands(db, readCommands(COMMANDS));
    const z = connect(async () => db, "test");
    const revision = async (id: string) => ((await z.call("object.get", { type: "a", id })) as { object: { revision: number } }).object.revision;
    const updateObject = async (id: string, e: Record<string, unknown>) => z.call("object.update", { type: "a", id, expected_revision: await revision(id), ...e }).then(() => null, (f: Error & { status?: number }) => [f.status, f.message]);
    expect(await updateObject("a-1", { values: { t: "two" } })).toBeNull();
    await z.call("logic.apply", { source: "test", entries: [{ kind: "rule", rule: { code: "change-a-only-in-x", message: "a changes only in x",
      origin: "test", actions: ["a.updated"], condition: { type: "field", object: "a", field: "state", is: "equals", value: "x" } }, by: "person", reason: "test", at: "2026-12-14T00:00:00Z" }] });
    expect(await updateObject("a-1", { values: { t: "three" } })).toEqual([400, "a changes only in x (a \"a a-1\": state = y)"]);
    expect(await updateObject("a-1", { state: "x" })).toBeNull();
    expect(await updateObject("a-1", { values: { t: "three" } })).toBeNull();
    expect(await updateObject("a-1", { values: { t: "four" }, state: "y" })).toBeNull();
    expect(await updateObject("a-1", { values: { t: "five" }, state: "x" })).toEqual([400, "a changes only in x (a \"a a-1\": state = y)"]);
    await expect(z.call("type.define", { name: "c", title: "C", fields: [], states: [{ name: "updated", title: "G" }] })).rejects.toThrow("updated is the action of a value change and not a state");
  });
  it("more than nine revisions: object.get, object.list and the history follow the number, not its text", async () => {
    await runCommands(db, readCommands(COMMANDS));
    const z = connect(async () => db);
    for (let i = 0; i < 10; i++) {
      const s = ((await z.call("object.get", { type: "a", id: "a-1" })) as { object: { revision: number } }).object.revision;
      await z.call("object.update", { type: "a", id: "a-1", expected_revision: s, values: { t: `t${i}` } });
    }
    const l = (await z.call("object.get", { type: "a", id: "a-1", history: true })) as { object: { values: { t: string }; revision: number }; history: { revision: number }[] };
    expect(l.object.values.t).toBe("t9");
    expect(l.history.map((v) => v.revision)).toEqual([...l.history.map((v) => v.revision)].sort((x, y) => x - y));
    expect(((await z.call("object.list", { type: "a" })) as { objects: { values: { t: string } }[] }).objects[0]!.values.t).toBe("t9");
  });
  it("a count with where on the state counts the same when read and when listed, ignoring case", async () => {
    const z = connect(async () => db, "test");
    const type = async (e: Record<string, unknown>) => { await z.call("type.define", { title: String(e.name), states: [], ...e }); await z.call("type.accept", { name: e.name }); };
    const F = (name: string, a: string, x: Record<string, unknown> = {}) => ({ name, title: name, type: a, ...x });
    await type({ name: "k", fields: [F("t", "text")] });
    await type({ name: "b", fields: [F("k", "reference", { to: "k" })], states: [{ name: "draft", title: "E" }, { name: "fixed", title: "F" }, { name: "gone", title: "W" }], initial: "draft" });
    const notDraft = { type: "not", part: { type: "field", object: "b", field: "state", is: "equals", value: "DRAFT" } };
    const where = { type: "and", parts: [notDraft, { type: "or", parts: [{ type: "field", object: "b", field: "state", is: "not_equals", value: "gone" }, { type: "not", part: { type: "object", object: "b" } }] }] };
    const whereAlso = { type: "and", parts: [notDraft, { type: "or", parts: [{ type: "field", object: "b", field: "state", is: "not_equals", value: "gone" }, { type: "object", object: "c" }] }] };
    await type({ name: "c", fields: [] });
    await type({ name: "k", fields: [F("t", "text"), F("taken", "computed", { formula: { count: { type: "b", via: "k", where } } }),
      F("also", "computed", { formula: { count: { type: "b", via: "k", where: whereAlso } } }), F("all", "computed", { formula: { count: { type: "b", via: "k" } } })] });
    const fresh = async (a: string, values: object) => ((await z.call("object.create", { type: a, values })) as { object: { id: string } }).object.id;
    const k1 = await fresh("k", { t: "1" }); const k2 = await fresh("k", { t: "2" });
    for (const [k, state] of [[k1, "fixed"], [k1, "fixed"], [k1, "gone"], [k1, null], [k2, "fixed"]] as const) {
      const b = await fresh("b", { k });
      if (state) await z.call("object.update", { type: "b", id: b, expected_revision: ((await z.call("object.get", { type: "b", id: b })) as { object: { revision: number } }).object.revision, state });
    }
    const read = async (id: string) => ((await z.call("object.get", { type: "k", id })) as { object: { values: Record<string, number> } }).object.values;
    expect(await read(k1)).toMatchObject({ taken: 2, also: 2, all: 4 });
    expect(await read(k2)).toMatchObject({ taken: 1, also: 1, all: 1 });
    const list = (await z.call("object.list", { type: "k" })) as { objects: { values: Record<string, number> }[] };
    expect(list.objects.map((x) => [x.values.taken, x.values.also, x.values.all])).toEqual([[2, 2, 4], [1, 1, 1]]);
  });
  it("objects are append-only: no update or delete in the table", async () => {
    await runCommands(db, readCommands(COMMANDS));
    await expect(db.query("UPDATE object_revision SET state = 'x'")).rejects.toThrow(/append-only/);
    await expect(db.query("DELETE FROM object_revision")).rejects.toThrow(/append-only/);
  });
});

describe("The way to what does not exist yet", () => {
  it("is named by type.define and flow.define, and in the answer to an unknown type or action", async () => {
    const description = (n: string) => String(TOOLS.find((w) => w.name === n)?.description);
    expect(description("type.define").startsWith(NEW_TYPE)).toBe(true);
    expect(NEW_TYPE).toMatch(/without commitment and with the fields you think are right/);
    expect(description("flow.define")).toMatch(/^If a flow does not exist yet, it is created here\./);
    const z = connect(async () => db);
    await expect(z.call("object.list", { type: "unicorn" })).rejects.toThrow(NEW_TYPE);
    await expect(z.call("logic.link", { on: "chat-message", action: "unicorn.create" })).rejects.toThrow(NEW_ACTION);
  });
});
