import type { AgentKind } from '../config/profile-schema';

/**
 * Sentinel selection meaning "follow the CLI or account default".
 * Use a nonempty value because Feishu's `select_static` requires `initial_option` to match one of
 * the option `value`s exactly and rejects an empty string.
 */
export const DEFAULT_MODEL = 'default';

export interface ModelOption {
  /**
   * Stored in `preferences.model` and forwarded to the agent's `--model`
   * flag. Codex can resolve the default explicitly when resuming a thread.
   */
  value: string;
  /** Human-facing label shown in the `/config` picker. */
  label: string;
}

/**
 * Model and effort are selected as a pair. An empty selection delegates both
 * to Codex instead of inheriting fields from a lower-priority selection.
 */
export interface ModelSelection {
  model?: string;
  reasoningEffort?: string;
}

export interface CatalogModel extends ModelOption {
  efforts: string[];
  defaultEffort?: string;
  isDefault?: boolean;
}

export interface ModelCatalogSnapshot {
  models: CatalogModel[];
  defaultModel?: string;
  defaultEffort?: string;
  stale?: boolean;
  updatedAt?: number;
}

export interface ModelCatalog {
  start(): void;
  stop(): void;
  get(force?: boolean, cwd?: string): Promise<ModelCatalogSnapshot>;
  peek(cwd?: string): ModelCatalogSnapshot | undefined;
}

/**
 * Claude Code models. Pinned to concrete version ids (Claude Code's `--model`
 * accepts the full model-id string, not just the `opus`/`sonnet` aliases) so
 * the picker names an exact model. Add new ids here when a generation ships;
 * `opusplan` is kept as the one alias with no versioned equivalent (it runs
 * Opus for planning and Sonnet for execution).
 */
const CLAUDE_MODELS: ModelOption[] = [
  { value: DEFAULT_MODEL, label: '跟随默认（不指定）' },
  { value: 'claude-opus-4-8', label: 'Opus 4.8（最新）' },
  { value: 'claude-opus-4-7', label: 'Opus 4.7' },
  { value: 'claude-sonnet-5', label: 'Sonnet 5（最新）' },
  { value: 'claude-sonnet-4-6', label: 'Sonnet 4.6' },
  { value: 'claude-haiku-4-5', label: 'Haiku 4.5（最新）' },
  { value: 'opusplan', label: 'Opus Plan（规划用 Opus，执行用 Sonnet）' },
];

/** Codex options belong to the active profile's catalog, never a process-global list. */
export function supportedModels(agentKind: AgentKind, discovered: ModelOption[] = []): ModelOption[] {
  return agentKind === 'codex'
    ? [{ value: DEFAULT_MODEL, label: '跟随 Codex 默认' }, ...discovered]
    : CLAUDE_MODELS;
}

/** True when the selection means "use the agent default". */
export function isDefaultModel(value: string | undefined): boolean {
  return !value || value === DEFAULT_MODEL;
}

/** A saved provider id must survive offline startup. New picks are validated
 * against model/list in the command handler, not against a bundled list. */
export function normalizeModelSelection(
  agentKind: AgentKind,
  value: string | undefined,
): string {
  if (!value || isDefaultModel(value)) return DEFAULT_MODEL;
  const claude = CLAUDE_MODELS.some((m) => m.value === value);
  if (agentKind === 'claude') return claude ? value : DEFAULT_MODEL;
  return !claude && !/^-|[\s\x00-\x1f]/.test(value) ? value : DEFAULT_MODEL;
}

/**
 * Resolve the concrete model string to hand the agent, or `undefined` to omit
 * the `--model` flag.
 */
export function resolveModelArg(
  agentKind: AgentKind,
  value: string | undefined,
): string | undefined {
  const normalized = normalizeModelSelection(agentKind, value);
  return normalized === DEFAULT_MODEL ? undefined : normalized;
}

/** Picker label for a stored value, for display in the saved-config card. */
export function modelLabel(agentKind: AgentKind, value: string | undefined): string {
  const normalized = normalizeModelSelection(agentKind, value);
  return supportedModels(agentKind).find((m) => m.value === normalized)?.label ?? normalized;
}
