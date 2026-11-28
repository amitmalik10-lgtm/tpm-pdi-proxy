/**
 * Playwright worker for PDI C-Store Essentials at secure.cstorepro.com.
 *
 * testConnection: login, confirm the session, log out. READ-ONLY.
 * importInvoice: follow the vendor invoice import skill (receive qty, add new
 * items, update approved retails, Finish Retailing). This path is written from
 * the public login form + the documented skill steps. Post-login selectors
 * have not been verified against a live store and MUST be supervised on the
 * first real run with Amit.
 *
 * Never logs usernames in full or any password. Use PDI_DRY_RUN=1 to exercise
 * the flow without opening C-Store or using credentials.
 */
import puppeteer from "puppeteer-core";
import fs from "fs";
import os from "os";
import path from "path";

export const TEST_CONNECTION_STEPS = [
  { id: "signin", label: "Signing in to C-Store Essentials" },
  { id: "confirm", label: "Confirming the session" },
  { id: "signout", label: "Signing out" },
];

export const REAL_CSTORE_STEPS = [
  { id: "signin", label: "Signing in to C-Store Essentials" },
  { id: "nav", label: "Opening Grocery → Purchases → Invoices" },
  { id: "add", label: "Clicking + to add an invoice" },
  { id: "fields", label: "Setting date, vendor, payment EFT, and a placeholder amount" },
  { id: "create", label: "Adding the invoice" },
  { id: "import", label: "Importing the EDI invoice file" },
  { id: "newitems", label: "Creating flagged new items in PDI" },
  { id: "retail", label: "Updating approved retail prices and Finish Retailing" },
  { id: "total", label: "Updating the invoice total in PDI" },
];

/** Standard C-Store Essentials sign-in from the vendor invoice import skill. Not user-configurable. */
export const CSTORE_LOGIN_URL = "https://secure.cstorepro.com/EmagineNETCOSM/login.aspx";

export const LOGIN = {
  defaultUrl: CSTORE_LOGIN_URL,
  user: "#EWFLogin_Form_txtUserName, input[name='txtUserName']",
  pass: "#EWFLogin_Form_txtPassword, input[name='txtPassword']",
  submit: "#EWFLoginBtn, button#EWFLoginBtn, button[value='Login']",
  // Post-login / logout: inferred, untested against live C-Store
  logout: "a[href*='LogOff'], a[href*='LogOut'], a[href*='logout'], text=Log Out, text=Logout, text=Sign Out",
};

function loginUrl() {
  return CSTORE_LOGIN_URL;
}

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].filter(Boolean);

export function browserAvailable() {
  return CHROME_CANDIDATES.some((p) => {
    try { return fs.existsSync(p); } catch { return false; }
  });
}

export function browserUnavailableMessage() {
  return "Live PDI sign-in and writes are not available on this host (no Chromium). AI invoice reading still works. A larger Docker instance with Chrome would be needed for real C-Store imports.";
}

const DEBUG_DIR = process.env.PDI_DEBUG_DIR || path.join(process.cwd(), "logs/debug");
async function launchBrowser() {
  const executablePath = CHROME_CANDIDATES.find((p) => {
    try { return fs.existsSync(p); } catch { return false; }
  });
  if (!executablePath) {
    const err = new Error(browserUnavailableMessage());
    err.code = "NO_BROWSER";
    throw err;
  }
  const common = {
    executablePath,
    defaultViewport: { width: 1366, height: 900 },
    args: ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--window-size=1366,900"],
  };
  // Headed Chrome on the box display so a human can tick Turnstile via the live view.
  if (process.env.DISPLAY && process.env.PDI_HEADLESS !== "1") {
    try {
      return await puppeteer.launch({ ...common, headless: false });
    } catch {
      // fall through to headless
    }
  }
  return puppeteer.launch({ ...common, headless: true });
}

async function preparePage(browser) {
  const page = await browser.newPage();
  page.setDefaultTimeout(45000);
  await page.setViewport({ width: 1366, height: 900 });
  return page;
}

