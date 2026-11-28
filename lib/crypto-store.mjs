/**
 * AES-256-GCM credential store. The key is never logged.
 * Key source: PDI_CRED_KEY (64-char hex or 32-byte base64) or a 32-byte file at
 * PDI_CRED_KEY_FILE (default /workspace/.secrets/pdi-cred-key), mode 600.
 *
 * Persistence: DATABASE_URL (Postgres) on Render, otherwise a local data directory
 * (ephemeral on hosts without a disk).
 */
import fs from "fs";
import path from "path";
import crypto from "crypto";

const DATA_DIR = process.env.PDI_CRED_DIR || path.join(process.cwd(), "data");
const KEY_FILE = process.env.PDI_CRED_KEY_FILE || "/workspace/.secrets/pdi-cred-key";
const DATABASE_URL = (process.env.DATABASE_URL || "").trim();

function loadKey() {
  if (process.env.PDI_CRED_KEY) {
    const raw = process.env.PDI_CRED_KEY.trim();
    if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, "hex");
    const b = Buffer.from(raw, "base64");
    if (b.length === 32) return b;
    throw new Error("PDI_CRED_KEY must be 32 bytes (hex or base64)");
  }
  const buf = fs.readFileSync(KEY_FILE);
  if (buf.length !== 32) throw new Error("Credential key file must be 32 bytes");
  return buf;
}

let keyCache = null;
function key() {
  if (!keyCache) keyCache = loadKey();
  return keyCache;
}

function safeId(id) {
  const s = String(id || "").trim();
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(s)) return null;
  return s;
}

function fileFor(id) {
  return path.join(DATA_DIR, `${id}.json`);
}

export function maskUsername(username) {
  const u = String(username || "").trim();
  if (!u) return "";
  if (u.length <= 2) return `${u[0]}***`;
  if (u.length <= 4) return `${u[0]}***${u[u.length - 1]}`;
  return `${u.slice(0, 2)}***${u.slice(-1)}`;
}

function encryptSecret(plaintext) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key(), iv);
  const ct = Buffer.concat([cipher.update(String(plaintext), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    data: ct.toString("base64"),
  };
}

function decryptSecret(blob) {
  const dec = crypto.createDecipheriv("aes-256-gcm", key(), Buffer.from(blob.iv, "base64"));
  dec.setAuthTag(Buffer.from(blob.tag, "base64"));
  return Buffer.concat([dec.update(Buffer.from(blob.data, "base64")), dec.final()]).toString("utf8");
}

const CSTORE_LOGIN_URL = "https://secure.cstorepro.com/EmagineNETCOSM/login.aspx";

let pgPool = null;
let pgReady = null;

async function getPool() {
  if (!DATABASE_URL) return null;
  if (pgPool) return pgPool;
  const { default: pg } = await import("pg");
  pgPool = new pg.Pool({
    connectionString: DATABASE_URL,
    max: 2,
    ssl: DATABASE_URL.includes("localhost") || DATABASE_URL.includes("127.0.0.1")
      ? false
      : { rejectUnauthorized: false },
  });
  return pgPool;
}

export async function ensurePg() {
  if (!DATABASE_URL) return null;
  if (pgReady) return pgReady;
  pgReady = (async () => {
    const pool = await getPool();
    await pool.query(`
      CREATE TABLE IF NOT EXISTS pdi_links (
        account_id TEXT PRIMARY KEY,
        payload JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS pdi_jobs (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        account_id TEXT NOT NULL,
        status TEXT NOT NULL,
        steps JSONB NOT NULL DEFAULT '[]'::jsonb,
        step_index INT NOT NULL DEFAULT -1,
        payload JSONB,
        result JSONB,
        error TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        claimed_at TIMESTAMPTZ
      )
    `);
    await pool.query(`
      CREATE INDEX IF NOT EXISTS pdi_jobs_status_created
      ON pdi_jobs (status, created_at)
    `);
    return pool;
  })();
  try {
    return await pgReady;
  } catch (err) {
    pgReady = null;
    throw err;
  }
}

export function persistenceMode() {
  return DATABASE_URL ? "postgres" : "ephemeral-disk";
}

async function writeRecord(record) {
  const pool = await ensurePg();
  if (pool) {
    await pool.query(
      `INSERT INTO pdi_links (account_id, payload, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (account_id)
       DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()`,
      [record.accountId, JSON.stringify(record)]
    );
    return;
  }
  fs.mkdirSync(DATA_DIR, { mode: 0o700, recursive: true });
  fs.writeFileSync(fileFor(record.accountId), JSON.stringify(record), { mode: 0o600 });
}

export async function saveLink({ accountId, username, password, storeName }) {
  const id = safeId(accountId);
  if (!id) throw new Error("Invalid account id");
  const user = String(username || "").trim();
  const pass = String(password || "");
  if (!user || !pass) throw new Error("Username and password are required");
  const record = {
    accountId: id,
    cstoreUrl: CSTORE_LOGIN_URL,
    username: user,
    usernameMasked: maskUsername(user),
    storeName: String(storeName || "").trim(),
    password: encryptSecret(pass),
    updatedAt: Date.now(),
    lastTest: null,
  };
  await writeRecord(record);
  return publicStatus(record);
}

export async function getRecord(accountId) {
  const id = safeId(accountId);
  if (!id) return null;
  const pool = await ensurePg();
  if (pool) {
    const r = await pool.query("SELECT payload FROM pdi_links WHERE account_id = $1", [id]);
    return r.rows[0] ? r.rows[0].payload : null;
  }
  const dest = fileFor(id);
  if (!fs.existsSync(dest)) return null;
  return JSON.parse(fs.readFileSync(dest, "utf8"));
}

export function publicStatus(record) {
  if (!record) return { linked: false };
  return {
    linked: true,
    usernameMasked: record.usernameMasked || maskUsername(record.username),
    storeName: record.storeName || "",
    cstoreUrl: record.cstoreUrl || "",
    updatedAt: record.updatedAt || null,
    lastTest: record.lastTest || null,
  };
}

export function unlockPassword(record) {
  if (!record?.password) return null;
  return decryptSecret(record.password);
}

export async function setLastTest(accountId, lastTest) {
  const rec = await getRecord(accountId);
  if (!rec) return null;
  rec.lastTest = lastTest;
  rec.updatedAt = Date.now();
  await writeRecord(rec);
  return publicStatus(rec);
}

export async function deleteLink(accountId) {
  const id = safeId(accountId);
  if (!id) return false;
  const pool = await ensurePg();
  if (pool) {
    const r = await pool.query("DELETE FROM pdi_links WHERE account_id = $1", [id]);
    return r.rowCount > 0;
  }
  const dest = fileFor(id);
  if (!fs.existsSync(dest)) return false;
  fs.unlinkSync(dest);
  return true;
}
