ALTER TABLE "Organization"
  ADD COLUMN "campaignSendingWindowStart" TEXT NOT NULL DEFAULT '00:00',
  ADD COLUMN "campaignSendingWindowEnd" TEXT NOT NULL DEFAULT '23:59',
  ADD COLUMN "campaignSendingDays" JSONB NOT NULL DEFAULT '[0,1,2,3,4,5,6]';

ALTER TABLE "Campaign"
  ADD COLUMN "sendingWindowOverrideUntil" TIMESTAMP(3);
