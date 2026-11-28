/**
 * Box-side PDI worker. Polls the Render proxy over outbound HTTPS, receives
 * decrypted credentials only after presenting WORKER_TOKEN, and runs
 * Playwright against C-Store Essentials on this machine (which has Chrome).
 *
 * This process only works while the box is up. Inbound connections to the box
 * are not required. Never log passwords or full usernames.
 */
import { testConnection, importInvoice } from "../lib/pdi-worker.mjs";

const PROXY = String(process.env.PROXY_URL || "https://tpm-pdi-proxy.onrender.com").replace(/\/+$/, "");
const TOKEN = (process.env.WORKER_TOKEN || "").trim();
const POLL_MS = Number(process.env.WORKER_POLL_MS || 2000);

function log(msg) {
  console.log(new Date().toISOString() + " " + msg);
}

function authHeaders() {
  return {
    Authorization: "Bearer " + TOKEN,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
}

async function request(path, { method = "GET", body, timeoutMs = 30000 } = {}) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(PROXY + path, {
      method,
      headers: authHeaders(),
      body: body != null ? JSON.stringify(body) : undefined,
      signal: ac.signal,
    });
    if (res.status === 204) return { status: 204, json: null };
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = { error: "non-json" }; }
    return { status: res.status, json };
  } finally {
    clearTimeout(t);
  }
}

async function wake() {
  try {
    await fetch(PROXY + "/health", { signal: AbortSignal.timeout(8000) });
  } catch {
    // Render free services sleep; the next poll retries.
  }
}

async function report(jobId, patch) {
  const { status, json } = await request("/worker/jobs/" + jobId, { method: "POST", body: patch, timeoutMs: 20000 });
  if (status >= 400) {
    log("report failed job=" + jobId + " http=" + status);
  }
  return json;
}

async function syncCaptchaFrame(jobId, frame) {
  const body = {
    image: frame && frame.jpeg ? Buffer.from(frame.jpeg).toString("base64") : "",
    width: frame && frame.width,
    height: frame && frame.height,
    crop: frame && frame.crop,
  };
  const { status, json } = await request("/worker/jobs/" + jobId + "/captcha", { method: "POST", body, timeoutMs: 15000 });
  if (status >= 400) return [];
  return (json && json.clicks) || [];
}

async function runTest(job) {
  const creds = job.creds || {};
  const result = await testConnection({
    cstoreUrl: creds.cstoreUrl,
    username: creds.username,
    password: creds.password,
    dryRun: false,
    onNeedHuman: () => {
      log("waiting for human verification job=" + job.id);
      return report(job.id, { status: "needs_human_verification", index: 0 });
    },
    syncFrame: (frame) => syncCaptchaFrame(job.id, frame),
    onResume: () => report(job.id, { status: "running", index: 1 }),
  });
  if (result.ok) {
    await report(job.id, { status: "completed", result, index: 2, steps: markAll(job.steps, "done") });
  } else {
    await report(job.id, { status: "failed", error: result.message, result, index: 0 });
  }
}

async function runImport(job) {
  const creds = job.creds || {};
  const payload = job.payload || {};
  const result = await importInvoice({
    cstoreUrl: creds.cstoreUrl,
    username: creds.username,
    password: creds.password,
    vendor: payload.vendor,
    invoiceNo: payload.invoiceNo,
    invoiceDate: payload.invoiceDate,
    ediText: payload.ediText,
    fileName: payload.fileName,
    totalCents: payload.totalCents,
    lines: payload.lines || [],
    dryRun: false,
    onNeedHuman: () => {
      log("waiting for human verification job=" + job.id);
      return report(job.id, { status: "needs_human_verification", index: 0 });
    },
    syncFrame: (frame) => syncCaptchaFrame(job.id, frame),
    onResume: () => report(job.id, { status: "running", index: 0 }),
    onProgress: ({ index, step, total }) => {
      const steps = (job.steps || []).map((s, i) => ({
        ...s,
        state: i < index ? "done" : i === index ? "active" : "pending",
      }));
      job.steps = steps;
      void step;
      void total;
      report(job.id, { status: "running", index, steps }).catch(() => {});
    },
  });
  await report(job.id, {
    status: result.ok ? "completed" : "failed",
    result,
    error: result.ok ? null : (result.message || "Import failed"),
    steps: markAll(job.steps, "done"),
    index: (job.steps || []).length - 1,
  });
}

function markAll(steps, state) {
  return (steps || []).map((s) => ({ ...s, state }));
}

async function claimAndRun() {
  const { status, json } = await request("/worker/claim", { method: "POST", body: {}, timeoutMs: 20000 });
  if (status === 204 || (json && json.job == null && json.ok)) return "idle";
  if (status === 401 || status === 403) {
    log("auth rejected; check WORKER_TOKEN");
    return "auth";
  }
  if (status >= 500 || status === 0) return "down";
  const job = json && json.job;
  if (!job || !job.id) return "idle";
  log("claimed type=" + job.type + " job=" + job.id);
  try {
    if (job.type === "test") await runTest(job);
    else if (job.type === "import") await runImport(job);
    else await report(job.id, { status: "failed", error: "Unknown job type." });
    log("finished type=" + job.type + " job=" + job.id);
  } catch (err) {
    await report(job.id, { status: "failed", error: "Worker error. " + String(err.message || "Unknown error") });
    log("failed job=" + job.id);
  } finally {
    if (job.creds) {
      job.creds.password = null;
      job.creds = null;
    }
  }
  return "ran";
}

async function main() {
  if (!TOKEN) {
    console.error("WORKER_TOKEN is not set. Refusing to start.");
    process.exit(1);
  }
  log("box worker starting proxy=" + PROXY);
  await wake();
  let backoff = POLL_MS;
  for (;;) {
    try {
      const state = await claimAndRun();
      if (state === "auth") {
        backoff = Math.min(backoff * 2, 30000);
      } else if (state === "down") {
        log("proxy unreachable; waking");
        await wake();
        backoff = Math.min(backoff * 2, 15000);
      } else {
        backoff = POLL_MS;
      }
    } catch (err) {
      log("poll error");
      await wake();
      backoff = Math.min(backoff * 2, 15000);
    }
    await new Promise((r) => setTimeout(r, backoff));
  }
}

main();
