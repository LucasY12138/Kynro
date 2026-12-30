import { DatabaseSync } from "node:sqlite";

// Single-writer experiment. This is not an authorization boundary for native tools.
export class Coordinator {
  db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
    CREATE TABLE IF NOT EXISTS leader(id INTEGER PRIMARY KEY, name TEXT, epoch INTEGER);
    INSERT OR IGNORE INTO leader VALUES(1,'A',1);
    CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, status TEXT, owner TEXT);
    CREATE TABLE IF NOT EXISTS inbox(id TEXT PRIMARY KEY, receiver TEXT, status TEXT);
  `);
  }
  transfer(
    epoch: number,
    next: string,
    allowed: Set<string>,
    withinBudget: boolean,
  ) {
    const target = allowed.has(next) && withinBudget ? next : null;
    return (
      this.db
        .prepare("UPDATE leader SET name=?,epoch=epoch+1 WHERE epoch=?")
        .run(target, epoch).changes === 1
    );
  }
  assign(leader: string, epoch: number, id: string, owner: string) {
    return (
      this.db
        .prepare(
          `INSERT OR IGNORE INTO jobs SELECT ?,'running',? FROM leader
    WHERE name=? AND epoch=?`,
        )
        .run(id, owner, leader, epoch).changes === 1
    );
  }
  deliver(id: string, to: string) {
    return (
      this.db
        .prepare("INSERT OR IGNORE INTO inbox VALUES(?,?,'queued')")
        .run(id, to).changes === 1
    );
  }
  receipt(id: string, to: string, from: string, next: string) {
    if (!["queued:delivered", "delivered:read"].includes(from + ":" + next))
      return false;
    return (
      this.db
        .prepare(
          "UPDATE inbox SET status=? WHERE id=? AND receiver=? AND status=?",
        )
        .run(next, id, to, from).changes === 1
    );
  }
}
