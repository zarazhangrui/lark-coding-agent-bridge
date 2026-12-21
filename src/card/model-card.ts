import {
  DEFAULT_MODEL,
  isDefaultModel,
  type ModelCatalogSnapshot,
  type ModelOption,
  type ModelSelection,
} from '../agent/models';

export interface ModelCardOpts {
  catalog: ModelCatalogSnapshot;
  device: string;
  target: 'scope' | 'profile' | 'once';
  selection: ModelSelection;
  step: 'model' | 'effort';
  scopeLabel: string;
  inherited?: boolean;
}

function effortLabel(value: string): string {
  return value === 'xhigh' ? 'XHigh' : value.charAt(0).toUpperCase() + value.slice(1);
}

export function codexSelectionLabel({ model, reasoningEffort }: ModelSelection): string {
  const modelName = isDefaultModel(model) ? 'Codex 默认' : model;
  const effort = reasoningEffort && reasoningEffort !== 'default'
    ? effortLabel(reasoningEffort)
    : isDefaultModel(model) ? 'Codex 默认' : '模型默认';
  return `模型 \`${modelName}\`　推理强度 \`${effort}\``;
}

function button(label: string, cmd: string, arg: string, submit = false) {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: label },
    ...(submit ? { name: 'submit_btn', type: 'primary', form_action_type: 'submit' } : {}),
    behaviors: [{ type: 'callback', value: { cmd, arg } }],
  };
}

function withDefault(label: string, value?: string): string {
  return value ? `${label}（${value}）` : label;
}

/**
 * The second form is built after the model is selected. Feishu static selects
 * cannot constrain sibling fields, so no model/effort cross product is needed.
 */
export function modelCard(opts: ModelCardOpts): object {
  const { catalog, target, selection, device, scopeLabel } = opts;
  const scope = target === 'profile' ? '机器人默认' : target === 'once' ? '仅下一次任务' : scopeLabel;
  const inherit = target === 'scope' ? '跟随机器人设置' : '取消单次设置';
  const model = selection.model || DEFAULT_MODEL;
  const defaultId = catalog.defaultModel ?? catalog.models.find((m) => m.isDefault)?.value;
  const resolvedId = model === DEFAULT_MODEL ? defaultId : model;
  const selected = catalog.models.find((m) => m.value === resolvedId);
  const suggested = model === DEFAULT_MODEL
    ? catalog.defaultEffort ?? selected?.defaultEffort
    : selected?.defaultEffort;
  const missing = model !== DEFAULT_MODEL && !selected;
  const pickEffort = opts.step === 'effort' && !missing;
  const options: ModelOption[] = [];
  let initial: string;
  if (pickEffort) {
    options.push({
      value: 'default',
      label: withDefault(
        model === DEFAULT_MODEL ? '跟随 Codex 默认' : '模型默认',
        suggested && effortLabel(suggested),
      ),
    });
    for (const effort of selected?.efforts ?? []) {
      if (effort !== 'default') options.push({ value: effort, label: effortLabel(effort) });
    }
    initial = selection.reasoningEffort || 'default';
  } else {
    if (target !== 'profile') options.push({ value: 'inherit', label: inherit });
    options.push({ value: DEFAULT_MODEL, label: withDefault('跟随 Codex 默认', defaultId) });
    options.push(...catalog.models.filter((m) => m.value !== DEFAULT_MODEL && m.value !== 'inherit'));
    initial = target === 'scope' && opts.inherited ? 'inherit' : model;
  }

  const current = codexSelectionLabel({
    model: resolvedId,
    reasoningEffort: selection.reasoningEffort ?? suggested,
  });
  const heading = pickEffort
    ? `**${scope} · 推理强度**\n模型 \`${resolvedId ?? 'Codex 默认'}\``
    : `**${scope} · 选择模型**\n${current}`;
  const note = !catalog.models.length
    ? '暂时无法获取模型列表，可以跟随默认设置或刷新重试。'
    : missing ? '当前模型不在可用列表中，请重新选择。'
    : catalog.stale ? '正在显示上次获取的模型列表。' : '';

  const actions = [button('刷新列表', 'model.refresh', target)];
  if (pickEffort) {
    actions.unshift(button('返回选模型', 'model.open', target));
  } else if (target !== 'profile') {
    actions.unshift(target === 'scope'
      ? button('仅下一次任务', 'model.open', 'once')
      : button(`设置${scopeLabel}`, 'model.open', 'scope'));
  }

  return {
    schema: '2.0',
    config: { summary: { content: `${device} · ${scope} · 模型设置` } },
    header: { title: { tag: 'plain_text', content: `${device} · Codex` } },
    body: {
      elements: [
        { tag: 'markdown', content: heading },
        ...(note ? [{ tag: 'markdown', content: note, text_size: 'notation' }] : []),
        {
          tag: 'form',
          name: pickEffort ? 'effort_form' : 'model_form',
          elements: [
            {
              tag: 'select_static',
              name: pickEffort ? 'reasoning_effort' : 'model',
              width: 'fill',
              initial_option: options.some((o) => o.value === initial) ? initial : 'default',
              options: options.map(({ value, label }) => ({
                value, text: { tag: 'plain_text', content: label },
              })),
            },
            pickEffort
              ? button('保存设置', 'model.save', `${target} ${model}`, true)
              : button('确认选择', 'model.pick', target, true),
          ],
        },
        {
          tag: 'column_set',
          flex_mode: 'flow',
          horizontal_spacing: 'small',
          columns: actions.map((action) => ({ tag: 'column', width: 'auto', elements: [action] })),
        },
      ],
    },
  };
}
