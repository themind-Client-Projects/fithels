-- Per-item returns.
--
-- Run ONCE on the database BEFORE deploying the code that needs it. Everything
-- runs in one transaction: it applies completely or not at all.
--
-- Additive only. No existing value changes, except the fill-in at the end,
-- which only touches orders that are already fully RETURNED.

BEGIN;

-- Money handed back for returned units, per order.
ALTER TABLE "Order"
  ADD COLUMN "refunded"    DOUBLE PRECISION NOT NULL DEFAULT 0,
  ADD COLUMN "refundedIqd" INTEGER          NOT NULL DEFAULT 0;

-- Units of each line the customer handed back.
ALTER TABLE "OrderItem"
  ADD COLUMN "returnedQuantity" INTEGER NOT NULL DEFAULT 0;

-- The database itself refuses to record more units returned than were sold.
ALTER TABLE "OrderItem"
  ADD CONSTRAINT "OrderItem_returnedQuantity_range"
  CHECK ("returnedQuantity" >= 0 AND "returnedQuantity" <= "quantity");

-- One row per press of the return button (audit trail).
CREATE TABLE "OrderReturn" (
    "id"          TEXT             NOT NULL,
    "orderId"     TEXT             NOT NULL,
    "items"       JSONB            NOT NULL,
    "reason"      TEXT,
    "refunded"    DOUBLE PRECISION NOT NULL,
    "refundedIqd" INTEGER          NOT NULL,
    "createdById" TEXT,
    "createdAt"   TIMESTAMP(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "OrderReturn_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "OrderReturn_orderId_idx" ON "OrderReturn"("orderId");
ALTER TABLE "OrderReturn"
  ADD CONSTRAINT "OrderReturn_orderId_fkey"
  FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Not readable through Supabase's public API. The app reaches it through
-- Prisma as the table owner, which row-level security does not restrict.
ALTER TABLE "OrderReturn" ENABLE ROW LEVEL SECURITY;

-- Orders fully returned with the previous version (whole-order returns) get
-- the per-item figures they would have had: every unit back, total refunded.
UPDATE "OrderItem" i
SET "returnedQuantity" = i."quantity"
FROM "Order" o
WHERE o."id" = i."orderId" AND o."status" = 'RETURNED';

UPDATE "Order"
SET "refunded" = "total", "refundedIqd" = "totalIqd"
WHERE "status" = 'RETURNED';

COMMIT;
