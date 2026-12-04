-- Situação "RECUSADO" do Lonngren (falta de crédito na praça, CNPJ negativado) e o motivo/autor da última mudança.
ALTER TYPE "CustomerCreditStatus" ADD VALUE 'REFUSED';

ALTER TABLE "CustomerTerms"
    ADD COLUMN "creditStatusReason" TEXT,
    ADD COLUMN "creditStatusChangedByUserId" TEXT;
