/**
 * Relay gateway: one TCP port speaking HTTP proxy (CONNECT + absolute-URI forward) and SOCKS5
 * (username/password), sniffed by the first byte. Clients authenticate with lease credentials;
 * the relay forwards through the lease's upstream session and counts bytes per connection.
 */
import net from "node:net";
import type { ProxyService } from "./service.js";
import type { LeaseRecord } from "./store.js";
import { openTunnel, UpstreamError, type UpstreamTarget } from "./upstream.js";

const HANDSHAKE_MS = 15_000;
const IDLE_MS = 5 * 60_000;
const FAIL_WINDOW_MS = 60_000;
const FAIL_LIMIT = 30;

class Reader {
  private buf = Buffer.alloc(0);
  private waiter: (() => void) | null = null;
  private closed = false;
  constructor(private readonly sock: net.Socket) {
    sock.on("data", this.onData);
    sock.once("close", () => {
      this.closed = true;
      this.waiter?.();
    });
  }
  private onData = (d: Buffer) => {
    this.buf = Buffer.concat([this.buf, d]);
    if (this.buf.length > 64 * 1024) this.sock.destroy();
    this.waiter?.();
  };
  private async wait(test: () => number): Promise<Buffer> {
    const deadline = Date.now() + HANDSHAKE_MS;
    for (;;) {
      const n = test();
      if (n >= 0) {
        const out = this.buf.subarray(0, n);
        this.buf = this.buf.subarray(n);
        return out;
      }
      if (this.closed) throw new Error("client closed");
      const left = deadline - Date.now();
      if (left <= 0) throw new Error("client handshake timeout");
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, left);
        this.waiter = () => {
          clearTimeout(t);
          this.waiter = null;
          resolve();
        };
      });
    }
  }
  read(n: number): Promise<Buffer> {
    return this.wait(() => (this.buf.length >= n ? n : -1));
  }
  readHead(): Promise<Buffer> {
    return this.wait(() => {
      const i = this.buf.indexOf("\r\n\r\n");
      return i >= 0 ? i + 4 : -1;
    });
  }
  peek(): Promise<number> {
    return this.wait(() => (this.buf.length >= 1 ? 0 : -1)).then(() => this.buf[0]);
  }
  /** Stop buffering and hand back whatever was read past the handshake. */
  detach(): Buffer {
    this.sock.off("data", this.onData);
    const rest = this.buf;
    this.buf = Buffer.alloc(0);
    return rest;
  }
}

export interface RelayHandle {
  server: net.Server;
  close(): Promise<void>;
}

