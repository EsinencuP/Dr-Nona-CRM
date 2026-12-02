BEGIN;

CREATE SEQUENCE "Order_orderNumber_seq"
    AS INTEGER START WITH 10000000 MINVALUE 10000000 MAXVALUE 99999999 NO CYCLE;

ALTER TABLE "Order" ADD COLUMN "orderNumber" INTEGER;

WITH numbered_orders AS (
    SELECT "id", (9999999 + ROW_NUMBER() OVER (ORDER BY "createdAt", "id"))::INTEGER AS "number"
    FROM "Order"
)
UPDATE "Order"
SET "orderNumber" = numbered_orders."number"
FROM numbered_orders
WHERE "Order"."id" = numbered_orders."id";

SELECT setval('"Order_orderNumber_seq"', COALESCE(MAX("orderNumber"), 10000000), COUNT(*) > 0)
FROM "Order";

ALTER SEQUENCE "Order_orderNumber_seq" OWNED BY "Order"."orderNumber";
ALTER TABLE "Order" ALTER COLUMN "orderNumber" SET DEFAULT nextval('"Order_orderNumber_seq"');
ALTER TABLE "Order" ALTER COLUMN "orderNumber" SET NOT NULL;
ALTER TABLE "Order" ADD CONSTRAINT "Order_orderNumber_range"
    CHECK ("orderNumber" BETWEEN 10000000 AND 99999999);
CREATE UNIQUE INDEX "Order_orderNumber_key" ON "Order"("orderNumber");

COMMIT;
