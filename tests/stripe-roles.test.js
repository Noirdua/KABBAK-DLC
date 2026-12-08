/* Regression tests for DLC release #4: the Stripe plugin's entitlement handling.
 *  H1 renewal (invoice.paid, Basil + legacy shapes) must not wipe grantedRoles;
 *     cancellation revokes exactly what the subscription granted.
 *  H2 metadata.roles is never trusted; admin-level roles are always refused.
 *  M1 an unpaid checkout.session.completed neither grants nor revokes.
 *  M2 duplicate and out-of-order events are ignored; state is bounded and
 *     written atomically.
 *
 * The tests drive the real webhook route through a fake plugin context (in-memory
 * client registry that, like the API's, drops unknown `subscription` fields). */
const { after, afterEach, before, beforeEach, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const API_ROOT = process.env.KABBAK_API_ROOT || path.resolve(__dirname, "..", "..", "KABBAK-API");
const express = require(path.join(API_ROOT, "node_modules", "express"));
const { createHttpError } = require(path.join(API_ROOT, "src/lib/http-errors"));
const register = require("../plugins/stripe/server.js");
const { isPrivilegedRole, normalizeStripeEvent, writeJsonAtomic } = register.__test;

const TIERS = [
  { id: "pro", accessLevel: "premium", price: { providerPlanId: "price_pro" } },
  { id: "plus", accessLevel: "", price: { providerPlanId: "price_plus" } }
];

let server;
let base;
let dataDir;
let config;
let clients;
let seq;

// Mirrors the API registry's normalizeSubscription: only these fields survive.
function storeSubscription(value) {
  if (!value || !value.provider) return undefined;
  const text = (raw, max) => String(raw || "").slice(0, max);
  return {
    provider: text(value.provider, 40),
    status: text(value.status, 40),
    customerId: text(value.customerId, 200),
    subscriptionId: text(value.subscriptionId, 200),
    priceId: text(value.priceId, 200),
    currentPeriodEnd: text(value.currentPeriodEnd, 40),
    updatedAt: text(value.updatedAt, 40),
    previousAccessLevel: text(value.previousAccessLevel, 40),
    grantedRoles: Array.isArray(value.grantedRoles) ? value.grantedRoles.map(String) : []
  };
}

function createContext() {
  const passthrough = (_request, _response, next) => next();
  return {
    createHttpError,
    dataDir,
    readConfig: () => config,
    writeConfig: (next) => { config = next; return next; },
    requireApi(relative) {
      switch (relative) {
        case "src/services/api-client-registry":
          return {
            readManagedApiClients: () => clients.map((client) => structuredClone(client)),
            upsertManagedApiClient: (client) => {
              const index = clients.findIndex((entry) => entry.id === client.id);
              const stored = { ...client, subscription: storeSubscription(client.subscription) };
              if (index >= 0) clients[index] = stored; else clients.push(stored);
              return stored;
            }
          };
        case "src/services/api-roles":
          return { listRoleDefinitions: () => TIERS };
        case "src/middleware/api-key":
          return { requireApiKey: passthrough };
        case "src/middleware/api-client-capability":
          return { ADMIN_API_MANAGEMENT_CAPABILITY: { anyRoles: [], anyScopes: [] }, requireApiClientCapability: () => passthrough };
        case "node_modules/stripe":
          // Signature verification is the SDK's job; here the body is the event.
          return { webhooks: { constructEvent: (raw) => JSON.parse(raw.toString("utf8")) } };
        default:
          return require(path.join(API_ROOT, relative));
      }
    }
  };
}

before(async () => {
  const app = express();
  app.use(express.json({ verify: (request, _response, buffer) => { request.rawBody = buffer; } }));
  app.use((_request, response, next) => {
    response.apiSuccess = (data) => response.json({ success: true, data });
    next();
  });
  const router = express.Router();
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "stripe-plugin-test-"));
  config = {};
  clients = [];
  register(router, createContext());
  app.use("/webhook-base", router);
  app.use((error, _request, response, _next) => {
    response.status(error.statusCode || error.status || 500).json({ success: false, error: { message: error.message } });
  });
  server = await new Promise((resolve) => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });
  base = `http://127.0.0.1:${server.address().port}/webhook-base`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(() => {
  seq = 0;
  config = { webhookSecret: "whsec_test" };
  clients = [{ id: "cli_1", name: "Reader", roles: ["reader"], accessLevel: "free" }];
  fs.rmSync(path.join(dataDir, "state.json"), { force: true });
  fs.rmSync(path.join(dataDir, "events.json"), { force: true });
});

