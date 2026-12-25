import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_MODEL } from '../agent/models';
import { writeFileAtomic } from '../platform/atomic-write';

export const CLAUDE_SUBAGENT_MODEL_ENV = 'CLAUDE_CODE_SUBAGENT_MODEL';
export const CLAUDE_SUBAGENT_FORCE_ENV = 'CLAUDE_CODE_SUBAGENT_MODEL_FORCE';

export type SubagentSettingSource = 'env' | 'settings' | 'unset';

export interface SubagentSetting {
  /** Effective model id, or undefined when subagents follow Claude Code defaults. */
  model?: string;
  /** True when every subagent is forced to use {@link model}. */
  force: boolean;
  /** Process env wins over settings.json, mirroring Claude Code's own resolution. */
  source: SubagentSettingSource;
  settingsPath: string;
}

export interface SubagentSettingOptions {
  settingsPath?: string;
  env?: NodeJS.ProcessEnv;
}

/** Claude Code's settings.json location, honoring CLAUDE_CONFIG_DIR. */
export function claudeSettingsPath(env: NodeJS.ProcessEnv = process.env): string {
  const custom = env.CLAUDE_CONFIG_DIR?.trim();
  return join(custom && custom.length > 0 ? custom : join(homedir(), '.claude'), 'settings.json');
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function truthyFlag(value: string | undefined): boolean {
  if (value === undefined) return false;
  const normalized = value.toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes';
}

async function readSettingsObject(settingsPath: string): Promise<Record<string, unknown>> {
  let text: string;
  try {
    text = await readFile(settingsPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
  if (!text.trim()) return {};
  const parsed: unknown = JSON.parse(text);
  const record = asRecord(parsed);
  if (!record) throw new Error('Claude Code settings must be a JSON object');
  return record;
}

/** Read the effective subagent-model setting from process env / settings.json. */
export async function readClaudeSubagentSetting(
  opts: SubagentSettingOptions = {},
): Promise<SubagentSetting> {
  const env = opts.env ?? process.env;
  const settingsPath = opts.settingsPath ?? claudeSettingsPath(env);
  const settings = await readSettingsObject(settingsPath);
  const settingsEnv = asRecord(settings.env) ?? {};

  const processModel = nonEmptyString(env[CLAUDE_SUBAGENT_MODEL_ENV]);
  const settingsModel = nonEmptyString(settingsEnv[CLAUDE_SUBAGENT_MODEL_ENV]);
  const model = processModel ?? settingsModel;
  const source: SubagentSettingSource = processModel
    ? 'env'
    : settingsModel
      ? 'settings'
      : 'unset';

  const processForce = nonEmptyString(env[CLAUDE_SUBAGENT_FORCE_ENV]);
  const settingsForce = nonEmptyString(settingsEnv[CLAUDE_SUBAGENT_FORCE_ENV]);
  const force = model !== undefined && truthyFlag(processForce ?? settingsForce);

  return {
    ...(model !== undefined ? { model } : {}),
    force,
    source,
    settingsPath,
  };
}

/**
 * Persist a subagent model to Claude Code's settings.json. Passing undefined /
 * `default` removes the overrides so subagents follow Claude Code defaults.
 * Picking a model also sets CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1 so every
 * subagent uses it instead of a model hard-coded in an agent definition.
 */
export async function setClaudeSubagentModel(
  model: string | undefined,
  opts: SubagentSettingOptions = {},
): Promise<SubagentSetting> {
  const env = opts.env ?? process.env;
  const settingsPath = opts.settingsPath ?? claudeSettingsPath(env);
  const settings = await readSettingsObject(settingsPath);
  const envRecord: Record<string, unknown> = { ...(asRecord(settings.env) ?? {}) };
  const trimmed = model?.trim();
  const effective =
    trimmed === undefined || trimmed === '' || trimmed === 'default' || trimmed === DEFAULT_MODEL
      ? undefined
      : trimmed;

  if (effective === undefined) {
    delete envRecord[CLAUDE_SUBAGENT_MODEL_ENV];
    delete envRecord[CLAUDE_SUBAGENT_FORCE_ENV];
  } else {
    envRecord[CLAUDE_SUBAGENT_MODEL_ENV] = effective;
    envRecord[CLAUDE_SUBAGENT_FORCE_ENV] = '1';
  }

  const nextSettings: Record<string, unknown> = { ...settings };
  if (Object.keys(envRecord).length > 0) nextSettings.env = envRecord;
  else delete nextSettings.env;

  await writeFileAtomic(settingsPath, `${JSON.stringify(nextSettings, null, 2)}\n`, {
    mode: 0o600,
  });
  return readClaudeSubagentSetting({ settingsPath, env });
}
