// Minimal Cloudflare D1 stand-in backed by node:sqlite, with the repo migrations applied.
import { DatabaseSync } from "node:sqlite";
import { readFile, readdir } from "node:fs/promises";

export async function createD1() {
  const db = new DatabaseSync(":memory:");
  // The production crypto report rows were loaded outside migrations.
  db.exec("PRAGMA foreign_keys = OFF");
  const dir = new URL("../migrations/", import.meta.url);
  for (const file of (await readdir(dir)).filter((name) => name.endsWith(".sql")).sort()) {
    db.exec(await readFile(new URL(file, dir), "utf8"));
  }
  const runSync = (sql, params) => ({ meta: { changes: Number(db.prepare(sql).run(...params).changes) } });
  const statement = (sql, params = []) => ({
    bind: (...values) => statement(sql, values.map((value) => value === undefined ? null : value)),
    first: async () => db.prepare(sql).get(...params) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...params) }),
    run: async () => runSync(sql, params),
    runSync: () => runSync(sql, params),
  });
  return {
    raw: db,
    prepare: (sql) => statement(sql),
    batch: async (statements) => {
      db.exec("BEGIN");
      try {
        const results = statements.map((item) => item.runSync());
        db.exec("COMMIT");
        return results;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}
