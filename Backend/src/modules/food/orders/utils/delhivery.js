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
 * One Delhivery issues a single static API token from its dashboard — no
 * clientId/clientSecret OAuth exchange, so there is nothing to fetch or cache.
 */
async function delhiveryRequest(path, { method = 'GET', body } = {}) {
  if (!config.delhiveryApiToken || !config.delhiveryClientCode) {
    logger.warn('Delhivery credentials missing. Request skipped.');
    return { success: false, data: null, error: 'Delhivery credentials not configured' };
  }

  try {
    const res = await fetchWithTimeout(`${config.delhiveryBaseUrl}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'X-COREOS-ACCESS': `Bearer ${config.delhiveryApiToken}`,
        'X-COREOS-REQUEST-ID': `chaska-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
        'X-CLIENT-CODE': config.delhiveryClientCode,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const data = await res.json().catch(() => null);

    if (!res.ok) {
      logger.warn(`Delhivery API ${path} returned ${res.status}: ${JSON.stringify(data)}`);
      return { success: false, data, error: data?.message || `HTTP ${res.status}` };
    }
    return { success: true, data, error: null };
  } catch (err) {
    logger.error(`Delhivery API ${path} request failed: ${err.message}`);
    return { success: false, data: null, error: err.message };
  }
}

/** Delivery fare quote for a pickup/drop pair. Returns null fare when unavailable. */
export async function getDelhiveryQuote({ pickup, drop }) {
  if (!pickup?.lat || !pickup?.lng || !drop?.lat || !drop?.lng) {
    return { success: false, fare: null, error: 'Missing pickup/drop coordinates' };
  }

  const result = await delhiveryRequest('/local/api/proxy/v1/shipper/pricing/quote', {
    method: 'POST',
    body: {
      pickupDetails: { geoLocation: { lat: pickup.lat, lng: pickup.lng } },
      dropDetails: { geoLocation: { lat: drop.lat, lng: drop.lng } },
    },
  });

  if (!result.success) return { success: false, fare: null, error: result.error };

  const vehicles = Array.isArray(result.data?.vehicles) ? result.data.vehicles : [];
  const preferred = vehicles.find((v) => v.type === config.delhiveryVehicleMode) || vehicles[0];
  const fare = Number(preferred?.fare?.amount);

  return {
    success: Number.isFinite(fare),
    fare: Number.isFinite(fare) ? fare : null,
    error: Number.isFinite(fare) ? null : 'No quotable vehicle returned',
  };
}

/** Creates a Delhivery order. Caller already decided the order is ready to ship. */
export async function createDelhiveryOrder({ orderId, pickupDetails, dropDetails, itemDetails, paymentType }) {
  if (!config.delhiveryWebhookUrl) {
    return { success: false, data: null, error: 'DELHIVERY_WEBHOOK_URL not configured' };
  }

  const result = await delhiveryRequest('/local/api/proxy/v1/shipper/orders/create', {
    method: 'POST',
    body: {
      clientOrderId: String(orderId),
      pickupDetails,
      dropDetails,
      itemDetails,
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