afterEach(() => {
  const leftovers = fs.readdirSync(dataDir).filter((name) => name.endsWith(".tmp"));
  assert.deepEqual(leftovers, [], "atomic writes must not leave temp files behind");
});

// --- Stripe payload builders -------------------------------------------------

function stripeEvent(type, object, { id, created } = {}) {
  seq += 1;
  return { id: id || `evt_${seq}`, created: created ?? 1000 + seq, type, data: { object } };
}

function subscriptionObject(overrides = {}) {
  return {
    id: "sub_1",
    customer: "cus_1",
    status: "active",
    metadata: { clientId: "cli_1" },
    items: { data: [{ price: { id: "price_pro" } }] },
    current_period_end: 1900000000,
    ...overrides
  };
}

// `invoice.paid` as sent by Stripe's Basil API versions: no top-level
// `subscription`, price under lines[].pricing.price_details.
function basilInvoice(overrides = {}) {
  return {
    id: "in_1",
    customer: "cus_1",
    status: "paid",
    parent: { subscription_details: { subscription: "sub_1", metadata: { clientId: "cli_1" } } },
    lines: {
      data: [{
        pricing: { price_details: { price: "price_pro", product: "prod_1" } },
        parent: { subscription_item_details: { subscription: "sub_1" } },
        period: { end: 1900000000 }
      }]
    },
    ...overrides
  };
}

// The pre-Basil shape.
function legacyInvoice() {
  return {
    id: "in_2",
    customer: "cus_1",
    status: "paid",
    subscription: "sub_1",
    lines: { data: [{ price: { id: "price_pro" } }] },
    subscription_details: { metadata: { clientId: "cli_1" } }
  };
}

async function deliver(event) {
  const response = await fetch(`${base}/webhook`, {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": "t=1,v1=fake" },
    body: JSON.stringify(event)
  });
  return { status: response.status, body: (await response.json()).data };
}

const client = (id = "cli_1") => clients.find((entry) => entry.id === id);
const readState = () => JSON.parse(fs.readFileSync(path.join(dataDir, "state.json"), "utf8"));

// --- H1 ----------------------------------------------------------------------

