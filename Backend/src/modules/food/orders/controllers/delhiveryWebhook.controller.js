import crypto from 'crypto';
import { prisma } from '../../../../config/prisma.js';
import { config } from '../../../../config/env.js';
import { logger } from '../../../../utils/logger.js';
import { mapDelhiveryStatusToOrderStatus } from '../utils/delhivery.js';

/**
 * Delhivery webhook handler. Same shape as razorpayWebhook.controller.js:
 * verify the signature off the raw body, always answer 2xx so Delhivery does
 * not retry forever, and make every update idempotent.
 */
export const handleDelhiveryWebhook = async (req, res) => {
    const signature = req.headers['x-webhook-signature'];
    const secret = config.delhiveryWebhookSecret;

    if (!signature || !secret || !req.rawBody) {
        logger.warn('Delhivery Webhook: Missing signature or rawBody buffer.');
        return res.status(400).send('Invalid signature');
    }

    const expected = crypto.createHmac('sha256', secret).update(req.rawBody).digest('hex');
    const expectedBuf = Buffer.from(expected, 'utf8');
    const actualBuf = Buffer.from(String(signature), 'utf8');
    const signatureValid =
        expectedBuf.length === actualBuf.length && crypto.timingSafeEqual(expectedBuf, actualBuf);

    if (!signatureValid) {
        logger.warn('Delhivery Webhook: Signature verification failed.');
        return res.status(400).send('Invalid signature');
    }

    try {
        const body = req.body || {};
        const delhiveryOrderId = body.order_id || body.orderId;
        const fulfilmentStatus = body.fulfilmentStatus || body.status;
        const partnerInfo = body.partnerInfo || {};

        if (!delhiveryOrderId) {
            logger.warn('Delhivery Webhook: payload missing order_id.');
            return res.status(200).json({ status: 'ok' });
        }

        const order = await prisma.foodOrder.findFirst({
            where: { delhiveryOrderId: String(delhiveryOrderId) },
            select: { id: true, order_id: true, orderStatus: true },
        });

        if (!order) {
            logger.warn(`Delhivery Webhook: no order found for Delhivery order ${delhiveryOrderId}.`);
            return res.status(200).json({ status: 'ok' });
        }

        const mappedStatus = mapDelhiveryStatusToOrderStatus(fulfilmentStatus);

        await prisma.foodOrder.update({
            where: { id: order.id },
            data: {
                delhiveryFulfilmentStatus: String(fulfilmentStatus || ''),
                ...(mappedStatus ? { orderStatus: mappedStatus } : {}),
                ...(partnerInfo.name ? { delhiveryRiderName: String(partnerInfo.name) } : {}),
                ...(partnerInfo.mobile ? { delhiveryRiderPhone: String(partnerInfo.mobile) } : {}),
                ...(Number.isFinite(Number(partnerInfo.lat)) ? { delhiveryRiderLat: Number(partnerInfo.lat) } : {}),
                ...(Number.isFinite(Number(partnerInfo.long)) ? { delhiveryRiderLng: Number(partnerInfo.long) } : {}),
            },
        });

        logger.info(`Delhivery Webhook: Order ${order.order_id} -> ${fulfilmentStatus} (orderStatus=${mappedStatus || order.orderStatus})`);
        res.status(200).json({ status: 'ok' });
    } catch (err) {
        logger.error(`Delhivery Webhook Logic Error: ${err.message}`);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};