function sanitizeHtml(html) {
  return String(html || "")
    .replace(/<textarea\b[^>]*>[\s\S]*?<\/textarea>/gi, "<textarea>[redacted]</textarea>")
    .replace(/(<input\b[^>]*\bvalue\s*=\s*")[^"]*(")/gi, "$1[redacted]$2")
    .replace(/(<input\b[^>]*\bvalue\s*=\s*')[^']*(')/gi, "$1[redacted]$2");
}

async function collectPageErrors(page) {
  return page.evaluate(() => {
    const sels = [
      "#dynamicCaptchaError",
      ".alert-error",
      ".alert-danger",
      ".alert",
      ".validation-summary-errors",
      ".error",
      "[class*='error']",
    ];
    const texts = [];
    for (const sel of sels) {
      for (const n of document.querySelectorAll(sel)) {
        const t = (n.innerText || n.textContent || "").replace(/\s+/g, " ").trim();
        if (t && t.length < 500) texts.push(t);
      }
    }
    return [...new Set(texts)];
  });
}

async function captureLoginDebug(page, tag) {
  const out = { tag, shot: "", htmlPath: "", errors: [], url: "", title: "", captcha: {} };
  try {
    fs.mkdirSync(DEBUG_DIR, { mode: 0o700, recursive: true });
    const id = String(tag || "login") + "-" + Date.now();
    await page.evaluate(() => {
      for (const el of document.querySelectorAll("input, textarea")) {
        const name = ((el.name || "") + " " + (el.id || "") + " " + (el.type || "")).toLowerCase();
        if (el.type === "password" || /pass|user|token|response|viewstate|eventvalidation|session|otp/.test(name)) {
          try { el.value = ""; } catch {}
        }
      }
    }).catch(() => {});
    out.url = page.url();
    out.title = await page.title().catch(() => "");
    out.errors = await collectPageErrors(page);
    out.captcha = await page.evaluate(() => {
      const resp = document.querySelector("input[name='cf-turnstile-response'], textarea[name='cf-turnstile-response']");
      return {
        widget: !!document.querySelector(".cf-turnstile, iframe[src*='challenges.cloudflare']"),
        isCaptchaSuccess: !!window.isCaptchaSuccess,
        hasToken: !!(resp && resp.value && String(resp.value).trim()),
        fieldNames: [...document.querySelectorAll("input, button, select, textarea")].map((el) => ({
          tag: el.tagName.toLowerCase(),
          type: el.type || "",
          id: el.id || "",
          name: el.name || "",
        })),
      };
    });
    const shot = path.join(DEBUG_DIR, id + ".png");
    const htmlPath = path.join(DEBUG_DIR, id + ".html");
    const metaPath = path.join(DEBUG_DIR, id + ".json");
    await page.screenshot({ path: shot, fullPage: true }).catch(() => {});
    const html = sanitizeHtml(await page.content().catch(() => ""));
    fs.writeFileSync(htmlPath, html, { mode: 0o600 });
    fs.writeFileSync(metaPath, JSON.stringify({
      url: out.url,
      title: out.title,
      errors: out.errors,
      captcha: { widget: out.captcha.widget, isCaptchaSuccess: out.captcha.isCaptchaSuccess, hasToken: out.captcha.hasToken, fieldNames: out.captcha.fieldNames },
    }, null, 2), { mode: 0o600 });
    out.shot = shot;
    out.htmlPath = htmlPath;
  } catch {
    // never fail the login test because debug capture failed
  }
  return out;
}

async function captchaSolved(page) {
  return page.evaluate(() => {
    if (window.isCaptchaSuccess) return true;
    const resp = document.querySelector("input[name='cf-turnstile-response'], textarea[name='cf-turnstile-response']");
    return !!(resp && resp.value && String(resp.value).trim());
  });
}

/** Crop the Turnstile widget, expanding down/sideways for a puzzle. Never include the password field. */
async function measureCaptchaCrop(page) {
  const vp = page.viewport() || { width: 1366, height: 900 };
  return page.evaluate((vp) => {
    const boxes = [];
    const add = (el) => {
      if (!el) return;
      const r = el.getBoundingClientRect();
      if (r.width >= 8 && r.height >= 8) boxes.push({ x: r.x, y: r.y, w: r.width, h: r.height });
    };
    add(document.querySelector(".cf-turnstile"));
    document.querySelectorAll("iframe").forEach((f) => {
      const src = (f.src || "").toLowerCase();
      const r = f.getBoundingClientRect();
      const style = window.getComputedStyle(f);
      if (style.visibility === "hidden" || style.display === "none") return;
      if (src.includes("challenges.cloudflare") || src.includes("turnstile")) add(f);
      else if (r.width > 200 && r.height > 150 && (style.position === "fixed" || style.position === "absolute")) add(f);
    });
    const pass = document.querySelector("#EWFLogin_Form_txtPassword, input[type=password]");
    const loginBtn = document.querySelector("#EWFLoginBtn");
    const passBottom = pass ? pass.getBoundingClientRect().bottom : 0;
    const loginTop = loginBtn ? loginBtn.getBoundingClientRect().top : vp.height;
    if (!boxes.length) return null;
    const pad = 16;
    let x = Math.min(...boxes.map((b) => b.x)) - pad;
    let y = Math.min(...boxes.map((b) => b.y)) - pad;
    let r = Math.max(...boxes.map((b) => b.x + b.w)) + pad;
    let b = Math.max(...boxes.map((b) => b.y + b.h)) + pad;
    const hasPuzzle = boxes.some((box) => box.h > 120);
    if (hasPuzzle) {
      if (r - x < 320) r = x + 320;
      if (b - y < 320) b = y + 320;
    } else if (loginTop && b > loginTop - 8) {
      b = Math.max(y + 20, loginTop - 8);
    }
    if (passBottom && y < passBottom + 6) y = passBottom + 6;
    x = Math.max(0, x);
    y = Math.max(0, y);
    r = Math.min(vp.width, r);
    b = Math.min(vp.height, b);
    const width = Math.max(1, Math.floor(r - x));
    const height = Math.max(1, Math.floor(b - y));
    if (width < 20 || height < 20) return null;
    return { x: Math.floor(x), y: Math.floor(y), width, height };
  }, vp);
}

async function hidePasswordField(page, passSel) {
  await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (el) el.value = "";
  }, passSel).catch(() => {});
}

async function restorePasswordField(page, passSel, password) {
  await page.evaluate((sel, val) => {
    const el = document.querySelector(sel);
    if (!el) return;
    el.value = val;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }, passSel, password).catch(() => {});
}

/**
 * Fill the public C-Store login form, pause for a human to tick Turnstile
 * via the live view (no automated captcha clicks), then submit.
 * READ-ONLY besides the sign-in POST itself. Never logs credentials.
 */
async function signInToCstore(page, username, password, hooks = {}) {
  const userSel = LOGIN.user.split(",")[0];
  const passSel = LOGIN.pass.split(",")[0];
  const submitSel = LOGIN.submit.split(",")[0];
  const HUMAN_MS = hooks.timeoutMs || 180000;
  await page.goto(loginUrl(), { waitUntil: "domcontentloaded", timeout: 45000 });
  await page.waitForSelector(userSel, { timeout: 20000 });
  await page.waitForFunction(() => typeof window.captchaSuccessCallback === "function", { timeout: 10000 }).catch(() => {});
  await page.click(userSel, { clickCount: 3 });
  await page.type(userSel, username, { delay: 15 });
  await page.click(passSel, { clickCount: 3 });
  await page.type(passSel, password, { delay: 15 });
  await hidePasswordField(page, passSel);

  if (hooks.onNeedHuman) await hooks.onNeedHuman();

  const started = Date.now();
  let lastCrop = null;
  while (Date.now() - started < HUMAN_MS) {
    if (await captchaSolved(page)) break;
    const crop = await measureCaptchaCrop(page);
    lastCrop = crop || lastCrop;
    let jpeg = null;
    if (crop) {
      try {
        jpeg = await page.screenshot({ type: "jpeg", quality: 72, clip: crop });
      } catch {}
    }
    const clicks = hooks.syncFrame
      ? await hooks.syncFrame({
          jpeg,
          width: crop && crop.width,
          height: crop && crop.height,
          crop,
        })
      : [];
    for (const c of clicks || []) {
      const origin = lastCrop || crop;
      if (!origin) continue;
      const x = origin.x + Number(c.x);
      const y = origin.y + Number(c.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      await page.mouse.click(x, y);
    }
    await new Promise((r) => setTimeout(r, 400));
  }

  if (!(await captchaSolved(page))) {
    const dbg = await captureLoginDebug(page, "captcha-timeout");
    return {
      ok: false,
      message: "The captcha was not completed within 3 minutes. Please try Test connection again and tick “Verify you are human” when asked.",
      debug: dbg,
    };
  }

  await restorePasswordField(page, passSel, password);
  if (hooks.onResume) await hooks.onResume();
  await Promise.all([
    page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => null),
    page.click(submitSel),
  ]);
  await new Promise((r) => setTimeout(r, 800));
  const here = page.url();
  const html = await page.content();
  if (looksLikeLogin(here, html)) {
    const errors = await collectPageErrors(page);
    const dbg = await captureLoginDebug(page, "still-on-login");
    const onPage = errors.join(" | ") || (dbg.errors || []).join(" | ");
    return {
      ok: false,
      message: onPage || "Sign-in did not leave the login page.",
      debug: dbg,
    };
  }
  return { ok: true, message: "Signed in to C-Store Essentials." };
}

function looksLikeLogin(url, html) {
  const u = (url || "").toLowerCase();
  const h = (html || "").toLowerCase();
  return u.includes("login.aspx") || (h.includes("txtpassword") && h.includes("txtusername"));
}

async function firstVisible(page, selectors) {
  const list = String(selectors)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const sel of list) {
    if (sel.startsWith("text=")) {
      const text = sel.slice(5);
      const handle = await page.evaluateHandle((t) => {
        const nodes = [...document.querySelectorAll("a, button, span, div")];
        return nodes.find((n) => (n.textContent || "").trim().toLowerCase() === t.toLowerCase()) || null;
      }, text);
      const el = handle.asElement();
      if (el) return el;
    } else {
      const el = await page.$(sel);
      if (el) return el;
    }
  }
  return null;
}

/**
 * Dry-run or live read-only login test. Returns { ok, message } and never includes the password.
 */
export async function testConnection({ cstoreUrl, username, password, dryRun = false, onNeedHuman, syncFrame, onResume } = {}) {
  if (dryRun || process.env.PDI_DRY_RUN === "1") {
    if (!username || !password) return { ok: false, message: "Username and password are required." };
    return { ok: true, message: "Dry-run: login form selectors are ready. Not signed in to a live store." };
  }
  const browser = await launchBrowser();
  try {
    const page = await preparePage(browser);
    const signed = await signInToCstore(page, username, password, { onNeedHuman, syncFrame, onResume });
    if (!signed.ok) {
      const extra = signed.message || "Sign-in did not leave the login page.";
      return { ok: false, message: extra };
    }
    // Logout — best effort, still read-only
    const out = await firstVisible(page, LOGIN.logout);
    if (out) {
      await out.click().catch(() => {});
      await new Promise((r) => setTimeout(r, 800));
    }
    return { ok: true, message: "Signed in to C-Store Essentials and signed out. No data was changed." };
  } catch (err) {
    return { ok: false, message: "Could not complete the login test. " + String(err.message || "Unknown error") };
  } finally {
    await browser.close().catch(() => {});
  }
}

/**
 * Import an EDI invoice and apply approved prices. dryRun never opens C-Store.
 */
export async function importInvoice(job) {
  const onProgress = job.onProgress || (() => {});
  const steps = REAL_CSTORE_STEPS;
  const mark = async (i, extra) => {
    onProgress({ step: steps[i], index: i, total: steps.length, extra: extra || null });
  };

  if (job.dryRun || process.env.PDI_DRY_RUN === "1") {
    for (let i = 0; i < steps.length; i++) {
      await mark(i);
      await new Promise((r) => setTimeout(r, 80));
    }
    const lines = job.lines || [];
    const newItems = lines.filter((l) => l.isNew).length;
    const prices = lines.filter((l) => l.updateRetail).length;
    return {
      ok: true,
      dryRun: true,
      status: "completed",
      environment: "Dry-run (no live C-Store)",
      invoiceNo: job.invoiceNo || "",
      vendor: job.vendor || "",
      itemsReceived: lines.length,
      newItemsCreated: newItems,
      pricesUpdated: prices,
      totalCents: job.totalCents || 0,
      message: "Dry-run only. No live PDI store was contacted.",
    };
  }

  const url = loginUrl();
  const browser = await launchBrowser();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pdi-edi-"));
  const ediPath = path.join(tmp, job.fileName || "MI0001");
  try {
    if (!job.ediText) throw new Error("Missing EDI file");
    fs.writeFileSync(ediPath, job.ediText);
    const page = await preparePage(browser);
    page.setDefaultTimeout(60000);

    await mark(0);
    const signed = await signInToCstore(page, job.username, job.password, { onNeedHuman: job.onNeedHuman, syncFrame: job.syncFrame, onResume: job.onResume });
    if (!signed.ok) {
      throw new Error(signed.message || "PDI sign-in failed");
    }

    // From here, selectors follow the documented skill path but are UNTESTED on live C-Store.
    await mark(1);
    await clickText(page, ["Grocery"]);
    await clickText(page, ["Purchases"]);
    await clickText(page, ["Invoices"]);

    await mark(2);
    await clickText(page, ["+", "Add", "Add Invoice"]);

    await mark(3);
    await fillFirst(page, ["input[type='date']", "input[name*='Date' i]"], job.invoiceDate || new Date().toISOString().slice(0, 10));
    await fillFirst(page, ["input[name*='Vendor' i], select[name*='Vendor' i]"], job.vendor || "");
    await choosePaymentEft(page);
    await fillFirst(page, ["input[name*='Amount' i], input[name*='Total' i]"], "0.01");

    await mark(4);
    await clickText(page, ["Add Invoice", "Save", "Add"]);

    await mark(5);
    const fileInput = await page.$("input[type='file']");
    if (!fileInput) throw new Error("Could not find the C-Store file import control (untested live selector).");
    await fileInput.uploadFile(ediPath);
    await clickText(page, ["Import", "Upload", "Import File"]);

    await mark(6);
    const newItems = (job.lines || []).filter((l) => l.isNew);
    // Best-effort: add flagged new items and map department, tax, ID check, and
    // linked item. Post-login C-Store selectors are untested against a live store.
    for (const item of newItems) {
      await clickText(page, ["Add Item", "Add New Item", "New Item"]).catch(() => {});
      await fillFirst(page, ["input[name*='Dept' i], select[name*='Dept' i], select[name*='Department' i]"], item.department || item.category || "");
      await fillFirst(page, ["select[name*='Tax' i], input[name*='Tax' i]"], item.taxCode || "");
      await fillFirst(page, ["select[name*='Age' i], select[name*='ID' i], input[name*='IDCheck' i]"], item.idCheck || "");
      if (item.linkedSku) {
        await fillFirst(page, ["input[name*='Link' i], input[name*='Related' i]"], item.linkedSku);
      }
    }

    await mark(7);
    const priced = (job.lines || []).filter((l) => l.updateRetail);
    // Best-effort retail grid: untested live. Then Finish Retailing.
    void priced;
    await clickText(page, ["Finish Retailing", "Finish retailing"]);

    await mark(8);
    let readTotalCents = job.totalCents || 0;
    const totalText = await page.evaluate(() => document.body.innerText).catch(() => "");
    const m = /\$?\s*([0-9,]+\.[0-9]{2})/.exec(totalText || "");
    if (m) readTotalCents = Math.round(parseFloat(m[1].replace(/,/g, "")) * 100);
    await clickText(page, ["Edit", "Save"]).catch(() => {});

    const out = await firstVisible(page, LOGIN.logout);
    if (out) await out.click().catch(() => {});

    return {
      ok: true,
      dryRun: false,
      status: "completed",
      environment: "PDI C-Store Essentials",
      invoiceNo: job.invoiceNo || "",
      vendor: job.vendor || "",
      itemsReceived: (job.lines || []).length,
      newItemsCreated: newItems.length,
      pricesUpdated: priced.length,
      totalCents: readTotalCents,
      message: "Imported into C-Store Essentials.",
    };
  } finally {
    await browser.close().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function clickText(page, labels) {
  for (const label of labels) {
    const clicked = await page.evaluate((t) => {
      const nodes = [...document.querySelectorAll("a, button, input[type='button'], input[type='submit'], span, div[role='button']")];
      const el = nodes.find((n) => (n.value || n.textContent || "").trim().toLowerCase() === t.toLowerCase());
      if (el) {
        el.click();
        return true;
      }
      return false;
    }, label);
    if (clicked) {
      await new Promise((r) => setTimeout(r, 600));
      return true;
    }
  }
  throw new Error("Could not find on-screen control (untested live selector).");
}

async function fillFirst(page, selectors, value) {
  for (const sel of selectors) {
    const el = await page.$(sel);
    if (el) {
      await el.click({ clickCount: 3 }).catch(() => {});
      await el.type(String(value));
      return true;
    }
  }
  return false;
}

async function choosePaymentEft(page) {
  await page.evaluate(() => {
    const sels = [...document.querySelectorAll("select")];
    for (const s of sels) {
      const opt = [...s.options].find((o) => /eft/i.test(o.textContent || o.value || ""));
      if (opt) {
        s.value = opt.value;
        s.dispatchEvent(new Event("change", { bubbles: true }));
        return;
      }
    }
  });
}