describe("H1: renewals and cancellation", () => {
  test("Basil-shaped invoice.paid resolves price, subscription and client", () => {
    const parsed = normalizeStripeEvent(stripeEvent("invoice.paid", basilInvoice()));
    assert.equal(parsed.priceId, "price_pro");
    assert.equal(parsed.subscriptionId, "sub_1");
    assert.equal(parsed.clientId, "cli_1");
    assert.equal(parsed.active, true);
    assert.equal(parsed.currentPeriodEnd, new Date(1900000000 * 1000).toISOString());
  });

  test("legacy-shaped invoice.paid still resolves", () => {
    const parsed = normalizeStripeEvent(stripeEvent("invoice.paid", legacyInvoice()));
    assert.equal(parsed.priceId, "price_pro");
    assert.equal(parsed.subscriptionId, "sub_1");
    assert.equal(parsed.clientId, "cli_1");
  });

  test("invoice.paid not tied to a subscription changes nothing", async () => {
    const result = await deliver(stripeEvent("invoice.paid", { id: "in_x", customer: "cus_1", lines: { data: [] }, metadata: { clientId: "cli_1" } }));
    assert.deepEqual(result.body.granted, []);
    assert.deepEqual(client().roles, ["reader"]);
  });

  test("renewal does not wipe grantedRoles, and a later cancel still revokes", async () => {
    const created = await deliver(stripeEvent("customer.subscription.created", subscriptionObject()));
    assert.deepEqual(created.body.granted, ["pro"]);
    assert.deepEqual(client().roles, ["reader", "pro"]);
    assert.equal(client().accessLevel, "premium");

    await deliver(stripeEvent("invoice.paid", basilInvoice()));
    assert.deepEqual(client().subscription.grantedRoles, ["pro"], "renewal must keep the grant record");
    assert.equal(client().subscription.subscriptionId, "sub_1");
    assert.equal(client().subscription.priceId, "price_pro");

    const cancelled = await deliver(stripeEvent("customer.subscription.deleted", subscriptionObject({ status: "canceled" })));
    assert.deepEqual(cancelled.body.revoked, ["pro"]);
    assert.deepEqual(client().roles, ["reader"]);
    assert.equal(client().accessLevel, "free", "previous access level is restored");
  });

  test("a renewal whose price cannot be mapped keeps the earlier grant", async () => {
    await deliver(stripeEvent("customer.subscription.created", subscriptionObject()));
    const unknownPrice = basilInvoice({
      lines: { data: [{ pricing: { price_details: { price: "price_unmapped" } } }] }
    });
    const renewal = await deliver(stripeEvent("invoice.paid", unknownPrice));
    assert.deepEqual(renewal.body.revoked, []);
    assert.deepEqual(client().subscription.grantedRoles, ["pro"]);
    assert.deepEqual(client().roles, ["reader", "pro"]);

    const cancelled = await deliver(stripeEvent("customer.subscription.deleted", subscriptionObject({ status: "canceled" })));
    assert.deepEqual(cancelled.body.revoked, ["pro"]);
  });

  test("legacy invoice.paid after the subscription event keeps the record too", async () => {
    await deliver(stripeEvent("customer.subscription.created", subscriptionObject()));
    await deliver(stripeEvent("invoice.paid", legacyInvoice()));
    assert.deepEqual(client().subscription.grantedRoles, ["pro"]);
  });

  test("unpaid and canceled status updates revoke", async () => {
    for (const status of ["unpaid", "canceled"]) {
      clients = [{ id: "cli_1", roles: ["reader"], accessLevel: "free" }];
      fs.rmSync(path.join(dataDir, "state.json"), { force: true });
      await deliver(stripeEvent("customer.subscription.created", subscriptionObject()));
      assert.ok(client().roles.includes("pro"));
      const result = await deliver(stripeEvent("customer.subscription.updated", subscriptionObject({ status })));
      assert.deepEqual(result.body.revoked, ["pro"], status);
      assert.deepEqual(client().roles, ["reader"], status);
    }
  });

  test("past_due does not change access", async () => {
    await deliver(stripeEvent("customer.subscription.created", subscriptionObject()));
    const result = await deliver(stripeEvent("customer.subscription.updated", subscriptionObject({ status: "past_due" })));
    assert.deepEqual(result.body.revoked, []);
    assert.deepEqual(client().roles, ["reader", "pro"]);
  });

  test("cancelling one subscription revokes only its roles, not another's", async () => {
    await deliver(stripeEvent("customer.subscription.created", subscriptionObject({ id: "sub_A" })));
    await deliver(stripeEvent("customer.subscription.created", subscriptionObject({
      id: "sub_B",
      items: { data: [{ price: { id: "price_plus" } }] }
    })));
    assert.deepEqual(client().roles, ["reader", "pro", "plus"]);

    const first = await deliver(stripeEvent("customer.subscription.deleted", subscriptionObject({ id: "sub_A", status: "canceled" })));
    assert.deepEqual(first.body.revoked, ["pro"]);
    assert.deepEqual(client().roles, ["reader", "plus"]);

    const second = await deliver(stripeEvent("customer.subscription.deleted", subscriptionObject({
      id: "sub_B",
      status: "canceled",
      items: { data: [{ price: { id: "price_plus" } }] }
    })));
    assert.deepEqual(second.body.revoked, ["plus"]);
    assert.deepEqual(client().roles, ["reader"]);
  });

  test("a role granted by two subscriptions survives cancelling one", async () => {
    await deliver(stripeEvent("customer.subscription.created", subscriptionObject({ id: "sub_A" })));
    await deliver(stripeEvent("customer.subscription.created", subscriptionObject({ id: "sub_B" })));
    await deliver(stripeEvent("customer.subscription.deleted", subscriptionObject({ id: "sub_A", status: "canceled" })));
    assert.ok(client().roles.includes("pro"));
    await deliver(stripeEvent("customer.subscription.deleted", subscriptionObject({ id: "sub_B", status: "canceled" })));
    assert.ok(!client().roles.includes("pro"));
  });
});

