import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { checkDatabase, databaseName, openDb, type Db } from "../src/db.js";
import { setup } from "../src/schema.js";
import { StaleRevision, applyEntries, entries, hashOf, write } from "../src/log.js";

let empty: Db;

let db: Db;

beforeAll(async () => { empty = await openDb("pglite:memory"); await setup(empty); }, 60_000);

beforeEach(async () => { await empty.query("DROP SCHEMA public CASCADE"); await empty.query("CREATE SCHEMA public"); await setup(empty); db = { ...empty, close: async () => {} }; });

afterAll(async () => { await empty.close(); });

const created = (id: string, at = "2026-12-12T10:00:00Z") => ({ kind: "created", event: { id, title: id }, proposedBy: "ai", checkedBy: "maria", reason: "because", source: "v1", at });

const back = (id: string) => ({ kind: "reverted", id, by: "maria", reason: "wrong", at: "2026-12-12T11:00:00Z" });

describe("Log entries", () => {
  it("appends at the expected revision and reads after a seq; the content stays the line as sent", async () => {
    expect(await entries(db, {})).toEqual({ entries: [], revision: 0, more: false });
    expect(await write(db, { expected_seq: 0, code: "a", content: created("a") }, "shell")).toEqual({ seq: 1, revision: 1, already_there: false });
    expect((await write(db, { expected_seq: 1, code: "a", content: back("a") }, "shell")).seq).toBe(2);
    const r = await entries(db, {});
    expect(r.revision).toBe(2);
    expect(r.entries[0]).toMatchObject({ seq: 1, kind: "created", code: "a", content: created("a"), origin: { by: "ai", checkedBy: "maria", source: "v1" }, recorded_by: "shell" });
    expect(r.entries[1]).toMatchObject({ seq: 2, kind: "reverted", origin: { by: "maria", reason: "wrong", source: null } });
    expect((await entries(db, { after: 1 })).entries.map((e) => e.seq)).toEqual([2]);
    expect(await entries(db, { after: 0, limit: 1 })).toMatchObject({ revision: 2, more: true });
  });
  it("a stale revision is refused and names the current one; the same line twice returns its seq", async () => {
    await write(db, { expected_seq: 0, content: created("a") }, "shell");
    await expect(write(db, { expected_seq: 0, content: created("b") }, "shell")).rejects.toBeInstanceOf(StaleRevision);
    await expect(write(db, { expected_seq: 0, content: created("b") }, "shell")).rejects.toMatchObject({ revision: 1 });
    expect(await write(db, { expected_seq: 0, content: { ...created("a") } }, "shell")).toEqual({ seq: 1, revision: 1, already_there: true });
  });
  it("input: expected_seq, content with kind, after and limit", async () => {
    await expect(write(db, { content: created("a") }, "x")).rejects.toMatchObject({ field: "expected_seq" });
    await expect(write(db, { expected_seq: 0, content: { event: {} } }, "x")).rejects.toMatchObject({ field: "content.kind" });
    await expect(write(db, { expected_seq: 0, content: "x" }, "x")).rejects.toMatchObject({ field: "content" });
    await expect(entries(db, { after: -1 })).rejects.toMatchObject({ field: "after" });
    await expect(entries(db, { limit: 5000 })).rejects.toMatchObject({ field: "limit" });
  });
  it("append-only: the database refuses to update, delete or truncate", async () => {
    await write(db, { expected_seq: 0, content: created("a") }, "shell");
    await expect(db.query("UPDATE logic_entry SET kind = 'x'")).rejects.toThrow(/append-only/);
    await expect(db.query("DELETE FROM logic_entry")).rejects.toThrow(/append-only/);
    await expect(db.query("TRUNCATE logic_entry")).rejects.toThrow(/append-only/);
    expect((await entries(db, {})).revision).toBe(1);
  });
  it("apply: in order, repeatable by hash, one bad line applies nothing", async () => {
    const lines = [created("a"), created("b", "2026-12-12T10:01:00Z"), { code: "a", content: back("a") }];
    expect(await applyEntries(db, { source: "order-to-payment.jsonl", entries: lines }, "shell")).toEqual({ fresh: 3, already_there: 0, revision: 3 });
    expect(await applyEntries(db, { source: "order-to-payment.jsonl", entries: lines }, "shell")).toEqual({ fresh: 0, already_there: 3, revision: 3 });
    const r = await entries(db, {});
    expect(r.entries.map((e) => [e.seq, e.kind, e.code])).toEqual([[1, "created", null], [2, "created", null], [3, "reverted", "a"]]);
    await expect(applyEntries(db, { source: "q", entries: [created("c"), { title: "without kind" }] }, "shell")).rejects.toMatchObject({ field: "entries[1].kind" });
    expect((await entries(db, {})).revision).toBe(3);
    await expect(applyEntries(db, { entries: [] }, "shell")).rejects.toMatchObject({ field: "source" });
  });
  it("content comes back word for word, with the sender's key order", async () => {
    const z = { at: "t", kind: "created", zeta: 1, alpha: { b: 2, a: 1 }, proposedBy: "ai" };
    await write(db, { expected_seq: 0, content: z }, "shell");
    expect(JSON.stringify((await entries(db, {})).entries[0]!.content)).toBe(JSON.stringify(z));
  });
  it("older entries without line return content; the column is added to an existing database", async () => {
    await db.query("INSERT INTO logic_entry (kind, content, hash, recorded_by) VALUES ('created', '{\"kind\":\"created\"}'::jsonb, 'h1', 'old')");
    await setup(db);
    expect((await entries(db, {})).entries[0]).toMatchObject({ seq: 1, content: { kind: "created" } });
  });
  it("the hash does not depend on key order", () => {
    expect(hashOf({ a: 1, b: { c: 2, d: [1, { e: 3, f: 4 }] } })).toBe(hashOf({ b: { d: [1, { f: 4, e: 3 }], c: 2 }, a: 1 }));
    expect(hashOf({ a: [1, 2] })).not.toBe(hashOf({ a: [2, 1] }));
  });
});

describe("Database check", () => {
  it("Postgres only on the database of the instance, eri_<instance>", () => {
    expect(databaseName("e2e-shell")).toBe("eri_e2e_shell");
    expect(() => checkDatabase("postgres://u@h/eri_e2e_shell", "e2e-shell")).not.toThrow();
    expect(() => checkDatabase("postgres://u@h/other_e2e_shell", "e2e-shell")).toThrow(/eri_e2e_shell/);
    expect(() => checkDatabase("postgres://u@h/eri_e2e_shell", undefined)).toThrow(/ERI_INSTANCE/);
    expect(() => databaseName("A b")).toThrow();
  });
});
