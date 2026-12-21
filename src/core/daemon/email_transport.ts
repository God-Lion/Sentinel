/**
 * Zero-dependency TLS/TCP IMAP4rev1 & SMTP transports for `EmailPoller` and `EmailAdapter`.
 *
 * Keeps the runtime self-contained without requiring external npm packages, while remaining
 * cleanly swappable via the `EmailInboundClient` and `EmailOutboundTransport` interfaces.
 */
import * as net from 'node:net';
import * as tls from 'node:tls';
import type { EmailMessage, EmailPollerConfig } from './types.js';
import type { EmailOutboundTransport, OutboundEmailEnvelope } from '../channels/adapters/email.js';

export interface EmailInboundClient {
  fetchUnread(config: EmailPollerConfig): Promise<EmailMessage[]>;
}

export interface SmtpTransportConfig {
  host: string;
  port?: number;
  secure?: boolean;
  user?: string;
  password?: string;
  timeoutMs?: number;
}

/** Parses an RFC 5322 header block into a lowercase-keyed map (unfolding folded continuation lines). */
export function parseRfc5322Headers(rawHeaders: string): Record<string, string> {
  const headers: Record<string, string> = {};
  const lines = rawHeaders.replace(/\r\n/g, '\n').split('\n');
  let currentKey: string | null = null;
  for (const line of lines) {
    if (/^[ \t]/.test(line) && currentKey) {
      headers[currentKey] = `${headers[currentKey]} ${line.trim()}`.trim();
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    headers[key] = headers[key] ? `${headers[key]}, ${val}` : val;
    currentKey = key;
  }
  return headers;
}

function connectSocket(host: string, port: number, secure: boolean, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = secure
      ? tls.connect({ host, port, servername: host, rejectUnauthorized: true })
      : net.createConnection({ host, port });
    socket.setTimeout(timeoutMs);
    const onError = (err: Error) => {
      socket.destroy();
      reject(err);
    };
    socket.once('error', onError);
    socket.once('timeout', () => onError(new Error(`Connection to ${host}:${port} timed out after ${timeoutMs}ms`)));
    socket.once(secure ? 'secureConnect' : 'connect', () => {
      socket.removeListener('error', onError);
      resolve(socket);
    });
  });
}

function createLineReader(socket: net.Socket): { readUntil: (predicate: (buf: string) => boolean) => Promise<string> } {
  let buffer = '';
  let waiter: { predicate: (buf: string) => boolean; resolve: (val: string) => void; reject: (err: Error) => void } | null = null;

  const check = () => {
    if (waiter && waiter.predicate(buffer)) {
      const current = waiter;
      waiter = null;
      const out = buffer;
      buffer = '';
      current.resolve(out);
    }
  };

  socket.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    check();
  });
  socket.on('error', (err) => {
    if (waiter) {
      const w = waiter;
      waiter = null;
      w.reject(err);
    }
  });
  socket.on('close', () => {
    if (waiter) {
      const w = waiter;
      waiter = null;
      w.reject(new Error('Socket closed before expected response'));
    }
  });

  return {
    readUntil(predicate) {
      if (predicate(buffer)) {
        const out = buffer;
        buffer = '';
        return Promise.resolve(out);
      }
      return new Promise((resolve, reject) => {
        waiter = { predicate, resolve, reject };
      });
    },
  };
}

