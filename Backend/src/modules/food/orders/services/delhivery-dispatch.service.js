import { prisma } from '../../../../config/prisma.js';
import { logger } from '../../../../utils/logger.js';
import { createDelhiveryOrder } from '../utils/delhivery.js';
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
      contact: {
        name: order.restaurant?.restaurantName || 'Restaurant',
        phone: order.restaurant?.ownerPhone || '',
      },
      geoLocation: { lat: pickupPoint.lat, lng: pickupPoint.lng },
      address: order.restaurant?.formattedAddress || order.restaurant?.addressLine1 || '',
    },
    dropDetails: {
      contact: {
        name: order.addrFullName || order.addrName || order.user?.name || 'Customer',
        phone: order.addrPhone || order.user?.phone || '',
      },
      geoLocation: { lat: dropPoint.lat, lng: dropPoint.lng },
      address: order.addrStreet || '',
    },
    itemDetails: (order.items || []).map((item) => ({
      name: item.name,
      quantity: item.quantity,
    })),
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
