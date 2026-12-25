import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CLAUDE_SUBAGENT_FORCE_ENV,
  CLAUDE_SUBAGENT_MODEL_ENV,
  claudeSettingsPath,
  readClaudeSubagentSetting,
  setClaudeSubagentModel,
} from '../../../src/session/claude-settings.js';

const cleanup: string[] = [];

afterEach(async () => {
  await Promise.all(
    cleanup.splice(0).map((dir) =>
      rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }),
    ),
  );
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'claude-settings-test-'));
  cleanup.push(dir);
  return dir;
}

describe('Claude subagent settings', () => {
  it('resolves the settings path, honoring CLAUDE_CONFIG_DIR', () => {
    expect(claudeSettingsPath({ CLAUDE_CONFIG_DIR: '/tmp/custom-claude' })).toBe(
      join('/tmp/custom-claude', 'settings.json'),
    );
    expect(claudeSettingsPath({})).toMatch(/\.claude[\\/]settings\.json$/);
  });

  it('reports unset when settings.json does not exist', async () => {
    const dir = await tempDir();
    const settingsPath = join(dir, 'settings.json');
    await expect(readClaudeSubagentSetting({ settingsPath, env: {} })).resolves.toEqual({
      force: false,
      source: 'unset',
      settingsPath,
    });
  });

  it('sets a subagent model with force=1 and preserves unrelated settings', async () => {
    const dir = await tempDir();
    const settingsPath = join(dir, 'nested', 'settings.json');
    await mkdir(join(dir, 'nested'), { recursive: true });
    await writeFile(
      settingsPath,
      JSON.stringify({
        model: 'sonnet',
        env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8765', CLAUDE_CODE_SUBAGENT_MODEL: 'old' },
      }),
      'utf8',
    );

    const setting = await setClaudeSubagentModel('claude-sonnet-4-6', {
      settingsPath,
      env: {},
    });
    expect(setting).toEqual({
      model: 'claude-sonnet-4-6',
      force: true,
      source: 'settings',
      settingsPath,
    });

    const saved = JSON.parse(await readFile(settingsPath, 'utf8')) as {
      model?: string;
      env?: Record<string, string>;
    };
    expect(saved.model).toBe('sonnet');
    expect(saved.env).toEqual({
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:8765',
      [CLAUDE_SUBAGENT_MODEL_ENV]: 'claude-sonnet-4-6',
      [CLAUDE_SUBAGENT_FORCE_ENV]: '1',
    });
  });

  it('clears both overrides and removes an empty env object', async () => {
    const dir = await tempDir();
    const settingsPath = join(dir, 'settings.json');
    await setClaudeSubagentModel('claude-opus-4-8', { settingsPath, env: {} });

    const cleared = await setClaudeSubagentModel(undefined, { settingsPath, env: {} });
    expect(cleared).toEqual({ force: false, source: 'unset', settingsPath });
    const saved = JSON.parse(await readFile(settingsPath, 'utf8')) as Record<string, unknown>;
    expect(saved).toEqual({});
  });

  it('gives process environment variables precedence over settings.json', async () => {
    const dir = await tempDir();
    const settingsPath = join(dir, 'settings.json');
    await setClaudeSubagentModel('claude-sonnet-4-6', { settingsPath, env: {} });

    const overridden = await readClaudeSubagentSetting({
      settingsPath,
      env: {
        [CLAUDE_SUBAGENT_MODEL_ENV]: 'claude-haiku-4-5',
        [CLAUDE_SUBAGENT_FORCE_ENV]: '1',
      },
    });
    expect(overridden).toEqual({
      model: 'claude-haiku-4-5',
      force: true,
      source: 'env',
      settingsPath,
    });
  });

  it('rejects malformed settings json instead of overwriting it', async () => {
    const dir = await tempDir();
    const settingsPath = join(dir, 'settings.json');
    await writeFile(settingsPath, '{not json', 'utf8');

    await expect(readClaudeSubagentSetting({ settingsPath, env: {} })).rejects.toThrow();
    await expect(
      setClaudeSubagentModel('claude-sonnet-4-6', { settingsPath, env: {} }),
    ).rejects.toThrow();
    await expect(readFile(settingsPath, 'utf8')).resolves.toBe('{not json');
  });
});