function quoteImap(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** Minimal zero-dependency IMAP4rev1 client over TLS (default port 993). */
export class ImapInboundClient implements EmailInboundClient {
  async fetchUnread(config: EmailPollerConfig): Promise<EmailMessage[]> {
    if (!config.host || !config.user || !config.password) {
      throw new Error('ImapInboundClient requires host, user, and password');
    }
    const port = config.port ?? 993;
    const secure = config.tls !== false && port !== 143;
    const mailbox = config.mailbox || 'INBOX';
    const socket = await connectSocket(config.host, port, secure, 15_000);
    const reader = createLineReader(socket);
    let tagSeq = 0;

    const sendCmd = async (cmd: string): Promise<string> => {
      const tag = `A${++tagSeq}`;
      socket.write(`${tag} ${cmd}\r\n`);
      const resp = await reader.readUntil((buf) => new RegExp(`^${tag} (OK|NO|BAD)\\b`, 'm').test(buf));
      if (new RegExp(`^${tag} (NO|BAD)\\b`, 'm').test(resp)) {
        throw new Error(`IMAP command failed (${cmd.split(' ')[0]}): ${resp.trim().slice(0, 200)}`);
      }
      return resp;
    };

    try {
      await reader.readUntil((buf) => /^\* (OK|PREAUTH)\b/m.test(buf));
      await sendCmd(`LOGIN ${quoteImap(config.user)} ${quoteImap(config.password)}`);
      await sendCmd(`SELECT ${quoteImap(mailbox)}`);
      const searchResp = await sendCmd('SEARCH UNSEEN');
      const searchLine = searchResp.split(/\r?\n/).find((l) => l.startsWith('* SEARCH'));
      const seqIds = searchLine
        ? searchLine
            .replace(/^\* SEARCH\s*/, '')
            .trim()
            .split(/\s+/)
            .filter((s) => /^\d+$/.test(s))
        : [];

      const messages: EmailMessage[] = [];
      for (const seqId of seqIds.slice(-25)) {
        const headerResp = await sendCmd(`FETCH ${seqId} (BODY.PEEK[HEADER])`);
        const bodyResp = await sendCmd(`FETCH ${seqId} (BODY.PEEK[TEXT])`);
        const rawHeaders = extractImapLiteral(headerResp);
        const rawBody = extractImapLiteral(bodyResp);
        const headers = parseRfc5322Headers(rawHeaders);
        const parsedDate = headers.date ? Date.parse(headers.date) : NaN;
        messages.push({
          id: headers['message-id'] || `imap-${mailbox}-${seqId}`,
          from: headers.from || 'unknown@unknown',
          to: headers.to || config.user,
          subject: headers.subject || '(no subject)',
          body: rawBody.trim(),
          date: Number.isFinite(parsedDate) ? parsedDate : Date.now(),
          headers,
        });
      }

      await sendCmd('LOGOUT').catch(() => {});
      return messages;
    } finally {
      socket.end();
      socket.destroy();
    }
  }
}

function extractImapLiteral(resp: string): string {
  const m = /\{(\d+)\}\r?\n/.exec(resp);
  if (!m) return '';
  const len = Number(m[1]);
  const start = m.index + m[0].length;
  return resp.slice(start, start + len);
}

/** Minimal zero-dependency SMTP outbound transport over TLS/TCP. */
export class SmtpOutboundTransport implements EmailOutboundTransport {
  private readonly cfg: SmtpTransportConfig;

  constructor(cfg: SmtpTransportConfig) {
    this.cfg = cfg;
  }

  async sendMail(envelope: OutboundEmailEnvelope): Promise<{ messageId?: string }> {
    const port = this.cfg.port ?? 465;
    const secure = this.cfg.secure ?? port === 465;
    const socket = await connectSocket(this.cfg.host, port, secure, this.cfg.timeoutMs ?? 15_000);
    const reader = createLineReader(socket);

    const expectCode = async (prefix: string): Promise<string> => {
      const resp = await reader.readUntil((buf) => /^\d{3} /m.test(buf));
      if (!resp.trimStart().startsWith(prefix)) {
        throw new Error(`SMTP expected ${prefix}xx, got: ${resp.trim().slice(0, 200)}`);
      }
      return resp;
    };

    const cmd = async (line: string, expectedPrefix: string): Promise<string> => {
      socket.write(`${line}\r\n`);
      return expectCode(expectedPrefix);
    };

    try {
      await expectCode('2');
      await cmd('EHLO agent-pipeline.local', '2');
      if (this.cfg.user && this.cfg.password) {
        const token = Buffer.from(`\0${this.cfg.user}\0${this.cfg.password}`, 'utf8').toString('base64');
        await cmd(`AUTH PLAIN ${token}`, '2');
      }
      await cmd(`MAIL FROM:<${envelope.from}>`, '2');
      await cmd(`RCPT TO:<${envelope.to}>`, '2');
      await cmd('DATA', '3');

      const headerLines = [
        `From: ${envelope.from}`,
        `To: ${envelope.to}`,
        `Subject: ${envelope.subject}`,
        `Message-ID: ${envelope.messageId}`,
        `Date: ${new Date().toUTCString()}`,
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=utf-8',
      ];
      if (envelope.inReplyTo) headerLines.push(`In-Reply-To: ${envelope.inReplyTo}`);
      if (envelope.references?.length) headerLines.push(`References: ${envelope.references.join(' ')}`);
      for (const [k, v] of Object.entries(envelope.headers)) {
        if (!/^(from|to|subject|message-id|in-reply-to|references|date)$/i.test(k)) {
          headerLines.push(`${k}: ${v}`);
        }
      }
      // RFC 5321 dot-stuffing
      const safeBody = envelope.text.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');
      socket.write(`${headerLines.join('\r\n')}\r\n\r\n${safeBody}\r\n.\r\n`);
      await expectCode('2');
      await cmd('QUIT', '2').catch(() => {});
      return { messageId: envelope.messageId };
    } finally {
      socket.end();
      socket.destroy();
    }
  }
}
