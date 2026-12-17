/** Runs a file of commands, one JSON object per line. */
import { readFileSync } from "node:fs";
import { openDb, type Db } from "./db.js";
import { connect } from "./engine.js";
import { setup } from "./schema.js";

export type Step = { command: string; input?: Record<string, unknown> };

/** Reads commands from text, one JSON object per line. Empty lines and lines starting with # are skipped. */
export function readCommands(text: string): Step[] {
  return text.split("\n").map((z, i) => [z.trim(), i + 1] as const).filter(([z]) => z && !z.startsWith("#")).map(([z, seq]) => {
    let s: unknown;
    try { s = JSON.parse(z); } catch { throw new Error(`Line ${seq}: not JSON`); }
    if (!s || typeof s !== "object" || typeof (s as Step).command !== "string") throw new Error(`Line ${seq}: expected {"command": …, "input": {…}}`);
    return s as Step;
  });
}

/** Runs the commands in order and stops at the first one that fails. */
export async function runCommands(db: Db, steps: Step[], who = "commands") {
  const z = connect(async () => db, who);
  const result: { command: string; answer?: unknown; failure?: string }[] = [];
  for (const s of steps) {
    try { result.push({ command: s.command, answer: await z.call(s.command, s.input ?? {}) }); }
    catch (f) { result.push({ command: s.command, failure: f instanceof Error ? f.message : String(f) }); return { ok: false, result }; }
  }
  return { ok: true, result };
}

if (process.argv[1]?.endsWith("commands.ts")) {
  const [file, target = "pglite:memory"] = process.argv.slice(2);
  if (!file) { console.error("commands.ts <file> [<database>]"); process.exit(2); }
  const db = await openDb(target);
  try {
    await setup(db);
    const r = await runCommands(db, readCommands(readFileSync(file, "utf8")));
    console.log(JSON.stringify(r, null, 1));
    process.exitCode = r.ok ? 0 : 1;
  } finally { await db.close(); }
}
