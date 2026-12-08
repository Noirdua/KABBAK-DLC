"use strict";

/* Stripe Subscriptions plugin — server routes.
 *
 *   POST /api/v1/plugins/stripe/server/webhook   public, signature verified
 *   GET  /api/v1/plugins/stripe/server/events    admin only
 *
 * A Stripe subscription becomes a KABBAK entitlement:
 *   1. Target client — subscription `metadata.clientId` (recommended) or the
 *      checkout session's `client_reference_id`, else the client already linked
 *      to that Stripe customer from an earlier event.
 *   2. Roles — from the server-side price → role map in this plugin's config
 *      (`priceRoles`), otherwise the tier whose `price.providerPlanId` matches
 *      the price (Admin → Tiers). `metadata.roles` is ignored unless the operator
 *      sets `allowMetadataRoles`, and even then only roles in `grantableRoles`
 *      are honoured. Admin/owner/moderator-level roles are never granted.
 *   3. Active (subscription active/trialing, invoice paid, paid or async-paid
 *      checkout) → ensure those roles and apply the tier's access level,
 *      remembering the previous one. Canceled/unpaid/incomplete_expired/paused
 *      → remove exactly the roles this subscription granted and restore the
 *      previous access level.
 *   4. Safety — each Stripe event id is applied once (bounded id list) and an
 *      event older than the last one applied to the same subscription is
 *      ignored. State lives in `state.json` / `events.json`, written atomically.
 *
 * Signature checking uses the official Stripe SDK (`stripe.webhooks.constructEvent`),
 * which needs the raw body — the API keeps it on `request.rawBody`.
 *
 * The mapped tier roles belong to the subscription, so do not also assign them
 * by hand: cancellation removes them.
 */
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const ACTIVE_SUBSCRIPTION_STATUSES = new Set(["active", "trialing"]);
const INACTIVE_SUBSCRIPTION_STATUSES = new Set(["canceled", "unpaid", "incomplete_expired", "paused"]);
const MAX_EVENTS = 200;
const MAX_PROCESSED_EVENT_IDS = 1000;
const MAX_TRACKED_INACTIVE_SUBSCRIPTIONS = 2000;

// Roles that must never come from Stripe data, whatever the config says. The API
// treats a client role named "admin" as the admin capability, and `api:*` names
// are scopes, not roles.
const PRIVILEGED_ROLE_TOKENS = new Set([
  "admin", "administrator", "sysadmin", "superadmin", "superuser", "root",
  "owner", "moderator", "mod", "staff"
]);

const DEFAULT_SETTINGS = Object.freeze({
  webhookSecret: "",
  grantAccessLevel: true,
  priceRoles: Object.freeze({}),
  allowMetadataRoles: false,
  grantableRoles: Object.freeze([])
});

function splitList(value) {
  const items = Array.isArray(value) ? value : String(value ?? "").split(/[\s,;]+/);
  return Array.from(new Set(items.map((item) => String(item ?? "").trim()).filter(Boolean)));
}

function isPrivilegedRole(role) {
  const name = String(role ?? "").trim().toLowerCase();
  if (!name) {
    return true;
  }
  if (name.startsWith("api:") || name.startsWith("admin:")) {
    return true;
  }
  return name.split(/[^a-z0-9]+/).some((token) => PRIVILEGED_ROLE_TOKENS.has(token));
}

function normalizePriceRoles(raw) {
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const out = {};
  for (const [priceId, roles] of Object.entries(source)) {
    const id = String(priceId || "").trim();
    const list = splitList(roles);
    if (id && list.length) {
      out[id] = list;
    }
  }
  return out;
}

function normalizeSettings(raw) {
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  return {
    webhookSecret: String(source.webhookSecret || process.env.KABBAK_STRIPE_WEBHOOK_SECRET || "").trim(),
    grantAccessLevel: source.grantAccessLevel !== false,
    priceRoles: normalizePriceRoles(source.priceRoles),
    allowMetadataRoles: source.allowMetadataRoles === true,
    grantableRoles: splitList(source.grantableRoles)
  };
}

function idOf(value) {
  if (value && typeof value === "object") {
    return String(value.id || "").trim();
  }
  return String(value || "").trim();
}

