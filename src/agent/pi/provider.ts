import type { ProviderBindingInput, ResolvedModelProvider, PiProviderRegistration } from '../../model-provider/types';

export function bindPiProvider(input: ProviderBindingInput): ResolvedModelProvider {
  const providerId = input.providerId;
  return { id: input.id, displayName: input.displayName, model: `${providerId}/${input.model}`, env: input.env,
    pi: { providerId, name: input.displayName, baseUrl: input.baseUrl, api: 'openai-responses',
      apiKeyEnv: input.apiKeyEnv,
      ...(Object.keys(input.headersEnv).length ? { headers: input.headersEnv } : {}),
      model: providerModel(input.model) } };
}

/** What the DeepSeek models take in one request. */
const DEEPSEEK_CONTEXT_TOKENS = 1_048_576;
/**
 * Pi compacts a session when its estimate of the next request passes the window it is told of less a reserve of 16384
 * tokens, and it counts what was added since the last response at four characters to a token. A turn's tool output
 * runs over that: the requests the provider refused as too long were 17 to 33 thousand tokens past the point where Pi
 * would have compacted. The reserve can be raised only in the user's Pi settings, under a provider ID the bridge
 * makes up for each model, so Pi is told of a window with this much room left in it.
 */
const DEEPSEEK_CONTEXT_HEADROOM_TOKENS = 131_072;

function providerModel(id: string): PiProviderRegistration['model'] {
  if (id.startsWith('deepseek')) {
    return {
      id,
      name: id === 'deepseek-flash' ? 'DeepSeek-Flash' : id,
      api: 'openai-responses',
      reasoning: true,
      input: ['text', 'image'],
      contextWindow: DEEPSEEK_CONTEXT_TOKENS - DEEPSEEK_CONTEXT_HEADROOM_TOKENS,
      maxTokens: 384_000,
      cost: {
        input: 0.3,
        output: 1.2,
        cacheRead: 0.006,
        cacheWrite: 0,
      },
      thinkingLevelMap: {
        off: null,
        minimal: 'low',
        low: 'low',
        medium: 'high',
        high: 'high',
        xhigh: 'max',
        max: 'max',
      },
    };
  }
  return {
    id,
    name: id,
    api: 'openai-responses',
    reasoning: true,
    input: ['text', 'image'],
    contextWindow: 200_000,
    maxTokens: 32_000,
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    },
  };
}
