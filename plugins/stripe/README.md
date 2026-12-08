# Stripe Subscriptions

Turns Stripe subscriptions into KABBAK entitlements: a paid subscription grants
the tier's roles (permissions) and optional access level; cancellation takes
exactly those back.

## Setup

1. Install this plugin (Admin → DLC) and open its settings.
2. Paste the webhook signing secret (`whsec_…`) from Stripe → Developers →
   Webhooks and save.
3. In Stripe, add the endpoint shown in the settings and subscribe to
   `checkout.session.completed`, `checkout.session.async_payment_succeeded`,
   `customer.subscription.created`, `customer.subscription.updated`,
   `customer.subscription.deleted`, `invoice.paid`, and `invoice.payment_failed`.
4. **Map prices to roles (required — nothing is granted without it).** Either:
   - add a server-side map to this plugin's config (`priceRoles`, below), or
   - set each tier's **Provider Plan Id** (Admin → Tiers) to its Stripe price id
     (`price_…`); the tier id is then the role.

## Config

```json
{
  "webhookSecret": "whsec_…",
  "grantAccessLevel": true,
  "priceRoles": { "price_123": ["pro"], "price_456": ["pro", "beta"] },
  "allowMetadataRoles": false,
  "grantableRoles": []
}
```

- `priceRoles` — price id → roles granted while the subscription is active.
- `allowMetadataRoles` (default `false`) — honour `metadata.roles` /
  `metadata.kabbakRoles` from Stripe. Even when on, only roles listed in
  `grantableRoles` are granted; everything else is ignored (and logged).
- Admin/owner/moderator-level roles (`admin`, `owner`, `moderator`, `root`,
  `staff`, anything `api:*`/`admin:*`, …) are **never** granted from Stripe, whichever
  source they come from. Such roles are refused and noted in the event log.

## How a subscription finds its client

In order of preference:

1. `metadata.clientId` on the subscription (recommended — set it when creating
   the checkout/subscription).
2. `client_reference_id` on the checkout session.
3. The client already linked to that Stripe customer by an earlier event.

## Entitlements

- **Active** (status `active`/`trialing`, `invoice.paid` for a subscription, a
  paid `checkout.session.completed`, or `checkout.session.async_payment_succeeded`)
  → the roles mapped from the price are added, and the tier's `accessLevel` is
  applied when “Apply the tier's access level” is on. The previous access level
  is remembered. A renewal never forgets earlier grants.
- **Canceled / unpaid / incomplete_expired / paused / subscription deleted** →
  the roles this subscription granted are removed and the previous access level
  is restored.
- `invoice.payment_failed` is recorded but does not revoke access by itself.
- A `checkout.session.completed` whose `payment_status` is `unpaid` (async
  payment methods) changes nothing; access is granted once the payment succeeds
  (`checkout.session.async_payment_succeeded` / `invoice.paid`).
- Each Stripe event id is applied once, and an event older than the last one
  applied to the same subscription is ignored (state in `state.json`, written
  atomically next to `events.json`).
- Invoices are read in both shapes: Basil and later
  (`lines[].pricing.price_details.price`, `parent.subscription_details`) and the
  older `lines[].price` / `subscription`.

The mapped roles belong to the subscription — do not also assign them by hand,
because cancellation removes them.

## Routes

- `POST /api/v1/plugins/stripe/server/webhook` — public, Stripe-signed.
- `GET  /api/v1/plugins/stripe/server/settings` — admin: whether the secret is set
  and the role mapping.
- `POST /api/v1/plugins/stripe/server/settings` — admin: set/clear the secret,
  toggle applying the access level, and (when sent) the role mapping.
- `GET  /api/v1/plugins/stripe/server/events` — admin: recent events.

Signature verification uses the official `stripe` npm package
(`stripe.webhooks.constructEvent`) with the raw request body.
