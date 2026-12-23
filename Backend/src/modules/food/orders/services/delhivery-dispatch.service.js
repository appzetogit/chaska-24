import { prisma } from '../../../../config/prisma.js';
import { logger } from '../../../../utils/logger.js';
import { createDelhiveryOrder, cancelDelhiveryOrder } from '../utils/delhivery.js';
import { parseGeoPoint } from '../../shared/geo.utils.js';

/**
 * Sends an accepted order to Delhivery for pickup/delivery. Fire-and-forget,
 * same as the tryAutoAssign call it replaces: a failed dispatch must not fail
 * the restaurant's already-sent "order accepted" response.
 */
export async function dispatchToDelhivery(orderId) {
  const order = await prisma.foodOrder.findUnique({
    where: { id: String(orderId) },
    include: { restaurant: true, user: true, items: true },
  });
  if (!order) {
    logger.warn(`dispatchToDelhivery: order ${orderId} not found`);
    return;
  }
  if (order.delhiveryOrderId) return; // already dispatched

  const pickupPoint = parseGeoPoint(order.restaurant);
  const dropPoint = parseGeoPoint({ latitude: order.addrLat, longitude: order.addrLng });
  if (!pickupPoint || !dropPoint) {
    logger.error(`dispatchToDelhivery: order ${orderId} missing pickup or drop coordinates`);
    return;
  }

  const result = await createDelhiveryOrder({
    orderId: order.order_id || order.id,
    pickupDetails: {
      name: order.restaurant?.restaurantName || 'Restaurant',
      phone: order.restaurant?.ownerPhone || '',
      lat: pickupPoint.lat,
      lng: pickupPoint.lng,
      address: order.restaurant?.formattedAddress || order.restaurant?.addressLine1 || '',
    },
    dropDetails: {
      name: order.addrFullName || order.addrName || order.user?.name || 'Customer',
      phone: order.addrPhone || order.user?.phone || '',
      lat: dropPoint.lat,
      lng: dropPoint.lng,
      address: order.addrStreet || '',
    },
    itemDetails: (order.items || []).map((item) => `${item.quantity} x ${item.name}`),
    paymentType: String(order.paymentMethod || '').toLowerCase() === 'cash' ? 'COD' : 'PrePaid',
  });

  if (!result.success) {
    logger.error(`dispatchToDelhivery: order ${orderId} create-order failed: ${result.error}`);
    return;
  }

  await prisma.foodOrder.update({
    where: { id: order.id },
    data: {
      delhiveryOrderId: result.data.delhiveryOrderId,
      delhiveryTrackingUrl: result.data.trackingUrl,
      delhiveryFulfilmentStatus: 'pending',
    },
  });
  logger.info(`dispatchToDelhivery: order ${orderId} -> Delhivery order ${result.data.delhiveryOrderId}`);
}

/**
 * Tells Delhivery to cancel a dispatched order. Fire-and-forget, same as
 * dispatchToDelhivery: a failed Delhivery cancellation must not fail the
 * caller's own (already-applied) order cancellation.
 */
export async function cancelDelhiveryDispatch(orderId, reason) {
  const order = await prisma.foodOrder.findUnique({
    where: { id: String(orderId) },
    select: { id: true, delhiveryOrderId: true, delhiveryFulfilmentStatus: true },
  });
  if (!order?.delhiveryOrderId) return; // never dispatched, nothing to cancel
  if (order.delhiveryFulfilmentStatus === 'cancelled') return; // already cancelled

  const result = await cancelDelhiveryOrder({ delhiveryOrderId: order.delhiveryOrderId, reason });
  if (!result.success) {
    // The order's own cancellation (and refund) already went through by the
    // time this runs -- Delhivery refusing (e.g. the shipment is already
    // picked up) does not get undone here. Recorded on the order itself, not
    // only in logs, so it surfaces in the admin order view for manual
    // follow-up instead of staying silent.
    logger.error(`cancelDelhiveryDispatch: order ${orderId} Delhivery cancel failed: ${result.error}`);
    await prisma.foodOrder.update({
      where: { id: order.id },
      data: { delhiveryFulfilmentStatus: 'cancel_failed' },
    }).catch(() => {});
    return;
  }

  await prisma.foodOrder.update({
    where: { id: order.id },
    data: { delhiveryFulfilmentStatus: 'cancelled' },
  });
  logger.info(`cancelDelhiveryDispatch: order ${orderId} -> Delhivery order ${order.delhiveryOrderId} cancelled`);
}
