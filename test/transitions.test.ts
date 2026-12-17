import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { applyEntries } from "../src/log.js";
import { openDb, type Db } from "../src/db.js";
import { setup } from "../src/schema.js";

vi.mock("../src/log.js", async (original) => {
  const actual = await original<typeof import("../src/log.js")>();
  return { ...actual, applyEntries: (async (db, e, who, check) => {
    if (e.source === "type.accept") throw new Error("Trial: writing failed");
    return actual.applyEntries(db, e, who, check);
  }) as typeof actual.applyEntries };
});

let empty: Db;

let db: Db;

beforeAll(async () => { empty = await openDb("pglite:memory"); await setup(empty); }, 60_000);

beforeEach(async () => { await empty.query("DROP SCHEMA public CASCADE"); await empty.query("CREATE SCHEMA public"); await setup(empty); db = { ...empty, close: async () => {} }; });

afterAll(async () => { await empty.close(); });

describe("Transitions after type.accept", () => {
  it("if writing fails, the type is in effect, and the answer says: type accepted, transitions not set, with the reason", async () => {
    const { connect } = await import("../src/engine.js");
    const z = connect(async () => db, "Maria");
    await z.call("type.define", { name: "inspection", title: "Inspection", fields: [], initial: "draft", states: [{ name: "draft", title: "Draft", next: ["done"] }, { name: "done", title: "Done" }] });
    const r = await z.call("type.accept", { name: "inspection" });
    expect(r).toMatchObject({ ok: true, transitions: { not_set: "Type accepted, transitions not set: Trial: writing failed" } });
    const types = ((await z.call("type.list", {})) as { types: { name: string }[] }).types;
    expect(types.map((a) => a.name)).toContain("inspection");
  });
});
