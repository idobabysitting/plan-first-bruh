/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CommandModule } from 'yargs';
import { loadSettings } from '../../config/settings.js';
import { loadHierarchicalGeminiMemory } from '../../config/config.js';
import { FileDiscoveryService } from '@google/gemini-cli-core';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { fetch as undiciFetch } from 'undici';
import type { PlannerModelConfig } from './models/add.js';

// Minimal JSON schema for a planning output. We keep this provider-agnostic.
const PLAN_JSON_SCHEMA = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  required: ['PlanTitle', 'Objectives', 'Features', 'Tasks'],
  additionalProperties: false,
  properties: {
    PlanTitle: { type: 'string', description: 'Short human-readable title.' },
    Summary: { type: 'string', description: 'High-level summary of the plan.' },
    Objectives: {
      type: 'array',
      items: { type: 'string' },
      description: 'List of measurable objectives.'
    },
    Features: {
      type: 'array',
      items: {
        type: 'object',
        required: ['name', 'description'],
        additionalProperties: false,
        properties: {
          name: { type: 'string' },
          description: { type: 'string' }
        }
      },
    },
    Tasks: {
      type: 'array',
      items: {
        type: 'object',
        required: ['title', 'description'],
        additionalProperties: true,
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          description: { type: 'string' },
          rationale: { type: 'string' },
          priority: { type: 'string' },
          dependencies: { type: 'array', items: { type: 'string' } },
          estimate: { type: 'string' },
          filesToChange: { type: 'array', items: { type: 'string' } }
        }
      }
    },
    Risks: { type: 'array', items: { type: 'string' } },
    ClarifyingQuestions: { type: 'array', items: { type: 'string' } }
  }
} as const;

interface PlanOutput {
  PlanTitle: string;
  Summary?: string;
  Objectives: string[];
  Features: Array<{ name: string; description: string }>;
  Tasks: Array<{
    id?: string;
    title: string;
    description: string;
    rationale?: string;
    priority?: string;
    dependencies?: string[];
    estimate?: string;
    filesToChange?: string[];
  }>;
  Risks?: string[];
  ClarifyingQuestions?: string[];
}

function buildSystemPrompt(userPrompt: string, projectContext: string): string {
  return [
    'You are a senior planning agent. Your task is to produce a complete implementation plan as JSON that adheres to the provided JSON schema.',
    'Do not include any commentary or markdown; return only the JSON object.',
    'You must derive your plan only from the user objective and the provided project context. Prefer referencing existing files and modules.',
    '',
    '# User Objective',
    userPrompt,
    '',
    '# Project Context (complete; not a summary)',
    projectContext,
  ].join('\n');
}

function buildUserPrompt(): string {
  return 'Return a single JSON object that strictly matches the schema. If something is uncertain, add to ClarifyingQuestions. Never include code fences.';
}

async function getProjectContext(): Promise<{ context: string; filePaths: string[] }>{
  const settings = loadSettings(process.cwd());
  const fileService = new FileDiscoveryService(process.cwd());

  const { memoryContent, filePaths } = await loadHierarchicalGeminiMemory(
    process.cwd(),
    settings.merged.context?.loadMemoryFromIncludeDirectories
      ? (settings.merged.context?.includeDirectories ?? [])
      : [],
    false,
    fileService,
    settings.merged,
    [],
    true,
    settings.merged.context?.importFormat ?? 'tree',
    settings.merged.context?.fileFiltering,
  );

  // Compose context: include a machine-readable file list, then memory content
  const filesList = filePaths.map((p) => `- ${p}`).join('\n');
  const context = [
    '## File List',
    filesList,
    '',
    '## Project Memory',
    memoryContent,
  ].join('\n');

  return { context, filePaths };
}