function priceIdOf(price) {
  if (!price) {
    return "";
  }
  if (typeof price === "string") {
    return price.trim();
  }
  return String(price.id || "").trim();
}

function invoiceLines(object = {}) {
  return Array.isArray(object?.lines?.data) ? object.lines.data.filter((line) => line && typeof line === "object") : [];
}

// Every price id on the object. Subscriptions carry `items.data[].price` (older
// shapes: `plan`); invoices carry `lines.data[]` with `pricing.price_details.price`
// (Basil and later) or `price` / `plan` (older API versions).
function priceIdsOf(object = {}) {
  const found = [];
  const add = (value) => {
    const id = priceIdOf(value);
    if (id && !found.includes(id)) {
      found.push(id);
    }
  };
  const items = Array.isArray(object?.items?.data) ? object.items.data : [];
  items.forEach((item) => add(item?.price || item?.plan));
  invoiceLines(object).forEach((line) => {
    add(line?.pricing?.price_details?.price);
    add(line?.price);
    add(line?.plan);
  });
  add(object?.plan);
  return found;
}

function firstPriceId(object = {}) {
  return priceIdsOf(object)[0] || "";
}

// Invoices: `parent.subscription_details.subscription` (Basil+), a line's
// `parent.subscription_item_details.subscription`, or the legacy `subscription`.
function subscriptionIdOf(type, object = {}) {
  if (type.startsWith("customer.subscription")) {
    return String(object.id || "").trim();
  }
  const fromParent = idOf(object?.parent?.subscription_details?.subscription);
  if (fromParent) {
    return fromParent;
  }
  for (const line of invoiceLines(object)) {
    const fromLine = idOf(line?.parent?.subscription_item_details?.subscription);
    if (fromLine) {
      return fromLine;
    }
  }
  return idOf(object.subscription);
}

function metadataOf(object = {}) {
  const candidates = [
    object.metadata,
    object?.parent?.subscription_details?.metadata,
    object?.subscription_details?.metadata,
    ...invoiceLines(object).map((line) => line.metadata)
  ].filter((value) => value && typeof value === "object" && !Array.isArray(value));
  return Object.assign({}, ...candidates.reverse());
}

function periodEndIso(object = {}) {
  const raw = object.current_period_end
    ?? object?.items?.data?.[0]?.current_period_end
    ?? invoiceLines(object)[0]?.period?.end;
  const seconds = Number(raw);
  return Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString() : "";
}

function rolesFromMetadata(metadata = {}) {
  return splitList(metadata?.roles || metadata?.kabbakRoles || "");
}

// Pure: pull the fields the entitlement logic needs out of a Stripe event.
function normalizeStripeEvent(payload = {}) {
  const type = String(payload?.type || "").trim();
  const object = payload?.data?.object && typeof payload.data.object === "object" ? payload.data.object : {};
  const metadata = metadataOf(object);
  const subscriptionId = subscriptionIdOf(type, object);
  const created = Number(payload?.created);

  // active: true → grant, false → revoke, null → this event never changes access.
  let active = null;
  if (type === "customer.subscription.created" || type === "customer.subscription.updated") {
    const status = String(object.status || "");
    active = ACTIVE_SUBSCRIPTION_STATUSES.has(status)
      ? true
      : (INACTIVE_SUBSCRIPTION_STATUSES.has(status) ? false : null);
  } else if (type === "customer.subscription.deleted") {
    active = false;
  } else if (type === "invoice.paid") {
    // A renewal is only meaningful for a subscription we can later cancel.
    active = subscriptionId ? true : null;
  } else if (type === "checkout.session.completed") {
    // Async methods (SEPA, bank debits…) complete the session as `unpaid`; the
    // money arrives later in checkout.session.async_payment_succeeded. Neither
    // grant nor revoke until then.
    active = ["paid", "no_payment_required"].includes(String(object.payment_status || "")) ? true : null;
  } else if (type === "checkout.session.async_payment_succeeded") {
    active = true;
  }

  return {
    id: String(payload?.id || "").trim(),
    created: Number.isFinite(created) && created > 0 ? created : 0,
    type,
    active,
    status: String(object.status || object.payment_status || ""),
    clientId: String(metadata.clientId || object.client_reference_id || "").trim(),
    customerId: idOf(object.customer),
    subscriptionId,
    priceId: firstPriceId(object),
    priceIds: priceIdsOf(object),
    roles: rolesFromMetadata(metadata),
    currentPeriodEnd: periodEndIso(object)
  };
}

