import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { openDb, type Db } from "../src/db.js";
import { setup } from "../src/schema.js";
import { connect } from "../src/engine.js";

let empty: Db;

let db: Db;

beforeAll(async () => { empty = await openDb("pglite:memory"); await setup(empty); }, 60_000);

beforeEach(async () => { await empty.query("DROP SCHEMA public CASCADE"); await empty.query("CREATE SCHEMA public"); await setup(empty); db = { ...empty, close: async () => {} }; });

afterAll(async () => { await empty.close(); });

const z = () => connect(async () => db, "trial");

const type = async (e: Record<string, unknown>) => { await z().call("type.define", e); await z().call("type.accept", { name: e.name }); };

const Z = [{ name: "e", title: "Draft", initial: true }, { name: "f", title: "Fixed" }];

async function prepare() {
  await type({ name: "k", title: "Cycle", fields: [{ name: "start", title: "Start", type: "number" }, { name: "days", title: "Days", type: "number" }] });
  const document = (fields: unknown[]) => type({ name: "b", title: "Document", initial: "e", states: Z, fields: [
    { name: "cycle", title: "Cycle", type: "reference", to: "k" }, ...fields] });
  await document([{ name: "seq", title: "Reference", type: "number" }]);
  await type({ name: "k", title: "Cycle", fields: [{ name: "start", title: "Start", type: "number" }, { name: "days", title: "Days", type: "number" },
    { name: "taken", title: "Assigned", type: "computed", formula: { count: { type: "b", via: "cycle", where: { type: "field", object: "b", field: "seq", is: "set" } } } },
    { name: "next_one", title: "Next", type: "computed", formula: { minus: [{ field: "start" }, { times: [{ field: "taken" }, { number: -1 }] }] } }] });
  await document([
    { name: "date", title: "Date", type: "date", default: { when: ["f"], value: { today: true } } },
    { name: "seq", title: "Reference", type: "number", required: true, default: { when: ["f"], value: { via: "cycle", field: "next_one" } } },
    { name: "due", title: "Due", type: "date", default: { when: ["f"], value: { date: "date", plus_days: { field: "deadline" } } } },
    { name: "deadline", title: "Deadline", type: "number", default: { when: ["create"], value: { via: "cycle", field: "days" } } },
  ]);
  return ((await z().call("object.create", { type: "k", values: { start: 100, days: 14 } })) as { object: { id: string } }).object.id;
}

