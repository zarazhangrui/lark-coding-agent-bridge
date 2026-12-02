import { StringDecoder } from 'node:string_decoder';

/**
 * JSONL framing splits only on LF, including when U+2028 is inside a JSON string. What the stream ends with after its
 * last LF is yielded like a line; `end.unterminated` is set before it is, for a reader that must tell the two apart.
 */
export async function* readJsonLines(
  stream: AsyncIterable<Buffer | string>,
  end?: { unterminated: boolean },
): AsyncGenerator<string> {
  const decoder = new StringDecoder('utf8');
  let buffered = '';
  for await (const chunk of stream) {
    buffered += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    for (;;) {
      const newline = buffered.indexOf('\n');
      if (newline === -1) break;
      const line = buffered.slice(0, newline);
      buffered = buffered.slice(newline + 1);
      yield line.endsWith('\r') ? line.slice(0, -1) : line;
    }
  }
  buffered += decoder.end();
  if (!buffered) return;
  if (end) end.unterminated = true;
  yield buffered.endsWith('\r') ? buffered.slice(0, -1) : buffered;
}
