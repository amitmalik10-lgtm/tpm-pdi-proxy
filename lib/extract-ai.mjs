/**
 * Call xAI Grok vision to extract invoice fields. Never logs the API key or raw auth headers.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { spawn } from "child_process";
import crypto from "crypto";

const MODEL = process.env.XAI_MODEL || "grok-4.7";
const API_URL = "https://api.x.ai/v1/chat/completions";
const MAX_PAGES = 4;

const PROMPT = `You are extracting data from a vendor invoice for a convenience store (c-store).
Return ONLY valid JSON (no markdown) that matches this schema exactly:
{
  "vendor": "string, the vendor / supplier name (e.g. Tripi Foods, Pepsi, Coca-Cola)",
  "invoiceNo": "string, invoice number",
  "invoiceDate": "string, YYYY-MM-DD if possible",
  "total": "number, invoice total in dollars, or null",
  "lines": [
    {
      "upc": "string or null, UPC/barcode if present",
      "name": "string, item description",
      "vendorItem": "string or null, vendor item / product number",
      "caseCost": "number or null, case cost in dollars",
      "packQty": "number or null, units per case",
      "qty": "number or null, number of cases (or units if no pack)",
      "unitCost": "number or null, unit cost in dollars",
      "srp": "number or null, suggested retail price in dollars if present"
    }
  ]
}
Read every line item you can see. Use null when a field is not on the invoice. Do not invent UPCs. The vendor name must come from the invoice header.`;

function moneyToCents(v) {
  if (v == null || v === "") return 0;
  const n = typeof v === "number" ? v : parseFloat(String(v).replace(/[$,]/g, ""));
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

function intish(v, fallback = 0) {
  const n = typeof v === "number" ? v : parseFloat(String(v ?? "").replace(/,/g, ""));
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function mapAiToExtraction(raw) {
  const data = typeof raw === "string" ? JSON.parse(raw) : raw;
  const lines = Array.isArray(data.lines) ? data.lines : [];
  const mapped = [];
  for (const line of lines) {
    const name = String(line.name || line.description || "").trim();
    if (!name) continue;
    const packQty = intish(line.packQty ?? line.unitsPerCase, 1) || 1;
    const qty = intish(line.qty, 1) || 1;
    let caseCostCents = moneyToCents(line.caseCost);
    let unitCostCents = moneyToCents(line.unitCost);
    if (!unitCostCents && caseCostCents && packQty) unitCostCents = Math.round(caseCostCents / packQty);
    if (!caseCostCents && unitCostCents) caseCostCents = unitCostCents * packQty;
    const extCents = caseCostCents ? caseCostCents * qty : unitCostCents * qty * packQty;
    const sku = String(line.upc || line.vendorItem || "").replace(/\s+/g, "") || `NEW-${mapped.length + 1}`;
    mapped.push({
      sku,
      name,
      category: "Grocery",
      packQty,
      qty,
      caseCostCents,
      unitCostCents,
      extCents,
      upc: line.upc ? String(line.upc).trim() : "",
      vendorItem: line.vendorItem ? String(line.vendorItem).trim() : "",
      srpCents: moneyToCents(line.srp) || 0,
    });
  }
  const totalCents = moneyToCents(data.total) || mapped.reduce((s, l) => s + (l.extCents || 0), 0);
  return {
    vendor: String(data.vendor || "").trim(),
    invoiceNo: String(data.invoiceNo || "").trim() || "AI",
    invoiceDate: String(data.invoiceDate || "").trim() || new Date().toISOString().slice(0, 10),
    note: "Extracted by AI (Grok) from the uploaded invoice.",
    source: "ai",
    totalCents,
    lines: mapped,
  };
}

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    p.stderr.on("data", (d) => { err += d.toString(); });
    p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(err || (cmd + " failed")))));
    p.on("error", reject);
  });
}

export async function pdfToJpegs(pdfBuffer) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pdi-pdf-"));
  const src = path.join(dir, "in.pdf");
  fs.writeFileSync(src, pdfBuffer);
  const prefix = path.join(dir, "page");
  try {
    await run("pdftoppm", ["-jpeg", "-r", "140", "-f", "1", "-l", String(MAX_PAGES), src, prefix]);
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".jpg")).sort();
    return files.map((f) => fs.readFileSync(path.join(dir, f)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function mimeOf(name, mime) {
  const m = (mime || "").toLowerCase();
  const n = (name || "").toLowerCase();
  if (m.includes("png") || n.endsWith(".png")) return "image/png";
  if (m.includes("webp") || n.endsWith(".webp")) return "image/webp";
  return "image/jpeg";
}

export async function extractWithGrok({ buffers, mime = "image/jpeg" }) {
  const apiKey = process.env.XAI_API_KEY;
  if (!apiKey) throw new Error("AI extraction is not configured");
  const content = [];
  for (const buf of buffers) {
    content.push({
      type: "image_url",
      image_url: {
        url: `data:${mime};base64,${buf.toString("base64")}`,
        detail: "high",
      },
    });
  }
  content.push({ type: "text", text: PROMPT });
  const body = {
    model: MODEL,
    temperature: 0,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: "You extract structured invoice data. Reply with JSON only." },
      { role: "user", content },
    ],
  };
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 180000);
  let res;
  try {
    res = await fetch(API_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: ac.signal,
    });
  } finally {
    clearTimeout(t);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    const clipped = text.replace(/Bearer\s+[A-Za-z0-9._-]+/g, "Bearer [redacted]").slice(0, 200);
    throw new Error(`AI extraction failed (${res.status}) ${clipped}`);
  }
  const json = await res.json();
  const raw = json.choices?.[0]?.message?.content || "";
  const cleaned = String(raw).replace(/^```json\s*/i, "").replace(/```$/i, "").trim();
  return mapAiToExtraction(cleaned);
}

export function requestId() {
  return crypto.randomBytes(8).toString("hex");
}