export function startRelay(service: ProxyService, opts: { host: string; port: number }): Promise<RelayHandle> {
  const failures = new Map<string, number[]>();
  const throttled = (ip: string) => {
    const now = Date.now();
    const list = (failures.get(ip) ?? []).filter((t) => t > now - FAIL_WINDOW_MS);
    failures.set(ip, list);
    return list.length >= FAIL_LIMIT;
  };
  const fail = (ip: string) => {
    const list = failures.get(ip) ?? [];
    list.push(Date.now());
    failures.set(ip, list);
    if (failures.size > 10_000) failures.clear();
  };

  /** Pipe client <-> upstream, then account bytes on the upstream socket. */
  function pipe(client: net.Socket, upstream: net.Socket, lease: LeaseRecord, kind: "connect" | "http" | "socks5", target: string, t0: number, clientIp: string, firstUp?: Buffer, rest?: Buffer) {
    let done = false;
    let error: string | undefined;
    const finish = () => {
      if (done) return;
      done = true;
      client.destroy();
      upstream.destroy();
      service.connClose(lease, { target, up: upstream.bytesWritten, down: upstream.bytesRead, ms: Date.now() - t0, error, kind, client: clientIp });
    };
    client.setTimeout(IDLE_MS, finish);
    upstream.setTimeout(IDLE_MS, finish);
    upstream.on("error", (e: NodeJS.ErrnoException) => {
      error = `upstream ${e.code ?? e.message}`;
      finish();
    });
    client.on("error", finish);
    client.once("close", finish);
    upstream.once("close", finish);
    if (rest?.length) client.write(rest);
    if (firstUp?.length) upstream.write(firstUp);
    client.pipe(upstream);
    upstream.pipe(client);
  }

  async function tunnel(up: UpstreamTarget, host: string, port: number) {
    return openTunnel(up, host, port, undefined, HANDSHAKE_MS);
  }

  async function handleHttp(client: net.Socket, reader: Reader, clientIp: string) {
    const head = (await reader.readHead()).toString("latin1");
    const [reqLine, ...lines] = head.split("\r\n");
    const m = /^([A-Z]+) (\S+) HTTP\/(1\.[01])$/.exec(reqLine);
    const reply = (code: number, msg: string, extra = "") => {
      client.end(`HTTP/1.1 ${code} ${msg}\r\nContent-Type: text/plain\r\nConnection: close\r\n${extra}Content-Length: ${Buffer.byteLength(msg)}\r\n\r\n${msg}`);
    };
    if (!m) return reply(400, "Bad Request");
    const [, method, uri] = m;
    const authLine = lines.find((l) => /^proxy-authorization:/i.test(l));
    const basic = authLine ? /basic\s+(\S+)/i.exec(authLine)?.[1] : undefined;
    if (!basic) return reply(407, "Proxy Authentication Required", 'Proxy-Authenticate: Basic realm="search2api"\r\n');
    const decoded = Buffer.from(basic, "base64").toString("utf8");
    const i = decoded.indexOf(":");
    const auth = service.authenticate(decoded.slice(0, i), decoded.slice(i + 1));
    if ("error" in auth) {
      if (auth.error === "bad credentials") {
        fail(clientIp);
        return reply(407, "Proxy Authentication Required", 'Proxy-Authenticate: Basic realm="search2api"\r\n');
      }
      return reply(403, `Lease rejected: ${auth.error}`, "X-Proxy-Error: lease-unavailable\r\n");
    }
    const { lease, upstream } = auth;
    if (!service.connOpen(lease)) return reply(429, "Too many concurrent connections for this lease");
    const t0 = Date.now();
    let host: string;
    let port: number;
    let firstUp: Buffer | undefined;
    if (method === "CONNECT") {
      const hp = /^\[?([^\]]+?)\]?:(\d+)$/.exec(uri);
      if (!hp) {
        service.connClose(lease, { target: uri, up: 0, down: 0, ms: 0, error: "bad CONNECT target", kind: "connect", client: clientIp });
        return reply(400, "Bad CONNECT target");
      }
      host = hp[1];
      port = Number(hp[2]);
    } else {
      let u: URL;
      try {
        u = new URL(uri);
      } catch {
        service.connClose(lease, { target: uri.slice(0, 100), up: 0, down: 0, ms: 0, error: "not an absolute URI", kind: "http", client: clientIp });
        return reply(400, "Proxy requests need an absolute URI");
      }
      if (u.protocol !== "http:") {
        service.connClose(lease, { target: u.host, up: 0, down: 0, ms: 0, error: "use CONNECT for https", kind: "http", client: clientIp });
        return reply(400, "Use CONNECT for https");
      }
      host = u.hostname;
      port = Number(u.port) || 80;
      const kept = lines.filter((l) => l && !/^(proxy-authorization|proxy-connection|connection|keep-alive):/i.test(l));
      firstUp = Buffer.from(`${method} ${u.pathname}${u.search} HTTP/1.1\r\n${kept.join("\r\n")}\r\nConnection: close\r\n\r\n`, "latin1");
    }
    const target = `${host}:${port}`;
    try {
      const { socket, rest } = await tunnel(upstream, host, port);
      const extra = reader.detach();
      if (method === "CONNECT") client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      pipe(client, socket, lease, method === "CONNECT" ? "connect" : "http", target, t0, clientIp, extra.length ? Buffer.concat([firstUp ?? Buffer.alloc(0), extra]) : firstUp, rest);
    } catch (e) {
      const err = e as UpstreamError;
      service.connClose(lease, { target, up: 0, down: 0, ms: Date.now() - t0, error: err.message, sessionDead: err.sessionDead, kind: method === "CONNECT" ? "connect" : "http", client: clientIp });
      reply(502, `Upstream failed: ${err.message}`, err.sessionDead ? "X-Proxy-Error: strict-session-unavailable\r\n" : "X-Proxy-Error: upstream-failed\r\n");
    }
  }

  async function handleSocks(client: net.Socket, reader: Reader, clientIp: string) {
    const [ver, n] = await reader.read(2);
    const methods = await reader.read(n);
    if (ver !== 5 || !methods.includes(2)) {
      client.end(Buffer.from([5, 0xff]));
      return;
    }
    client.write(Buffer.from([5, 2]));
    const [, ulen] = await reader.read(2);
    const user = (await reader.read(ulen)).toString("utf8");
    const [plen] = await reader.read(1);
    const pass = (await reader.read(plen)).toString("utf8");
    const auth = service.authenticate(user, pass);
    if ("error" in auth) {
      if (auth.error === "bad credentials") fail(clientIp);
      client.end(Buffer.from([1, 1]));
      return;
    }
    client.write(Buffer.from([1, 0]));
    const [, cmd, , atyp] = await reader.read(4);
    let host: string;
    if (atyp === 1) host = [...(await reader.read(4))].join(".");
    else if (atyp === 3) {
      const [len] = await reader.read(1);
      host = (await reader.read(len)).toString("latin1");
    } else if (atyp === 4) {
      const b = await reader.read(16);
      host = (b.toString("hex").match(/.{4}/g) ?? []).join(":");
    } else {
      client.end(Buffer.from([5, 8, 0, 1, 0, 0, 0, 0, 0, 0]));
      return;
    }
    const pb = await reader.read(2);
    const port = (pb[0] << 8) | pb[1];
    if (cmd !== 1) {
      client.end(Buffer.from([5, 7, 0, 1, 0, 0, 0, 0, 0, 0]));
      return;
    }
    const { lease, upstream } = auth;
    if (!service.connOpen(lease)) {
      client.end(Buffer.from([5, 2, 0, 1, 0, 0, 0, 0, 0, 0]));
      return;
    }
    const t0 = Date.now();
    const target = `${host}:${port}`;
    try {
      const { socket, rest } = await tunnel(upstream, host, port);
      const extra = reader.detach();
      client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
      pipe(client, socket, lease, "socks5", target, t0, clientIp, extra, rest);
    } catch (e) {
      const err = e as UpstreamError;
      service.connClose(lease, { target, up: 0, down: 0, ms: Date.now() - t0, error: err.message, sessionDead: err.sessionDead, kind: "socks5", client: clientIp });
      client.end(Buffer.from([5, err.sessionDead ? 4 : 1, 0, 1, 0, 0, 0, 0, 0, 0]));
    }
  }

  const server = net.createServer((client) => {
    const clientIp = (client.remoteAddress ?? "?").replace(/^::ffff:/, "");
    if (throttled(clientIp)) {
      client.destroy();
      return;
    }
    client.setNoDelay(true);
    client.on("error", () => client.destroy());
    const reader = new Reader(client);
    reader
      .peek()
      .then((b) => (b === 5 ? handleSocks(client, reader, clientIp) : handleHttp(client, reader, clientIp)))
      .catch(() => client.destroy());
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, opts.host, () => {
      server.off("error", reject);
      resolve({
        server,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}
