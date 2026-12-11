import { createHash } from 'node:crypto';
import { Lots } from '../grading/lots.js';
import { TapeDecoder, type FrameOutcome } from '../wire/framing.js';
import { MAX_SAMPLES, lotKey } from '../wire/record.js';

export class TapeVerificationError extends Error {
  constructor(readonly code: string, readonly position: number) {
    super(`字节 ${position}：${code}`);
  }
}

export function verifyTape(tape: Buffer) {
  const scanner = new TapeDecoder();
  const lots = new Lots();
  const tapeDigest = createHash('sha256').update(tape).digest('hex');
  let nextOffset = 0;
  let frameCount = 0;
  let first: Extract<FrameOutcome, { status: 'valid' }> | undefined;
  let sealed = false;
  for (const frame of scanner.write(tape)) {
    if (frame.status === 'invalid') {
      throw new TapeVerificationError(frame.code, frame.start);
    }
    if (frame.start !== nextOffset) {
      throw new TapeVerificationError('empty-segment', nextOffset);
    }
    if (sealed || frameCount >= MAX_SAMPLES + 2) {
      throw new TapeVerificationError('extra-frame', frame.start);
    }
    if (first === undefined) {
      if (frame.record.kind !== 'open') {
        throw new TapeVerificationError('missing-open', frame.start);
      }
      first = frame;
    }
    if (frame.version !== first.version || lotKey(frame.record) !== lotKey(first.record)) {
      throw new TapeVerificationError('mixed-tape', frame.start);
    }
    if (frame.record.seq !== frameCount) {
      throw new TapeVerificationError('sequence', frame.start);
    }
    sealed = frame.record.kind === 'seal';
    lots.add(frame.record, { receipt: tapeDigest, version: frame.version, start: frame.start, end: frame.end });
    nextOffset = frame.end;
    frameCount++;
  }
  const tail = scanner.finish();
  if (tail?.status === 'invalid') {
    throw new TapeVerificationError(tail.code, tail.start);
  }
  if (!first || !sealed) {
    throw new TapeVerificationError('missing-seal', nextOffset);
  }
  if (nextOffset !== tape.length) {
    throw new TapeVerificationError('empty-segment', nextOffset);
  }
  const review = lots.review(first.record);
  if (!review?.verified) {
    throw new TapeVerificationError(review?.view.reason ?? 'unverified', nextOffset);
  }
  return {
    version: first.version,
    tapeDigest,
    frameCount,
    lot: review.view,
  };
}
