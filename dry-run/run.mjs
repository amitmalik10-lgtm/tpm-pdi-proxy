import { testConnection, importInvoice, REAL_CSTORE_STEPS, LOGIN } from "../lib/pdi-worker.mjs";
import { mapAiToExtraction } from "../lib/extract-ai.mjs";
import { maskUsername } from "../lib/crypto-store.mjs";

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

// Selector sanity (public login form — recorded from login.aspx, no credentials used)
assert(LOGIN.user.includes("txtUserName"), "username selector");
assert(LOGIN.pass.includes("txtPassword"), "password selector");
assert(LOGIN.submit.includes("EWFLoginBtn"), "login button selector");
assert(REAL_CSTORE_STEPS.length === 9, "step count");

const test = await testConnection({
  cstoreUrl: "https://secure.cstorepro.com",
  username: "fake_user",
  password: "fake_password",
  dryRun: true,
});
assert(test.ok && /dry-run/i.test(test.message), "dry-run testConnection: " + test.message);

const mapped = mapAiToExtraction({
  vendor: "Tripi Foods",
  invoiceNo: "12345",
  invoiceDate: "2026-11-12",
  total: 10.5,
  lines: [{ name: "Test Item", upc: "123", caseCost: 12, packQty: 12, qty: 1, unitCost: 1, vendorItem: "V1" }],
});
assert(mapped.vendor === "Tripi Foods" && mapped.lines.length === 1 && mapped.lines[0].caseCostCents === 1200, "mapAiToExtraction");
assert(maskUsername("turboowner") === "tu***r", "mask " + maskUsername("turboowner"));

const imp = await importInvoice({
  dryRun: true,
  vendor: "Tripi Foods",
  invoiceNo: "12345",
  ediText: "A",
  fileName: "MI0001",
  totalCents: 1050,
  lines: [
    { sku: "123", name: "Test Item", isNew: true, updateRetail: true },
    { sku: "456", name: "Old Item", isNew: false, updateRetail: true },
  ],
});
assert(imp.ok && imp.dryRun && imp.newItemsCreated === 1 && imp.pricesUpdated === 2 && imp.itemsReceived === 2, "dry-run import " + JSON.stringify(imp));

console.log("DRY_RUN_OK", {
  steps: REAL_CSTORE_STEPS.length,
  testMessage: test.message,
  import: { itemsReceived: imp.itemsReceived, newItemsCreated: imp.newItemsCreated, pricesUpdated: imp.pricesUpdated, environment: imp.environment },
});
