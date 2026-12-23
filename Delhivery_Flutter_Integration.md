# Delhivery Delivery Integration — Flutter App Handoff

## Context

Chaska no longer uses in-house delivery partners. Every order is delivered by **Delhivery** (third-party logistics). The backend already handles the entire Delhivery API integration (auth, order creation, tracking, cancellation, webhooks) — the Flutter app does **not** talk to Delhivery directly at any point. It only talks to Chaska's own backend, same as before. What changes is what the backend now returns for delivery status/tracking, and how the app must pick those updates up.

This document covers only what's relevant to delivery tracking/status. Everything else about orders (cart, payment, items, etc.) is unchanged.

---

## 1. How an order's lifecycle works now

1. User places an order — same as before, `POST /api/v1/food/orders`.
2. Restaurant accepts the order (in their own app) — order status becomes `confirmed`.
3. **The moment the restaurant accepts, the backend automatically dispatches the order to Delhivery.** The app does nothing to trigger this.
4. From this point, the order carries a `delhivery` object (see below) that fills in over time as Delhivery assigns a rider, picks up, and delivers.
5. If the restaurant/backend fails to dispatch to Delhivery (e.g. Delhivery API briefly down), `order.delhivery` stays `null` and the order proceeds with no delivery tracking available — handle this as "tracking not yet available" rather than an error.

**How to detect a Delhivery-tracked order:** check `order.delhivery !== null`. (There is a `deliveryFleet` field on the order object but it is not a reliable signal — always key off `order.delhivery`.)

---

## 2. API endpoints you'll use

