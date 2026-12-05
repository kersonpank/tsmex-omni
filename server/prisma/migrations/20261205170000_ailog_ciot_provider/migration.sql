CREATE TYPE "CiotProvider" AS ENUM ('EFRETE', 'AILOG');

ALTER TABLE "FiscalEmitter"
    ADD COLUMN "ciotProvider" "CiotProvider" NOT NULL DEFAULT 'EFRETE',
    ADD COLUMN "ailogEnvironment" "FiscalEnvironment" NOT NULL DEFAULT 'HOMOLOGACAO',
    ADD COLUMN "ailogAccessKeyEncrypted" TEXT;

ALTER TABLE "CiotEmissionJob"
    ADD COLUMN "provider" "CiotProvider" NOT NULL DEFAULT 'EFRETE',
    ADD COLUMN "providerProtocol" TEXT,
    ADD COLUMN "ailogSubmissionStartedAt" TIMESTAMP(3);
