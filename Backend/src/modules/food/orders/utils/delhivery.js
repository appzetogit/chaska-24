import { config } from '../../../../config/env.js';
import { logger } from '../../../../utils/logger.js';

/**
 * Delhivery "local" delivery API client.
 *
 * Mirrors googleMaps.js's conventions: native fetch, a hard timeout, defensive
 * input checks, and a result that is always returned rather than thrown so a
 * flaky Delhivery response degrades the caller instead of crashing it.
 */

const TIMEOUT_MS = 8000;

/** Delhivery rejects geoLocation values with more than 6 decimal places. */
function toGeoCoord(value) {
  return Number(value).toFixed(6);
}

/** fulfilmentStatus (Delhivery) → OrderStatus (Chaska). */
export const DELHIVERY_STATUS_TO_ORDER_STATUS = {
  pending: 'confirmed',
  searching_for_agent: 'ready_for_pickup',
  agent_assigned: 'ready_for_pickup',
  at_pickup: 'reached_pickup',
  out_for_delivery: 'picked_up',
  at_delivery: 'reached_drop',
  order_delivered: 'delivered',
  cancelled: 'cancelled_by_admin',
};

export function mapDelhiveryStatusToOrderStatus(fulfilmentStatus) {
  return DELHIVERY_STATUS_TO_ORDER_STATUS[String(fulfilmentStatus || '').trim()] || null;
}

/** Allowed cancellation reason strings per the Delhivery API spec. */
const ALLOWED_CANCEL_REASONS = [
  'taking too long to assign a driver',
  'service is no longer required',
  'requested wrong vehicle',
  'requested wrong pickup or destination',
  'pickup tat breached',
  'fraudulent rider behaviour',
];

function toAllowedCancelReason(reason) {
  const normalized = String(reason || '').trim().toLowerCase();
  return ALLOWED_CANCEL_REASONS.includes(normalized) ? normalized : 'service is no longer required';
}

function requestId() {
  return `chaska-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    return res;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Create Token API (clientId/clientSecret -> accessToken, 24h). Cached
 * in-memory and refreshed a little early so callers never race an expiry.
 */
let cachedToken = null;
let cachedTokenExpiresAt = 0;

async function getDelhiveryToken() {
  if (cachedToken && Date.now() < cachedTokenExpiresAt) return cachedToken;

  if (!config.delhiveryClientId || !config.delhiveryClientSecret) {
    logger.warn('Delhivery clientId/clientSecret missing. Cannot fetch access token.');
    return null;
  }

  try {
    const res = await fetchWithTimeout(
      `${config.delhiveryBaseUrl}/core/api/v1/aaa/auth/client-credentials`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-COREOS-REQUEST-ID': requestId(),
        },
        body: JSON.stringify({
          clientId: config.delhiveryClientId,
          clientSecret: config.delhiveryClientSecret,
          audience: 'platform:app:coreos',
        }),
      },
    );
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.data?.accessToken) {
      logger.error(`Delhivery Create Token failed: HTTP ${res.status} ${JSON.stringify(data)}`);
      return null;
    }

    cachedToken = data.data.accessToken;
    const expiresInMs = Number(data.data.expiresIn || 86400) * 1000;
    cachedTokenExpiresAt = Date.now() + expiresInMs - 60_000; // refresh 1 min early
    return cachedToken;
  } catch (err) {
    logger.error(`Delhivery Create Token request failed: ${err.message}`);
    return null;
  }
}

async function delhiveryRequest(path, { method = 'GET', body } = {}) {
  if (!config.delhiveryClientCode) {
    logger.warn('DELHIVERY_CLIENT_CODE missing. Request skipped.');
    return { success: false, data: null, error: 'Delhivery client code not configured' };
  }

  const token = await getDelhiveryToken();
  if (!token) {
    return { success: false, data: null, error: 'Delhivery access token unavailable' };
  }

  try {
    const res = await fetchWithTimeout(`${config.delhiveryBaseUrl}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'X-COREOS-ACCESS': token,
        'X-COREOS-REQUEST-ID': requestId(),
        'X-CLIENT-CODE': config.delhiveryClientCode,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const data = await res.json().catch(() => null);

    if (res.status === 401) cachedToken = null; // expired/invalid — force refresh next call

    if (!res.ok) {
      logger.warn(`Delhivery API ${path} returned ${res.status}: ${JSON.stringify(data)}`);
      return { success: false, data, error: data?.error?.message || data?.message || `HTTP ${res.status}` };
    }
    return { success: true, data, error: null };
  } catch (err) {
    logger.error(`Delhivery API ${path} request failed: ${err.message}`);
    return { success: false, data: null, error: err.message };
  }
}

