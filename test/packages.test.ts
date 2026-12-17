import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { openDb, type Db } from "../src/db.js";
import { setup } from "../src/schema.js";
import { effective, install, list, setSetting, settings, switchPackage } from "../src/packages.js";
import { write } from "../src/log.js";

let empty: Db;

let db: Db;

beforeAll(async () => { empty = await openDb("pglite:memory"); await setup(empty); }, 60_000);

beforeEach(async () => { await empty.query("DROP SCHEMA public CASCADE"); await empty.query("CREATE SCHEMA public"); await setup(empty); db = { ...empty, close: async () => {} }; });

afterAll(async () => { await empty.close(); });

const relationOf = (id: string) => ({ kind: "relation", relation: { id, on: "shipping-notice-received", via: "document", to: "delivery", sentence: "s" } });

const SHIPPING = { package: "shipping", origin: "example", entries: [relationOf("v1"), relationOf("v2")], layout: { menu: [{ id: "shipping", ordering: 3 }] } };

const INVOICE_RULES = { package: "formula", origin: "Maria", entries: [{ kind: "default", default: { id: "payment_method", value: "formula" } }] };

describe("Logic packages", () => {
  it("install: a version never changes, the same content is already_there; nothing is enabled afterwards", async () => {
    expect(await install(db, { version: "1.0", title: "Shipping", content: SHIPPING, manifest: { requires: [{ package: "formula", after: "1.0" }] } }, "shell")).toEqual({ package: "shipping", version: "1.0", already_there: false });
    expect(await install(db, { version: "1.0", title: "Shipping", content: { ...SHIPPING }, manifest: { requires: [{ after: "1.0", package: "formula" }] } }, "shell")).toMatchObject({ already_there: true });
    await expect(install(db, { version: "1.0", content: { ...SHIPPING, entries: [] } }, "shell")).rejects.toMatchObject({ field: "version" });
    expect((await install(db, { version: "1.1", content: { ...SHIPPING, entries: [relationOf("v1")] } }, "shell")).already_there).toBe(false);
    expect(await list(db)).toEqual({ packages: [{ package: "shipping", title: null, versions: ["1.0", "1.1"], on: false, version: null }] });
  }, 60_000);
  it("without content: package without logic, the content is created; package has to match content", async () => {
    expect(await install(db, { package: "warehouse", version: "1.0", manifest: { requires: [] } }, "shell")).toEqual({ package: "warehouse", version: "1.0", already_there: false });
    expect((await install(db, { package: "warehouse", version: "1.0", manifest: { requires: [] } }, "shell")).already_there).toBe(true);
    await switchPackage(db, { package: "warehouse", version: "1.0" }, true, "shell");
    const g = await effective(db, {});
    expect(g.packages).toEqual([{ package: "warehouse", version: "1.0", origin: "Package warehouse without logic", layout: null }]);
    expect(g.standard).toEqual([]);
    await expect(install(db, { version: "1.0" }, "shell")).rejects.toMatchObject({ field: "package" });
    await expect(install(db, { package: "warehouse", version: "2.0", content: SHIPPING }, "shell")).rejects.toMatchObject({ field: "package" });
    expect((await install(db, { package: "shipping", version: "1.0", content: SHIPPING }, "shell")).already_there).toBe(false);
  });
  it("shape of the content", async () => {
    await expect(install(db, { content: SHIPPING }, "x")).rejects.toMatchObject({ field: "version" });
    await expect(install(db, { version: "1", content: { ...SHIPPING, package: "Shipping X" } }, "x")).rejects.toMatchObject({ field: "content.package" });
    await expect(install(db, { version: "1", content: { ...SHIPPING, origin: "" } }, "x")).rejects.toMatchObject({ field: "content.origin" });
    await expect(install(db, { version: "1", content: { ...SHIPPING, entries: [{ id: 1 }] } }, "x")).rejects.toMatchObject({ field: "content.entries[0].kind" });
    await expect(switchPackage(db, { package: "shipping", version: "9" }, true, "x")).rejects.toMatchObject({ field: "version" });
  });
  it("in effect: logic of enabled packages by name before your own", async () => {
    await install(db, { version: "1.0", content: SHIPPING }, "shell");
    await install(db, { version: "1.1", content: { ...SHIPPING, entries: [relationOf("v3")] } }, "shell");
    await install(db, { version: "1.0", content: INVOICE_RULES }, "shell");
    await switchPackage(db, { package: "shipping", version: "1.0" }, true, "alex");
    await switchPackage(db, { package: "formula", version: "1.0" }, true, "alex");
    await write(db, { expected_seq: 0, content: { kind: "reverted", id: "v1", by: "maria", reason: "g", at: "t" } }, "shell");
    await write(db, { expected_seq: 1, content: { kind: "created", event: { id: "x" }, at: "t2" } }, "shell");
    const g = await effective(db, {});
    expect(g.logic).toBe("standard");
    expect(g.standard.map((s) => [s.package, s.package_version, (s.content as any).relation?.id ?? (s.content as any).default.id])).toEqual([["formula", "1.0", "payment_method"], ["shipping", "1.0", "v1"], ["shipping", "1.0", "v2"]]);
    expect(g.own.map((e) => e.seq)).toEqual([1, 2]);
    expect(g.packages.find((p) => p.package === "shipping")).toEqual({ package: "shipping", version: "1.0", origin: SHIPPING.origin, layout: SHIPPING.layout });
    expect(g.revision).toBe(2);
    expect((await effective(db, { until: 1 })).own.map((e) => e.seq)).toEqual([1]);
    await switchPackage(db, { package: "shipping", version: "1.1" }, true, "alex");
    expect((await effective(db, {})).standard.map((s) => s.package_version)).toEqual(["1.0", "1.1"]);
    await switchPackage(db, { package: "formula" }, false, "alex");
    expect((await effective(db, {})).standard.map((s) => s.package)).toEqual(["shipping"]);
    expect((await list(db)).packages.find((p) => p.package === "formula")).toMatchObject({ on: false, version: "1.0" });
    await setSetting(db, { key: "logic", value: "only-logged" }, "alex");
    expect(await settings(db)).toEqual({ logic: "only-logged" });
    const n = await effective(db, {});
    expect([n.logic, n.standard.length, n.own.length, n.packages.length]).toEqual(["only-logged", 0, 2, 1]);
    await setSetting(db, { key: "logic", value: null }, "alex");
    expect((await effective(db, {})).standard.length).toBe(1);
  });
  it("packages, states and settings are append-only", async () => {
    await install(db, { version: "1.0", content: SHIPPING }, "shell");
    await switchPackage(db, { package: "shipping", version: "1.0" }, true, "alex");
    await setSetting(db, { key: "logic", value: "only-logged" }, "alex");
    for (const t of ["logic_package", "logic_package_state", "logic_setting"]) {
      await expect(db.query(`DELETE FROM ${t}`)).rejects.toThrow(/append-only/);
      await expect(db.query(`TRUNCATE ${t}`)).rejects.toThrow(/append-only/);
    }
    await expect(db.query("UPDATE logic_package SET title = 'x'")).rejects.toThrow(/append-only/);
  });
  it("a package from a file can be installed", async () => {
    const { readFileSync, existsSync } = await import("node:fs");
    const file = new URL("../package-logic/shipping.json", import.meta.url).pathname;
    if (!existsSync(file)) return;
    const content = JSON.parse(readFileSync(file, "utf8"));
    expect((await install(db, { version: "1.0", content }, "shell")).already_there).toBe(false);
    await switchPackage(db, { package: content.package, version: "1.0" }, true, "shell");
    expect((await effective(db, {})).standard.map((s) => s.content)).toEqual(content.entries);
  });
  it("more than nine switches: the last one is in effect (by number, not sorted as text)", async () => {
    await install(db, { package: "warehouse", version: "1.0", manifest: { requires: [] } }, "shell");
    for (let i = 0; i < 11; i++) await switchPackage(db, { package: "warehouse", version: "1.0" }, i % 2 === 0, "shell");
    expect((await list(db)).packages.find((p: { package: string }) => p.package === "warehouse")).toMatchObject({ on: true });
    await switchPackage(db, { package: "warehouse", version: "1.0" }, false, "shell");
    expect((await list(db)).packages.find((p: { package: string }) => p.package === "warehouse")).toMatchObject({ on: false });
  });
});