Base path: `/api/v1/food/orders`
Auth: `Authorization: Bearer <JWT access token>` (same user auth as everything else)
Response envelope: `{ success: boolean, message: string, data: {...} }` on every response.

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/calculate` | Price preview before placing order (unchanged) |
| `POST` | `/` | Create order (unchanged) |
| `GET` | `/` | List user's orders |
| `GET` | `/:orderId` | **Order detail — this is what you'll poll for delivery status (see below)** |
| `PATCH` | `/:orderId/cancel` | Cancel order |
| `GET` | `/:orderId/invoice`, `/:orderId/invoice.html` | Bill |
| `POST` | `/:orderId/tip` | Post-delivery tip |

Do **not** use `GET /:orderId/route` or `GET /:orderId/drop-otp` for Delhivery orders — both were built for the old in-house rider flow and are not wired to Delhivery data. Ignore them entirely for this integration.

---

## 3. The `delivery` info on an order

`GET /:orderId` returns (among the usual order fields) a `delhivery` object:

```json
{
  "delhivery": null
}
```

Before the restaurant accepts, or if dispatch hasn't happened yet, `delhivery` is `null`. Once dispatched:

```json
{
  "delhivery": {
    "orderId": "CRN2200004402LQ",
    "fulfilmentStatus": "searching_for_agent",
    "trackingUrl": "https://v3.delhivery.com/local?order_id=CRN2200004402LQ",
    "riderName": null,
    "riderPhone": null
  }
}
```

- `orderId` — Delhivery's own order ID (not Chaska's). Useful for support/debugging, not for display.
- `fulfilmentStatus` — raw status string from Delhivery. See mapping table below for what each means and how it maps to Chaska's own order status.
- `trackingUrl` — a link to Delhivery's own tracking page. **Simplest approach: just open this in a WebView if you want to show a live map without building your own.** (See note on real-time tracking below for the alternative.)
- `riderName` / `riderPhone` — populated only once Delhivery assigns a rider and their webhook reports it back to us. Can stay `null` for a while after dispatch — don't treat `null` as an error state, just as "not assigned yet."

### `fulfilmentStatus` → Chaska order status mapping

The backend also maps Delhivery's status into Chaska's own `orderStatus` field (which you likely already show in the UI):

| Delhivery `fulfilmentStatus` | Chaska `orderStatus` | Meaning |
|---|---|---|
| `pending` | `confirmed` | Dispatched, not yet picked up by Delhivery's system |
| `searching_for_agent` | `ready_for_pickup` | Looking for a rider |
| `agent_assigned` | `ready_for_pickup` | Rider assigned, heading to restaurant |
| `at_pickup` | `reached_pickup` | Rider at the restaurant |
| `out_for_delivery` | `picked_up` | Rider has the order, en route to customer |
| `at_delivery` | `reached_drop` | Rider at customer's location |
| `order_delivered` | `delivered` | Done |
| `cancelled` | `cancelled_by_admin` | Order was cancelled |

**You generally only need `order.orderStatus`** (the already-mapped, friendly status) for driving your UI state machine — `delhivery.fulfilmentStatus` is there mainly for displaying Delhivery's own wording if you want to, or for support/debug purposes.

Full list of possible `orderStatus` values (from the backend schema): `pending_payment, created, confirmed, preparing, ready_for_pickup, reached_pickup, picked_up, reached_drop, delivered, cancelled_by_user, cancelled_by_restaurant, cancelled_by_admin`.

---

## 4. ⚠️ Important: no real-time push for Delhivery status updates — you must poll

This is the single most important thing in this document.

For the **old in-house rider system**, rider location and status updates were pushed to the app in real time over Socket.IO (events like rider GPS pings). **That real-time push does not exist for Delhivery orders.** The backend's Delhivery webhook handler only writes status updates to the database — it does not emit any socket event. This is a known gap in the current backend implementation (confirmed by checking `delhiveryWebhook.controller.js`), not something intentionally left for the app to handle differently.

**What this means for you:** the only way to see an order's updated `fulfilmentStatus`/`orderStatus`/rider info is to **re-fetch `GET /:orderId` periodically** while the order is active (not yet `delivered` or any `cancelled_*` status).

### How the existing web app handles this (mirror this pattern)

The web app polls `GET /:orderId` on an interval:
- **Every 10 seconds** normally.
- **Every 25 seconds** if a Socket.IO connection to the backend is otherwise alive (the socket is still used for restaurant-accept/reject notifications and a few other things — just not Delhivery status).
- **Stops polling entirely** once the order reaches a terminal state (`delivered` or any `cancelled_*` status).
- Pauses polling when the app is backgrounded (web app checks `document.hidden`; on Flutter, pause/resume your polling timer on app lifecycle changes — `AppLifecycleState.paused`/`resumed`).

Recommended Flutter approach:
```
Timer.periodic(Duration(seconds: 10), (_) {
  if (orderIsTerminal) { timer.cancel(); return; }
  refetchOrder();
});
```
Stop/restart this timer on app lifecycle changes to avoid polling in the background unnecessarily.

### Socket.IO — what it's still useful for

You should still connect to Socket.IO for other order events (this part is unchanged from before):
- Connect to the same backend host, on `SOCKET_PORT` (check your existing socket config — same port used for other real-time features).
- Authenticate the connection handshake with `auth: { token: <same JWT access token> }`.
- You'll automatically be joined to a room scoped to your user ID server-side.
- Listen for event `"order_status_update"` — payload shape:
  ```json
  {
    "orderMongoId": "...",
    "orderId": "FOD-...",
    "orderStatus": "confirmed",
    "note": "...",
    "statusNote": "...",
    "title": "...",
    "message": "..."
  }
  ```
  This event fires for internal status transitions (e.g. restaurant accepting/rejecting an order) — **it does not fire for Delhivery's own status progression** (rider assigned, picked up, delivered, etc.). Treat it as a nice-to-have nudge for the non-Delhivery parts of the flow, not a substitute for polling during the delivery phase.

---

## 5. Showing the live map (two options)

**Option A — simplest, do this first:** just embed `delhivery.trackingUrl` in a WebView once it's non-null. Delhivery's own page already shows live rider location, ETA, etc. No extra work needed, no polling required for the map itself (though you'd still poll the order for status text/labels in your own UI).

**Option B — native map with rider marker (more work, matches old in-house UX):** the order payload also includes:
```json
"deliveryState": {
  "currentLocation": { "type": "Point", "coordinates": [lng, lat] }
}
```
This is populated **only if** Delhivery's webhook happens to include rider lat/long in its payload — it is **not guaranteed on every update**, and there's no live push for it (same polling caveat as above: you'd only see a new position each time you re-fetch the order). If you want a native marker-on-map experience instead of the WebView, poll the order and re-plot this point each time it changes; expect it to be `null`/stale for extended periods, and don't treat that as a bug.

**Recommendation: start with Option A.** It's far less work and Delhivery's page is already built for this exact purpose.

---

## 6. Quick checklist for implementation

- [ ] After order detail loads, check `order.delhivery` — if `null`, show "preparing to dispatch" / no tracking yet.
- [ ] Once `order.delhivery` is non-null, start polling `GET /:orderId` every 10s (25s if socket connected), stop on terminal state.
- [ ] Drive your status UI off `order.orderStatus`, not `delhivery.fulfilmentStatus` directly (the former is already normalized for you).
- [ ] Show `delhivery.trackingUrl` via WebView for the live map (recommended) or use `deliveryState.currentLocation` if you want a native marker (expect gaps/staleness).
- [ ] Show rider name/phone once populated (`delhivery.riderName`/`riderPhone`) — handle `null` gracefully, it just means not assigned yet.
- [ ] Keep your existing Socket.IO connection for other order events, but don't rely on it for Delhivery status — that part is poll-only.
- [ ] Pause polling when the app is backgrounded; resume on foreground.

---

## Open questions to confirm with backend before/during implementation

- Whether real-time push for Delhivery status updates will be added later (would remove the need for polling) — worth asking, since it's a known gap rather than a deliberate design choice.
- Confirm the exact Socket.IO host/port your existing app already connects to (unchanged — reuse your current client setup, this doc doesn't change that part).
