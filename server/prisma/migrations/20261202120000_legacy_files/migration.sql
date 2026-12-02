-- AlterTable
ALTER TABLE "ExternalFiscalDocument" ADD COLUMN "legacyRef" TEXT;

-- CreateTable
CREATE TABLE "LegacyFile" (
    "id" TEXT NOT NULL,
    "entity" TEXT NOT NULL,
    "legacyKey" TEXT NOT NULL,
    "ref" TEXT,
    "kind" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "storageKey" TEXT NOT NULL,
    "importedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LegacyFile_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ExternalFiscalDocument_legacyRef_idx" ON "ExternalFiscalDocument"("legacyRef");
CREATE UNIQUE INDEX "LegacyFile_entity_legacyKey_key" ON "LegacyFile"("entity", "legacyKey");
CREATE INDEX "LegacyFile_ref_idx" ON "LegacyFile"("ref");