/** Delivery fare quote for a pickup/drop pair. Returns null fare when unavailable. */
export async function getDelhiveryQuote({ pickup, drop, customerName, customerPhone }) {
  if (!pickup?.lat || !pickup?.lng || !drop?.lat || !drop?.lng) {
    return { success: false, fare: null, error: 'Missing pickup/drop coordinates' };
  }

  const result = await delhiveryRequest('/local/api/proxy/v1/shipper/pricing/quote', {
    method: 'POST',
    body: {
      pickupDetails: { geoLocation: { latitude: toGeoCoord(pickup.lat), longitude: toGeoCoord(pickup.lng) } },
      dropDetails: { geoLocation: { latitude: toGeoCoord(drop.lat), longitude: toGeoCoord(drop.lng) } },
      customerDetails: {
        customerName: customerName || 'Customer',
        countryCode: '+91',
        phoneNumber: customerPhone || '',
      },
    },
  });

  if (!result.success) return { success: false, fare: null, error: result.error };

  const vehicles = Array.isArray(result.data?.data?.vehicles) ? result.data.data.vehicles : [];
  const preferred = vehicles.find((v) => v.type === config.delhiveryVehicleMode) || vehicles[0];
  const fare = Number(preferred?.fare?.amount);

  return {
    success: Number.isFinite(fare),
    fare: Number.isFinite(fare) ? fare : null,
    error: Number.isFinite(fare) ? null : 'No quotable vehicle returned',
  };
}

/**
 * Creates a Delhivery order. Caller already decided the order is ready to ship.
 *
 * pickupDetails/dropDetails here use this util's own simplified shape (name,
 * phone, lat, lng, address) — translated below into the API's documented
 * contactDetails/geoLocation payload shape.
 */
export async function createDelhiveryOrder({ orderId, pickupDetails, dropDetails, itemDetails, paymentType }) {
  if (!config.delhiveryWebhookUrl) {
    return { success: false, data: null, error: 'DELHIVERY_WEBHOOK_URL not configured' };
  }

  const result = await delhiveryRequest('/local/api/proxy/v1/shipper/orders/create', {
    method: 'POST',
    body: {
      clientReferenceOrderId: String(orderId),
      pickupDetails: {
        contactDetails: {
          shipperName: pickupDetails.name,
          countryCode: '+91',
          phoneNumber: pickupDetails.phone,
        },
        address1: pickupDetails.address || 'NA',
        geoLocation: { latitude: toGeoCoord(pickupDetails.lat), longitude: toGeoCoord(pickupDetails.lng) },
      },
      dropDetails: {
        contactDetails: {
          consigneeName: dropDetails.name,
          countryCode: '+91',
          phoneNumber: dropDetails.phone,
        },
        address1: dropDetails.address || 'NA',
        geoLocation: { latitude: toGeoCoord(dropDetails.lat), longitude: toGeoCoord(dropDetails.lng) },
      },
      itemDetails: {
        description: itemDetails,
        value: 1,
      },
      vehicleMode: config.delhiveryVehicleMode,
      paymentType: paymentType || 'PrePaid',
      metadata: { readyToShip: true },
      webhook: {
        url: config.delhiveryWebhookUrl,
        signatureKey: config.delhiveryWebhookSecret,
      },
    },
  });

  if (!result.success) return result;

  return {
    success: true,
    data: {
      delhiveryOrderId: result.data?.data?.order_id || null,
      trackingUrl: result.data?.data?.order_id
        ? `https://v3.delhivery.com/local?order_id=${result.data.data.order_id}`
        : null,
    },
    error: null,
  };
}

export async function cancelDelhiveryOrder({ delhiveryOrderId, reason }) {
  if (!delhiveryOrderId) return { success: false, data: null, error: 'Missing delhiveryOrderId' };

  return delhiveryRequest('/local/api/proxy/v1/shipper/orders/cancel', {
    method: 'POST',
    body: {
      orderId: delhiveryOrderId,
      cancellationReason: toAllowedCancelReason(reason),
    },
  });
}

export async function trackDelhiveryOrder({ delhiveryOrderId }) {
  if (!delhiveryOrderId) return { success: false, data: null, error: 'Missing delhiveryOrderId' };

  return delhiveryRequest(`/local/api/proxy/v1/shipper/orders/${encodeURIComponent(delhiveryOrderId)}`);
}
