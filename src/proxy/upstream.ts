/**
 * Open a TCP tunnel to host:port through an upstream proxy (HTTP CONNECT or SOCKS5 with
 * username/password), plus a tiny HTTP/1.1 client over such a tunnel for the self-check.
 * Credentials never appear in errors.
 */
import net from "node:net";
import tls from "node:tls";

export interface UpstreamTarget {
  host: string;
  port: number;
  protocol: "http" | "socks5";
  username: string;
  password: string;
}

export class UpstreamError extends Error {
  constructor(
    message: string,
    readonly code: string,
    /** True when the vendor says the sticky session / exact IP is gone (lease is dead). */
    readonly sessionDead = false,
    readonly status?: number,
  ) {
    super(message);
  }
}

export interface ByteMeter {
  up: number;
  down: number;
}

function readUntil(sock: net.Socket, test: (buf: Buffer) => number, timeoutMs: number): Promise<{ head: Buffer; rest: Buffer }> {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => done(new UpstreamError("upstream handshake timeout", "timeout")), timeoutMs);
    const onData = (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      const n = test(buf);
      if (n >= 0) done(null, n);
      else if (buf.length > 65536) done(new UpstreamError("upstream handshake too large", "bad_response"));
    };
    const onErr = (e: Error) => done(new UpstreamError(`upstream socket error: ${(e as NodeJS.ErrnoException).code ?? e.message}`, "socket"));
    const onEnd = () => done(new UpstreamError("upstream closed during handshake", "closed"));
    function done(err: Error | null, n = 0) {
      clearTimeout(timer);
      sock.off("data", onData);
      sock.off("error", onErr);
      sock.off("end", onEnd);
      sock.off("close", onEnd);
      if (err) reject(err);
      else resolve({ head: buf.subarray(0, n), rest: buf.subarray(n) });
    }
    sock.on("data", onData);
    sock.once("error", onErr);
    sock.once("end", onEnd);
    sock.once("close", onEnd);
  });
}

function connectTcp(host: string, port: number, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host, port });
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new UpstreamError("upstream connect timeout", "timeout"));
    }, timeoutMs);
    sock.once("connect", () => {
      clearTimeout(timer);
      resolve(sock);
    });
    sock.once("error", (e: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(new UpstreamError(`upstream connect failed: ${e.code ?? e.message}`, "connect"));
    });
  });
}

/** Strip anything that looks like credentials from vendor error text. */
function clean(s: string): string {
  return s.replace(/[\r\n]+/g, " ").slice(0, 200);
}

/**
 * Returns a socket already tunnelled to dstHost:dstPort. `rest` holds bytes the proxy sent
 * after its handshake (rare) and must be forwarded first. Bytes on the handshake are counted.
 */
export async function openTunnel(
  up: UpstreamTarget,
  dstHost: string,
  dstPort: number,
  meter?: ByteMeter,
  timeoutMs = 15_000,
): Promise<{ socket: net.Socket; rest: Buffer }> {
  const sock = await connectTcp(up.host, up.port, timeoutMs);
  sock.setNoDelay(true);
  try {
    if (up.protocol === "socks5") {
      const w = (b: Buffer) => {
        if (meter) meter.up += b.length;
        sock.write(b);
      };
      w(Buffer.from([5, 1, 2]));
      let r = await readUntil(sock, (b) => (b.length >= 2 ? 2 : -1), timeoutMs);
      if (meter) meter.down += 2;
      if (r.head[0] !== 5 || r.head[1] !== 2) throw new UpstreamError("upstream socks5 refused user/pass auth", "auth");
      const u = Buffer.from(up.username);
      const p = Buffer.from(up.password);
      w(Buffer.concat([Buffer.from([1, u.length]), u, Buffer.from([p.length]), p]));
      r = await readUntil(sock, (b) => (b.length >= 2 ? 2 : -1), timeoutMs);
      if (meter) meter.down += 2;
      if (r.head[1] !== 0) throw new UpstreamError("upstream socks5 auth rejected (407-equivalent)", "auth");
      const h = Buffer.from(dstHost);
      const port = Buffer.from([dstPort >> 8, dstPort & 255]);
      w(Buffer.concat([Buffer.from([5, 1, 0, 3, h.length]), h, port]));
      r = await readUntil(
        sock,
        (b) => {
          if (b.length < 5) return -1;
          const atyp = b[3];
          const len = atyp === 1 ? 10 : atyp === 4 ? 22 : atyp === 3 ? 7 + b[4] : 10;
          return b.length >= len ? len : -1;
        },
        timeoutMs,
      );
      if (meter) meter.down += r.head.length;
      const rep = r.head[1];
      if (rep !== 0) {
        // Rainproxy strict sessions answer 0x04 (host unreachable) when the device went offline.
        throw new UpstreamError(`upstream socks5 connect failed (reply ${rep})`, rep === 4 ? "session_unavailable" : "socks_reply", rep === 4);
      }
      return { socket: sock, rest: r.rest };
    }
    const auth = Buffer.from(`${up.username}:${up.password}`).toString("base64");
    const req = Buffer.from(
      `CONNECT ${dstHost}:${dstPort} HTTP/1.1\r\nHost: ${dstHost}:${dstPort}\r\nProxy-Authorization: Basic ${auth}\r\nProxy-Connection: keep-alive\r\n\r\n`,
    );
    if (meter) meter.up += req.length;
    sock.write(req);
    const r = await readUntil(sock, (b) => {
      const i = b.indexOf("\r\n\r\n");
      return i >= 0 ? i + 4 : -1;
    }, timeoutMs);
    if (meter) meter.down += r.head.length;
    const head = r.head.toString("latin1");
    const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(head)?.[1] ?? 0);
    if (status !== 200) {
      const proxyErr = /x-proxy-error:\s*([^\r\n]+)/i.exec(head)?.[1]?.trim() ?? "";
      const dead = /strict-session-unavailable/i.test(proxyErr);
      throw new UpstreamError(
        `upstream CONNECT ${status || "?"}${proxyErr ? ` (${clean(proxyErr)})` : ""}`,
        dead ? "session_unavailable" : status === 407 ? "auth" : "connect_status",
        dead,
        status,
      );
    }
    return { socket: sock, rest: r.rest };
  } catch (e) {
    sock.destroy();
    throw e;
  }
}

