import { describe, expect, it } from 'vitest';
import { readJsonLines } from '../../../src/agent/jsonl';
import { PiRunTranslator } from '../../../src/agent/pi/jsonl-translator';

describe('PiRunTranslator', () => {
  it('splits JSONL records only on LF, not Unicode line separators', async () => {
    const payload = `${JSON.stringify({ type: 'text', value: 'a\u2028b' })}\r\n${JSON.stringify({ type: 'text', value: 'c\u2029d' })}\n`;
    const chunks = [
      Buffer.from(payload.slice(0, 11)),
      Buffer.from(payload.slice(11)),
    ];
    const lines: string[] = [];
    for await (const line of readJsonLines((async function* () {
      yield* chunks;
    })())) lines.push(line);

    expect(lines).toEqual([
      '{"type":"text","value":"a\u2028b"}',
      '{"type":"text","value":"c\u2029d"}',
    ]);
  });

  it('tells what the output ended with after its last LF from a line', async () => {
    const read = async (text: string) => {
      const end = { unterminated: false };
      const lines: Array<[string, boolean]> = [];
      for await (const line of readJsonLines((async function* () { yield Buffer.from(text); })(), end)) lines.push([line, end.unterminated]);
      return lines;
    };
    expect(await read('{"a":1}\n{"b":2}\n')).toEqual([['{"a":1}', false], ['{"b":2}', false]]);
    expect(await read('{"a":1}\n{"b":')).toEqual([['{"a":1}', false], ['{"b":', true]]);
  });

  it('translates session, streaming text, tools, usage and the terminal event', () => {
    const translator = new PiRunTranslator();
    const events = [
      ...translator.translate({ type: 'session', id: 'sess-1', cwd: '/repo' }),
      ...translator.translate({ type: 'message_start', message: { role: 'assistant' } }),
      ...translator.translate({
        type: 'message_update',
        assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'plan' },
      }),
      ...translator.translate({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'hello' },
      }),
      ...translator.translate({
        type: 'tool_execution_start',
        toolCallId: 'tool-1',
        toolName: 'read',
        args: { path: 'README.md' },
      }),
      ...translator.translate({
        type: 'tool_execution_end',
        toolCallId: 'tool-1',
        result: { content: [{ type: 'text', text: 'contents' }] },
        isError: false,
      }),
      ...translator.translate({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'hello' }],
          stopReason: 'stop',
          usage: {
            input: 12,
            output: 3,
            cacheRead: 7,
            cost: { total: 0.004 },
          },
        },
      }),
      ...translator.translate({ type: 'agent_settled', aborted: false }),
    ];

    expect(events).toEqual([
      { type: 'system', sessionId: 'sess-1', cwd: '/repo' },
      { type: 'text', delta: 'hello' },
      { type: 'tool_use', id: 'tool-1', name: 'read', input: { path: 'README.md' } },
      { type: 'tool_result', id: 'tool-1', output: 'contents', isError: false },
      {
        type: 'usage',
        inputTokens: 12,
        outputTokens: 3,
        cachedInputTokens: 7,
        costUsd: 0.004,
      },
      { type: 'final_text', content: 'hello' },
      { type: 'done', sessionId: 'sess-1', terminationReason: 'normal' },
    ]);
    expect(translator.terminalEmitted()).toBe(true);
  });

  it('coalesces token-sized text deltas into one event per block', () => {
    const translator = new PiRunTranslator();
    const events = [
      { type: 'message_update', assistantMessageEvent: { type: 'text_start', contentIndex: 0 } },
      { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '你' } },
      { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '好' } },
      { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '！' } },
    ].flatMap(record => translator.translate(record));

    expect(events).toEqual([]);
    expect(translator.translate({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_end', contentIndex: 0, content: '你好！' },
    })).toEqual([{ type: 'text', delta: '你好！' }]);
  });

  it('releases a long block before it outgrows the COT content limit', () => {
    const translator = new PiRunTranslator();
    const chunk = '中'.repeat(50);
    const events = Array.from({ length: 6 }, () => translator.translate({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: chunk },
    })).flat();

    // 600 UTF-8 bytes is the flush threshold: 5 chunks (750 bytes) tripped it.
    expect(events).toHaveLength(1);
    expect(Buffer.byteLength((events[0] as { delta: string }).delta, 'utf8')).toBeLessThanOrEqual(1000);
  });

  it('drops the raw chain of thought the way the Claude translator does', () => {
    const translator = new PiRunTranslator();
    const events = [
      { type: 'message_update', assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 } },
      { type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'pla' } },
      { type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'n' } },
      { type: 'message_update', assistantMessageEvent: { type: 'thinking_end', contentIndex: 0, content: 'plan' } },
    ].flatMap(record => translator.translate(record));

    expect(events).toEqual([]);
  });

  it('uses authoritative final content when a model emitted no deltas', () => {
    const translator = new PiRunTranslator();
    const events = translator.translate({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'final ' },
          { type: 'text', text: 'answer' },
        ],
        stopReason: 'stop',
      },
    });

    expect(events).toContainEqual({ type: 'text', delta: 'final answer' });
  });

  it('finishes older JSON mode releases from process exit', () => {
    const translator = new PiRunTranslator();
    translator.translate({ type: 'session', id: 'sess-old' });
    expect(translator.finish({
      exitCode: 0,
      stderr: '',
      interrupted: false,
      timedOut: false,
    })).toEqual([
      { type: 'done', sessionId: 'sess-old', terminationReason: 'normal' },
    ]);
  });

  it('surfaces non-zero exits and final provider errors', () => {
    const exitFailure = new PiRunTranslator();
    expect(exitFailure.finish({
      exitCode: 42,
      stderr: 'provider exploded',
      interrupted: false,
      timedOut: false,
    })).toEqual([{
      type: 'error',
      message: 'pi exited with code 42: provider exploded',
      terminationReason: 'failed',
    }]);

    const providerFailure = new PiRunTranslator();
    expect(providerFailure.translate({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [],
        stopReason: 'error',
        errorMessage: '401 unauthorized',
      },
    })).not.toContainEqual(expect.objectContaining({ type: 'final_text' }));
    expect(providerFailure.translate({ type: 'agent_settled', aborted: false })).toContainEqual({
      type: 'error',
      message: '401 unauthorized',
      terminationReason: 'failed',
    });
  });

  it.each(['settled', 'exit'])('publishes only the last completed assistant answer at %s', terminal => {
    const translator = new PiRunTranslator();
    translator.translate({ type: 'message_end', message: { role: 'assistant', stopReason: 'toolUse',
      content: [{ type: 'text', text: 'investigating' }, { type: 'toolCall', id: 't', name: 'read' }] } });
    translator.translate({ type: 'tool_execution_start', toolCallId: 't', toolName: 'read' });
    translator.translate({ type: 'tool_execution_end', toolCallId: 't', result: 'tool output' });
    expect(translator.translate({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop',
      content: [{ type: 'text', text: 'final answer' }] } })).not.toContainEqual(expect.objectContaining({ type: 'final_text' }));
    const events = terminal === 'settled' ? translator.translate({ type: 'agent_settled', aborted: false })
      : translator.finish({ exitCode: 0, stderr: '', interrupted: false, timedOut: false });
    expect(events).toEqual([{ type: 'final_text', content: 'final answer' }, { type: 'done', terminationReason: 'normal' }]);
    expect(translator.finish({ exitCode: 0, stderr: '', interrupted: false, timedOut: false })).toEqual([]);
  });

  it('keeps text written before tool calls in the answer for a steered turn', () => {
    const translator = new PiRunTranslator(true);
    translator.translate({ type: 'message_end', message: { role: 'assistant', stopReason: 'toolUse',
      content: [{ type: 'text', text: '先回答你的问题：可以复用到 claude/codex。' }, { type: 'toolCall', id: 't', name: 'read' }] } });
    translator.translate({ type: 'tool_execution_start', toolCallId: 't', toolName: 'read' });
    translator.translate({ type: 'tool_execution_end', toolCallId: 't', result: 'ok' });
    translator.translate({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop',
      content: [{ type: 'text', text: '冒烟完成。' }] } });
    const events = translator.translate({ type: 'agent_settled', aborted: false });
    expect(events).toContainEqual({
      type: 'final_text',
      content: '先回答你的问题：可以复用到 claude/codex。\n\n冒烟完成。',
    });
  });

  it('still answers when every message called tools', () => {
    const translator = new PiRunTranslator(true);
    translator.translate({ type: 'message_end', message: { role: 'assistant', stopReason: 'toolUse',
      content: [{ type: 'text', text: '正在检查。' }, { type: 'toolCall', id: 't', name: 'read' }] } });
    translator.translate({ type: 'tool_execution_start', toolCallId: 't', toolName: 'read' });
    translator.translate({ type: 'tool_execution_end', toolCallId: 't', result: 'ok' });
    const events = translator.translate({ type: 'agent_settled', aborted: false });
    expect(events).toContainEqual({ type: 'final_text', content: '正在检查。' });
  });

  it.each(['aborted', 'error', 'retry', 'new-message', 'tool', 'timeout', 'exit-error', 'signal'])('does not promote stale output after %s', reason => {
    const translator = new PiRunTranslator();
    translator.translate({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: 'stale' } });
    let events;
    if (reason === 'aborted') events = translator.translate({ type: 'agent_settled', aborted: true });
    else if (['timeout', 'exit-error', 'signal'].includes(reason)) events = translator.finish({
      exitCode: reason === 'signal' ? null : reason === 'exit-error' ? 1 : 0,
      stderr: '', interrupted: false, timedOut: reason === 'timeout',
    });
    else {
      if (reason === 'error') translator.translate({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'failure' } });
      if (reason === 'retry') translator.translate({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 0 });
      if (reason === 'new-message') translator.translate({ type: 'message_start', message: { role: 'assistant' } });
      if (reason === 'tool') translator.translate({ type: 'tool_execution_start', toolCallId: 't', toolName: 'read' });
      events = translator.translate({ type: 'agent_settled', aborted: false });
    }
    expect(events).not.toContainEqual(expect.objectContaining({ type: 'final_text' }));
  });

  it('takes the RPC session from its state answer, once', () => {
    const translator = new PiRunTranslator(false, {}, '/repo');
    const answer = {
      id: 'state-1', type: 'response', command: 'get_state', success: true,
      data: { sessionId: 'sess-rpc', isStreaming: true },
    };
    expect(translator.translate(answer)).toEqual([{ type: 'system', sessionId: 'sess-rpc', cwd: '/repo' }]);
    expect(translator.translate(answer)).toEqual([]);
    // Other command answers are not session updates.
    expect(translator.translate({ id: 'steer-1', type: 'response', command: 'steer', success: true })).toEqual([]);
    expect(translator.translate({ ...answer, success: false })).toEqual([]);
  });

  it('allows native retry after a failed message and publishes the recovered answer', () => {
    const translator = new PiRunTranslator();
    translator.translate({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'temporary' } });
    expect(translator.terminalEmitted()).toBe(false);
    translator.translate({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 0 });
    translator.translate({ type: 'message_start', message: { role: 'assistant' } });
    translator.translate({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: 'recovered' } });
    expect(translator.translate({ type: 'agent_settled', aborted: false })).toEqual([
      { type: 'final_text', content: 'recovered' }, { type: 'done', terminationReason: 'normal' },
    ]);
  });
});

describe('PiRunTranslator tool time limits', () => {
  const start = (translator: PiRunTranslator, toolName: string, args: unknown) =>
    translator.translate({ type: 'tool_execution_start', toolCallId: `${toolName}-1`, toolName, args })[0];

  it('reports how long Pi lets a call run, from the limits the run is under', () => {
    const translator = new PiRunTranslator(false, { defaultSeconds: 600, maxSeconds: 14_400 });
    expect(start(translator, 'bash', { command: 'ls' })).toMatchObject({ type: 'tool_use', timeoutMs: 600_000 });
    expect(start(new PiRunTranslator(false, { defaultSeconds: 600, maxSeconds: 14_400 }), 'bash', { command: 'make', timeout: 3600 }))
      .toMatchObject({ timeoutMs: 3_600_000 });
    expect(start(translator, 'find', { pattern: '*.ts' })).toMatchObject({ timeoutMs: 600_000 });
    expect(start(translator, 'wait_for_review', {})).not.toHaveProperty('timeoutMs');
  });

  it('reports no limit for a run that is under none', () => {
    expect(start(new PiRunTranslator(), 'bash', { command: 'ls' })).not.toHaveProperty('timeoutMs');
  });
});