// Pure: which roles may this event grant? Server-side config wins; Stripe data
// can only narrow-select from an explicit allowlist.
function resolveRoles({ event = {}, settings = DEFAULT_SETTINGS, tiers = [] } = {}) {
  const priceIds = Array.isArray(event.priceIds) && event.priceIds.length
    ? event.priceIds
    : (event.priceId ? [event.priceId] : []);
  const candidates = [];
  let tier = null;

  for (const priceId of priceIds) {
    const mappedRoles = settings.priceRoles?.[priceId];
    if (mappedRoles) {
      candidates.push(...splitList(mappedRoles));
    }
    const matchedTier = tiers.find((entry) => String(entry?.price?.providerPlanId || "").trim() === priceId) || null;
    if (matchedTier) {
      tier = tier || matchedTier;
      candidates.push(String(matchedTier.id || ""));
    }
  }

  if (settings.allowMetadataRoles && settings.grantableRoles?.length) {
    const allowed = new Set(settings.grantableRoles);
    candidates.push(...(event.roles || []).filter((role) => allowed.has(role)));
  }

  const roles = [];
  const rejected = [];
  for (const role of candidates) {
    const name = String(role || "").trim();
    if (!name) {
      continue;
    }
    if (isPrivilegedRole(name)) {
      if (!rejected.includes(name)) rejected.push(name);
    } else if (!roles.includes(name)) {
      roles.push(name);
    }
  }
  const ignoredMetadataRoles = (event.roles || []).filter((role) => !roles.includes(role) && !rejected.includes(role));
  return { roles, tier, rejected, ignoredMetadataRoles };
}

const union = (...lists) => Array.from(new Set(lists.flat().filter(Boolean)));

// Pure: what should change on the client for this event?
//   tracked        — what this plugin recorded as granted for event.subscriptionId
//   heldElsewhere  — roles that another still-active subscription of the client grants
//   otherActive    — the client has another active subscription tracked
function computeSubscriptionChange({
  client = {},
  event = {},
  mappedRoles = [],
  tier = null,
  grantAccessLevel = true,
  nowIso = "",
  tracked = null,
  heldElsewhere = [],
  otherActive = false
} = {}) {
  const currentRoles = Array.isArray(client.roles) ? client.roles : [];
  const previous = client.subscription && typeof client.subscription === "object" ? client.subscription : null;
  const sameSubscription = !event.subscriptionId || !previous?.subscriptionId || previous.subscriptionId === event.subscriptionId;
  const previousGranted = Array.isArray(tracked?.grantedRoles)
    ? tracked.grantedRoles
    : (sameSubscription && Array.isArray(previous?.grantedRoles) ? previous.grantedRoles : []);
  const inherit = (field) => (sameSubscription ? previous?.[field] || "" : "");
  const base = {
    provider: "stripe",
    status: event.status || "",
    customerId: event.customerId || inherit("customerId"),
    subscriptionId: event.subscriptionId || inherit("subscriptionId"),
    priceId: event.priceId || inherit("priceId"),
    currentPeriodEnd: event.currentPeriodEnd || inherit("currentPeriodEnd"),
    updatedAt: nowIso || new Date().toISOString()
  };

  if (event.active === true) {
    // Never shrink what we already track: a renewal whose price cannot be mapped
    // must not forget (and therefore never revoke) the roles it granted before.
    const grantedRoles = union(previousGranted, mappedRoles);
    const tierLevel = grantAccessLevel && mappedRoles.length ? String(tier?.accessLevel || "") : "";
    const takesOverLevel = Boolean(tierLevel && tierLevel !== client.accessLevel);
    return {
      roles: union(currentRoles, mappedRoles),
      accessLevel: takesOverLevel ? tierLevel : client.accessLevel,
      granted: mappedRoles,
      revoked: [],
      note: mappedRoles.length ? (tier ? `tier ${tier.id}` : "price role map") : "no role mapping for this price",
      trackedRoles: grantedRoles,
      subscription: {
        ...base,
        grantedRoles: grantedRoles,
        previousAccessLevel: previous?.previousAccessLevel || (takesOverLevel ? client.accessLevel : "")
      }
    };
  }

  // Revoke exactly what this subscription granted (minus anything another active
  // subscription of the same client still grants).
  const revoked = previousGranted.filter((role) => !heldElsewhere.includes(role));
  const result = {
    roles: currentRoles.filter((role) => !revoked.includes(role)),
    granted: [],
    revoked,
    note: "subscription inactive",
    trackedRoles: []
  };
  if (!sameSubscription) {
    // Another (newer) subscription owns the client's billing record.
    return { ...result, accessLevel: client.accessLevel, subscription: previous };
  }
  return {
    ...result,
    accessLevel: otherActive ? client.accessLevel : (previous?.previousAccessLevel || client.accessLevel),
    subscription: {
      ...base,
      status: event.status || "canceled",
      grantedRoles: [],
      previousAccessLevel: otherActive ? previous?.previousAccessLevel || "" : ""
    }
  };
}