async function callOpenAICompatible(
  modelCfg: PlannerModelConfig,
  systemPrompt: string,
  userPrompt: string,
): Promise<PlanOutput> {
  const baseUrl = modelCfg.baseUrl!;
  const apiKeyEnv = modelCfg.apiKeyEnv!;
  const apiKey = process.env[apiKeyEnv];
  if (!apiKey) {
    throw new Error(`Missing API key in environment variable ${apiKeyEnv} for model ${modelCfg.model}`);
  }

  const url = baseUrl.replace(/\/$/, '') + '/v1/chat/completions';
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`,
    ...(modelCfg.headers || {}),
  };

  // Try schema-constrained output first; fallback to json_object
  const bodySchema = {
    model: modelCfg.model,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    temperature: 0,
    response_format: {
      type: 'json_schema',
      json_schema: { name: 'planning_output', schema: PLAN_JSON_SCHEMA },
    },
  } as any;

  let res = await undiciFetch(url, { method: 'POST', headers, body: JSON.stringify(bodySchema) });
  let text: string | null = null;

  if (res.ok) {
    const data = (await res.json()) as any;
    text = data?.choices?.[0]?.message?.content ?? null;
  } else {
    // Retry with json_object
    const bodyAlt = {
      model: modelCfg.model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      temperature: 0,
      response_format: { type: 'json_object' },
    };
    res = await undiciFetch(url, { method: 'POST', headers, body: JSON.stringify(bodyAlt) });
    const data = (await res.json()) as any;
    text = data?.choices?.[0]?.message?.content ?? null;
  }

  if (!text) {
    throw new Error('Empty response from OpenAI-compatible model');
  }
  return JSON.parse(cleanJson(text));
}

async function callAnthropic(
  modelCfg: PlannerModelConfig,
  systemPrompt: string,
  userPrompt: string,
): Promise<PlanOutput> {
  const baseUrl = modelCfg.baseUrl!;
  const apiKeyEnv = modelCfg.apiKeyEnv!;
  const apiKey = process.env[apiKeyEnv];
  if (!apiKey) {
    throw new Error(`Missing API key in environment variable ${apiKeyEnv} for model ${modelCfg.model}`);
  }

  const url = baseUrl.replace(/\/$/, '') + '/v1/messages';
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-api-key': apiKey,
    'anthropic-version': '2023-06-01',
    ...(modelCfg.headers || {}),
  };

  const body = {
    model: modelCfg.model,
    max_tokens: 4096,
    temperature: 0,
    system: systemPrompt,
    messages: [{ role: 'user', content: userPrompt }],
  };

  const res = await undiciFetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(`Anthropic API error: ${res.status} ${t}`);
  }
  const data = (await res.json()) as any;
  const text = data?.content?.[0]?.text || data?.content?.[0]?.content?.[0]?.text;
  if (!text) throw new Error('Empty response from Anthropic model');
  return JSON.parse(cleanJson(text));
}

async function callGemini(
  modelCfg: PlannerModelConfig,
  systemPrompt: string,
  userPrompt: string,
): Promise<PlanOutput> {
  const baseUrl = (modelCfg.baseUrl || 'https://generativelanguage.googleapis.com').replace(/\/$/, '');
  const apiKeyEnv = modelCfg.apiKeyEnv!;
  const apiKey = process.env[apiKeyEnv];
  if (!apiKey) {
    throw new Error(`Missing API key in environment variable ${apiKeyEnv} for model ${modelCfg.model}`);
  }

  const url = `${baseUrl}/v1beta/models/${encodeURIComponent(modelCfg.model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(modelCfg.headers || {}),
  };

  const body = {
    contents: [
      {
        role: 'user',
        parts: [{ text: systemPrompt + '\n\n' + userPrompt }],
      },
    ],
    generationConfig: { temperature: 0 },
    response_mime_type: 'application/json',
    response_schema: PLAN_JSON_SCHEMA,
  } as any;

  const res = await undiciFetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(`Gemini API error: ${res.status} ${t}`);
  }
  const data = (await res.json()) as any;
  const text = data?.candidates?.[0]?.content?.parts?.find((p: any) => p.text)?.text;
  if (!text) throw new Error('Empty response from Gemini');
  return JSON.parse(cleanJson(text));
}

