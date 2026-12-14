import express from 'express';
import { handleDelhiveryWebhook } from '../controllers/delhiveryWebhook.controller.js';

/** Path: /api/v1/delivery/webhook/delhivery */
const router = express.Router();

router.post('/delhivery', handleDelhiveryWebhook);

export default router;
