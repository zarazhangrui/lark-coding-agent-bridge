import { afterEach, describe, expect, it } from 'vitest';
import {
  ModelProviderRegistry,
  providerForSelection,
} from '../../../src/model-provider/provider';
import type { ModelServiceConfig } from '../../../src/model-service/config';

const previousKey = process.env.PROVIDER_TEST_KEY;

afterEach(() => {
  if (previousKey === undefined) delete process.env.PROVIDER_TEST_KEY;
  else process.env.PROVIDER_TEST_KEY = previousKey;
});

describe('agent model provider registry', () => {
  const services: Record<string, ModelServiceConfig> = {
    deepseek: {
      protocol: 'responses',
      baseUrl: 'https://gateway.example/v1',
      model: 'deepseek-flash',
      apiKey: { source: 'env', id: 'PROVIDER_TEST_KEY' },
    },
  };

  it('binds a Responses service to Pi without writing the credential to its extension', async () => {
    process.env.PROVIDER_TEST_KEY = 'private-provider-key';
    const resolved = await new ModelProviderRegistry(services).resolve('pi', 'deepseek/deepseek-flash');
    expect(resolved).toMatchObject({
      id: 'deepseek',
      env: expect.objectContaining({ LARK_MODEL_PROVIDER_KEY_73395B78866F: 'private-provider-key' }),
      pi: {
        baseUrl: 'https://gateway.example/v1',
        api: 'openai-responses',
        apiKeyEnv: 'LARK_MODEL_PROVIDER_KEY_73395B78866F',
        // Less than the model takes, so that Pi compacts a session before a request is refused as too long.
        model: { id: 'deepseek-flash', contextWindow: 1_048_576 - 131_072 },
      },
    });
    expect(resolved?.model).toMatch(/^lark_deepseek_[a-f0-9]+\/deepseek-flash$/);
    expect(JSON.stringify(resolved?.pi)).not.toContain('private-provider-key');
  });

  it('binds the same Responses service to Codex with environment-backed auth', async () => {
    process.env.PROVIDER_TEST_KEY = 'private-provider-key';
    const resolved = await new ModelProviderRegistry(services).resolve('codex', 'deepseek/deepseek-v4-pro');
    expect(resolved).toMatchObject({
      id: 'deepseek',
      model: 'deepseek-v4-pro',
      codex: {
        baseUrl: 'https://gateway.example/v1',
        wireApi: 'responses',
      },
    });
    if (!resolved?.codex) throw new Error('expected API-key provider');
    expect(resolved.codex.apiKeyEnv).toMatch(/^LARK_MODEL_PROVIDER_KEY_[A-F0-9]+$/);
  });

  it('uses the configured service name for Codex and resolves pending selections without credentials', async () => {
    delete process.env.PROVIDER_TEST_KEY;
    const registry = new ModelProviderRegistry(services);
    const selected = await registry.resolve('codex', 'deepseek/deepseek-flash', false);
    expect(selected?.codex?.providerId).toBe('deepseek');
    expect(selected?.env).toEqual({});
    process.env.PROVIDER_TEST_KEY = 'startup-key';
    const startup = await registry.resolveStartup('codex', 'custom-model', 'deepseek');
    expect(startup).toMatchObject({ id: 'deepseek', model: 'custom-model', codex: { providerId: 'deepseek' } });
    expect((await registry.resolveStartup('codex'))?.model).toBe('deepseek-flash');
  });

  it('binds a bare model name to the sole compatible service', async () => {
    process.env.PROVIDER_TEST_KEY = 'private-provider-key';
    const registry = new ModelProviderRegistry(services);
    await expect(registry.resolve('pi', 'deepseek-flash')).resolves.toMatchObject({
      id: 'deepseek',
      pi: { model: { id: 'deepseek-flash' } },
    });
    await expect(registry.resolve('pi', 'any-gateway-model')).resolves.toMatchObject({
      id: 'deepseek',
      pi: { model: { id: 'any-gateway-model' } },
    });
    await expect(registry.resolve('codex', 'any-gateway-model')).resolves.toMatchObject({
      id: 'deepseek',
      model: 'any-gateway-model',
    });
    await expect(registry.resolve('claude', 'deepseek-flash')).resolves.toBeUndefined();
  });

  it('forwards the model id verbatim, including a gateway context suffix', async () => {
    process.env.PROVIDER_TEST_KEY = 'private-provider-key';
    const registry = new ModelProviderRegistry(services);
    await expect(registry.resolve('pi', 'deepseek-flash[1m]')).resolves.toMatchObject({
      id: 'deepseek',
      pi: { model: { id: 'deepseek-flash[1m]' } },
    });
  });

  it('keeps the CLI on its own account when the provider is native', async () => {
    process.env.PROVIDER_TEST_KEY = 'private-provider-key';
    const registry = new ModelProviderRegistry(services);
    await expect(registry.resolveRun('pi', { model: 'deepseek-flash', provider: 'native' })).resolves.toBeUndefined();
    await expect(registry.resolveRun('agy', { model: 'gemini-4-neon', provider: 'native' })).resolves.toBeUndefined();
  });

  it('falls back to the sole provider default for a run without a model selection', async () => {
    process.env.PROVIDER_TEST_KEY = 'private-provider-key';
    const registry = new ModelProviderRegistry(services);
    await expect(registry.resolveDefault('pi')).resolves.toMatchObject({
      id: 'deepseek',
      env: expect.objectContaining({ LARK_MODEL_PROVIDER_KEY_73395B78866F: 'private-provider-key' }),
      model: expect.stringMatching(/^lark_deepseek_[a-f0-9]+\/deepseek-flash$/),
    });
    await expect(new ModelProviderRegistry().resolveDefault('pi')).resolves.toBeUndefined();
    await expect(new ModelProviderRegistry({
      ...services,
      second: { ...services.deepseek!, baseUrl: 'https://second.example/v1' },
    }).resolveDefault('pi')).rejects.toThrow('多个模型 Provider');
  });

  it('requires an explicit provider when several services support the backend', async () => {
    process.env.PROVIDER_TEST_KEY = 'private-provider-key';
    const registry = new ModelProviderRegistry({
      ...services,
      second: { ...services.deepseek!, baseUrl: 'https://second.example/v1' },
    });
    await expect(registry.resolve('pi', 'deepseek-flash')).rejects.toThrow('多个模型 Provider');
    await expect(registry.resolveRun('pi', { model: 'deepseek-flash', provider: 'second' }))
      .resolves.toMatchObject({ id: 'second' });
    await expect(registry.resolveRun('pi', { model: 'deepseek-flash', provider: 'missing-provider' }))
      .rejects.toThrow('未知模型 Provider');
  });

  it('does not publish unconfigured native accounts as Providers', () => {
    expect(new ModelProviderRegistry().options('codex')).toEqual([]);
    expect(new ModelProviderRegistry().options('pi')).toEqual([]);
  });

  it('publishes Agent-filtered Provider choices and reads the stored setting', () => {
    const options = new ModelProviderRegistry(services).options('pi');
    expect(options).toEqual([
      expect.objectContaining({ id: 'deepseek', defaultModel: 'deepseek-flash' }),
    ]);
    expect(providerForSelection(options, { provider: 'deepseek' })?.id).toBe('deepseek');
    expect(providerForSelection(options, { model: 'deepseek/deepseek-flash' })?.id).toBe('deepseek');
    expect(providerForSelection(options, { model: 'deepseek-flash' })).toBeUndefined();
    expect(providerForSelection(options, { provider: 'native' })).toBeUndefined();
  });
});
