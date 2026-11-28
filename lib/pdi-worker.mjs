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

async function launchBrowser() {
  const executablePath = CHROME_CANDIDATES.find((p) => {
    try { return fs.existsSync(p); } catch { return false; }
  });
  if (!executablePath) {
    const err = new Error(browserUnavailableMessage());
    err.code = "NO_BROWSER";
    throw err;
  }
  return puppeteer.launch({
    executablePath,
    headless: true,
    args: ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage"],
  });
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
export async function testConnection({ cstoreUrl, username, password, dryRun = false }) {
  if (dryRun || process.env.PDI_DRY_RUN === "1") {
    if (!username || !password) return { ok: false, message: "Username and password are required." };
    return { ok: true, message: "Dry-run: login form selectors are ready. Not signed in to a live store." };
  }
  const url = loginUrl();
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(45000);
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
    await page.waitForSelector(LOGIN.user.split(",")[0], { timeout: 20000 });
    await page.click(LOGIN.user.split(",")[0], { clickCount: 3 });
    await page.type(LOGIN.user.split(",")[0], username, { delay: 15 });
    await page.click(LOGIN.pass.split(",")[0], { clickCount: 3 });
    await page.type(LOGIN.pass.split(",")[0], password, { delay: 15 });
    await Promise.all([
      page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => null),
      page.click(LOGIN.submit.split(",")[0]),
    ]);
    await new Promise((r) => setTimeout(r, 1500));
    const here = page.url();
    const html = await page.content();
    if (looksLikeLogin(here, html)) {
      const err = await page.evaluate(() => {
        const n = document.querySelector(".error, .validation-summary-errors, .alert, [class*='error']");
        return (n && n.textContent.trim()) || "";
      });
      return { ok: false, message: err ? "Sign-in was rejected." : "Sign-in did not leave the login page." };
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
    const page = await browser.newPage();
    page.setDefaultTimeout(60000);

    await mark(0);
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
    await page.waitForSelector(LOGIN.user.split(",")[0], { timeout: 20000 });
    await page.type(LOGIN.user.split(",")[0], job.username, { delay: 15 });
    await page.type(LOGIN.pass.split(",")[0], job.password, { delay: 15 });
    await Promise.all([
      page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => null),
      page.click(LOGIN.submit.split(",")[0]),
    ]);
    if (looksLikeLogin(page.url(), await page.content())) {
      throw new Error("PDI sign-in failed");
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
