/** Logic packages and settings: install, enable, disable, read and write. */
import { FieldError, entriesUntil, hashOf, revertedSeqs, type Entry } from "./log.js";
import { type Db } from "./db.js";

const text = (w: unknown) => (typeof w === "string" && w.trim() ? w.trim() : null);

const object = (w: unknown): w is Record<string, unknown> => !!w && typeof w === "object" && !Array.isArray(w);

const NAME = /^[a-z][a-z0-9-]{0,40}$/;

function checkContent(content: unknown) {
  if (!object(content)) throw new FieldError("content", "content is {package, origin, entries, layout?}");
  const package_ = text(content.package);
  if (!package_ || !NAME.test(package_)) throw new FieldError("content.package", "content.package is the name of the package (lower case, with hyphens)");
  if (!text(content.origin)) throw new FieldError("content.origin", "content.origin says where the package logic comes from");
  if (!Array.isArray(content.entries)) throw new FieldError("content.entries", "content.entries is a list");
  content.entries.forEach((e, i) => { if (!object(e) || !text(e.kind)) throw new FieldError(`content.entries[${i}].kind`, `content.entries[${i}] needs kind`); });
  if (content.layout !== undefined && !object(content.layout) && !Array.isArray(content.layout)) throw new FieldError("content.layout", "content.layout is an object or a list");
  return { package: package_, content };
}

export async function install(db: Db, e: { package?: unknown; version?: unknown; title?: unknown; content?: unknown; manifest?: unknown }, who: string) {
  const version = text(e.version);
  if (!version) throw new FieldError("version", "version is required, e.g. 1.0");
  const name = text(e.package);
  if (e.content === undefined || e.content === null) {
    if (!name) throw new FieldError("package", "package is required when content is missing (package without logic)");
  }
  const { package: package_, content } = checkContent(e.content ?? { package: name, origin: `Package ${name} without logic`, entries: [] });
  if (name && name !== package_) throw new FieldError("package", `package ${name} does not match content.package ${package_}`);
  if (e.manifest !== undefined && !object(e.manifest)) throw new FieldError("manifest", "manifest is an object");
  const hash = hashOf({ content, manifest: e.manifest ?? null });
  return db.transaction(async (tx) => {
    const [da] = await tx.query<{ hash: string }>("SELECT hash FROM logic_package WHERE package = $1 AND version = $2", [package_, version]);
    if (da) {
      if (da.hash !== hash) throw new FieldError("version", `Package ${package_} ${version} already exists with different content; a version never changes, please use a new version`);
      return { package: package_, version, already_there: true };
    }
    await tx.query(
      "INSERT INTO logic_package (package, version, title, content, content_text, manifest, hash, recorded_by) VALUES ($1, $2, $3, $4::text::jsonb, $5::text, $6::text, $7, $8)",
      [package_, version, text(e.title), JSON.stringify(content), JSON.stringify(content), e.manifest === undefined ? null : JSON.stringify(e.manifest), hash, who],
    );
    return { package: package_, version, already_there: false };
  });
}

async function lastPackageState(db: Db) {
  const gone = [...(await revertedSeqs(db)).package];
  const lines = await db.query<{ package: string; version: string | null; on: boolean; seq: string }>(
    "SELECT DISTINCT ON (package) package, version, \"on\", seq::text AS seq FROM logic_package_state WHERE NOT (seq = ANY($1::bigint[])) ORDER BY package, logic_package_state.seq DESC", [gone]);
  return new Map(lines.map((z) => [z.package, { ...z, seq: Number(z.seq) }]));
}

export async function switchPackage(db: Db, e: { package?: unknown; version?: unknown; reason?: unknown }, on: boolean, who: string) {
  const package_ = text(e.package);
  if (!package_) throw new FieldError("package", "package is required");
  let version = text(e.version);
  if (on) {
    if (!version) throw new FieldError("version", "version is required to enable a package");
    const [da] = await db.query("SELECT 1 FROM logic_package WHERE package = $1 AND version = $2", [package_, version]);
    if (!da) throw new FieldError("version", `Package ${package_} ${version} is not installed (logic.package.install)`);
  } else {
    version = (await lastPackageState(db)).get(package_)?.version ?? null;
  }
  const [r] = await db.query<{ seq: string }>(
    "INSERT INTO logic_package_state (package, version, \"on\", reason, by) VALUES ($1, $2, $3, $4, $5) RETURNING seq::text AS seq",
    [package_, version, on, text(e.reason), who]);
  return { package: package_, version, on, seq: Number(r!.seq) };
}

export async function list(db: Db) {
  const versions = await db.query<{ package: string; version: string; title: string | null }>("SELECT package, version, title FROM logic_package ORDER BY package, recorded");
  const revision = await lastPackageState(db);
  const names = [...new Set([...versions.map((v) => v.package), ...revision.keys()])].sort();
  return {
    packages: names.map((p) => ({
      package: p,
      title: versions.filter((v) => v.package === p).at(-1)?.title ?? null,
      versions: versions.filter((v) => v.package === p).map((v) => v.version),
      on: revision.get(p)?.on ?? false,
      version: revision.get(p)?.version ?? null,
    })),
  };
}

export async function setSetting(db: Db, e: { key?: unknown; value?: unknown; reason?: unknown }, who: string) {
  const s = text(e.key);
  if (!s) throw new FieldError("key", "key is required, e.g. logic");
  if (e.value === undefined) throw new FieldError("value", "value is required (null takes the setting back)");
  const [r] = await db.query<{ seq: string }>("INSERT INTO logic_setting (key, value, reason, by) VALUES ($1, $2::text::jsonb, $3, $4) RETURNING seq::text AS seq",
    [s, JSON.stringify(e.value), text(e.reason), who]);
  return { seq: Number(r!.seq) };
}

export async function settings(db: Db): Promise<Record<string, unknown>> {
  const gone = [...(await revertedSeqs(db)).setting];
  const z = await db.query<{ key: string; value: unknown }>("SELECT DISTINCT ON (key) key, value FROM logic_setting WHERE NOT (seq = ANY($1::bigint[])) ORDER BY key, seq DESC", [gone]);
  return Object.fromEntries(z.filter((x) => x.value !== null).map((x) => [x.key, x.value]));
}

export async function effective(db: Db, e: { until?: unknown }) {
  const own = await entriesUntil(db, e.until);
  const stored_settings = await settings(db);
  const onlyLogged = stored_settings.logic === "only-logged";
  const on = [...(await lastPackageState(db)).values()].filter((s) => s.on && s.version).sort((a, b) => a.package.localeCompare(b.package));
  const packages: { package: string; version: string; origin: string; layout: unknown }[] = [];
  const standard: { package: string; package_version: string; content: Record<string, unknown> }[] = [];
  for (const s of on) {
    const [p] = await db.query<{ content_text: string }>("SELECT content_text FROM logic_package WHERE package = $1 AND version = $2", [s.package, s.version]);
    if (!p) continue;
    const i = JSON.parse(p.content_text) as { origin: string; entries: Record<string, unknown>[]; layout?: unknown };
    packages.push({ package: s.package, version: s.version!, origin: i.origin, layout: i.layout ?? null });
    if (!onlyLogged) for (const x of i.entries) standard.push({ package: s.package, package_version: s.version!, content: x });
  }
  return { logic: onlyLogged ? "only-logged" : "standard", packages, standard, own: own.entries, revision: own.revision, package_revision: Math.max(0, ...on.map((s) => s.seq)) };
}

type PackageEntry = Entry;