function cleanJson(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith('```')) {
    const inner = trimmed.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/```\s*$/, '');
    return inner.trim();
  }
  return trimmed;
}

function unifyPlans(modelPlans: Array<{ name: string; plan: PlanOutput }>): PlanOutput {
  const title = modelPlans[0]?.plan?.PlanTitle || 'Unified Plan';
  const summaryParts = modelPlans
    .map(({ name, plan }) => `From ${name}: ${plan.Summary || 'n/a'}`)
    .filter(Boolean);

  const seenFeature = new Set<string>();
  const features: Array<{ name: string; description: string }> = [];
  for (const { plan } of modelPlans) {
    for (const f of plan.Features || []) {
      const key = f.name.trim().toLowerCase();
      if (!seenFeature.has(key)) {
        seenFeature.add(key);
        features.push(f);
      }
    }
  }

  const seenTask = new Set<string>();
  const tasks: PlanOutput['Tasks'] = [];
  for (const { plan } of modelPlans) {
    for (const t of plan.Tasks || []) {
      const key = (t.title || JSON.stringify(t)).trim().toLowerCase();
      if (!seenTask.has(key)) {
        seenTask.add(key);
        tasks.push(t);
      }
    }
  }

  const objectives = Array.from(
    new Set(modelPlans.flatMap(({ plan }) => plan.Objectives || [])),
  );
  const risks = Array.from(
    new Set(modelPlans.flatMap(({ plan }) => plan.Risks || [])),
  );
  const questions = Array.from(
    new Set(modelPlans.flatMap(({ plan }) => plan.ClarifyingQuestions || [])),
  );

  return {
    PlanTitle: `Unified: ${title}`,
    Summary: summaryParts.join('\n'),
    Objectives: objectives,
    Features: features,
    Tasks: tasks,
    Risks: risks,
    ClarifyingQuestions: questions,
  };
}

function formatPlanAsMarkdown(plan: PlanOutput, sources?: Array<{ name: string }>): string {
  const lines: string[] = [];
  lines.push(`# ${plan.PlanTitle}`);
  if (sources && sources.length) {
    lines.push('', `Models consulted: ${sources.map((s) => s.name).join(', ')}`);
  }
  if (plan.Summary) {
    lines.push('', '## Summary', plan.Summary);
  }
  if (plan.Objectives?.length) {
    lines.push('', '## Objectives');
    for (const o of plan.Objectives) lines.push(`- ${o}`);
  }
  if (plan.Features?.length) {
    lines.push('', '## Features');
    for (const f of plan.Features) {
      lines.push(`- ${f.name}: ${f.description}`);
    }
  }
  if (plan.Tasks?.length) {
    lines.push('', '## Tasks');
    let idx = 1;
    for (const t of plan.Tasks) {
      lines.push(`### ${idx++}. ${t.title}`);
      lines.push(t.description);
      if (t.filesToChange?.length) {
        lines.push('Files to change:');
        for (const fp of t.filesToChange) lines.push(`- ${fp}`);
      }
      if (t.dependencies?.length) {
        lines.push('Dependencies:', ...t.dependencies.map((d) => `- ${d}`));
      }
      if (t.rationale) lines.push(`Rationale: ${t.rationale}`);
      if (t.estimate) lines.push(`Estimate: ${t.estimate}`);
      lines.push('');
    }
  }
  if (plan.Risks?.length) {
    lines.push('', '## Risks');
    for (const r of plan.Risks) lines.push(`- ${r}`);
  }
  if (plan.ClarifyingQuestions?.length) {
    lines.push('', '## Clarifying Questions');
    for (const q of plan.ClarifyingQuestions) lines.push(`- ${q}`);
  }
  return lines.join('\n');
}

async function verifyPlanAgainstFiles(plan: PlanOutput, existingPaths: string[]): Promise<string[]> {
  const existingSet = new Set(existingPaths.map((p) => path.resolve(p)));
  const warnings: string[] = [];
  for (const task of plan.Tasks || []) {
    for (const fp of task.filesToChange || []) {
      const abs = path.isAbsolute(fp) ? fp : path.resolve(process.cwd(), fp);
      if (!existingSet.has(abs)) {
        warnings.push(`Referenced file not found: ${fp}`);
      }
    }
  }
  return warnings;
}

