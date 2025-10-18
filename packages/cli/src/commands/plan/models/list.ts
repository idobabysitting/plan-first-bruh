/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CommandModule } from 'yargs';
import { loadSettings } from '../../../config/settings.js';
import type { PlannerModelConfig } from './add.js';

export async function listPlannerModels(): Promise<void> {
  const settings = loadSettings();
  const models = (settings.merged as any).planner?.models as
    | Record<string, PlannerModelConfig>
    | undefined;

  if (!models || Object.keys(models).length === 0) {
    console.log('No planning models configured.');
    return;
  }

  console.log('Configured planning models:\n');
  for (const [name, cfg] of Object.entries(models)) {
    const provider = cfg.provider;
    const base = cfg.baseUrl ? `, baseUrl=${cfg.baseUrl}` : '';
    const api = cfg.apiKeyEnv ? `, keyEnv=${cfg.apiKeyEnv}` : '';
    console.log(`- ${name}: provider=${provider}, model=${cfg.model}${base}${api}`);
  }
}

export const listModelsCommand: CommandModule = {
  command: 'list',
  describe: 'List configured planning models',
  handler: async () => {
    await listPlannerModels();
  },
};
