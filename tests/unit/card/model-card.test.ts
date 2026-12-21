import { describe, expect, it } from 'vitest';
import { configFormCard, configSavedCard, type ConfigFormOpts } from '../../../src/card/config-card';
import { modelCard, type ModelCardOpts } from '../../../src/card/model-card';

const base: ModelCardOpts = {
  catalog: {
    models: [
      { value: 'one', label: 'One', efforts: ['high', 'extended'], defaultEffort: 'high' },
      { value: 'two', label: 'Two', efforts: ['low', 'medium'], defaultEffort: 'low' },
    ],
    defaultModel: 'one',
    defaultEffort: 'extended',
  },
  device: 'Workstation',
  scopeLabel: '当前话题',
  step: 'model',
  target: 'scope',
  selection: { model: 'one', reasoningEffort: 'extended' },
};

interface Element {
  tag: string;
  name?: string;
  initial_option?: string;
  options?: { value: string; text: { content: string } }[];
  elements?: Element[];
  behaviors?: { value: { cmd: string; arg: string } }[];
}

function elements(card: object): Element[] {
  return (card as { body: { elements: Element[] } }).body.elements;
}

function fields(card: object): Element[] {
  return elements(card).find((el) => el.tag === 'form')!.elements!;
}

describe('Codex model picker', () => {
  it('shows discovered models and distinguishes profile inheritance from CLI defaults', () => {
    const card = modelCard({ ...base, inherited: true });
    const [select, confirm] = fields(card);
    expect(select).toMatchObject({ name: 'model', initial_option: 'inherit' });
    expect(select!.options?.map((o) => o.value)).toEqual(['inherit', 'default', 'one', 'two']);
    expect(confirm).toMatchObject({
      form_action_type: 'submit',
      behaviors: [{ value: { cmd: 'model.pick', arg: 'scope' } }],
    });
    const text = JSON.stringify(card);
    expect(text).toContain(base.device);
    expect(text).toContain(base.scopeLabel);
    expect(text).toContain('"cmd":"model.open","arg":"once"');
    expect(text).toContain('"cmd":"model.refresh","arg":"scope"');
    expect(fields(modelCard({ ...base, target: 'profile' }))[0]!.options)
      .not.toContainEqual(expect.objectContaining({ value: 'inherit' }));
    expect(JSON.stringify(modelCard({ ...base, target: 'once' }))).toContain('取消单次设置');
  });

  it('limits efforts to the selected model and drops a previous incompatible effort', () => {
    const card = modelCard({
      ...base, target: 'once', step: 'effort', selection: { model: 'two', reasoningEffort: 'extended' },
    });
    const [select, confirm] = fields(card);
    expect(select).toMatchObject({ name: 'reasoning_effort', initial_option: 'default' });
    expect(select!.options?.map((o) => o.value)).toEqual(['default', 'low', 'medium']);
    expect(select!.options?.[0]?.text.content).toContain('Low');
    expect(confirm!.behaviors?.[0]?.value).toEqual({ cmd: 'model.save', arg: 'once two' });
    expect(JSON.stringify(card)).not.toContain('Extended');
  });

  it('honors configured CLI defaults and preserves selected supported efforts', () => {
    const initial = elements(modelCard({ ...base, selection: {} }))[0];
    expect(initial).toMatchObject({ content: expect.stringMatching(/one.*Extended/) });
    const [select, confirm] = fields(modelCard({ ...base, step: 'effort', selection: {} }));
    expect(select!.options?.[0]?.text.content).toContain('Extended');
    expect(confirm!.behaviors?.[0]?.value).toEqual({ cmd: 'model.save', arg: 'scope default' });
    expect(fields(modelCard({ ...base, step: 'effort' }))[0]?.initial_option).toBe('extended');
  });

  it('does not duplicate picker control values that appear in the model list', () => {
    const models = ['default', 'inherit', 'extra'].map((value) => ({ value, label: value, efforts: [] }));
    const [select] = fields(modelCard({ ...base, selection: {}, catalog: { models } }));
    expect(select?.options?.map((o) => o.value)).toEqual(['inherit', 'default', 'extra']);
  });

  it('keeps stale entries usable and supplies a valid selector on a cold failure', () => {
    const stale = modelCard({ ...base, catalog: { ...base.catalog, stale: true } });
    expect(JSON.stringify(stale)).toContain('上次');
    expect(fields(stale)[0]?.initial_option).toBe('one');
    const cold = modelCard({ ...base, catalog: { models: [] }, step: 'effort' });
    expect(JSON.stringify(cold)).toContain('刷新重试');
    expect(fields(cold)[0]).toMatchObject({ name: 'model', initial_option: 'default' });
  });
});

describe('profile settings card', () => {
  const opts: ConfigFormOpts = {
    agentKind: 'codex', mode: 'personal', device: base.device,
    model: 'one', reasoningEffort: 'extended', messageReply: 'card',
    showToolCalls: false, cotMessages: 'off', maxConcurrentRuns: 1,
    runIdleTimeoutMinutes: 0, requireMentionInGroup: true, larkCliIdentity: 'bot-only',
    allowedUsers: [], allowedChats: [], admins: [], knownChats: [],
  };
  it('opens the profile picker outside the preferences form and keeps interactive cards', () => {
    const card = configFormCard(opts);
    expect(elements(card).find((el) => el.tag === 'button')?.behaviors?.[0]?.value)
      .toEqual({ cmd: 'model.open', arg: 'profile' });
    expect(fields(card).some((el) => el.name === 'model')).toBe(false);
    const reply = fields(card).find((el) => el.name === 'message_reply');
    expect(reply?.initial_option).toBe('card');
    expect(reply?.options?.map((o) => o.value)).toContain('card');
    expect(JSON.stringify(card)).toContain(base.device);
    expect(JSON.stringify(configSavedCard(opts))).toContain('Extended');
  });
  it('preserves the Claude selector', () => {
    const card = configFormCard({ ...opts, agentKind: 'claude', model: 'default' });
    expect(fields(card).find((el) => el.name === 'model')?.initial_option).toEqual('default');
    expect(JSON.stringify(card)).not.toContain('model.open');
  });
});
