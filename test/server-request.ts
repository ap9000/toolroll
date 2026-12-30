import { IncomingMessage, ServerResponse, type Server } from 'node:http';
import type { Socket } from 'node:net';
import { Duplex } from 'node:stream';

/** Exercise the real HTTP request handler without opening a port. Transport and browser behavior need separate checks. */
export function serverRequest(server: Server, path: string, headers: Record<string, string> = {}, options: { method?: string; body?: string; remoteAddress?: string; localAddress?: string } = {}): Promise<{ status: number; headers: Headers; body: string }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const socket = new Duplex({ read() {}, write(chunk, _encoding, done) { chunks.push(Buffer.from(chunk)); done(); } });
    Object.defineProperty(socket, 'remoteAddress', { value: options.remoteAddress ?? '127.0.0.1' });
    Object.defineProperty(socket, 'localAddress', { value: options.localAddress ?? (options.remoteAddress === undefined ? '127.0.0.1' : undefined) });
    const request = new IncomingMessage(socket as Socket);
    request.method = options.method ?? 'GET'; request.url = path; request.headers = { host: '127.0.0.1:4180', ...headers };
    request.rawHeaders = Object.entries(request.headers).flatMap(([key, value]) => [key, String(value)]);
    const response = new ServerResponse(request);
    response.assignSocket(socket as Socket);
    response.on('error', reject);
    response.on('finish', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const headEnd = raw.indexOf('\r\n\r\n');
      const headBlock = headEnd === -1 ? '' : raw.slice(0, headEnd);
      const body = headEnd === -1 ? raw : raw.slice(headEnd + 4);
      const responseHeaders = new Headers();
      const rawLines = headBlock.split('\r\n').slice(1);
      if (rawLines.length > 0) {
        for (const line of rawLines) {
          const sep = line.indexOf(':');
          if (sep > 0) responseHeaders.append(line.slice(0, sep).trim(), line.slice(sep + 1).trim());
        }
      } else {
        for (const [name, value] of Object.entries(response.getHeaders())) {
          if (value !== undefined) for (const one of Array.isArray(value) ? value : [value]) responseHeaders.append(name, String(one));
        }
      }
      socket.destroy();
      resolve({ status: response.statusCode, headers: responseHeaders, body });
    });
    server.emit('request', request, response);
    if (options.body !== undefined) request.push(options.body);
    request.push(null);
    request.complete = true;
  });
}

export async function planSession(server: Server, token: string) {
  const host = "127.0.0.1:18767";
  const form = { host, origin: "http://" + host, "content-type": "application/x-www-form-urlencoded" };
  const answer = await serverRequest(server, "/login", form, { method: "POST", body: new URLSearchParams({ name: "alex", token }).toString() });
  const cookie = answer.headers.getSetCookie().map(line => line.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
  const get = (path: string) => serverRequest(server, path, { host, cookie });
  const post = async (path: string, fields: Record<string, string>) => {
    const csrf = /name="csrf" value="([^"]+)"/.exec((await get("/")).body)![1]!;
    return serverRequest(server, path, { ...form, cookie }, { method: "POST", body: new URLSearchParams({ csrf, ...fields }).toString() });
  };
  return { get, post };
}
