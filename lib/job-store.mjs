/**
 * Test-connection and import job queue.
 * Uses Postgres when DATABASE_URL is set, otherwise an in-memory map
 * (lost on process restart).
 */
import crypto from "crypto";
import { ensurePg, persistenceMode } from "./crypto-store.mjs";

const memory = new Map();

const QUEUED_TTL_MS = 120000;
const RUNNING_TTL_MS = 240000;
const HUMAN_TTL_MS = 240000;

function newId() {
  return crypto.randomBytes(8).toString("hex");
}

function rowToJob(row) {
  if (!row) return null;
  return {
    id: row.id,
    type: row.type,
    accountId: row.account_id,
    status: row.status,
    steps: row.steps || [],
    index: row.step_index ?? -1,
    payload: row.payload || null,
    result: row.result || null,
    error: row.error || null,
    createdAt: row.created_at ? new Date(row.created_at).getTime() : null,
    updatedAt: row.updated_at ? new Date(row.updated_at).getTime() : null,
    claimedAt: row.claimed_at ? new Date(row.claimed_at).getTime() : null,
  };
}

function memToJob(rec) {
  return rec ? { ...rec, payload: rec.payload || null } : null;
}

export function jobStoreMode() {
  return persistenceMode() === "postgres" ? "postgres" : "memory";
}

export async function createJob({ type, accountId, payload, steps }) {
  const id = newId();
  const now = Date.now();
  const job = {
    id,
    type,
    accountId,
    status: "queued",
    steps: (steps || []).map((s) => ({ ...s, state: "pending" })),
    index: -1,
    payload: payload || null,
    result: null,
    error: null,
    createdAt: now,
    updatedAt: now,
    claimedAt: null,
  };
  const pool = await ensurePg();
  if (pool) {
    await pool.query(
      `INSERT INTO pdi_jobs
        (id, type, account_id, status, steps, step_index, payload, result, error, created_at, updated_at)
       VALUES ($1,$2,$3,'queued',$4::jsonb,-1,$5::jsonb,NULL,NULL,NOW(),NOW())`,
      [id, type, accountId, JSON.stringify(job.steps), payload ? JSON.stringify(payload) : null]
    );
    return job;
  }
  memory.set(id, job);
  return job;
}

export async function getJob(id) {
  const pool = await ensurePg();
  if (pool) {
    const r = await pool.query("SELECT * FROM pdi_jobs WHERE id = $1", [id]);
    return rowToJob(r.rows[0] || null);
  }
  return memToJob(memory.get(id) || null);
}

export async function claimNextJob() {
  const pool = await ensurePg();
  if (pool) {
    const r = await pool.query(
      `UPDATE pdi_jobs SET status = 'running', claimed_at = NOW(), updated_at = NOW()
       WHERE id = (
         SELECT id FROM pdi_jobs
         WHERE status = 'queued'
         ORDER BY created_at ASC
         LIMIT 1
         FOR UPDATE SKIP LOCKED
       )
       RETURNING *`
    );
    return rowToJob(r.rows[0] || null);
  }
  for (const job of memory.values()) {
    if (job.status === "queued") {
      job.status = "running";
      job.claimedAt = Date.now();
      job.updatedAt = Date.now();
      return memToJob(job);
    }
  }
  return null;
}

export async function updateJob(id, patch) {
  const job = await getJob(id);
  if (!job) return null;
  if (patch.status) job.status = patch.status;
  if (patch.steps) job.steps = patch.steps;
  if (patch.index != null) job.index = patch.index;
  if (patch.result !== undefined) job.result = patch.result;
  if (patch.error !== undefined) job.error = patch.error;
  job.updatedAt = Date.now();
  const pool = await ensurePg();
  if (pool) {
    await pool.query(
      `UPDATE pdi_jobs
       SET status = $2, steps = $3::jsonb, step_index = $4, result = $5::jsonb, error = $6, updated_at = NOW()
       WHERE id = $1`,
      [
        id,
        job.status,
        JSON.stringify(job.steps || []),
        job.index,
        job.result != null ? JSON.stringify(job.result) : null,
        job.error || null,
      ]
    );
    return job;
  }
  memory.set(id, job);
  return job;
}

export async function expireStaleJobs() {
  const now = Date.now();
  const queuedMsg =
    "The box PDI worker did not pick up this job. Live Test connection and import only work while that machine is up.";
  const runningMsg = "The box PDI worker stopped reporting progress.";
  const pool = await ensurePg();
  let expired = 0;
  if (pool) {
    const q = await pool.query(
      `UPDATE pdi_jobs
       SET status = 'failed', error = $1, updated_at = NOW()
       WHERE status = 'queued' AND created_at < NOW() - INTERVAL '120 seconds'
       RETURNING id`,
      [queuedMsg]
    );
    const r = await pool.query(
      `UPDATE pdi_jobs
       SET status = 'failed', error = $1, updated_at = NOW()
       WHERE status = 'running' AND updated_at < NOW() - INTERVAL '240 seconds'
       RETURNING id`,
      [runningMsg]
    );
    const humanMsg = "The captcha was not completed within 3 minutes. Please try again and tick “Verify you are human” when asked.";
    const h = await pool.query(
      `UPDATE pdi_jobs
       SET status = 'failed', error = $1, updated_at = NOW()
       WHERE status = 'needs_human_verification' AND updated_at < NOW() - INTERVAL '240 seconds'
       RETURNING id`,
      [humanMsg]
    );
    expired = (q.rowCount || 0) + (r.rowCount || 0) + (h.rowCount || 0);
    return expired;
  }
  for (const job of memory.values()) {
    if (job.status === "queued" && now - job.createdAt > QUEUED_TTL_MS) {
      job.status = "failed";
      job.error = queuedMsg;
      job.updatedAt = now;
      expired += 1;
    } else if (job.status === "running" && now - job.updatedAt > RUNNING_TTL_MS) {
      job.status = "failed";
      job.error = runningMsg;
      job.updatedAt = now;
      expired += 1;
    } else if (job.status === "needs_human_verification" && now - job.updatedAt > HUMAN_TTL_MS) {
      job.status = "failed";
      job.error = "The captcha was not completed within 3 minutes. Please try again and tick “Verify you are human” when asked.";
      job.updatedAt = now;
      expired += 1;
    }
  }
  return expired;
}

/** Public job view — never includes payload or credentials. */
export function publicJob(job) {
  if (!job) return null;
  return {
    ok: true,
    jobId: job.id,
    type: job.type,
    status: job.status,
    index: job.index,
    steps: job.steps,
    result: job.result,
    error: job.error,
  };
}

export async function touchJob(id) {
  const job = await getJob(id);
  if (!job) return null;
  job.updatedAt = Date.now();
  const pool = await ensurePg();
  if (pool) {
    await pool.query("UPDATE pdi_jobs SET updated_at = NOW() WHERE id = $1", [id]);
    return job;
  }
  memory.set(id, job);
  return job;
}
