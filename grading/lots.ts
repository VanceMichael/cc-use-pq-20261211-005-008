import type { Span } from '../wire/framing.js';
import {
  lotKey,
  recordKey,
  type LotIdentity,
  type OpenRecord,
  type SampleRecord,
  type SealRecord,
  type TapeRecord,
  type Version,
} from '../wire/record.js';
import { gradeCounts, missingRanges, sealDigest, type GradeCounts, type MissingRange } from './policy.js';

export type Evidence = Span & { receipt: string; version: Version };
type Observation = { record: TapeRecord; evidence: Evidence; decision: IntakeDecision };
type Slot = {
  variants: Map<string, TapeRecord>;
  observations: Observation[];
};

export type IntakeDecision = 'recorded' | 'duplicate' | 'conflict';
export type LotStatus = 'awaiting-open' | 'incomplete' | 'conflict' | 'inconsistent' | 'verified';

export type LotView = LotIdentity & {
  status: LotStatus;
  expected: number | null;
  observedSamples: number;
  missing: MissingRange[];
  conflicts: number[];
  unexpected: number[];
  reason: 'missing-open' | 'missing-records' | 'slot-conflict' | 'unexpected-slots' | 'seal-check' | null;
  digest: string | null;
  grades: GradeCounts | null;
};

type Review = {
  view: LotView;
  verified: null | { open: OpenRecord; samples: SampleRecord[]; seal: SealRecord };
};

export type SlotView = {
  seq: number;
  variantCount: number;
  totalEvidence: number;
  offset: number;
  nextOffset: number | null;
  observations: Observation[];
};

function uniqueRecord(slots: Map<number, Slot>, seq: number): TapeRecord | undefined {
  const slot = slots.get(seq)?.variants;
  if (slot?.size === 1) {
    return slot.values().next().value;
  }
  return undefined;
}

class Lot {
  readonly #slots = new Map<number, Slot>();

  constructor(readonly identity: LotIdentity) {}

  add(record: TapeRecord, evidence: Evidence): IntakeDecision {
    let slot = this.#slots.get(record.seq);
    if (!slot) {
      slot = { variants: new Map(), observations: [] };
      this.#slots.set(record.seq, slot);
    }
    const key = recordKey(record);
    const existing = slot.variants.get(key);
    const decision = existing ? 'duplicate' : slot.variants.size ? 'conflict' : 'recorded';
    if (!existing) {
      slot.variants.set(key, record);
    }
    slot.observations.push({ record: existing ?? record, evidence, decision });
    return decision;
  }

  review(): Review {
    const open = uniqueRecord(this.#slots, 0);
    const expected = open?.kind === 'open' ? open.expected : null;
    const view: LotView = {
      ...this.identity,
      status: 'awaiting-open',
      expected,
      observedSamples: 0,
      missing: [],
      conflicts: [],
      unexpected: [],
      reason: 'missing-open',
      digest: null,
      grades: null,
    };
    const slots = [...this.#slots.entries()].sort(([a], [b]) => a - b);
    for (const [seq, { variants }] of slots) {
      if (variants.size > 1) {
        view.conflicts.push(seq);
      }
      const kinds = new Set([...variants.values()].map(record => record.kind));
      if (kinds.has('sample')) {
        view.observedSamples++;
      }
      if (expected !== null && seq !== 0) {
        const required = seq <= expected ? 'sample' : 'seal';
        if (seq > expected + 1 || kinds.size !== 1 || !kinds.has(required)) {
          view.unexpected.push(seq);
        }
      }
    }
    if (expected !== null) {
      const missing = [];
      for (let seq = 1; seq <= expected + 1; seq++) {
        if (!this.#slots.has(seq)) {
          missing.push(seq);
        }
      }
      view.missing = missingRanges(missing);
    }
    if (view.conflicts.length) {
      return this.#unverified(view, 'conflict', 'slot-conflict');
    }
    if (open?.kind !== 'open') {
      return { view, verified: null };
    }
    if (view.unexpected.length) {
      return this.#unverified(view, 'inconsistent', 'unexpected-slots');
    }
    if (view.missing.length) {
      return this.#unverified(view, 'incomplete', 'missing-records');
    }

    const samples: SampleRecord[] = [];
    for (let seq = 1; seq <= open.expected; seq++) {
      const record = uniqueRecord(this.#slots, seq);
      if (record?.kind !== 'sample') {
        throw new Error('批次槽位与分选记录不一致');
      }
      samples.push(record);
    }
    const seal = uniqueRecord(this.#slots, open.expected + 1);
    if (seal?.kind !== 'seal' || seal.digest !== sealDigest(open, samples)) {
      return this.#unverified(view, 'inconsistent', 'seal-check');
    }
    return {
      view: {
        ...view,
        status: 'verified',
        reason: null,
        digest: seal.digest,
        grades: gradeCounts(open.plan, samples),
      },
      verified: { open, samples, seal },
    };
  }

  #unverified(view: LotView, status: LotStatus, reason: LotView['reason']): Review {
    return { view: { ...view, status, reason }, verified: null };
  }

  slot(seq: number, offset: number, limit: number): SlotView | undefined {
    const slot = this.#slots.get(seq);
    if (!slot) {
      return undefined;
    }
    return {
      seq,
      variantCount: slot.variants.size,
      totalEvidence: slot.observations.length,
      offset,
      nextOffset: offset + limit < slot.observations.length ? offset + limit : null,
      observations: slot.observations.slice(offset, offset + limit).map(({ record, evidence, decision }) => ({
        record: { ...record },
        evidence: { ...evidence },
        decision,
      })),
    };
  }
}

export class Lots {
  readonly #lots = new Map<string, Lot>();

  add(record: TapeRecord, evidence: Evidence): IntakeDecision {
    const key = lotKey(record);
    let lot = this.#lots.get(key);
    if (!lot) {
      lot = new Lot({ station: record.station, lot: record.lot });
      this.#lots.set(key, lot);
    }
    return lot.add({ ...record }, { ...evidence });
  }

  review(identity: LotIdentity): Review | undefined {
    return this.#lots.get(lotKey(identity))?.review();
  }

  slot(identity: LotIdentity, seq: number, offset: number, limit: number): SlotView | undefined {
    return this.#lots.get(lotKey(identity))?.slot(seq, offset, limit);
  }

  keys(station: string | undefined, after: string | undefined, limit: number): LotIdentity[] {
    const keys = [...this.#lots.keys()].filter(key =>
      (station === undefined || key.startsWith(`${station}/`)) &&
      (after === undefined || key > after));
    return keys.sort().slice(0, limit).map(key => ({ ...this.#lots.get(key)!.identity }));
  }
}