// --- H2 ----------------------------------------------------------------------

describe("H2: roles never come from metadata blindly", () => {
  test("isPrivilegedRole", () => {
    for (const role of ["admin", "Admin", "api:admin", "owner", "moderator", "super-admin", "site_owner", "root", "mod", "admin:billing", ""]) {
      assert.equal(isPrivilegedRole(role), true, role);
    }
    for (const role of ["pro", "plus", "reader", "premium-reader", "badminton"]) {
      assert.equal(isPrivilegedRole(role), false, role);
    }
  });

  test("metadata roles are ignored by default (admin cannot be granted)", async () => {
    const result = await deliver(stripeEvent("customer.subscription.created", subscriptionObject({
      metadata: { clientId: "cli_1", roles: "admin,moderator,beta" }
    })));
    assert.deepEqual(result.body.granted, ["pro"], "only the price-mapped role is granted");
    assert.deepEqual(client().roles, ["reader", "pro"]);
    assert.ok(!client().subscription.grantedRoles.includes("admin"));
  });

  test("an unmapped price with admin metadata grants nothing", async () => {
    const result = await deliver(stripeEvent("customer.subscription.created", subscriptionObject({
      items: { data: [{ price: { id: "price_unmapped" } }] },
      metadata: { clientId: "cli_1", roles: "admin" }
    })));
    assert.deepEqual(result.body.granted, []);
    assert.deepEqual(client().roles, ["reader"]);
  });

  test("with allowMetadataRoles, only allowlisted non-privileged roles pass", async () => {
    config = { webhookSecret: "whsec_test", allowMetadataRoles: true, grantableRoles: ["beta", "admin", "api:admin"] };
    const result = await deliver(stripeEvent("customer.subscription.created", subscriptionObject({
      metadata: { clientId: "cli_1", roles: "admin api:admin beta gamma" }
    })));
    assert.deepEqual(result.body.granted.sort(), ["beta", "pro"]);
    assert.ok(!client().roles.includes("admin"));
    assert.ok(!client().roles.includes("gamma"), "not on the allowlist");
    assert.match((readEventsLog()[0] || {}).note, /refused privileged roles: admin, api:admin/);
  });

  test("allowMetadataRoles with an empty allowlist grants nothing from metadata", async () => {
    config = { webhookSecret: "whsec_test", allowMetadataRoles: true };
    const result = await deliver(stripeEvent("customer.subscription.created", subscriptionObject({
      metadata: { clientId: "cli_1", roles: "beta" }
    })));
    assert.deepEqual(result.body.granted, ["pro"]);
  });

  test("the plugin's priceRoles map drives roles and privileged entries are refused", async () => {
    config = {
      webhookSecret: "whsec_test",
      priceRoles: { price_gold: ["gold", "reader-plus"], price_evil: "admin" }
    };
    const gold = await deliver(stripeEvent("customer.subscription.created", subscriptionObject({
      items: { data: [{ price: { id: "price_gold" } }] }
    })));
    assert.deepEqual(gold.body.granted, ["gold", "reader-plus"]);

    clients = [{ id: "cli_1", roles: ["reader"], accessLevel: "free" }];
    fs.rmSync(path.join(dataDir, "state.json"), { force: true });
    const evil = await deliver(stripeEvent("customer.subscription.created", subscriptionObject({
      items: { data: [{ price: { id: "price_evil" } }] }
    })));
    assert.deepEqual(evil.body.granted, []);
    assert.deepEqual(client().roles, ["reader"]);
  });

  test("a tier whose id is admin-level is refused", async () => {
    TIERS.push({ id: "admin", price: { providerPlanId: "price_tier_admin" } });
    try {
      await deliver(stripeEvent("customer.subscription.created", subscriptionObject({
        items: { data: [{ price: { id: "price_tier_admin" } }] }
      })));
      assert.deepEqual(client().roles, ["reader"]);
    } finally {
      TIERS.pop();
    }
  });
});

