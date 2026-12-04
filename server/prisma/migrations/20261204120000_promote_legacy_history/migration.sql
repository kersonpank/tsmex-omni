ALTER TYPE "DemandSource" ADD VALUE 'LEGACY';

ALTER TABLE "Manifest" ADD COLUMN "legacyRef" TEXT;
ALTER TABLE "OrderFreightCalculation" ADD COLUMN "legacyRef" TEXT;
ALTER TABLE "Invoice" ADD COLUMN "legacyRef" TEXT;
ALTER TABLE "Order" ADD COLUMN "legadoPendenteFaturar" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Order"
    DROP CONSTRAINT "Order_intakeMode_check",
    ADD CONSTRAINT "Order_intakeMode_check"
    CHECK ("intakeMode" IS NULL OR "intakeMode" IN ('HUB_DIRECT', 'UNKNOWN', 'LEGADO'));

CREATE UNIQUE INDEX "Manifest_legacyRef_key" ON "Manifest"("legacyRef");
CREATE UNIQUE INDEX "OrderFreightCalculation_legacyRef_key" ON "OrderFreightCalculation"("legacyRef");
CREATE UNIQUE INDEX "Invoice_legacyRef_key" ON "Invoice"("legacyRef");
