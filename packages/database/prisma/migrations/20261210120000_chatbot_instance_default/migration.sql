-- Vários chatbots podem ficar ativos no mesmo número (cada campanha escolhe o seu);
-- um deles é o padrão, que responde mensagens que não vêm de campanha.
ALTER TABLE "Chatbot" ADD COLUMN "isInstanceDefault" BOOLEAN NOT NULL DEFAULT false;

UPDATE "Chatbot" SET "isInstanceDefault" = true
WHERE id IN (
  SELECT DISTINCT ON ("instanceId") id
  FROM "Chatbot"
  WHERE status = 'PUBLISHED' AND "publishedVersion" IS NOT NULL
  ORDER BY "instanceId", "updatedAt" DESC
);

CREATE UNIQUE INDEX "Chatbot_instance_default_key" ON "Chatbot"("instanceId") WHERE "isInstanceDefault";
