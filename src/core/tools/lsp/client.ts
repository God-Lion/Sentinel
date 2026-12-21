/**
 * Lightweight LSP-Native Code Intelligence Client.
 *
 * Speaks JSON-RPC 2.0 with `Content-Length` framing over stdio streams (or a spawned
 * language server like `typescript-language-server --stdio` / `pyright-langserver --stdio`).
 * Supports `goToDefinition`, `findReferences`, `documentSymbols`, `diagnostics`, and
 * `sliceSymbol` so local SLMs fetch exact AST symbol slices instead of whole files.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import type { Readable, Writable } from 'node:stream';

export interface LspPosition {
  line: number;
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export interface LspLocation {
  uri: string;
  range: LspRange;
}

export interface LspDocumentSymbol {
  name: string;
  kind: number;
  range: LspRange;
  selectionRange: LspRange;
  children?: LspDocumentSymbol[];
}

export interface LspDiagnostic {
  range: LspRange;
  severity?: number;
  message: string;
  source?: string;
}

export interface LspClientOptions {
  input: Readable;
  output: Writable;
  requestTimeoutMs?: number;
  process?: ChildProcessWithoutNullStreams;
}

interface PendingRequest {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class LspClient {
  private nextId = 1;
  private buffer = Buffer.alloc(0);
  private readonly pending = new Map<number, PendingRequest>();
  private readonly diagnosticsByUri = new Map<string, LspDiagnostic[]>();
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly timeoutMs: number;
  private readonly child?: ChildProcessWithoutNullStreams;
  private closed = false;

  constructor(options: LspClientOptions) {
    this.input = options.input;
    this.output = options.output;
    this.timeoutMs = options.requestTimeoutMs ?? 10_000;
    this.child = options.process;
    this.input.on('data', (chunk: Buffer) => this.onData(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
  }

  /** Spawns a stdio language server (e.g., `typescript-language-server`, `['--stdio']`). */
  static spawn(command: string, args: string[], cwd?: string, requestTimeoutMs = 10_000): LspClient {
    const child = spawn(command, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], shell: false });
    return new LspClient({ input: child.stdout, output: child.stdin, requestTimeoutMs, process: child });
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (true) {
      const sepIdx = this.buffer.indexOf('\r\n\r\n');
      if (sepIdx === -1) break;
      const header = this.buffer.subarray(0, sepIdx).toString('ascii');
      const match = /Content-Length:\s*(\d+)/i.exec(header);
      if (!match) {
        this.buffer = this.buffer.subarray(sepIdx + 4);
        continue;
      }
      const len = Number(match[1]);
      const total = sepIdx + 4 + len;
      if (this.buffer.length < total) break;

      const body = this.buffer.subarray(sepIdx + 4, total).toString('utf8');
      this.buffer = this.buffer.subarray(total);
      try {
        this.handleMessage(JSON.parse(body));
      } catch {
        // Ignore malformed JSON-RPC frame
      }
    }
  }

  private handleMessage(msg: any): void {
    if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
      const req = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      clearTimeout(req.timer);
      if (msg.error) req.reject(new Error(`LSP error (${msg.error.code}): ${msg.error.message}`));
      else req.resolve(msg.result);
      return;
    }
    if (msg.method === 'textDocument/publishDiagnostics' && msg.params?.uri) {
      this.diagnosticsByUri.set(String(msg.params.uri), Array.isArray(msg.params.diagnostics) ? msg.params.diagnostics : []);
    }
  }

  private writeFrame(payload: Record<string, unknown>): void {
    const json = JSON.stringify(payload);
    const bytes = Buffer.byteLength(json, 'utf8');
    this.output.write(`Content-Length: ${bytes}\r\n\r\n${json}`);
  }

  request<T = unknown>(method: string, params: unknown, timeoutMs = this.timeoutMs): Promise<T> {
    if (this.closed) return Promise.reject(new Error('LspClient is closed'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`LSP request "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.writeFrame({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (this.closed) return;
    this.writeFrame({ jsonrpc: '2.0', method, params });
  }

  async initialize(rootPath: string): Promise<unknown> {
    const rootUri = pathToFileURL(rootPath).toString();
    const res = await this.request('initialize', {
      processId: process.pid,
      rootUri,
      capabilities: {
        textDocument: {
          documentSymbol: { hierarchicalDocumentSymbolSupport: true },
        },
      },
    });
    this.notify('initialized', {});
    return res;
  }

  openDocument(filePath: string, languageId: string, text: string, version = 1): string {
    const uri = pathToFileURL(filePath).toString();
    this.notify('textDocument/didOpen', {
      textDocument: { uri, languageId, version, text },
    });
    return uri;
  }

  async goToDefinition(filePath: string, position: LspPosition): Promise<LspLocation[]> {
    const uri = pathToFileURL(filePath).toString();
    const res = await this.request<LspLocation | LspLocation[] | null>('textDocument/definition', {
      textDocument: { uri },
      position,
    });
    if (!res) return [];
    return Array.isArray(res) ? res : [res];
  }

  async findReferences(filePath: string, position: LspPosition, includeDeclaration = true): Promise<LspLocation[]> {
    const uri = pathToFileURL(filePath).toString();
    const res = await this.request<LspLocation[] | null>('textDocument/references', {
      textDocument: { uri },
      position,
      context: { includeDeclaration },
    });
    return Array.isArray(res) ? res : [];
  }

  async documentSymbols(filePath: string): Promise<LspDocumentSymbol[]> {
    const uri = pathToFileURL(filePath).toString();
    const res = await this.request<LspDocumentSymbol[] | null>('textDocument/documentSymbol', {
      textDocument: { uri },
    });
    return Array.isArray(res) ? res : [];
  }

  getDiagnostics(filePath: string): LspDiagnostic[] {
    return this.diagnosticsByUri.get(pathToFileURL(filePath).toString()) ?? [];
  }

  /**
   * Slices a single AST symbol's exact source lines from disk using LSP documentSymbol ranges,
   * replacing noisy full-file reads for local SLMs.
   */
  async sliceSymbol(
    filePath: string,
    symbolName: string,
    sourceText?: string
  ): Promise<{ found: boolean; startLine?: number; endLine?: number; code?: string }> {
    const symbols = await this.documentSymbols(filePath);
    const match = findSymbolByName(symbols, symbolName);
    if (!match) return { found: false };

    const text = sourceText ?? (await readFile(filePath, 'utf8'));
    const lines = text.split(/\r?\n/);
    const startLine = Math.max(0, match.range.start.line);
    const endLine = Math.min(lines.length - 1, match.range.end.line);
    return {
      found: true,
      startLine: startLine + 1,
      endLine: endLine + 1,
      code: lines.slice(startLine, endLine + 1).join('\n'),
    };
  }

  async shutdown(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const [id, req] of this.pending) {
      clearTimeout(req.timer);
      req.reject(new Error('LspClient shut down'));
      this.pending.delete(id);
    }
    this.child?.kill();
  }
}

function findSymbolByName(symbols: readonly LspDocumentSymbol[], name: string): LspDocumentSymbol | undefined {
  for (const sym of symbols) {
    if (sym.name === name) return sym;
    if (sym.children?.length) {
      const nested = findSymbolByName(sym.children, name);
      if (nested) return nested;
    }
  }
  return undefined;
}