export interface MiniResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  bytesUp: number;
  bytesDown: number;
  ms: number;
}

function dechunk(buf: Buffer): Buffer {
  const out: Uint8Array[] = [];
  let i = 0;
  while (i < buf.length) {
    const nl = buf.indexOf("\r\n", i);
    if (nl < 0) break;
    const size = parseInt(buf.subarray(i, nl).toString("latin1"), 16);
    if (!Number.isFinite(size) || size <= 0) break;
    out.push(buf.subarray(nl + 2, nl + 2 + size));
    i = nl + 2 + size + 2;
  }
  return Buffer.concat(out);
}

/** GET a URL through the upstream (always via a tunnel, so http and https behave the same). Body capped. */
export async function getThrough(up: UpstreamTarget, url: string, opts: { timeoutMs?: number; maxBytes?: number; headers?: Record<string, string> } = {}): Promise<MiniResponse> {
  const u = new URL(url);
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const maxBytes = opts.maxBytes ?? 32_768;
  const meter: ByteMeter = { up: 0, down: 0 };
  const t0 = Date.now();
  const port = Number(u.port) || (u.protocol === "https:" ? 443 : 80);
  const { socket, rest } = await openTunnel(up, u.hostname, port, meter, timeoutMs);
  let stream: net.Socket | tls.TLSSocket = socket;
  if (rest.length) socket.unshift(rest);
  if (u.protocol === "https:") stream = tls.connect({ socket, servername: u.hostname });
  // Raw bytes on the tunnel socket (handshake + TLS records), measured when the probe ends.
  const total = () => ({ up: Math.max(meter.up, socket.bytesWritten, (stream as tls.TLSSocket).bytesWritten ?? 0), down: Math.max(meter.down, socket.bytesRead, (stream as tls.TLSSocket).bytesRead ?? 0) });
  return await new Promise<MiniResponse>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => {
      stream.destroy();
      reject(new UpstreamError("probe timeout", "timeout"));
    }, timeoutMs);
    const finish = () => {
      clearTimeout(timer);
      const buf = Buffer.concat(chunks);
      const sep = buf.indexOf("\r\n\r\n");
      if (sep < 0) return reject(new UpstreamError("probe: no HTTP response", "bad_response"));
      const headText = buf.subarray(0, sep).toString("latin1");
      const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(headText)?.[1] ?? 0);
      const headers: Record<string, string> = {};
      for (const line of headText.split("\r\n").slice(1)) {
        const i = line.indexOf(":");
        if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
      }
      let body: Buffer = buf.subarray(sep + 4);
      if (/chunked/i.test(headers["transfer-encoding"] ?? "")) body = dechunk(body) as Buffer;
      const t = total();
      resolve({ status, headers, body: body.toString("utf8"), bytesUp: t.up, bytesDown: t.down, ms: Date.now() - t0 });
    };
    stream.on("data", (d: Buffer) => {
      chunks.push(d);
      size += d.length;
      if (size >= maxBytes) {
        stream.destroy();
        finish();
      }
    });
    stream.once("end", finish);
    stream.once("error", (e: Error) => {
      clearTimeout(timer);
      reject(new UpstreamError(`probe failed: ${(e as NodeJS.ErrnoException).code ?? e.message}`, "probe"));
    });
    const extra = Object.entries(opts.headers ?? {}).map(([k, v]) => `${k}: ${v}\r\n`).join("");
    const req = `GET ${u.pathname}${u.search} HTTP/1.1\r\nHost: ${u.host}\r\nUser-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36\r\nAccept: */*\r\nAccept-Encoding: identity\r\nConnection: close\r\n${extra}\r\n`;
    stream.write(req);
  });
}

/** Send a few bytes to host:port and return the first reply chunk (or null). No credentials are sent. */
function firstReply(host: string, port: number, payload: Buffer, timeoutMs: number): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    const done = (b: Buffer | null) => {
      clearTimeout(timer);
      sock.destroy();
      resolve(b);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    sock.once("connect", () => sock.write(payload));
    sock.once("data", (d: Buffer) => done(d));
    sock.once("error", () => done(null));
    sock.once("close", () => done(null));
  });
}

/**
 * Detect what an upstream port speaks: a SOCKS5 greeting (no-auth + user/pass offered) answered
 * with version 0x05 means SOCKS5; otherwise an unauthenticated CONNECT answered with `HTTP/` means
 * HTTP. SOCKS5 wins when a port speaks both (remote DNS, no header parsing).
 */
export async function detectProtocol(host: string, port: number, timeoutMs = 8000): Promise<{ protocol: "http" | "socks5" | null; socks5: boolean; http: boolean }> {
  const s = await firstReply(host, port, Buffer.from([5, 2, 0, 2]), timeoutMs);
  const socks5 = !!s && s[0] === 5;
  const h = await firstReply(host, port, Buffer.from("CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n"), timeoutMs);
  const http = !!h && h.subarray(0, 5).toString("latin1") === "HTTP/";
  return { protocol: socks5 ? "socks5" : http ? "http" : null, socks5, http };
}
