CREATE TYPE "PersonAddressKind" AS ENUM ('PICKUP', 'DELIVERY', 'BILLING', 'OTHER');

CREATE TYPE "NotificationChannel" AS ENUM ('EMAIL', 'WHATSAPP', 'SMS');

CREATE TYPE "NotificationEvent" AS ENUM ('QUOTE_SENT', 'ORDER_RECEIVED', 'PICKUP_SCHEDULED', 'CTE_ISSUED', 'MINUTA_ISSUED', 'ORDER_OCCURRENCE', 'ORDER_DELIVERED', 'INVOICE_ISSUED', 'INVOICE_DUE', 'INVOICE_OVERDUE');

CREATE TYPE "CustomerCreditStatus" AS ENUM ('OK', 'BLOCKED', 'DEBTOR', 'INACTIVE', 'PROTECTED');

CREATE TYPE "CustomerActivity" AS ENUM ('COMMERCE', 'INDUSTRY', 'NON_TAXPAYER', 'RURAL_PRODUCER', 'CARRIER', 'ENERGY_DISTRIBUTOR', 'TELECOM_PROVIDER');

ALTER TABLE "Person"
    ADD COLUMN "email" TEXT,
    ADD COLUMN "phone" TEXT,
    ADD COLUMN "mobilePhone" TEXT,
    ADD COLUMN "website" TEXT,
    ADD COLUMN "foreign" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "legacyRef" TEXT;

ALTER TABLE "PersonContact"
    ADD COLUMN "role" TEXT,
    ADD COLUMN "legacyRef" TEXT;

ALTER TABLE "VehicleUnit"
    ADD COLUMN "color" TEXT,
    ADD COLUMN "fuelType" TEXT,
    ADD COLUMN "registrationCity" TEXT,
    ADD COLUMN "legacyTypeCode" TEXT;

ALTER TABLE "OrderHistory"
    ADD COLUMN "occurrenceTypeId" TEXT;

