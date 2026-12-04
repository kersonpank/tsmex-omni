ALTER TABLE "OperationSettings"
    ADD COLUMN "legacyCutoverAt" TIMESTAMP(3),
    ADD COLUMN "legacyCutoverBy" TEXT,
    ADD COLUMN "legacySyncScheduled" BOOLEAN;
ALTER TABLE "Manifest" ADD COLUMN "legacyProjectedStatus" "ManifestStatus";

ALTER TYPE "ExternalFiscalModel" ADD VALUE 'DCE';
ALTER TABLE "OrderSequenceConfig" ALTER COLUMN "lastNumber" SET DEFAULT 1000000;
ALTER TABLE "Hub" ALTER COLUMN "lastMinutaNumber" SET DEFAULT 1000000;
ALTER TABLE "FiscalEmitter" ALTER COLUMN "lastMinutaNumber" SET DEFAULT 1000000;

INSERT INTO "OrderSequenceConfig" ("id", "lastNumber", "updatedAt")
VALUES ('global', 1000000, CURRENT_TIMESTAMP)
ON CONFLICT ("id") DO UPDATE
SET "lastNumber" = GREATEST("OrderSequenceConfig"."lastNumber", EXCLUDED."lastNumber"),
    "updatedAt" = CURRENT_TIMESTAMP
WHERE "OrderSequenceConfig"."lastNumber" < EXCLUDED."lastNumber";

UPDATE "Hub" SET "lastMinutaNumber" = GREATEST("lastMinutaNumber", 1000000) WHERE "lastMinutaNumber" < 1000000;
UPDATE "FiscalEmitter" SET "lastMinutaNumber" = GREATEST("lastMinutaNumber", 1000000) WHERE "lastMinutaNumber" < 1000000;

CREATE TYPE "LegacySyncTier" AS ENUM ('HOURLY', 'DAILY');
CREATE TYPE "LegacySyncStatus" AS ENUM ('RUNNING', 'SUCCEEDED', 'FAILED', 'SKIPPED');
CREATE TABLE "LegacySyncRun" (
    "id" TEXT NOT NULL,
    "tier" "LegacySyncTier" NOT NULL,
    "trigger" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "status" "LegacySyncStatus" NOT NULL DEFAULT 'RUNNING',
    "requests" INTEGER NOT NULL DEFAULT 0,
    "filesChanged" INTEGER NOT NULL DEFAULT 0,
    "archive" JSONB NOT NULL DEFAULT '{}',
    "promotion" JSONB NOT NULL DEFAULT '{}',
    "error" TEXT,
    CONSTRAINT "LegacySyncRun_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "LegacySyncRun_startedAt_idx" ON "LegacySyncRun"("startedAt");
