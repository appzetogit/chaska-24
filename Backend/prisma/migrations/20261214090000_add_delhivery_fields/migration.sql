-- Delhivery (third-party delivery provider) integration.
-- All nullable additive columns; no existing data touched.
ALTER TABLE "food_orders" ADD COLUMN "delhiveryOrderId" TEXT;
ALTER TABLE "food_orders" ADD COLUMN "delhiveryFulfilmentStatus" TEXT;
ALTER TABLE "food_orders" ADD COLUMN "delhiveryTrackingUrl" TEXT;
ALTER TABLE "food_orders" ADD COLUMN "delhiveryRiderName" TEXT;
ALTER TABLE "food_orders" ADD COLUMN "delhiveryRiderPhone" TEXT;
ALTER TABLE "food_orders" ADD COLUMN "delhiveryRiderLat" DOUBLE PRECISION;
ALTER TABLE "food_orders" ADD COLUMN "delhiveryRiderLng" DOUBLE PRECISION;

CREATE INDEX "food_orders_delhiveryOrderId_idx" ON "food_orders"("delhiveryOrderId");
