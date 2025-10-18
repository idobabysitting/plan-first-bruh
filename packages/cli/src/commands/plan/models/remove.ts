/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CommandModule } from 'yargs';
import { loadSettings, SettingScope } from '../../../config/settings.js';

async function removePlannerModel(
  name: string,
  options: { scope: 'user' | 'project' },
) {
  const settingsScope =
    options.scope === 'user' ? SettingScope.User : SettingScope.Workspace;

  const settings = loadSettings();
  const existingSettings = settings.forScope(settingsScope).settings;
  const planner = (existingSettings as any).planner || {};
  const models = planner.models || {};

  if (!models[name]) {
    console.log(`Model "${name}" not found in ${options.scope} settings.`);
    return;
  }

  delete models[name];
  planner.models = models;

  (existingSettings as any).planner = planner;
  settings.setValue(settingsScope, 'planner', planner);
  console.log(`Model "${name}" removed from ${options.scope} settings.`);
}

export const removeModelCommand: CommandModule = {
  command: 'remove <name>',
  describe: 'Remove a planning model',
  builder: (yargs) =>
    yargs
      .usage('Usage: gemini plan models remove [options] <name>')
      .positional('name', {
        describe: 'Name of the model configuration',
        type: 'string',
        demandOption: true,
      })
      .option('scope', {
        alias: 's',
        describe: 'Configuration scope (user or project)',
        type: 'string',
        default: 'project',
        choices: ['user', 'project'],
      }),
  handler: async (argv) => {
    await removePlannerModel(argv['name'] as string, {
      scope: (argv['scope'] as 'user' | 'project') ?? 'project',
    });
  },
};
