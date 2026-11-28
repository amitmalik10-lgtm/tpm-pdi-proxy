/**
 * HTTPS-facing proxy for the AI Invoice Import static site.
 * Secrets stay on this process (XAI_API_KEY, PDI credential key). They are
 * never written to Surge or echoed.
 */
import express from "express";
import multer from "multer";
import { saveLink, getRecord, publicStatus, unlockPassword, setLastTest, deleteLink, persistenceMode } from "./lib/crypto-store.mjs";
import { extractWithGrok, pdfToJpegs } from "./lib/extract-ai.mjs";
import { REAL_CSTORE_STEPS, TEST_CONNECTION_STEPS } from "./lib/pdi-worker.mjs";
import { workerAuthorized, workerTokenConfigured } from "./lib/worker-auth.mjs";
import { createJob, getJob, claimNextJob, updateJob, expireStaleJobs, publicJob, jobStoreMode, touchJob } from "./lib/job-store.mjs";
import { putCaptchaFrame, addCaptchaClick, getCaptchaFrame, captchaPublicMeta, clearCaptchaSession } from "./lib/captcha-session.mjs";

const PORT = Number(process.env.PORT || 8787);
const MAX_BYTES = 8 * 1024 * 1024;
const ALLOWED = new Set(
  (process.env.CORS_ORIGINS || "https://tpm-pricesync.surge.sh,https://tpm-ai-invoice-import.surge.sh")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
);

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "2mb" }));

app.use((req, res, next) => {
  const origin = req.headers.origin || "";
  if (ALLOWED.has(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Account-Id, Authorization");
    res.setHeader("Access-Control-Max-Age", "600");
  }
  if (req.method === "OPTIONS") return res.status(204).end();
  next();
});

const buckets = new Map();
function rateLimit(key, limit, windowMs) {
  const now = Date.now();
  const b = buckets.get(key) || [];
  const fresh = b.filter((t) => now - t < windowMs);
  if (fresh.length >= limit) return false;
  fresh.push(now);
  buckets.set(key, fresh);
  return true;
}

app.use((req, res, next) => {
  const ip = req.ip || req.headers["x-forwarded-for"] || "unknown";
  let limit = 40;
  let bucket = req.path.split("/")[1] || "root";
  if (req.path.startsWith("/extract")) {
    limit = 20;
    bucket = "extract";
  } else if (req.path.includes("/captcha")) {
    limit = 800;
    bucket = "captcha";
  } else if (req.path.startsWith("/worker/")) {
    limit = 800;
    bucket = "worker";
  } else if (req.path.startsWith("/pdi/jobs")) {
    limit = 400;
    bucket = "jobs";
  } else if (req.path.startsWith("/pdi/")) {
    limit = 60;
    bucket = "pdi";
  }
  if (!rateLimit(ip + ":" + bucket, limit, 10 * 60 * 1000)) {
    return res.status(429).json({ ok: false, error: "Too many requests. Try again in a few minutes." });
  }
  next();
});

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_BYTES, files: 1 },
});

let lastWorkerSeen = 0;
const WORKER_FRESH_MS = 45000;

function workerOnline() {
  return lastWorkerSeen > 0 && Date.now() - lastWorkerSeen < WORKER_FRESH_MS;
}

function touchWorker() {
  lastWorkerSeen = Date.now();
}

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "pdi-proxy",
    ai: Boolean(process.env.XAI_API_KEY),
    persistence: persistenceMode(),
    jobStore: jobStoreMode(),
    pdiWorker: workerOnline(),
    workerConfigured: workerTokenConfigured(),
    time: Date.now(),
  });
});

app.post("/extract", upload.single("file"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ ok: false, error: "No file uploaded." });
    const name = req.file.originalname || "invoice";
    const mime = req.file.mimetype || "";
    let buffers;
    let imgMime = "image/jpeg";
    if (/pdf$/i.test(name) || mime.includes("pdf")) {
      buffers = await pdfToJpegs(req.file.buffer);
      if (!buffers.length) return res.status(400).json({ ok: false, error: "Could not read any PDF pages." });
    } else {
      buffers = [req.file.buffer];
      if (mime.includes("png")) imgMime = "image/png";
      else if (mime.includes("webp")) imgMime = "image/webp";
    }
    console.log("extract start bytes=" + req.file.size + " pages=" + buffers.length);
    const extraction = await extractWithGrok({ buffers, mime: imgMime });
    console.log("extract ok lines=" + (extraction.lines?.length || 0) + " vendor=" + (extraction.vendor ? "yes" : "no"));
    res.json({ ok: true, extraction });
  } catch (err) {
    console.log("extract fail");
    res.status(500).json({ ok: false, error: "Could not extract this invoice. " + String(err.message || "").replace(/Bearer\s+\S+/g, "Bearer [redacted]") });
  }
});

