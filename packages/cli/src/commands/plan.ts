/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CommandModule } from 'yargs';
import { runCommand } from './plan/run.js';
import { addModelCommand } from './plan/models/add.js';
import { listModelsCommand } from './plan/models/list.js';
import { removeModelCommand } from './plan/models/remove.js';

export const planCommand: CommandModule = {
  command: 'plan <command>',
  describe: 'Multi-model planning orchestrator',
  builder: (yargs) =>
    yargs
      .command(runCommand)
      .command({
        command: 'models <command>',
        describe: 'Manage planning models',
        builder: (y) =>
          y
            .command(addModelCommand)
            .command(listModelsCommand)
            .command(removeModelCommand)
            .demandCommand(1, 'Specify a models subcommand.')
            .version(false),
        handler: () => {},
      })
      .demandCommand(1, 'Specify a planning subcommand.')
      .version(false),
  handler: () => {},
};