function readEventsLog() {
  return JSON.parse(fs.readFileSync(path.join(dataDir, "events.json"), "utf8"));
}

// --- M1 ----------------------------------------------------------------------

describe("M1: checkout payment status", () => {
  const checkout = (paymentStatus, overrides = {}) => ({
    id: "cs_1",
    customer: "cus_1",
    subscription: "sub_1",
    client_reference_id: "cli_1",
    payment_status: paymentStatus,
    status: "complete",
    ...overrides
  });

  test("unpaid checkout.session.completed grants nothing", async () => {
    const result = await deliver(stripeEvent("checkout.session.completed", checkout("unpaid")));
    assert.deepEqual(result.body.granted, []);
    assert.deepEqual(client().roles, ["reader"]);
  });

  test("unpaid checkout.session.completed does not revoke an active subscription", async () => {
    await deliver(stripeEvent("customer.subscription.created", subscriptionObject()));
    const result = await deliver(stripeEvent("checkout.session.completed", checkout("unpaid")));
    assert.deepEqual(result.body.revoked, []);
    assert.deepEqual(client().roles, ["reader", "pro"]);
    assert.deepEqual(client().subscription.grantedRoles, ["pro"]);
  });

  test("async_payment_succeeded grants (price comes from the subscription events)", async () => {
    await deliver(stripeEvent("checkout.session.completed", checkout("unpaid")));
    // Checkout sessions carry no price; the paid invoice for the subscription does.
    const paid = await deliver(stripeEvent("invoice.paid", basilInvoice()));
    assert.deepEqual(paid.body.granted, ["pro"]);
    assert.deepEqual(client().roles, ["reader", "pro"]);
  });

  test("async_payment_succeeded alone is an active event; async_payment_failed is a no-op", () => {
    assert.equal(normalizeStripeEvent(stripeEvent("checkout.session.async_payment_succeeded", checkout("paid"))).active, true);
    assert.equal(normalizeStripeEvent(stripeEvent("checkout.session.async_payment_failed", checkout("unpaid"))).active, null);
    assert.equal(normalizeStripeEvent(stripeEvent("checkout.session.completed", checkout("unpaid"))).active, null);
    assert.equal(normalizeStripeEvent(stripeEvent("checkout.session.completed", checkout("paid"))).active, true);
    assert.equal(normalizeStripeEvent(stripeEvent("checkout.session.completed", checkout("no_payment_required"))).active, true);
  });
});

// --- M2 ----------------------------------------------------------------------

