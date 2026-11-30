import { Module } from '@nestjs/common';
import { IntegrationsModule } from '../integrations/integrations.module.js';
import { CampaignSettingsController, CampaignsController } from './campaigns.controller.js';
import { CampaignsService } from './campaigns.service.js';

@Module({ imports: [IntegrationsModule], controllers: [CampaignsController, CampaignSettingsController], providers: [CampaignsService], exports: [CampaignsService] })
export class CampaignsModule {}
