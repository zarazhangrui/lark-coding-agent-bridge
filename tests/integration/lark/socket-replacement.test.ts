import { createServer } from 'node:http';
import { once } from 'node:events';
import { createLarkChannel, type NormalizedMessage } from '@larksuite/channel';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { reconnectSocket } from '../../../src/channels/lark/sdk';
import { LarkNetwork } from '../../../src/lark-auth/network';

const APP_ID = 'cli_00000000000e2e02';
const WAIT = { timeout: 15_000 };
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of closers.splice(0).reverse()) await close();
});

const varint = (value: number): number[] => value > 127 ? [(value & 127) | 128, ...varint(value >>> 7)] : [value];
const bytes = (field: number, body: number[]): number[] => [(field << 3) | 2, ...varint(body.length), ...body];
const text = (value: string): number[] => [...new TextEncoder().encode(value)];

/** A `pbbp2.Frame` of the long-connection protocol carrying one whole event. */
function eventFrame(frameId: string, event: unknown): Uint8Array {
  const headers = { type: 'event', message_id: frameId, sum: '1', seq: '0', trace_id: frameId };
  return Uint8Array.from([
    8, 0, 16, 0, 24, 1, 32, 1, // SeqID, LogID, service, method = data
    ...Object.entries(headers).flatMap(([key, value]) => bytes(5, [...bytes(1, text(key)), ...bytes(2, text(value))])),
    ...bytes(8, text(JSON.stringify(event))),
  ]);
}

function received(messageId: string) {
  return {
    schema: '2.0',
    header: { event_id: `evt-${messageId}`, event_type: 'im.message.receive_v1', create_time: String(Date.now()), app_id: APP_ID, tenant_key: 't' },
    event: {
      sender: { sender_id: { open_id: 'ou_user' }, sender_type: 'user', tenant_key: 't' },
      message: { message_id: messageId, chat_id: 'oc_dm', chat_type: 'p2p', message_type: 'text',
        content: JSON.stringify({ text: messageId }), create_time: String(Date.now()) },
    },
  };
}

/** The parts of the Open Platform a channel needs to connect: a token, the bot, and the long connection. */
async function platform() {
  const sockets: WebSocket[] = [];
  const http = createServer((request, response) => {
    request.resume();
    response.setHeader('content-type', 'application/json');
    const path = request.url ?? '';
    if (path.startsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
      response.end(JSON.stringify({ code: 0, tenant_access_token: 't-test', expire: 7200 }));
    } else if (path.startsWith('/open-apis/bot/v3/info')) {
      response.end(JSON.stringify({ code: 0, bot: { open_id: 'ou_bot', app_name: 'Test' } }));
    } else if (path.startsWith('/callback/ws/endpoint')) {
      response.end(JSON.stringify({ code: 0, data: {
        URL: `ws://127.0.0.1:${port}/ws?v=1&device_id=d1&service_id=1`,
        ClientConfig: { PingInterval: 120, ReconnectCount: -1, ReconnectInterval: 120, ReconnectNonce: 30 },
      } }));
    } else {
      response.statusCode = 404;
      response.end('{}');
    }
  });
  const wss = new WebSocketServer({ server: http });
  wss.on('connection', socket => { sockets.push(socket); socket.on('error', () => {}); });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const address = http.address();
  if (!address || typeof address === 'string') throw new Error('missing TCP address');
  const port = address.port;
  closers.push(async () => {
    for (const socket of sockets) socket.terminate();
    await new Promise<void>(resolve => wss.close(() => resolve()));
    http.closeAllConnections();
    await new Promise<void>(resolve => http.close(() => resolve()));
  });
  return { domain: `http://127.0.0.1:${port}`, sockets };
}

describe('replacing the socket of a connected channel, against a local long-connection server', () => {
  it('keeps the channel: its handlers get the events of the new socket, and a redelivered event is not handled twice', async () => {
    const lark = await platform();
    const network = new LarkNetwork({ proxy: 'direct' });
    closers.push(() => network.close());
    const quiet = { error() {}, warn() {}, info() {}, debug() {}, trace() {} };
    const channel = createLarkChannel({
      appId: APP_ID, appSecret: 'test-secret', domain: lark.domain, logger: quiet,
      httpInstance: network.httpInstance, agent: network.agent,
      policy: { dmMode: 'open', requireMention: false }, safety: { chatQueue: { enabled: false } },
      handshakeTimeoutMs: 8_000,
    });
    const handled: string[] = [];
    channel.on('message', async (message: NormalizedMessage) => { handled.push(message.messageId); });
    await channel.connect();
    closers.push(() => channel.disconnect());
    expect(lark.sockets).toHaveLength(1);
    const identity = channel.botIdentity;

    lark.sockets[0]!.send(eventFrame('frame-1', received('om_before')));
    await vi.waitFor(() => expect(handled).toEqual(['om_before']), WAIT);

    // The connection drops and the SDK's own retry is still waiting out its
    // jitter (up to 30 s here): what the keepalive sees as a stuck socket.
    vi.spyOn(Math, 'random').mockReturnValue(0.99);
    lark.sockets[0]!.terminate();
    await vi.waitFor(() => expect(channel.getConnectionStatus()?.state).toBe('reconnecting'), WAIT);
    const stuck = channel.rawWsClient!;

    await reconnectSocket(channel);

    expect(lark.sockets).toHaveLength(2);
    expect(lark.sockets[1]!.readyState).toBe(WebSocket.OPEN);
    expect(channel.getConnectionStatus()?.state).toBe('connected');
    expect(channel.botIdentity).toBe(identity);
    // The retry it replaced is cancelled; left alone it would open a second connection for the app.
    expect(stuck).not.toBe(channel.rawWsClient);
    expect(stuck.getConnectionStatus().state).toBe('idle');

    // What the platform does after a reconnect: it sends again what was not acknowledged, then what is new.
    lark.sockets[1]!.send(eventFrame('frame-2', received('om_before')));
    lark.sockets[1]!.send(eventFrame('frame-3', received('om_after')));
    await vi.waitFor(() => expect(handled).toContain('om_after'), WAIT);
    expect(handled).toEqual(['om_before', 'om_after']);
  });
});