export const runCommand: CommandModule = {
  command: 'run',
  describe: 'Run the multi-model planning orchestrator',
  builder: (yargs) =>
    yargs
      .usage(
        'Usage: gemini plan run --prompt "Describe your desired changes" [--models m1,m2,...] [--output plan.md] [--format md|json]'
      )
      .option('prompt', {
        alias: 'p',
        describe: 'The objective/feature description',
        type: 'string',
        demandOption: true,
      })
      .option('models', {
        alias: 'm',
        describe:
          'Comma-separated list of planning model names to use (defaults to all configured).',
        type: 'string',
      })
      .option('output', {
        alias: 'o',
        describe: 'Output file path for the unified plan',
        type: 'string',
        default: 'UNIFIED_PLAN.md',
      })
      .option('format', {
        alias: 'f',
        describe: 'Output format (md or json)',
        type: 'string',
        choices: ['md', 'json'],
        default: 'md',
      }),
  handler: async (argv) => {
    const userPrompt = argv['prompt'] as string;
    const onlyModelsArg = (argv['models'] as string | undefined)?.split(',').map((s) => s.trim()).filter(Boolean);
    const outputPath = path.resolve((argv['output'] as string) || 'UNIFIED_PLAN.md');
    const format = (argv['format'] as 'md' | 'json') || 'md';

    const settings = loadSettings();
    const modelMap = ((settings.merged as any).planner?.models || {}) as Record<string, PlannerModelConfig>;

    const selectedEntries = Object.entries(modelMap).filter(([name]) =>
      onlyModelsArg ? onlyModelsArg.includes(name) : true,
    );

    if (selectedEntries.length === 0) {
      console.error('No planning models selected or configured. Use "gemini plan models add" to add models.');
      process.exit(1);
    }

    const { context, filePaths } = await getProjectContext();
    const systemPrompt = buildSystemPrompt(userPrompt, context);
    const userFollowup = buildUserPrompt();

    const modelPlans: Array<{ name: string; plan: PlanOutput }> = [];
    for (const [name, cfg] of selectedEntries) {
      try {
        let plan: PlanOutput | null = null;
        if (cfg.provider === 'openai' || cfg.provider === 'openai-compatible') {
          plan = await callOpenAICompatible(cfg, systemPrompt, userFollowup);
        } else if (cfg.provider === 'anthropic') {
          plan = await callAnthropic(cfg, systemPrompt, userFollowup);
        } else if (cfg.provider === 'gemini') {
          plan = await callGemini(cfg, systemPrompt, userFollowup);
        } else {
          throw new Error(`Unsupported provider: ${cfg.provider}`);
        }
        modelPlans.push({ name, plan });
      } catch (err) {
        console.error(`Model ${name} failed:`, err);
      }
    }

    if (modelPlans.length === 0) {
      console.error('All model calls failed.');
      process.exit(1);
    }

    // Simple disagreement heuristic: if plans strongly disagree on number of tasks, requery low-signal models once
    const taskCounts = modelPlans.map((p) => p.plan.Tasks?.length ?? 0);
    const maxTasks = Math.max(...taskCounts);
    const minTasks = Math.min(...taskCounts);
    if (maxTasks > 0 && minTasks < Math.floor(maxTasks / 2)) {
      const peerSummaryLines: string[] = [];
      peerSummaryLines.push('Additional guidance based on peer model plans.');
      peerSummaryLines.push('Other models suggested the following tasks and features:');
      const otherUnified = unifyPlans(modelPlans);
      peerSummaryLines.push('Objectives:');
      for (const o of otherUnified.Objectives || []) peerSummaryLines.push(`- ${o}`);
      peerSummaryLines.push('Features:');
      for (const f of otherUnified.Features || []) peerSummaryLines.push(`- ${f.name}: ${f.description}`);
      peerSummaryLines.push('Tasks:');
      for (const t of otherUnified.Tasks || []) peerSummaryLines.push(`- ${t.title}`);
      const peerSummary = peerSummaryLines.join('\n');

      for (let i = 0; i < modelPlans.length; i++) {
        const { name, plan } = modelPlans[i];
        const currentCount = plan.Tasks?.length ?? 0;
        if (currentCount < Math.floor(maxTasks / 2)) {
          const cfg = selectedEntries.find(([n]) => n === name)![1];
          try {
            let revised: PlanOutput | null = null;
            if (cfg.provider === 'openai' || cfg.provider === 'openai-compatible') {
              revised = await callOpenAICompatible(cfg, systemPrompt, userFollowup + '\n\n' + peerSummary);
            } else if (cfg.provider === 'anthropic') {
              revised = await callAnthropic(cfg, systemPrompt, userFollowup + '\n\n' + peerSummary);
            } else if (cfg.provider === 'gemini') {
              revised = await callGemini(cfg, systemPrompt, userFollowup + '\n\n' + peerSummary);
            }
            if (revised) {
              modelPlans[i] = { name, plan: revised };
            }
          } catch (err) {
            console.warn(`Revision for model ${name} failed:`, err);
          }
        }
      }
    }

    const unified = unifyPlans(modelPlans);
    const warnings = await verifyPlanAgainstFiles(unified, filePaths);
    if (warnings.length) {
      console.warn('\nVerification warnings:');
      for (const w of warnings) console.warn('- ' + w);
    }

    if (format === 'json') {
      fs.writeFileSync(outputPath, JSON.stringify(unified, null, 2) + '\n', 'utf-8');
    } else {
      const md = formatPlanAsMarkdown(unified, modelPlans.map((m) => ({ name: m.name })));
      fs.writeFileSync(outputPath, md + '\n', 'utf-8');
    }

    console.log(`Unified plan written to ${outputPath}`);
    // Ensure the base CLI does not continue
    process.exit(0);
  },
};
