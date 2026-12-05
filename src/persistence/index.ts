// Persistence (ARCHITECTURE §6): bun:sqlite (WAL requested, falls back to the
// default journal if unavailable) + file BlobStore. Only this module writes DB.
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { SCHEMA_SQL } from "./schema.ts";
import type { DeviceSnapshot } from "../contracts/device.ts";

export interface EventRecord { id: number; udid: string | null; ts: string; kind: string; detail: Record<string, unknown> }

export class Persistence {
  readonly db: Database;
  readonly journalMode: string;
  constructor(dbPath: string) {
    if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath, { create: true });
    const row = this.db.query("PRAGMA journal_mode=WAL").get() as { journal_mode: string } | null;
    this.journalMode = row?.journal_mode ?? "unknown"; // "wal" on file DBs; skeleton accepts fallback (§6.1)
    this.db.exec(SCHEMA_SQL);
  }
  close(): void { this.db.close(); }
}

export class DeviceRepo {
  constructor(private p: Persistence) {}
  save(s: DeviceSnapshot): void {
    s.updatedAt = new Date().toISOString();
    this.p.db.query(
      `INSERT INTO devices(udid,state,snapshot,updated_at) VALUES(?,?,?,?)
       ON CONFLICT(udid) DO UPDATE SET state=excluded.state, snapshot=excluded.snapshot, updated_at=excluded.updated_at`,
    ).run(s.udid, s.state, JSON.stringify(s), s.updatedAt);
  }
  get(udid: string): DeviceSnapshot | undefined {
    const r = this.p.db.query("SELECT snapshot FROM devices WHERE udid=?").get(udid) as { snapshot: string } | null;
    return r ? (JSON.parse(r.snapshot) as DeviceSnapshot) : undefined;
  }
  all(): DeviceSnapshot[] {
    return (this.p.db.query("SELECT snapshot FROM devices ORDER BY updated_at").all() as Array<{ snapshot: string }>)
      .map((r) => JSON.parse(r.snapshot) as DeviceSnapshot);
  }
  delete(udid: string): void { this.p.db.query("DELETE FROM devices WHERE udid=?").run(udid); }
}

export class EventRepo {
  constructor(private p: Persistence) {}
  add(udid: string | null, kind: string, detail: Record<string, unknown> = {}): EventRecord {
    const ts = new Date().toISOString();
    const r = this.p.db.query("INSERT INTO events(udid,ts,kind,detail) VALUES(?,?,?,?) RETURNING id")
      .get(udid, ts, kind, JSON.stringify(detail)) as { id: number };
    return { id: r.id, udid, ts, kind, detail };
  }
  list(udid: string, limit = 100): EventRecord[] {
    return (this.p.db.query("SELECT * FROM events WHERE udid=? ORDER BY id DESC LIMIT ?").all(udid, limit) as Array<Record<string, unknown>>)
      .map((r) => ({ id: r.id as number, udid: r.udid as string, ts: r.ts as string, kind: r.kind as string, detail: JSON.parse(r.detail as string) }));
  }
}

export class PushRepo {
  constructor(private p: Persistence) {}
  setPending(tokenHex: string, udid: string, pushMagic: string, topic?: string, apnsId?: string, expiresAt?: string): void {
    this.p.db.query(
      `INSERT INTO push_pending(token_hex,udid,push_magic,topic,apns_id,received_at,expires_at) VALUES(?,?,?,?,?,?,?)
       ON CONFLICT(token_hex) DO UPDATE SET udid=excluded.udid, push_magic=excluded.push_magic, topic=excluded.topic, apns_id=excluded.apns_id, received_at=excluded.received_at, expires_at=excluded.expires_at`,
    ).run(tokenHex, udid, pushMagic, topic ?? null, apnsId ?? null, new Date().toISOString(), expiresAt ?? null);
  }
  takePending(tokenHex: string): { udid: string; pushMagic: string; topic?: string; apnsId?: string } | undefined {
    const r = this.p.db.query("SELECT * FROM push_pending WHERE token_hex=?").get(tokenHex) as Record<string, unknown> | null;
    if (!r) return undefined;
    this.p.db.query("DELETE FROM push_pending WHERE token_hex=?").run(tokenHex);
    if (r.expires_at && new Date(r.expires_at as string).getTime() < Date.now()) return undefined;
    return { udid: r.udid as string, pushMagic: r.push_magic as string, topic: (r.topic as string) ?? undefined, apnsId: (r.apns_id as string) ?? undefined };
  }
  pendingForUdid(udid: string): Array<{ tokenHex: string }> {
    return (this.p.db.query("SELECT token_hex FROM push_pending WHERE udid=?").all(udid) as Array<{ token_hex: string }>)
      .map((r) => ({ tokenHex: r.token_hex }));
  }
  log(tokenHex: string | null, udid: string | null, topic: string | null, apnsId: string | null, result: string): void {
    this.p.db.query("INSERT INTO push_log(token_hex,udid,topic,apns_id,result,ts) VALUES(?,?,?,?,?,?)")
      .run(tokenHex, udid, topic, apnsId, result, new Date().toISOString());
  }
  listLog(udid?: string, limit = 50): Array<Record<string, unknown>> {
    const q = udid
      ? this.p.db.query("SELECT * FROM push_log WHERE udid=? ORDER BY id DESC LIMIT ?").all(udid, limit)
      : this.p.db.query("SELECT * FROM push_log ORDER BY id DESC LIMIT ?").all(limit);
    return q as Array<Record<string, unknown>>;
  }
}

export class KvRepo {
  constructor(private p: Persistence) {}
  get(key: string): string | undefined {
    const r = this.p.db.query("SELECT value FROM kv WHERE key=?").get(key) as { value: string } | null;
    return r?.value;
  }
  set(key: string, value: string): void {
    this.p.db.query("INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, value);
  }
}

export class TimerRepo {
  constructor(private p: Persistence) {}
  save(id: string, udid: string, fireAt: number): void {
    this.p.db.query("INSERT INTO timers(id,udid,fire_at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET fire_at=excluded.fire_at").run(id, udid, fireAt);
  }
  delete(id: string): void { this.p.db.query("DELETE FROM timers WHERE id=?").run(id); }
  all(): Array<{ id: string; udid: string; fireAt: number }> {
    return (this.p.db.query("SELECT * FROM timers").all() as Array<Record<string, unknown>>)
      .map((r) => ({ id: r.id as string, udid: r.udid as string, fireAt: r.fire_at as number }));
  }
}

export class BlobStore {
  constructor(private dir: string) { mkdirSync(dir, { recursive: true }); }
  async put(bytes: Uint8Array): Promise<string> {
    const hash = createHash("sha256").update(bytes).digest("hex");
    await Bun.write(join(this.dir, hash), bytes);
    return hash;
  }
  async get(hash: string): Promise<Uint8Array | undefined> {
    const f = Bun.file(join(this.dir, hash));
    return (await f.exists()) ? new Uint8Array(await f.arrayBuffer()) : undefined;
  }
}

export interface Repos { devices: DeviceRepo; events: EventRepo; push: PushRepo; kv: KvRepo; timers: TimerRepo }
export function makeRepos(p: Persistence): Repos {
  return { devices: new DeviceRepo(p), events: new EventRepo(p), push: new PushRepo(p), kv: new KvRepo(p), timers: new TimerRepo(p) };
}
export { SCHEMA_SQL } from "./schema.ts";
