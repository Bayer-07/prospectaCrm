ALTER TABLE "QuickReply"
  ADD COLUMN "aiEnabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "aiUsage" TEXT;

CREATE INDEX "QuickReply_organizationId_aiEnabled_idx" ON "QuickReply"("organizationId", "aiEnabled");