// Write JSON so a crash mid-write can never leave a truncated file behind.
function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  let fd = null;
  try {
    fd = fs.openSync(tmp, "w");
    fs.writeSync(fd, `${JSON.stringify(value, null, 2)}\n`);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, file);
  } catch (error) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_closeError) { /* ignore */ }
    }
    try { fs.unlinkSync(tmp); } catch (_unlinkError) { /* ignore */ }
    throw error;
  }
}

function emptyState() {
  return { processedEvents: [], subscriptions: {} };
}

function normalizeState(raw) {
  const state = emptyState();
  if (raw && typeof raw === "object") {
    state.processedEvents = Array.isArray(raw.processedEvents) ? raw.processedEvents.map(String).slice(-MAX_PROCESSED_EVENT_IDS) : [];
    if (raw.subscriptions && typeof raw.subscriptions === "object" && !Array.isArray(raw.subscriptions)) {
      state.subscriptions = raw.subscriptions;
    }
  }
  return state;
}

function pruneState(state) {
  state.processedEvents = state.processedEvents.slice(-MAX_PROCESSED_EVENT_IDS);
  const inactive = Object.entries(state.subscriptions)
    .filter(([, entry]) => !entry?.active)
    .sort((a, b) => String(a[1]?.updatedAt || "").localeCompare(String(b[1]?.updatedAt || "")));
  const excess = inactive.length - MAX_TRACKED_INACTIVE_SUBSCRIPTIONS;
  for (let index = 0; index < excess; index += 1) {
    delete state.subscriptions[inactive[index][0]];
  }
  return state;
}