CREATE TABLE "PersonCnae" (
    "id" TEXT NOT NULL,
    "personId" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "isPrimary" BOOLEAN NOT NULL,

    CONSTRAINT "PersonCnae_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "PersonAddress" (
    "id" TEXT NOT NULL,
    "personId" TEXT NOT NULL,
    "kind" "PersonAddressKind" NOT NULL,
    "contactName" TEXT,
    "phone" TEXT,
    "hours" TEXT,
    "cep" TEXT,
    "address" TEXT,
    "number" TEXT,
    "complement" TEXT,
    "neighborhood" TEXT,
    "city" TEXT,
    "state" TEXT,
    "cityIbgeCode" TEXT,
    "notes" TEXT,
    "legacyRef" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PersonAddress_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "NotificationSubscription" (
    "id" TEXT NOT NULL,
    "personContactId" TEXT NOT NULL,
    "scopePersonId" TEXT NOT NULL,
    "event" "NotificationEvent" NOT NULL,
    "channel" "NotificationChannel" NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "source" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "NotificationSubscription_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "NotificationSender" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "NotificationSender_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "Seller" (
    "id" TEXT NOT NULL,
    "personId" TEXT NOT NULL,
    "nickname" TEXT,
    "defaultCommissionPercent" DECIMAL(5,2),
    "active" BOOLEAN NOT NULL,
    "legacyCode" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Seller_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "CustomerTerms" (
    "id" TEXT NOT NULL,
    "personId" TEXT NOT NULL,
    "accountId" TEXT,
    "sellerId" TEXT,
    "sellerCommissionPercent" DECIMAL(5,2),
    "paymentTermCode" TEXT,
    "paymentTermLabel" TEXT,
    "creditLimit" DECIMAL(14,2),
    "creditStatus" "CustomerCreditStatus" NOT NULL DEFAULT 'OK',
    "creditStatusSince" TIMESTAMP(3),
    "activity" "CustomerActivity",
    "taxRegime" TEXT,
    "icmsTaxpayer" BOOLEAN,
    "autoInvoice" BOOLEAN NOT NULL DEFAULT false,
    "groupDocsPerInvoice" BOOLEAN NOT NULL DEFAULT false,
    "cargoInsuranceRequired" BOOLEAN,
    "freightInfoOnCte" BOOLEAN,
    "pickupEnabled" BOOLEAN,
    "cteNotes" TEXT,
    "firstMovementAt" TIMESTAMP(3),
    "lastMovementAt" TIMESTAMP(3),
    "legacyRef" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CustomerTerms_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "CustomerLinkedPerson" (
    "id" TEXT NOT NULL,
    "customerPersonId" TEXT NOT NULL,
    "linkedPersonId" TEXT NOT NULL,
    "receivesBilling" BOOLEAN NOT NULL,

    CONSTRAINT "CustomerLinkedPerson_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "OccurrenceType" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "exemptsDelay" BOOLEAN NOT NULL,
    "requiresJustification" BOOLEAN NOT NULL,
    "appliesToPickup" BOOLEAN NOT NULL,
    "appliesToTransit" BOOLEAN NOT NULL,
    "appliesToDelivery" BOOLEAN NOT NULL,
    "meansDelivered" BOOLEAN NOT NULL,
    "active" BOOLEAN NOT NULL,

    CONSTRAINT "OccurrenceType_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Person_legacyRef_key" ON "Person"("legacyRef");

CREATE UNIQUE INDEX "PersonContact_legacyRef_key" ON "PersonContact"("legacyRef");

CREATE UNIQUE INDEX "PersonCnae_personId_code_key" ON "PersonCnae"("personId", "code");

CREATE UNIQUE INDEX "PersonAddress_legacyRef_key" ON "PersonAddress"("legacyRef");

CREATE INDEX "PersonAddress_personId_idx" ON "PersonAddress"("personId");

CREATE UNIQUE INDEX "NotificationSubscription_personContactId_scopePersonId_even_key" ON "NotificationSubscription"("personContactId", "scopePersonId", "event", "channel");

CREATE INDEX "NotificationSubscription_scopePersonId_idx" ON "NotificationSubscription"("scopePersonId");

CREATE UNIQUE INDEX "NotificationSender_kind_key" ON "NotificationSender"("kind");

CREATE UNIQUE INDEX "Seller_personId_key" ON "Seller"("personId");

CREATE UNIQUE INDEX "Seller_legacyCode_key" ON "Seller"("legacyCode");

CREATE UNIQUE INDEX "CustomerTerms_personId_key" ON "CustomerTerms"("personId");

CREATE UNIQUE INDEX "CustomerTerms_legacyRef_key" ON "CustomerTerms"("legacyRef");

CREATE INDEX "CustomerTerms_accountId_idx" ON "CustomerTerms"("accountId");

CREATE INDEX "CustomerTerms_sellerId_idx" ON "CustomerTerms"("sellerId");

CREATE UNIQUE INDEX "CustomerLinkedPerson_customerPersonId_linkedPersonId_key" ON "CustomerLinkedPerson"("customerPersonId", "linkedPersonId");

CREATE INDEX "CustomerLinkedPerson_linkedPersonId_idx" ON "CustomerLinkedPerson"("linkedPersonId");

CREATE UNIQUE INDEX "OccurrenceType_code_key" ON "OccurrenceType"("code");

ALTER TABLE "PersonCnae" ADD CONSTRAINT "PersonCnae_personId_fkey" FOREIGN KEY ("personId") REFERENCES "Person"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "PersonAddress" ADD CONSTRAINT "PersonAddress_personId_fkey" FOREIGN KEY ("personId") REFERENCES "Person"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "NotificationSubscription" ADD CONSTRAINT "NotificationSubscription_personContactId_fkey" FOREIGN KEY ("personContactId") REFERENCES "PersonContact"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "NotificationSubscription" ADD CONSTRAINT "NotificationSubscription_scopePersonId_fkey" FOREIGN KEY ("scopePersonId") REFERENCES "Person"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Seller" ADD CONSTRAINT "Seller_personId_fkey" FOREIGN KEY ("personId") REFERENCES "Person"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "CustomerTerms" ADD CONSTRAINT "CustomerTerms_personId_fkey" FOREIGN KEY ("personId") REFERENCES "Person"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "CustomerTerms" ADD CONSTRAINT "CustomerTerms_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "CustomerTerms" ADD CONSTRAINT "CustomerTerms_sellerId_fkey" FOREIGN KEY ("sellerId") REFERENCES "Seller"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "CustomerLinkedPerson" ADD CONSTRAINT "CustomerLinkedPerson_customerPersonId_fkey" FOREIGN KEY ("customerPersonId") REFERENCES "Person"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "CustomerLinkedPerson" ADD CONSTRAINT "CustomerLinkedPerson_linkedPersonId_fkey" FOREIGN KEY ("linkedPersonId") REFERENCES "Person"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "OrderHistory" ADD CONSTRAINT "OrderHistory_occurrenceTypeId_fkey" FOREIGN KEY ("occurrenceTypeId") REFERENCES "OccurrenceType"("id") ON DELETE SET NULL ON UPDATE CASCADE;