describe("field.default", () => {
  it("fills empty fields on create and on change, in the order of the definition; a given value stays", async () => {
    const k = await prepare();
    const a = (await z().call("object.create", { type: "b", values: { cycle: k }, state: "e" }).catch(() => null));
    expect(a).toBeNull();
    const today = new Date().toLocaleDateString("sv-SE", { timeZone: "UTC" });
    const f = (await z().call("object.create", { type: "b", values: { cycle: k }, state: "f" })) as { object: { values: Record<string, unknown> } };
    expect(f.object.values).toMatchObject({ seq: 100, date: today, deadline: 14 });
    const wanted = new Date(`${today}T00:00:00Z`); wanted.setUTCDate(wanted.getUTCDate() + 14);
    expect(f.object.values.due).toBe(wanted.toISOString().slice(0, 10));
    const r = (await z().call("object.batch", { steps: [
      { command: "object.create", input: { type: "b", values: { cycle: k }, state: "f" } },
      { command: "object.create", input: { type: "b", values: { cycle: k, seq: 500, date: "2026-01-31" }, state: "f" } },
      { command: "object.create", input: { type: "b", values: { cycle: k }, state: "f" } },
    ] })) as { steps: { object: { values: Record<string, unknown> } }[] };
    expect(r.steps.map((s) => s.object.values.seq)).toEqual([101, 500, 103]);
    expect(r.steps[1]!.object.values.due).toBe("2026-02-14");
  });
  it("on leaving the draft: only then number and date; without a reference the field stays empty and required applies", async () => {
    const k = await prepare();
    await type({ name: "b2", title: "Document 2", initial: "e", states: Z, fields: [
      { name: "cycle", title: "Cycle", type: "reference", to: "k" },
      { name: "seq", title: "Reference", type: "number", default: { when: ["f"], value: { via: "cycle", field: "start" } } }] });
    const e = (await z().call("object.create", { type: "b2", values: {} })) as { object: { id: string; revision: number; values: Record<string, unknown> } };
    expect(e.object.values.seq).toBeUndefined();
    const f = (await z().call("object.update", { type: "b2", id: e.object.id, expected_revision: e.object.revision, values: { cycle: k }, state: "f" })) as { object: { values: Record<string, unknown> } };
    expect(f.object.values.seq).toBe(100);
    const empty = (await z().call("object.create", { type: "b2", values: {}, state: "f" })) as { object: { values: Record<string, unknown> } };
    expect(empty.object.values.seq).toBeUndefined();
  });
  it("a list of sources: the first with a value applies; a source waits for an own field its default still fills", async () => {
    await type({ name: "u", title: "Company", fields: [{ name: "target", title: "Target", type: "number" }] });
    await type({ name: "customer_ref", title: "Customer", fields: [{ name: "target", title: "Target", type: "number" }] });
    await type({ name: "r", title: "Formula", fields: [
      { name: "due", title: "Due", type: "date", default: { when: ["create"], value: [{ date: "date", plus_days: { field: "target" } }, { date: "date", plus_days: 14 }] } },
      { name: "target", title: "Target", type: "number", default: { when: ["create"], value: [{ via: "customer", field: "target" }, { via: "company", field: "target" }] } },
      { name: "date", title: "Date", type: "date" },
      { name: "customer", title: "Customer", type: "reference", to: "customer_ref" },
      { name: "company", title: "Company", type: "reference", to: "u" }] });
    const id = async (a: string, values: object) => ((await z().call("object.create", { type: a, values })) as { object: { id: string } }).object.id;
    const u = await id("u", { target: 30 }), given = await id("customer_ref", { target: 10 }), without = await id("customer_ref", {}), withoutCustomer = await id("u", {});
    const r = async (values: object) => ((await z().call("object.create", { type: "r", values: { date: "2026-12-01", ...values } })) as { object: { values: Record<string, unknown> } }).object.values;
    expect(await r({ customer: given, company: u })).toMatchObject({ target: 10, due: "2026-12-11" });
    expect(await r({ customer: without, company: u })).toMatchObject({ target: 30, due: "2026-12-31" });
    expect(await r({ customer: without, company: withoutCustomer })).toMatchObject({ due: "2026-12-15" });
    expect((await r({ customer: without, company: withoutCustomer })).target).toBeUndefined();
    expect(await r({ customer: given, company: u, due: "2027-01-01" })).toMatchObject({ due: "2027-01-01" });
    const empty = await z().call("type.define", { name: "x", title: "X", fields: [{ name: "d", title: "D", type: "date", default: { when: ["create"], value: [] } }] }).then(() => null, (f: Error) => f.message);
    expect(empty).toMatch(/at least one/);
  });
  it("what reads a computed field waits until the other defaults it computes with are filled", async () => {
    await type({ name: "s", title: "Sentence", fields: [{ name: "sentence", title: "Sentence", type: "number" }] });
    await type({ name: "r", title: "Formula", fields: [
      { name: "gross", title: "Gross", type: "amount", default: { when: ["create"], value: { field: "wanted" } } },
      { name: "wanted", title: "Wanted", type: "computed", formula: { times: [{ field: "net" }, { field: "factor" }] } },
      { name: "net", title: "Net", type: "amount" },
      { name: "factor", title: "Factor", type: "number", default: { when: ["create"], value: { via: "occurrence", field: "sentence" } } },
      { name: "occurrence", title: "Case", type: "reference", to: "s" }] });
    const s = ((await z().call("object.create", { type: "s", values: { sentence: 2 } })) as { object: { id: string } }).object.id;
    const r = (await z().call("object.create", { type: "r", values: { net: 50, occurrence: s } })) as { object: { values: Record<string, unknown> } };
    expect(r.object.values).toMatchObject({ factor: 2, gross: 100 });
  });
  it("a fallback value comes before the one that computes with it through a computed field", async () => {
    await type({ name: "q", title: "Q", fields: [{ name: "w", title: "W", type: "number" }] });
    await type({ name: "t", title: "T", fields: [
      { name: "s", title: "S", type: "number", default: { when: ["create"], value: { field: "twice" } } },
      { name: "twice", title: "Twice", type: "computed", formula: { times: [{ field: "x" }, { number: 2 }] } },
      { name: "x", title: "X", type: "number", default: { when: ["create"], value: [{ field: "y" }, { field: "d" }] } },
      { name: "y", title: "Y", type: "number", default: { when: ["create"], value: { via: "q", field: "w" } } },
      { name: "d", title: "D", type: "number" },
      { name: "q", title: "Q", type: "reference", to: "q" }] });
    const r = (await z().call("object.create", { type: "t", values: { d: 7 } })) as { object: { values: Record<string, unknown> } };
    expect(r.object.values).toMatchObject({ x: 7, s: 14 });
  });
  it("type.define does not take state and revision as field names", async () => {
    for (const n of ["state", "revision"]) {
      const f = await z().call("type.define", { name: "x", title: "X", fields: [{ name: n, title: "Z", type: "text" }] }).then(() => null, (e: Error) => e.message);
      expect(f).toMatch(/state of the object/);
    }
  });
  it("type.define checks the default: field type, reference field, target field, occasion", async () => {
    await prepare();
    const failure = async (fields: unknown[], states: unknown[] = Z) => z().call("type.define", { name: "x", title: "X", states, fields }).then(() => null, (f: Error) => f.message);
    expect(await failure([{ name: "t", title: "T", type: "text", default: { when: ["create"], value: { today: true } } }])).toMatch(/today only fits into a date field/);
    expect(await failure([{ name: "t", title: "T", type: "number", default: { when: ["create"], value: { via: "t", field: "start" } } }])).toMatch(/not one|no/);
    expect(await failure([{ name: "k", title: "K", type: "reference", to: "k" }, { name: "t", title: "T", type: "text", default: { when: ["create"], value: { via: "k", field: "start" } } }])).toMatch(/does not fit/);
    expect(await failure([{ name: "k", title: "K", type: "reference", to: "k" }, { name: "t", title: "T", type: "number", default: { when: ["create"], value: { via: "k", field: "unicorn" } } }])).toMatch(/does not exist/);
    expect(await failure([{ name: "t", title: "T", type: "date", default: { when: ["gone"], value: { today: true } } }])).toMatch(/gone does not exist/);
    expect(await failure([{ name: "t", title: "T", type: "computed", formula: { number: 1 }, default: { when: ["create"], value: { today: true } } }])).toMatch(/computed field has no default/);
    const fresh = await z().call("type.define", { name: "k", title: "Cycle", fields: [{ name: "start", title: "Start", type: "number" }, { name: "days", title: "Days", type: "text" }] }).then(() => null, (f: Error) => f.message);
    expect(fresh).toMatch(/The default of (seq|deadline) of type b reads from k/);
  });
});