module.exports = function register(router, ctx) {
  const registry = ctx.requireApi("src/services/api-client-registry");
  const { listRoleDefinitions } = ctx.requireApi("src/services/api-roles");
  const { requireApiKey } = ctx.requireApi("src/middleware/api-key");
  const {
    ADMIN_API_MANAGEMENT_CAPABILITY,
    requireApiClientCapability
  } = ctx.requireApi("src/middleware/api-client-capability");

  const adminOnly = requireApiClientCapability({
    capabilityName: "adminApiManagement",
    anyRoles: ADMIN_API_MANAGEMENT_CAPABILITY.anyRoles,
    anyScopes: ADMIN_API_MANAGEMENT_CAPABILITY.anyScopes,
    errorCode: "insufficient_admin_capability",
    errorMessage: "This route requires the admin role or api:admin scope."
  });

  function loadStripe() {
    try {
      return require("stripe");
    } catch (_error) {
      return ctx.requireApi("node_modules/stripe");
    }
  }

  function eventsPath() {
    return path.join(ctx.dataDir, "events.json");
  }

  function statePath() {
    return path.join(ctx.dataDir, "state.json");
  }

  function readEvents() {
    try {
      const parsed = JSON.parse(fs.readFileSync(eventsPath(), "utf8"));
      return Array.isArray(parsed) ? parsed : [];
    } catch (_error) {
      return [];
    }
  }

  function readState() {
    try {
      return normalizeState(JSON.parse(fs.readFileSync(statePath(), "utf8")));
    } catch (_error) {
      return emptyState();
    }
  }

  function writeState(state) {
    writeJsonAtomic(statePath(), pruneState(state));
  }

  function recordEvent(entry = {}) {
    const record = {
      id: crypto.randomUUID(),
      receivedAt: new Date().toISOString(),
      stripeEventId: String(entry.stripeEventId || "").slice(0, 120),
      type: String(entry.type || "unknown").slice(0, 80),
      status: String(entry.status || "").slice(0, 40),
      clientId: String(entry.clientId || "").slice(0, 120),
      customerId: String(entry.customerId || "").slice(0, 200),
      subscriptionId: String(entry.subscriptionId || "").slice(0, 200),
      priceId: String(entry.priceId || "").slice(0, 200),
      granted: Array.isArray(entry.granted) ? entry.granted.slice(0, 20) : [],
      revoked: Array.isArray(entry.revoked) ? entry.revoked.slice(0, 20) : [],
      note: String(entry.note || "").slice(0, 300)
    };
    const events = readEvents();
    events.unshift(record);
    writeJsonAtomic(eventsPath(), events.slice(0, MAX_EVENTS));
    return record;
  }

  function findTarget(clients, event) {
    let target = event.clientId ? clients.find((client) => client.id === event.clientId) || null : null;
    if (!target && event.subscriptionId) {
      target = clients.find((client) => client.subscription?.subscriptionId === event.subscriptionId) || null;
    }
    if (!target && event.customerId) {
      target = clients.find((client) => client.subscription?.customerId === event.customerId) || null;
    }
    return target;
  }

  // Applies one verified event. Returns { granted, revoked, note, duplicate? }.
  function applyEvent(event) {
    const state = readState();
    if (event.id && state.processedEvents.includes(event.id)) {
      return { granted: [], revoked: [], note: "duplicate event ignored", duplicate: true };
    }
    const markProcessed = () => {
      if (event.id) {
        state.processedEvents.push(event.id);
      }
      writeState(state);
    };

    const clients = registry.readManagedApiClients();
    const target = findTarget(clients, event);
    if (!target) {
      markProcessed();
      return { granted: [], revoked: [], note: "no matching client" };
    }
    if (event.active === null) {
      markProcessed();
      return { granted: [], revoked: [], note: "event does not change access" };
    }

    const tracked = event.subscriptionId ? state.subscriptions[event.subscriptionId] || null : null;
    if (tracked && event.created && Number(tracked.lastCreated) > event.created) {
      markProcessed();
      return { granted: [], revoked: [], note: "ignored: older than the last event applied to this subscription" };
    }

    const settings = normalizeSettings(ctx.readConfig());
    const resolved = event.active === true
      ? resolveRoles({ event, settings, tiers: listRoleDefinitions() })
      : { roles: [], tier: null, rejected: [], ignoredMetadataRoles: [] };

    const others = Object.entries(state.subscriptions).filter(([subscriptionId, entry]) =>
      subscriptionId !== event.subscriptionId && entry?.active && entry.clientId === target.id);
    const change = computeSubscriptionChange({
      client: target,
      event,
      mappedRoles: resolved.roles,
      tier: resolved.tier,
      grantAccessLevel: settings.grantAccessLevel,
      tracked,
      heldElsewhere: union(...others.map(([, entry]) => entry.grantedRoles || [])),
      otherActive: others.length > 0
    });

    registry.upsertManagedApiClient({
      ...target,
      roles: change.roles,
      accessLevel: change.accessLevel,
      subscription: change.subscription
    });

    if (event.subscriptionId) {
      state.subscriptions[event.subscriptionId] = {
        clientId: target.id,
        active: event.active === true,
        grantedRoles: change.trackedRoles,
        lastCreated: event.created || Number(tracked?.lastCreated) || 0,
        lastEventId: event.id,
        updatedAt: new Date().toISOString()
      };
    }
    markProcessed();

    const notes = [change.note];
    if (resolved.rejected.length) {
      notes.push(`refused privileged roles: ${resolved.rejected.join(", ")}`);
    }
    if (resolved.ignoredMetadataRoles.length) {
      notes.push(`ignored metadata roles: ${resolved.ignoredMetadataRoles.join(", ")}`);
    }
    return { granted: change.granted, revoked: change.revoked, note: notes.filter(Boolean).join("; ") };
  }

  router.post("/webhook", (request, response, next) => {
    try {
      const settings = normalizeSettings(ctx.readConfig());
      if (!settings.webhookSecret) {
        throw ctx.createHttpError(
          503,
          "webhook_not_configured",
          "Set the Stripe webhook signing secret in Admin → DLC → Stripe Subscriptions first."
        );
      }
      const rawBody = request.rawBody;
      if (!rawBody || !rawBody.length) {
        throw ctx.createHttpError(400, "invalid_webhook", "Webhook body is empty.");
      }

      let stripeEvent;
      try {
        stripeEvent = loadStripe().webhooks.constructEvent(
          rawBody,
          String(request.headers["stripe-signature"] || ""),
          settings.webhookSecret
        );
      } catch (error) {
        throw ctx.createHttpError(401, "invalid_signature", `Stripe signature did not verify: ${error?.message || error}`);
      }

      const event = normalizeStripeEvent(stripeEvent);
      const result = applyEvent(event);
      if (result.duplicate) {
        response.status(202).apiSuccess({ received: true, duplicate: true, type: event.type, granted: [], revoked: [] });
        return;
      }
      const record = recordEvent({ ...event, stripeEventId: event.id, ...result });
      response.status(202).apiSuccess({
        received: true,
        id: record.id,
        type: record.type,
        granted: record.granted,
        revoked: record.revoked
      });
    } catch (error) {
      next(error);
    }
  });

  router.get("/events", requireApiKey, adminOnly, (_request, response) => {
    response.apiSuccess({
      events: readEvents(),
      configured: Boolean(normalizeSettings(ctx.readConfig()).webhookSecret)
    });
  });

  // Settings are owned here (not the generic plugin config route) so the signing
  // secret stays write-only: GET reports only whether it is set.
  function publicSettings(settings) {
    return {
      webhookSecretSet: Boolean(settings.webhookSecret),
      grantAccessLevel: settings.grantAccessLevel,
      priceRoles: settings.priceRoles,
      allowMetadataRoles: settings.allowMetadataRoles,
      grantableRoles: settings.grantableRoles
    };
  }

  router.get("/settings", requireApiKey, adminOnly, (_request, response) => {
    response.apiSuccess(publicSettings(normalizeSettings(ctx.readConfig())));
  });

  router.post("/settings", requireApiKey, adminOnly, (request, response, next) => {
    try {
      const body = request.body && typeof request.body === "object" ? request.body : {};
      const current = normalizeSettings(ctx.readConfig());
      const next = {
        ...ctx.readConfig(),
        grantAccessLevel: body.grantAccessLevel !== false
      };
      if (body.webhookSecret === null) {
        next.webhookSecret = "";
      } else if (typeof body.webhookSecret === "string" && body.webhookSecret.trim() && body.webhookSecret !== "***") {
        next.webhookSecret = body.webhookSecret.trim();
      } else {
        next.webhookSecret = current.webhookSecret;
      }
      // Role mapping is only changed when the field is sent, so older settings
      // forms that only know the secret do not wipe it.
      if (body.priceRoles !== undefined) {
        next.priceRoles = normalizePriceRoles(body.priceRoles);
      }
      if (body.allowMetadataRoles !== undefined) {
        next.allowMetadataRoles = body.allowMetadataRoles === true;
      }
      if (body.grantableRoles !== undefined) {
        next.grantableRoles = splitList(body.grantableRoles);
      }
      ctx.writeConfig(next);
      response.apiSuccess(publicSettings(normalizeSettings(ctx.readConfig())));
    } catch (error) {
      next(error);
    }
  });
};

// Exposed for tests (the pure parts need no storage or ctx).
module.exports.__test = {
  ACTIVE_SUBSCRIPTION_STATUSES,
  INACTIVE_SUBSCRIPTION_STATUSES,
  computeSubscriptionChange,
  isPrivilegedRole,
  normalizeSettings,
  normalizeStripeEvent,
  resolveRoles,
  writeJsonAtomic
};