function accountIdOf(req) {
  return (req.body && req.body.accountId) || req.query.accountId || req.headers["x-account-id"];
}

app.get("/pdi/status", async (req, res) => {
  try {
    const rec = await getRecord(accountIdOf(req));
    res.json({ ok: true, ...publicStatus(rec) });
  } catch (err) {
    res.status(500).json({ ok: false, error: "Could not read link status." });
  }
});

app.post("/pdi/link", async (req, res) => {
  try {
    const status = await saveLink({
      accountId: accountIdOf(req),
      username: req.body.username,
      password: req.body.password,
      storeName: req.body.storeName,
    });
    console.log("link saved masked=" + (status.usernameMasked || ""));
    res.json({ ok: true, ...status });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message || "Could not save the link." });
  }
});

app.post("/pdi/unlink", async (req, res) => {
  try {
    const ok = await deleteLink(accountIdOf(req));
    console.log("link removed", ok);
    res.json({ ok: true, linked: false, removed: ok });
  } catch (err) {
    res.status(500).json({ ok: false, error: "Could not unlink." });
  }
});

function requireWorker(req, res) {
  if (!workerTokenConfigured()) {
    res.status(503).json({ ok: false, error: "The box PDI worker is not configured." });
    return false;
  }
  if (!workerAuthorized(req)) {
    res.status(401).json({ ok: false, error: "Worker authentication failed." });
    return false;
  }
  touchWorker();
  return true;
}

app.post("/pdi/test", async (req, res) => {
  try {
    const rec = await getRecord(accountIdOf(req));
    if (!rec) return res.status(404).json({ ok: false, error: "No PDI account is linked." });
    if (!workerTokenConfigured()) {
      return res.status(503).json({
        ok: false,
        error: "Live PDI tests run on the box worker, which is not configured on this proxy (missing WORKER_TOKEN).",
      });
    }
    await expireStaleJobs();
    const job = await createJob({
      type: "test",
      accountId: rec.accountId,
      payload: {},
      steps: TEST_CONNECTION_STEPS,
    });
    console.log("test queued job=" + job.id);
    res.json({ ok: true, jobId: job.id, status: job.status, steps: TEST_CONNECTION_STEPS });
  } catch (err) {
    res.status(500).json({ ok: false, error: "Could not start the connection test." });
  }
});

app.post("/pdi/import", async (req, res) => {
  try {
    const rec = await getRecord(accountIdOf(req));
    if (!rec) return res.status(404).json({ ok: false, error: "No PDI account is linked." });
    if (!workerTokenConfigured()) {
      return res.status(503).json({
        ok: false,
        error: "Live PDI imports run on the box worker, which is not configured on this proxy (missing WORKER_TOKEN).",
      });
    }
    await expireStaleJobs();
    const payload = {
      vendor: req.body.vendor,
      invoiceNo: req.body.invoiceNo,
      invoiceDate: req.body.invoiceDate,
      ediText: req.body.ediText,
      fileName: req.body.fileName,
      totalCents: req.body.totalCents,
      lines: req.body.lines || [],
    };
    const job = await createJob({
      type: "import",
      accountId: rec.accountId,
      payload,
      steps: REAL_CSTORE_STEPS,
    });
    console.log("import queued job=" + job.id + " lines=" + (payload.lines.length));
    res.json({ ok: true, jobId: job.id, status: job.status, steps: REAL_CSTORE_STEPS });
  } catch (err) {
    res.status(500).json({ ok: false, error: "Could not start the import job." });
  }
});

function decorateJob(job) {
  const pub = publicJob(job);
  if (!pub) return pub;
  if (job.status === "needs_human_verification") {
    pub.captcha = captchaPublicMeta(job.id);
  }
  return pub;
}

function requireJobOwner(req, res, job) {
  const id = accountIdOf(req);
  if (!id || !job || id !== job.accountId) {
    res.status(403).json({ ok: false, error: "You cannot access this job." });
    return false;
  }
  return true;
}

app.get("/pdi/jobs/:id", async (req, res) => {
  try {
    await expireStaleJobs();
    const job = await getJob(req.params.id);
    if (!job) return res.status(404).json({ ok: false, error: "Unknown job." });
    res.json(decorateJob(job));
  } catch (err) {
    res.status(500).json({ ok: false, error: "Could not read job status." });
  }
});

app.get("/pdi/jobs/:id/captcha", async (req, res) => {
  try {
    const job = await getJob(req.params.id);
    if (!job) return res.status(404).json({ ok: false, error: "Unknown job." });
    if (!requireJobOwner(req, res, job)) return;
    if (job.status !== "needs_human_verification") {
      return res.status(409).json({ ok: false, error: "This job is not waiting for verification." });
    }
    const frame = getCaptchaFrame(job.id);
    if (!frame || !frame.jpeg) return res.status(204).end();
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "image/jpeg");
    res.setHeader("X-Captcha-Width", String(frame.width || 0));
    res.setHeader("X-Captcha-Height", String(frame.height || 0));
    return res.send(frame.jpeg);
  } catch (err) {
    res.status(500).json({ ok: false, error: "Could not load the verification view." });
  }
});

