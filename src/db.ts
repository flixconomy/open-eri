/** Opens the database: PGlite in memory or in a folder, or Postgres. Both look the same to the engine. */
import { PGlite } from "@electric-sql/pglite";
import postgres from "postgres";

export interface Db {
  query<T = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<T[]>;
  transaction<T>(fn: (db: Db) => Promise<T>): Promise<T>;
  close(): Promise<void>;
  outside?: Db;
}

const INSTANCE = /^[a-z][a-z0-9-]{1,30}$/;

export function databaseName(instance: string): string {
  if (!INSTANCE.test(instance)) throw new Error(`ERI_INSTANCE "${instance}" does not match ${INSTANCE}`);
  return `eri_${instance.replace(/-/g, "_")}`;
}

export function checkDatabase(url: string, instance: string | undefined): void {
  if (!instance) throw new Error("ERI_INSTANCE is missing: without an instance the engine does not start on Postgres.");
  const wanted = databaseName(instance);
  const is = new URL(url).pathname.replace(/^\//, "");
  if (is !== wanted) throw new Error(`The database is named ${is || "(empty)"}, for instance ${instance} it has to be ${wanted}.`);
}

function fromPglite(pg: PGlite): Db {
  const db: Db = {
    async query(sql, values = []) { return (await pg.query(sql, values)).rows as never[]; },
    async transaction(fn) {
      return pg.transaction(async (tx) => fn({
        async query(sql, values = []) { return (await tx.query(sql, values)).rows as never[]; },
        transaction: () => { throw new Error("Technical: no nested transaction"); },
        close: async () => {},
        outside: db,
      }));
    },
    async close() { await pg.close(); },
  };
  return db;
}

function fromPostgres(sql: postgres.Sql): Db {
  const given = (s: postgres.Sql | postgres.TransactionSql, outside?: Db): Db => {
    const db: Db = {
      async query(text, values = []) { return (await s.unsafe(text, values as never[])) as never[]; },
      transaction: (fn) => (s as postgres.Sql).begin((tx) => fn(given(tx, db))) as never,
      close: async () => { await (s as postgres.Sql).end(); },
      ...(outside ? { outside } : {}),
    };
    return db;
  };
  return given(sql);
}

const PGLITE = new Map<string, Db>();

/** Opens "pglite:memory", "pglite:<folder>" or a Postgres address. */
export async function openDb(target: string, instance = process.env.ERI_INSTANCE): Promise<Db> {
  if (target.startsWith("pglite:")) {
    const place = target.slice("pglite:".length);
    if (place === "memory") return fromPglite(new PGlite());
    const da = PGLITE.get(place);
    if (da) return da;
    const db = fromPglite(new PGlite(place));
    const shut = db.close;
    db.close = async () => { PGLITE.delete(place); await shut(); };
    PGLITE.set(place, db);
    return db;
  }
  if (target.startsWith("postgres://") || target.startsWith("postgresql://")) {
    checkDatabase(target, instance);
    return fromPostgres(postgres(target, { max: 4 }));
  }
  throw new Error("The database is \"pglite:<folder>\", \"pglite:memory\" or a Postgres address.");
}
