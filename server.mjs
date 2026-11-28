/**
 * HTTPS-facing proxy for the AI Invoice Import static site.
 * Secrets stay on this process (XAI_API_KEY, PDI credential key). They are
 * never written to Surge or echoed.
 */
import express from "express";
import multer from "multer";
import crypto from "crypto";
import { saveLink, getRecord, publicStatus, unlockPassword, setLastTest, deleteLink, maskUsername, persistenceMode } from "./lib/crypto-store.mjs";
import { browserAvailable, browserUnavailableMessage } from "./lib/pdi-worker.mjs";
import { extractWithGrok, pdfToJpegs, mapAiToExtraction } from "./lib/extract-ai.mjs";
import { testConnection, importInvoice, REAL_CSTORE_STEPS } from "./lib/pdi-worker.mjs";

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
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Account-Id");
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
  const limit = req.path.startsWith("/extract") ? 20 : 30;
  if (!rateLimit(ip + ":" + req.path.split("/")[1], limit, 10 * 60 * 1000)) {
    return res.status(429).json({ ok: false, error: "Too many requests. Try again in a few minutes." });
  }
  next();
});

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_BYTES, files: 1 },
});

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "pdi-proxy",
    ai: Boolean(process.env.XAI_API_KEY),
    persistence: persistenceMode(),
    pdiWorker: browserAvailable(),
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

app.post("/pdi/test", async (req, res) => {
  const rec = await getRecord(accountIdOf(req));
  if (!rec) return res.status(404).json({ ok: false, error: "No PDI account is linked." });
  if (!browserAvailable() && process.env.PDI_DRY_RUN !== "1") {
    return res.status(503).json({ ok: false, error: browserUnavailableMessage() });
  }
  let password;
  try {
    password = unlockPassword(rec);
  } catch {
    return res.status(500).json({ ok: false, error: "Could not unlock the stored login." });
  }
  console.log("test start");
  const result = await testConnection({
    cstoreUrl: rec.cstoreUrl,
    username: rec.username,
    password,
    dryRun: process.env.PDI_DRY_RUN === "1",
  });
  const lastTest = { ok: result.ok, at: Date.now(), message: result.message };
  const status = await setLastTest(rec.accountId, lastTest);
  console.log("test result", result.ok ? "ok" : "fail");
  res.json({ ok: result.ok, message: result.message, ...(status || publicStatus(rec)) });
});

const jobs = new Map();

app.post("/pdi/import", async (req, res) => {
  const rec = await getRecord(accountIdOf(req));
  if (!rec) return res.status(404).json({ ok: false, error: "No PDI account is linked." });
  if (!browserAvailable() && process.env.PDI_DRY_RUN !== "1") {
    return res.status(503).json({ ok: false, error: browserUnavailableMessage() });
  }
  const jobId = crypto.randomBytes(8).toString("hex");
  const job = {
    id: jobId,
    status: "running",
    steps: REAL_CSTORE_STEPS.map((s) => ({ ...s, state: "pending" })),
    index: -1,
    result: null,
    error: null,
  };
  jobs.set(jobId, job);
  res.json({ ok: true, jobId, steps: REAL_CSTORE_STEPS });

  let password;
  try {
    password = unlockPassword(rec);
  } catch (err) {
    job.status = "failed";
    job.error = "Could not unlock the stored login.";
    return;
  }
  console.log("import start job=" + jobId + " lines=" + ((req.body.lines || []).length));
  importInvoice({
    cstoreUrl: rec.cstoreUrl,
    username: rec.username,
    password,
    vendor: req.body.vendor,
    invoiceNo: req.body.invoiceNo,
    invoiceDate: req.body.invoiceDate,
    ediText: req.body.ediText,
    fileName: req.body.fileName,
    totalCents: req.body.totalCents,
    lines: req.body.lines || [],
    dryRun: process.env.PDI_DRY_RUN === "1",
    onProgress: ({ step, index, total }) => {
      job.index = index;
      job.steps = job.steps.map((s, i) => ({
        ...s,
        state: i < index ? "done" : i === index ? "active" : "pending",
      }));
      void total;
      void step;
    },
  })
    .then((result) => {
      job.status = "completed";
      job.result = result;
      job.steps = job.steps.map((s) => ({ ...s, state: "done" }));
      console.log("import done job=" + jobId);
    })
    .catch((err) => {
      job.status = "failed";
      job.error = String(err.message || "Import failed");
      console.log("import fail job=" + jobId);
    })
    .finally(() => {
      password = null;
    });
});

app.get("/pdi/jobs/:id", (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ ok: false, error: "Unknown job." });
  res.json({
    ok: true,
    jobId: job.id,
    status: job.status,
    index: job.index,
    steps: job.steps,
    result: job.result,
    error: job.error,
  });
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
