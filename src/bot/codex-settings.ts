import { type ModelCatalogSnapshot, type ModelSelection, resolveModelArg } from '../agent/models';
import { join } from 'node:path';
import type { Controls } from '../commands';
import { profileAppPaths } from '../config/config-ops';
import type { WorkspaceStore } from '../workspace/store';

export function codexHome(controls: Controls): string | undefined {
  const config = controls.profileConfig.codex;
  return config?.codexHome ?? (config?.inheritCodexHome === true
    ? undefined : join(profileAppPaths(controls).profileDir, 'codex-home'));
}

export function deviceLabel(controls: Controls): string {
  const platform = process.platform === 'darwin' ? 'macOS'
    : process.platform === 'win32' ? 'Windows' : process.platform === 'linux' ? 'Linux' : process.platform;
  return controls.profileConfig.preferences.deviceLabel?.trim() || `${controls.profile} · ${platform}`;
}

export function profileSelection(controls: Controls): ModelSelection {
  const { model, reasoningEffort } = controls.profileConfig.preferences;
  return { model: resolveModelArg('codex', model), reasoningEffort };
}

/** A one-shot belongs to its requester, even in a group shared with other operators. */
export function nextKey(scope: string, sender: string): string {
  return JSON.stringify([scope, sender]);
}

export function currentSelection(
  controls: Controls, workspaces: WorkspaceStore, scope: string, sender: string,
) {
  const key = nextKey(scope, sender);
  const once = controls.nextCodexModels?.get(key);
  const local = workspaces.codexSelectionFor(scope);
  const selection = once ?? local ?? profileSelection(controls);
  return {
    key, once, selection,
    source: once ? '仅下一次任务' : local ? '当前会话' : '机器人默认',
  };
}

export function modelFor(catalog: ModelCatalogSnapshot | undefined, model?: string) {
  const id = model ?? catalog?.defaultModel;
  return catalog?.models.find((item) => id ? item.value === id : item.isDefault);
}

/** Keep each model's default effort independent of the CLI default. */
export function effectiveSelection(
  selection: ModelSelection, catalog: ModelCatalogSnapshot | undefined,
): ModelSelection {
  const model = resolveModelArg('codex', selection.model);
  const option = modelFor(catalog, model);
  let effort = selection.reasoningEffort;
  if (effort === 'default' || (effort && option && !option.efforts.includes(effort))) {
    effort = undefined;
  }
  // exec resume reuses the previous turn's overrides when both flags are
  // omitted. Re-apply the resolved CLI defaults after a temporary selection.
  const fallback = model ? option?.defaultEffort : catalog?.defaultEffort ?? option?.defaultEffort;
  return {
    model: model ?? resolveModelArg('codex', catalog?.defaultModel ?? option?.value),
    reasoningEffort: effort ?? (option && fallback && !option.efforts.includes(fallback)
      ? option.defaultEffort : fallback),
  };
}
