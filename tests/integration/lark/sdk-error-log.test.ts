import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { createLarkChannel } from '@larksuite/channel';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildQuietLogger } from '../../../src/channels/lark/sdk';
import { log } from '../../../src/core/logger';
import { LarkNetwork } from '../../../src/lark-auth/network';

const DENIAL = 'Access denied. One of the following scopes is required: [im:chat:readonly, im:chat].';
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of closers.splice(0)) await close();
});

/** An Open API that issues a tenant token and then denies the chat list for a missing scope. */
async function openApi(): Promise<string> {
  const server: Server = createServer((request, response) => {
    request.resume();
    response.setHeader('content-type', 'application/json');
    if (request.url?.startsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
      response.end(JSON.stringify({ code: 0, msg: 'ok', tenant_access_token: 't-test', expire: 7200 }));
      return;
    }
    response.statusCode = 400;
    response.end(JSON.stringify({ code: 99991672, msg: DENIAL, error: { log_id: 'log-1' } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  closers.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing TCP address');
  return `http://127.0.0.1:${address.port}`;
}

describe('a call the API denies for a missing scope, through the real SDK client', () => {
  it('throws the answer to the caller and logs it once', async () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const domain = await openApi();
    const network = new LarkNetwork({ proxy: 'direct' });
    closers.push(() => network.close());
    // The pieces createProfileChannel wires together, pointed at the local API.
    const channel = createLarkChannel({
      appId: 'cli_00000000000e2e01', appSecret: 'test-secret', domain,
      httpInstance: network.httpInstance, logger: buildQuietLogger(),
    });

    for (let refresh = 0; refresh < 3; refresh += 1) {
      await expect(channel.listChats({ pageSize: 100, maxPages: 5 }))
        .rejects.toThrow(`Request failed with status code 400 (API code 99991672: ${DENIAL})`);
    }

    const lines = warn.mock.calls.filter(([phase]) => phase === 'sdk').map(([, , fields]) => String(fields?.args));
    expect(lines).toHaveLength(1);
    // node-sdk wraps what it logs in its own argument lists.
    expect((JSON.parse(lines[0]!) as unknown[]).flat(Infinity)).toEqual([{
      message: `Request failed with status code 400 (API code 99991672: ${DENIAL})`,
      method: 'get',
      url: `${domain}/open-apis/im/v1/chats`,
      params: { page_size: 100 },
      status: 400,
      code: 99991672,
      logId: 'log-1',
      stack: expect.stringContaining('listChats'),
    }]);
  });
});
