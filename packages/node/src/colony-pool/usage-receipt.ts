import { createHash, sign, verify, type KeyObject } from 'node:crypto';
import { publicKeyObject } from './p256.js';

/**
 * A sealed machine's signed statement of what one answer used. The worker in
 * front of it relays ciphertext it cannot read, so this is how it knows what it
 * is owed. The signature is by the signing key the machine's proof covers, so
 * neither the pool nor the relaying worker can make one, and it names the
 * request and the answer, so one can't be moved to another.
 * Spec: docs/protocol/colony-pool.md, "Usage receipts".
 */

/** What the signature covers beside the counts: each side fills it from what it saw itself. */
export interface ReceiptBinding {
  /** The worker the answer is sealed as. */
  worker: string;
  /** The request's payment channel; the zero channel for a free request or a pool check. */
  channel: string;
  /** `requestDigest` of the sealed request. */
  request: string;
  /** `AnswerDigest` of the sealed answer. */
  answer: string;
  /** The HTTP status the answer was sealed under. */
  status: number;
}

export interface ReceiptCounts {
  /** Prompt tokens, cached ones included. */
  inputTokens: bigint;
  cachedInputTokens: bigint;
  outputTokens: bigint;
}

/** As it travels, in the clear beside the sealed answer. */
export interface UsageReceipt {
  v: 1;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  /** Base64 DER ECDSA-P256-SHA256 by the machine's signing key. */
  signature: string;
}

/** The field a receipt travels in: of a buffered answer's JSON, or of a stream's end record. */
export const USAGE_RECEIPT_FIELD = 'antseed_usage_receipt';

export const requestDigest = (ciphertext: Uint8Array): string => createHash('sha256').update(ciphertext).digest('hex');

/** SHA-256 over an answer's salt and then each of its ciphertexts in order, the end record included. */
export class AnswerDigest {
  private readonly hash = createHash('sha256');
  constructor(salt: Uint8Array) {
    this.hash.update(salt);
  }
  add(ciphertext: Uint8Array): void {
    this.hash.update(ciphertext);
  }
  hex(): string {
    return this.hash.copy().digest('hex');
  }
}

export function usageReceiptMessage(bound: ReceiptBinding, counts: ReceiptCounts): string {
  return [
    'antseed-usage-receipt/v1',
    `worker:${bound.worker.toLowerCase()}`,
    `channel:${bound.channel.toLowerCase()}`,
    `request:${bound.request}`,
    `answer:${bound.answer}`,
    `status:${bound.status}`,
    `input:${counts.inputTokens}`,
    `cached-input:${counts.cachedInputTokens}`,
    `output:${counts.outputTokens}`,
  ].join('\n');
}

export function signUsageReceipt(key: KeyObject, bound: ReceiptBinding, counts: ReceiptCounts): UsageReceipt {
  return {
    v: 1,
    inputTokens: Number(counts.inputTokens),
    cachedInputTokens: Number(counts.cachedInputTokens),
    outputTokens: Number(counts.outputTokens),
    signature: sign('sha256', Buffer.from(usageReceiptMessage(bound, counts)), { key, dsaEncoding: 'der' }).toString('base64'),
  };
}

/**
 * The counts of `receipt` when it is `signingKey`'s statement about exactly this
 * request and answer, else null.
 */
export function verifyUsageReceipt(receipt: unknown, bound: ReceiptBinding, signingKey: string): ReceiptCounts | null {
  if (typeof receipt !== 'object' || receipt === null) return null;
  const { v, inputTokens, cachedInputTokens, outputTokens, signature } = receipt as Partial<UsageReceipt>;
  const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
  if (v !== 1 || !count(inputTokens) || !count(cachedInputTokens) || !count(outputTokens) || cachedInputTokens > inputTokens
    || typeof signature !== 'string' || signature.length > 256) return null;
  const counts = { inputTokens: BigInt(inputTokens), cachedInputTokens: BigInt(cachedInputTokens), outputTokens: BigInt(outputTokens) };
  try {
    const signed = verify(
      'sha256',
      Buffer.from(usageReceiptMessage(bound, counts)),
      { key: publicKeyObject(Buffer.from(signingKey, 'hex')), dsaEncoding: 'der' },
      Buffer.from(signature, 'base64'),
    );
    return signed ? counts : null;
  } catch {
    return null;
  }
}

/**
 * Reads a sealed answer as it passes, without opening it: the digest and the
 * receipt of what a relaying worker sent on. `push` its bytes, then `read`.
 */
export class SealedAnswerReader {
  private buffer = '';
  private readonly decoder = new TextDecoder();
  private digest: AnswerDigest | null = null;
  private receipt: unknown;
  private ended = false;

  constructor(private readonly streamed: boolean) {}

  push(bytes: Uint8Array): void {
    this.buffer += this.decoder.decode(bytes, { stream: true });
    if (!this.streamed) return;
    const parts = this.buffer.replace(/\r\n/g, '\n').split('\n\n');
    this.buffer = parts.pop() ?? '';
    for (const event of parts) {
      const data = event.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).replace(/^ /, '')).join('\n');
      this.record(data);
    }
  }

  /** The answer's digest and receipt once it is whole; null when it is not a whole sealed answer. */
  read(): { digest: string; receipt: unknown } | null {
    if (!this.streamed) this.record(this.buffer);
    return this.ended && this.digest ? { digest: this.digest.hex(), receipt: this.receipt } : null;
  }

  private record(data: string): void {
    let parsed: { antseed_e2e?: { ct?: unknown; salt?: unknown; end?: unknown }; [USAGE_RECEIPT_FIELD]?: unknown };
    try {
      parsed = JSON.parse(data) as typeof parsed;
    } catch {
      return;
    }
    const envelope = parsed?.antseed_e2e;
    if (typeof envelope?.ct !== 'string' || this.ended) return;
    if (!this.digest) {
      if (typeof envelope.salt !== 'string') return;
      this.digest = new AnswerDigest(Buffer.from(envelope.salt, 'base64'));
    }
    this.digest.add(Buffer.from(envelope.ct, 'base64'));
    if (!this.streamed || envelope.end === true) {
      this.ended = true;
      this.receipt = parsed[USAGE_RECEIPT_FIELD];
    }
  }
}
