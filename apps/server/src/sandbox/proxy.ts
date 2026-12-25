import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Express, Request, Response } from 'express';
import type { Sandbox } from 'e2b';
import { WebSocket, WebSocketServer } from 'ws';
import type { AppConfig } from '../config.js';
import type { Computer } from './lifecycle.js';

const accessHeader = 'e2b-traffic-access-token';
const endpoints = [
  { prefix: '/api/computer/desktop', port: 6080, ws: '/websockify', protocol: 'binary' },
  { prefix: '/api/computer/terminal', port: 7681, ws: '/ws', protocol: 'tty' }
];

function target(box: Sandbox, port: number) {
  const host = box.getHost(port);
  if (!box.trafficAccessToken || !/^[a-z0-9.-]+$/i.test(host)) throw new Error('Invalid private host');
  return { host, headers: { [accessHeader]: box.trafficAccessToken } };
}

function containsSecret(data: Buffer, config: AppConfig, box: Sandbox) {
  return [accessHeader, config.e2bApiKey, config.deepseekApiKey, box.trafficAccessToken]
    .some(secret => secret && data.includes(secret));
}

// noVNC and ttyd serve small static resources. Buffer a bounded response to
// reject reflected credentials even when split over HTTP chunks.
async function proxyHttp(req: Request, res: Response, box: Sandbox, port: number, config: AppConfig) {
  const { host, headers } = target(box, port);
  if (!/^\/(?!\/)/.test(req.url) || req.url.includes('\\')) {
    res.sendStatus(400);
    return;
  }
  const url = new URL('https://' + host + req.url);
  if (url.host !== host) throw new Error('Invalid computer URL');
  const options: RequestInit & { duplex?: 'half' } = {
    method: req.method, redirect: 'manual', signal: AbortSignal.timeout(30_000),
    headers: { ...headers, 'accept-encoding': 'identity' }
  };
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    if (req.headers['content-type']) Object.assign(options.headers!, { 'content-type': req.headers['content-type'] });
    options.body = req.readableEnded ? JSON.stringify(req.body) : req as unknown as BodyInit;
    options.duplex = 'half';
  }
  // The target URL sets Host and TLS SNI. Never forward cookies, credentials,
  // redirects, frame restrictions or Set-Cookie from either side.
  const result = await fetch(url, options);
  if (!result.ok) {
    await result.body?.cancel();
    res.sendStatus(result.status === 404 ? 404 : 502);
    return;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  if (result.body) {
    for await (const chunk of result.body) {
      size += chunk.length;
      if (size > 8 * 1024 * 1024) throw new Error('Oversized computer resource');
      chunks.push(Buffer.from(chunk));
    }
  }
  const body = Buffer.concat(chunks);
  const type = result.headers.get('content-type') || 'application/octet-stream';
  if (containsSecret(body, config, box) || containsSecret(Buffer.from(type), config, box)) {
    throw new Error('Unsafe computer response');
  }
  res.set('Cache-Control', 'no-store').set('Content-Type', type).status(result.status).end(body);
}

function validOrigin(req: IncomingMessage, config: AppConfig) {
  if (!req.headers.origin) return true; // non-browser clients
  try {
    const origin = new URL(req.headers.origin);
    return /^https?:$/.test(origin.protocol) && (origin.host === req.headers.host ||
      origin.origin === config.publicOrigin ||
      (['localhost', '127.0.0.1'].includes(origin.hostname) &&
       ['localhost', '127.0.0.1'].includes(req.headers.host?.split(':')[0] ?? '')));
  } catch {
    return false;
  }
}

function relay(from: WebSocket, to: WebSocket, unsafe?: (data: Buffer) => boolean) {
  from.on('message', (data, binary) => {
    if (to.readyState !== WebSocket.OPEN || (unsafe && unsafe(data as Buffer))) {
      from.terminate();
      return;
    }
    from.pause();
    to.send(data, { binary }, error => {
      if (error) from.terminate();
      else from.resume();
    });
  });
  from.on('error', () => from.terminate());
  from.once('close', () => to.terminate());
}

export function createProxy(computer: Computer, config: AppConfig) {
  const server = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  const connections = new Set<WebSocket>();

  function register(app: Express) {
    for (const { prefix, port } of endpoints) {
      app.use(prefix, (req, res) => {
        void computer.use(box => proxyHttp(req, res, box, port, config)).catch(() => {
          if (!res.headersSent) res.sendStatus(502);
          else res.destroy();
        });
      });
    }
  }

  function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const [pathname, query] = (req.url ?? '').split(/\?(.*)/s);
    const endpoint = endpoints.find(item => pathname === item.prefix + item.ws);
    if (!endpoint) return false;
    socket.on('error', () => socket.destroy());
    const offered = req.headers['sec-websocket-protocol']?.split(',').map(value => value.trim());
    if (!validOrigin(req, config) || (offered && !offered.includes(endpoint.protocol))) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return true;
    }
    socket.pause();
    void computer.use(async box => {
      if (socket.destroyed) return;
      const { host, headers } = target(box, endpoint.port);
      const url = 'wss://' + host + endpoint.ws + (query ? '?' + query : '');
      const upstream = new WebSocket(url, offered || endpoint.port === 7681 ? [endpoint.protocol] : [], {
        headers, origin: 'https://' + host, rejectUnauthorized: true, followRedirects: false,
        handshakeTimeout: 15_000, perMessageDeflate: false
      });
      connections.add(upstream);
      upstream.once('close', () => connections.delete(upstream));
      socket.once('close', () => upstream.terminate());
      upstream.on('error', () => socket.destroy());
      // Complete the downstream handshake only after the real service accepts.
      // ws generates clean response headers and preserves the tty subprotocol.
      upstream.once('open', () => {
        if (offered) req.headers['sec-websocket-protocol'] = endpoint.protocol;
        server.handleUpgrade(req, socket, head, client => {
          relay(upstream, client, data => containsSecret(data, config, box));
          client.on('message', () => computer.touch());
          relay(client, upstream);
          socket.resume();
        });
      });
      // Keep the activity open through the handshake and the entire WS session.
      await new Promise<void>(resolve => upstream.once('close', () => resolve()));
    }).catch(() => socket.destroy());
    return true;
  }

  return {
    register, upgrade,
    close() {
      for (const connection of connections) connection.terminate();
      server.close();
    }
  };
}