describe("M2: idempotency, ordering, atomic state", () => {
  test("a redelivered event id is applied once", async () => {
    const created = stripeEvent("customer.subscription.created", subscriptionObject(), { id: "evt_dup_1", created: 100 });
    const deleted = stripeEvent("customer.subscription.deleted", subscriptionObject({ status: "canceled" }), { id: "evt_dup_2", created: 200 });
    await deliver(created);
    await deliver(deleted);
    assert.deepEqual(client().roles, ["reader"]);

    const replay = await deliver(created);
    assert.equal(replay.status, 202);
    assert.equal(replay.body.duplicate, true);
    assert.deepEqual(replay.body.granted, []);
    assert.deepEqual(client().roles, ["reader"], "replayed grant must not resurrect access");
    assert.equal(readEventsLog().filter((entry) => entry.stripeEventId === "evt_dup_1").length, 1);
  });

  test("an older event arriving after a newer one is ignored", async () => {
    await deliver(stripeEvent("customer.subscription.created", subscriptionObject(), { created: 100 }));
    await deliver(stripeEvent("customer.subscription.deleted", subscriptionObject({ status: "canceled" }), { created: 300 }));
    assert.deepEqual(client().roles, ["reader"]);

    const late = await deliver(stripeEvent("customer.subscription.updated", subscriptionObject(), { created: 200 }));
    assert.deepEqual(late.body.granted, []);
    assert.deepEqual(client().roles, ["reader"], "late 'active' update must not re-grant after the cancel");
    assert.match(readEventsLog()[0].note, /older than the last event/);
  });

  test("a late renewal after cancellation does not re-grant either", async () => {
    await deliver(stripeEvent("customer.subscription.created", subscriptionObject(), { created: 100 }));
    await deliver(stripeEvent("customer.subscription.deleted", subscriptionObject({ status: "canceled" }), { created: 300 }));
    await deliver(stripeEvent("invoice.paid", basilInvoice(), { created: 250 }));
    assert.deepEqual(client().roles, ["reader"]);
  });

  test("an event newer than the last applied one is applied", async () => {
    await deliver(stripeEvent("customer.subscription.created", subscriptionObject(), { created: 100 }));
    await deliver(stripeEvent("customer.subscription.deleted", subscriptionObject({ status: "canceled" }), { created: 200 }));
    await deliver(stripeEvent("customer.subscription.updated", subscriptionObject(), { created: 300 }));
    assert.deepEqual(client().roles, ["reader", "pro"]);
  });

  test("ordering is tracked per subscription", async () => {
    await deliver(stripeEvent("customer.subscription.created", subscriptionObject({ id: "sub_A" }), { created: 500 }));
    const other = await deliver(stripeEvent("customer.subscription.created", subscriptionObject({
      id: "sub_B",
      items: { data: [{ price: { id: "price_plus" } }] }
    }), { created: 100 }));
    assert.deepEqual(other.body.granted, ["plus"], "an older timestamp on a different subscription is fine");
  });

  test("ordering survives the API dropping unknown subscription fields", async () => {
    await deliver(stripeEvent("customer.subscription.deleted", subscriptionObject({ status: "canceled" }), { created: 300 }));
    assert.equal(client().subscription.lastEventCreated, undefined);
    assert.equal(readState().subscriptions.sub_1.lastCreated, 300);
  });

  test("processed event ids are bounded", async () => {
    // Events for unknown clients still count as processed.
    for (let index = 0; index < 1010; index += 1) {
      await deliver(stripeEvent("invoice.payment_failed", { id: `in_${index}`, customer: "cus_nobody" }, { id: `evt_bound_${index}` }));
    }
    const state = readState();
    assert.equal(state.processedEvents.length, 1000);
    assert.equal(state.processedEvents.at(-1), "evt_bound_1009");
    assert.ok(!state.processedEvents.includes("evt_bound_0"));
  });

  test("writeJsonAtomic replaces the file without leaving a temp file", () => {
    const file = path.join(dataDir, "atomic.json");
    writeJsonAtomic(file, { a: 1 });
    writeJsonAtomic(file, { a: 2 });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { a: 2 });
    assert.deepEqual(fs.readdirSync(dataDir).filter((name) => name.includes("atomic.json.")), []);
    fs.rmSync(file);
  });

  test("a failed atomic write keeps the previous file intact", () => {
    const file = path.join(dataDir, "atomic-keep.json");
    writeJsonAtomic(file, { keep: true });
    const rename = fs.renameSync;
    fs.renameSync = () => { throw new Error("disk full"); };
    try {
      assert.throws(() => writeJsonAtomic(file, { keep: false }), /disk full/);
    } finally {
      fs.renameSync = rename;
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { keep: true });
    assert.deepEqual(fs.readdirSync(dataDir).filter((name) => name.endsWith(".tmp")), []);
    fs.rmSync(file);
  });
});

// --- settings route ----------------------------------------------------------

describe("settings", () => {
  test("role mapping defaults are safe", async () => {
    const response = await fetch(`${base}/settings`);
    const body = (await response.json()).data;
    assert.equal(body.allowMetadataRoles, false);
    assert.deepEqual(body.grantableRoles, []);
    assert.deepEqual(body.priceRoles, {});
  });

  test("saving only the secret keeps the role mapping", async () => {
    config = { webhookSecret: "whsec_test", priceRoles: { price_x: ["x"] }, allowMetadataRoles: true, grantableRoles: ["x"] };
    await fetch(`${base}/settings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ grantAccessLevel: false })
    });
    assert.deepEqual(config.priceRoles, { price_x: ["x"] });
    assert.equal(config.allowMetadataRoles, true);
    assert.deepEqual(config.grantableRoles, ["x"]);
  });
});
