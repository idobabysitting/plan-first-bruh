/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CommandModule } from 'yargs';
import { loadSettings, SettingScope } from '../../../config/settings.js';

export interface PlannerModelConfig {
  provider: 'gemini' | 'openai' | 'openai-compatible' | 'anthropic';
  baseUrl?: string;
  model: string;
  apiKeyEnv?: string;
  headers?: Record<string, string>;
}

async function addPlannerModel(
  name: string,
  options: {
    scope: 'user' | 'project';
    provider: PlannerModelConfig['provider'];
    baseUrl?: string;
    model: string;
    apiKeyEnv?: string;
    header?: string[];
  },
) {
  const settings = loadSettings(process.cwd());
  const inHome = settings.workspace.path === settings.user.path;

  const settingsScope =
    options.scope === 'user' ? SettingScope.User : SettingScope.Workspace;

  if (options.scope === 'project' && inHome) {
    console.error(
      'Error: Please use --scope user to edit settings in the home directory.',
    );
    process.exit(1);
  }

  const existingSettings = settings.forScope(settingsScope).settings;
  const planner = (existingSettings as any).planner || {};
  const models = planner.models || {};

  // Parse headers
  const headers = (options.header || []).reduce((acc, curr) => {
    const [key, ...valueParts] = curr.split(':');
    const value = valueParts.join(':').trim();
    if (key.trim() && value) acc[key.trim()] = value;
    return acc;
  }, {} as Record<string, string>);

  const modelConfig: PlannerModelConfig = {
    provider: options.provider,
    baseUrl: options.baseUrl,
    model: options.model,
    apiKeyEnv: options.apiKeyEnv,
    headers: Object.keys(headers).length > 0 ? headers : undefined,
  };

  models[name] = modelConfig;
  planner.models = models;

  // Persist back
  (existingSettings as any).planner = planner;
  settings.setValue(settingsScope, 'planner', planner);

  console.log(`Planning model "${name}" saved in ${options.scope} settings.`);
}

export const addModelCommand: CommandModule = {
  command: 'add <name>',
  describe: 'Add or update a planning model',
  builder: (yargs) =>
    yargs
      .usage(
        'Usage: gemini plan models add <name> --provider <type> --model <name> [--base-url <url>] [--api-key-env <ENV>] [--header "K: V"]... [--scope user|project]'
      )
      .positional('name', {
        describe: 'Identifier for the model configuration',
        type: 'string',
        demandOption: true,
      })
      .option('provider', {
        describe: 'Provider type',
        type: 'string',
        choices: ['gemini', 'openai', 'openai-compatible', 'anthropic'],
        demandOption: true,
      })
      .option('model', {
        describe: 'Model name/ID to use',
        type: 'string',
        demandOption: true,
      })
      .option('base-url', {
        describe: 'Base URL for the provider API',
        type: 'string',
      })
      .option('api-key-env', {
        describe: 'Environment variable name that holds the API key',
        type: 'string',
      })
      .option('header', {
        alias: 'H',
        describe:
          'Additional HTTP header(s) to send when calling the provider (repeatable) e.g. -H "X-Api-Key: abc123"',
        type: 'array',
        string: true,
      })
      .option('scope', {
        alias: 's',
        describe: 'Configuration scope (user or project)',
        type: 'string',
        default: 'project',
        choices: ['user', 'project'],
      })
      .check((argv) => {
        const provider = argv['provider'] as string;
        const baseUrl = argv['baseUrl'] as string | undefined;
        const apiKeyEnv = argv['apiKeyEnv'] as string | undefined;
        if (provider !== 'gemini') {
          if (!baseUrl) {
            throw new Error('--base-url is required for non-gemini providers');
          }
        }
        if (!apiKeyEnv) {
          throw new Error('--api-key-env is required');
        }
        return true;
      }),
  handler: async (argv) => {
    await addPlannerModel(argv['name'] as string, {
      scope: (argv['scope'] as 'user' | 'project') ?? 'project',
      provider: argv['provider'] as PlannerModelConfig['provider'],
      baseUrl: argv['baseUrl'] as string | undefined,
      model: argv['model'] as string,
      apiKeyEnv: argv['apiKeyEnv'] as string | undefined,
      header: (argv['header'] as string[]) ?? [],
    });
  },
};
