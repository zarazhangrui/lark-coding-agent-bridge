import { afterEach, describe, expect, it, vi } from 'vitest';
import { log } from '../../../../src/core/logger';
import { buildQuietLogger, shouldSuppressSdkErrorLog } from '../../../../src/channels/lark/sdk.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Lark SDK logger noise filtering', () => {
  it('suppresses optional wiki-node permission failures that fall back to the original file token', () => {
    expect(
      shouldSuppressSdkErrorLog([
        [
          {
            message: 'Request failed with status code 400',
            config: {
              method: 'get',
              url: 'https://open.feishu.cn/open-apis/wiki/v2/spaces/get_node',
            },
            response: {
              data: {
                code: 99991672,
                msg: 'Access denied. One of the following scopes is required: [wiki:node:read].',
              },
            },
          },
          {
            code: 99991672,
            msg: 'Access denied. One of the following scopes is required: [wiki:node:read].',
          },
        ],
      ]),
    ).toBe(true);
  });

  it('keeps unrelated permission failures visible', () => {
    expect(
      shouldSuppressSdkErrorLog([
        {
          message: 'Request failed with status code 400',
          config: {
            method: 'post',
            url: 'https://open.feishu.cn/open-apis/im/v1/messages',
          },
          response: {
            data: {
              code: 99991672,
              msg: 'Access denied.',
            },
          },
        },
      ]),
    ).toBe(false);
  });
});

describe('Lark SDK errors in the log', () => {
  /** What the profile's HTTP client throws: node-sdk passes it to its logger as it is. */
  function rejected(url: string, data: unknown, params?: Record<string, unknown>): Error {
    return Object.assign(new Error('Request failed with status code 400'), {
      isAxiosError: true,
      // The real config carries the proxy agent and its sockets.
      config: { method: 'get', url, params, httpsAgent: { sockets: { 'open.feishu.cn:443': [{ _host: 'proxy.internal' }] } } },
      response: { status: 400, data },
    });
  }
  const denial = (scope: string) => ({
    code: 99991672,
    msg: `Access denied. One of the following scopes is required: [${scope}].`,
    error: { log_id: 'log-1' },
  });
  function logged() {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    return () => warn.mock.calls.map(([phase, event, fields]) => `${phase}/${event} ${String(fields?.args)}`);
  }

  it('records the call and the answer of a failed request, not the HTTP client', () => {
    const lines = logged();
    buildQuietLogger().error([rejected('https://open.feishu.cn/open-apis/im/v1/messages', { code: 99992402, msg: 'field validation failed', error: { log_id: 'log-7' } }, { page_size: 100 })]);

    expect(lines()).toHaveLength(1);
    const line = lines()[0]!;
    expect(line.startsWith('sdk/error [{"message":"Request failed with status code 400","method":"get",'
      + '"url":"https://open.feishu.cn/open-apis/im/v1/messages","params":{"page_size":100},"status":400,"code":99992402,"logId":"log-7","stack":"Error: Request failed')).toBe(true);
    expect(line).not.toContain('proxy.internal');
  });

  it('records an error that is not a failed request with its message', () => {
    const lines = logged();
    buildQuietLogger().error('[ws] onReady callback threw', new TypeError('handler is not a function'));

    expect(lines()[0]).toContain('sdk/error [ws] onReady callback threw {"message":"handler is not a function","stack":"TypeError: handler is not a function');
  });

  it('reports a scope the app lacks once, however often the call is repeated', () => {
    const lines = logged();
    const logger = buildQuietLogger();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      logger.error([rejected('https://open.feishu.cn/open-apis/im/v1/chats', denial('im:chat:readonly'))]);
    }
    logger.error([rejected('https://open.feishu.cn/open-apis/im/v1/messages', denial('im:message:readonly'))]);

    expect(lines()).toHaveLength(2);
    expect(lines()[0]).toContain('/open-apis/im/v1/chats');
    expect(lines()[0]).toContain('"code":99991672');
    expect(lines()[1]).toContain('/open-apis/im/v1/messages');
  });

  it('keeps reporting failures that are not a standing condition', () => {
    const lines = logged();
    const logger = buildQuietLogger();
    logger.error([rejected('https://open.feishu.cn/open-apis/im/v1/messages', { code: 230002, msg: 'Bot/User can NOT be out of the chat.' })]);
    logger.error([rejected('https://open.feishu.cn/open-apis/im/v1/messages', { code: 230002, msg: 'Bot/User can NOT be out of the chat.' })]);

    expect(lines()).toHaveLength(2);
  });
});