app.post("/pdi/jobs/:id/captcha-click", async (req, res) => {
  try {
    const job = await getJob(req.params.id);
    if (!job) return res.status(404).json({ ok: false, error: "Unknown job." });
    if (!requireJobOwner(req, res, job)) return;
    if (job.status !== "needs_human_verification") {
      return res.status(409).json({ ok: false, error: "This job is not waiting for verification." });
    }
    const x = Number(req.body && req.body.x);
    const y = Number(req.body && req.body.y);
    const frame = getCaptchaFrame(job.id);
    const w = (frame && frame.width) || 0;
    const h = (frame && frame.height) || 0;
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return res.status(400).json({ ok: false, error: "Click coordinates are required." });
    }
    if (w && h && (x < -20 || y < -20 || x > w + 20 || y > h + 20)) {
      return res.status(400).json({ ok: false, error: "Click was outside the verification view." });
    }
    const click = addCaptchaClick(job.id, { x, y });
    if (!click) return res.status(409).json({ ok: false, error: "The verification view is not ready." });
    res.json({ ok: true, lastClick: { x: click.x, y: click.y, at: click.at } });
  } catch (err) {
    res.status(500).json({ ok: false, error: "Could not send the click." });
  }
});

app.post("/worker/claim", async (req, res) => {
  if (!requireWorker(req, res)) return;
  try {
    await expireStaleJobs();
    const job = await claimNextJob();
    if (!job) return res.status(204).end();
    const rec = await getRecord(job.accountId);
    if (!rec) {
      await updateJob(job.id, { status: "failed", error: "No PDI account is linked." });
      return res.status(204).end();
    }
    let password;
    try {
      password = unlockPassword(rec);
    } catch {
      await updateJob(job.id, { status: "failed", error: "Could not unlock the stored login." });
      return res.status(204).end();
    }
    console.log("worker claimed type=" + job.type + " job=" + job.id);
    res.json({
      ok: true,
      job: {
        id: job.id,
        type: job.type,
        steps: job.steps,
        payload: job.payload || {},
        creds: {
          username: rec.username,
          password,
          cstoreUrl: rec.cstoreUrl,
        },
      },
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: "Could not claim a job." });
  }
});

app.post("/worker/jobs/:id/captcha", async (req, res) => {
  if (!requireWorker(req, res)) return;
  try {
    const job = await getJob(req.params.id);
    if (!job) return res.status(404).json({ ok: false, error: "Unknown job." });
    await touchJob(job.id);
    const result = putCaptchaFrame(job.id, {
      jpeg: req.body && req.body.image,
      width: req.body && req.body.width,
      height: req.body && req.body.height,
      crop: req.body && req.body.crop,
    });
    res.json({ ok: true, clicks: result.clicks || [] });
  } catch (err) {
    res.status(500).json({ ok: false, error: "Could not store the verification view." });
  }
});

app.post("/worker/jobs/:id", async (req, res) => {
  if (!requireWorker(req, res)) return;
  try {
    const job = await getJob(req.params.id);
    if (!job) return res.status(404).json({ ok: false, error: "Unknown job." });
    const patch = {
      status: req.body.status || job.status,
      steps: req.body.steps || job.steps,
      index: req.body.index != null ? req.body.index : job.index,
      result: req.body.result !== undefined ? req.body.result : job.result,
      error: req.body.error !== undefined ? req.body.error : job.error,
    };
    const updated = await updateJob(job.id, patch);
    if (patch.status === "completed" || patch.status === "failed") {
      clearCaptchaSession(job.id);
    }
    if (job.type === "test" && (patch.status === "completed" || patch.status === "failed")) {
      const ok = patch.status === "completed" && !(patch.result && patch.result.ok === false);
      const message = (patch.result && patch.result.message) || patch.error || (ok ? "Connection succeeded." : "Connection failed.");
      await setLastTest(job.accountId, { ok, at: Date.now(), message });
    }
    console.log("worker update type=" + job.type + " job=" + job.id + " status=" + patch.status);
    res.json(decorateJob(updated));
  } catch (err) {
    res.status(500).json({ ok: false, error: "Could not update the job." });
  }
});

app.use((err, _req, res, _next) => {
  if (err && err.code === "LIMIT_FILE_SIZE") {
    return res.status(413).json({ ok: false, error: "File is too large (max 8 MB)." });
  }
  console.log("server error");
  res.status(500).json({ ok: false, error: "Server error." });
});

const HOST = process.env.HOST || "0.0.0.0";
app.listen(PORT, HOST, () => {
  console.log("pdi-proxy listening on " + HOST + ":" + PORT);
});
