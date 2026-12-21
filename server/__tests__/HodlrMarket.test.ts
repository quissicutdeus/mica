// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { dbMock, rng } = vi.hoisted(() => ({
  dbMock: {
    query: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    scalar: vi.fn(),
    single: vi.fn()
  },
  /**
   * The walk's draw, as a unit in `[0, 1]`, or null for real randomness. The market reads
   * `node:crypto`'s `randomBytes` since MICA-339, so this is the seam the helpers below pin,
   * and `calls` counts the draws so a test can prove the walk reads it and not `Math.random`.
   */
  rng: { draw: null as null | (() => number), calls: 0 }
}));

vi.mock('../lib/Database', () => ({ Database: dbMock }));

/** The sale listener HodlrMarket registers on Marketplace at load (MICA-148), caught here. */
const sale = vi.hoisted(() => ({
  listener: null as null | {
    minListedSeconds: number;
    wants: () => boolean;
    sold: (price: number) => void;
  }
}));
vi.mock('../services/Marketplace', () => ({
  onListingSold: (listener: typeof sale.listener) => {
    sale.listener = listener;
  }
}));

/**
 * `randomBytes`, answering the unit `rng.draw` names, big-endian, as many bytes as asked. A
 * unit of 1 is the largest the bytes can hold, one part in 2^48 under it: the same tick once
 * the price is rounded to a whole coin.
 */
vi.mock('node:crypto', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:crypto')>();
  return {
    ...real,
    randomBytes: (size: number) => {
      if (!rng.draw) return real.randomBytes(size);
      rng.calls += 1;
      const top = 2 ** (8 * size) - 1;
      let value = Math.min(top, Math.max(0, Math.floor(rng.draw() * 2 ** (8 * size))));
      const bytes = new Uint8Array(size);
      for (let i = size - 1; i >= 0; i -= 1) {
        bytes[i] = value % 256;
        value = Math.floor(value / 256);
      }
      return bytes;
    }
  };
});

import {
  getCurrentPrice,
  getPriceHistory,
  isMarketReady,
  __tickMarket,
  __pruneHistory,
  __restorePrice,
  __resetMarketState
} from '../services/HodlrMarket';
import { __setSchemaReadyForTests } from '../lib/schemaReady';
import { takeJump, saleJump, jumpBound } from '../services/HodlrMarket';
import { quoteSpread } from '../services/Hodlr';
import { publishedExport, __resetExportRateLimits } from '../lib/exports';
import { callAsResource } from './invokingResource';

const STARTING_PRICE = 500;
const FLOOR = 50;
const CEIL = 5000;
const MAX_STEP_PCT = 0.03;

/**
 * Pins the walk's draw so a tick's direction is exact rather than probable.
 *
 * The step is `(draw * 2 - 1) * 0.03` applied in log space, so 1 is the largest up-tick this
 * market can take and 0 the largest down-tick. Anything in between is a smaller move of the
 * corresponding sign; 0.5 is a no-op at the reference price.
 */
const alwaysStep = (value: number) => {
  rng.draw = () => value;
};
const MAX_UP = 1;
const MAX_DOWN = 0;
const NO_MOVE = 0.5;

/** A fixed sequence of draws, so a many-tick property is deterministic rather than flaky. */
const stepSequence = (values: number[]) => {
  let i = 0;
  rng.draw = () => values[i++ % values.length];
};

/**
 * A seeded generator standing in for the CSPRNG, for the statistical properties below. Real
 * randomness would make them probabilistic and therefore flaky; the same seed makes the whole
 * walk reproducible while still exercising a full spread of draws.
 */
const seededRandom = (seed: number) => {
  let state = seed % 2147483647;
  rng.draw = () => {
    state = (state * 16807) % 2147483647;
    return state / 2147483647;
  };
};

/** Every price this suite's snapshot inserts have recorded, oldest first. */
const snapshottedPrices = (): number[] =>
  dbMock.insert.mock.calls.map((call) => (call[1] as number[])[0]);

beforeEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  rng.draw = null;
  rng.calls = 0;
  __resetMarketState();
  // The tick's restore retry consults the first-start schema check (MICA-306): settled, existing.
  __setSchemaReadyForTests({ kind: 'existing' });
  dbMock.query.mockResolvedValue([]);
  dbMock.insert.mockResolvedValue(1);
  dbMock.update.mockResolvedValue(1);
  dbMock.scalar.mockResolvedValue(null);
});

/**
 * MICA-306. The restore retry runs on the market's own 30s tick, not once at start, so it asks
 * the schema gate's settled outcome itself: a refused database never gets the price table, and
 * a retry there would log a failed restore every tick for good.
 */
describe('HodlrMarket restore retry and the schema gate', () => {
  it('makes no restore attempt and logs nothing while the check is refused or pending', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const outcome of [
      { kind: 'refused', reason: 'framework-unknown', message: 'x' } as const,
      null
    ]) {
      __resetMarketState({ restored: false });
      __setSchemaReadyForTests(outcome);
      for (let i = 0; i < 5; i++) __tickMarket();
    }

    expect(dbMock.scalar).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(isMarketReady()).toBe(false);
  });

  it.each([
    { kind: 'existing' },
    { kind: 'created', shape: 'qb', tables: 37 },
    { kind: 'created-elsewhere' },
    { kind: 'unknown', error: 'x' }
  ] as const)('restores as before once the check settled as $kind', async (outcome) => {
    __resetMarketState({ restored: false });
    __setSchemaReadyForTests(outcome);
    dbMock.scalar.mockResolvedValue(172);

    __tickMarket();

    await vi.waitFor(() => expect(isMarketReady()).toBe(true));
    expect(getCurrentPrice()).toBe(172);
  });
});

/**
 * MICA-339 (F20). `Math.random` is V8's xorshift128+, shared by the whole resource and
 * recoverable from a run of its outputs; a player who recovered it could compute the coming
 * ticks and trade ahead of them. The walk draws from the CSPRNG instead.
 */
describe('HodlrMarket draws from the CSPRNG, not Math.random', () => {
  it('moves on the crypto draw and ignores a pinned Math.random', () => {
    const mathRandom = vi.spyOn(Math, 'random').mockReturnValue(1);
    alwaysStep(MAX_DOWN);
    __tickMarket();

    expect(rng.calls).toBeGreaterThan(0);
    expect(mathRandom).not.toHaveBeenCalled();
    expect(getCurrentPrice()).toBe(Math.round(STARTING_PRICE * Math.exp(-MAX_STEP_PCT)));
  });
});

describe('HodlrMarket price', () => {
  it('starts at the opening price', () => {
    expect(getCurrentPrice()).toBe(STARTING_PRICE);
  });

  it('moves the price by no more than 3% in a single tick', () => {
    alwaysStep(MAX_UP);
    __tickMarket();

    // Exact, not a range. At the reference price the mean-reversion pull is
    // `0.002 * ln(500/500)` = 0, so the log step is the whole move and
    // `round(500 * e^0.03)` is 515 — the same number `round(500 * 1.03)` gives. A range
    // here would stop noticing a change in step magnitude, which is the one thing this
    // test exists to measure.
    expect(getCurrentPrice()).toBe(Math.round(STARTING_PRICE * (1 + MAX_STEP_PCT)));
  });

  it('records a snapshot of the new price whenever the price moves', () => {
    alwaysStep(MAX_UP);
    __tickMarket();

    expect(snapshottedPrices()).toEqual([getCurrentPrice()]);
  });

  it('records nothing when a tick rounds back to the price it started from', () => {
    // The guard that matters: without the `next === currentPrice` early return, a market
    // sitting still would still write a history row every 30 seconds forever.
    alwaysStep(NO_MOVE);
    __tickMarket();

    expect(getCurrentPrice()).toBe(STARTING_PRICE);
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('never falls below the floor, however long the market slides', () => {
    alwaysStep(MAX_DOWN);
    for (let i = 0; i < 200; i++) __tickMarket();

    expect(getCurrentPrice()).toBeGreaterThanOrEqual(FLOOR);
    expect(Math.min(...snapshottedPrices())).toBeGreaterThanOrEqual(FLOOR);
  });

  it('never rises above the ceiling, however long the market climbs', () => {
    alwaysStep(MAX_UP);
    for (let i = 0; i < 200; i++) __tickMarket();

    expect(getCurrentPrice()).toBeLessThanOrEqual(CEIL);
    expect(Math.max(...snapshottedPrices())).toBeLessThanOrEqual(CEIL);
  });

  it('keeps the price it already moved to when the snapshot write fails', () => {
    // The snapshot is for the chart; the price is what trades settle against. A database
    // that is down must not be able to roll the market back or throw into the tick timer.
    dbMock.insert.mockRejectedValue(new Error('db down'));
    alwaysStep(MAX_UP);

    expect(() => __tickMarket()).not.toThrow();
    expect(getCurrentPrice()).toBe(Math.round(STARTING_PRICE * (1 + MAX_STEP_PCT)));
  });
});

/**
 * MICA-130, part 2: the walk used to decay by construction.
 *
 * The step was `price * (1 + U)` for a symmetric `U`, and `E[log(1 + U)] < 0` — so however
 * fair a single step looked, the typical path drifted down and the coin sat below its
 * opening price most of the time. "Wait for it to dip under 500" was the market's default
 * state rather than an occasional window, which is what made the restart exploit reliable.
 */
describe('HodlrMarket drift', () => {
  it('returns to where it started after equal and opposite steps', () => {
    // The discriminator: under the old multiplicative rule a +3%/-3% pair lost 0.09% of the
    // price every time, so 300 of them ratcheted a market that never moved down by 24%.
    stepSequence([MAX_UP, MAX_DOWN]);
    for (let i = 0; i < 600; i++) __tickMarket();

    expect(getCurrentPrice()).toBe(STARTING_PRICE);
  });

  it('keeps a day of trading centred on the reference price rather than sliding under it', () => {
    seededRandom(20260130);
    const ticks = 2880; // a day of 30-second ticks
    const path: number[] = [];

    for (let i = 0; i < ticks; i++) {
      __tickMarket();
      path.push(getCurrentPrice());
    }

    // The median of the path, not the last price: a single endpoint is noise, and the
    // decay the audit measured was in where the price *lived*. This same seeded walk under
    // the old multiplicative step has a median of 265 — the whole day spent 47% under the
    // open, which is what made "wait for it to dip below 500" a certainty rather than a bet.
    const median = [...path].sort((a, b) => a - b)[Math.floor(path.length / 2)];

    expect(median).toBeGreaterThan(STARTING_PRICE * 0.8);
    expect(median).toBeLessThan(STARTING_PRICE * 1.2);
  });

  it('is still inside a tradeable band after a week of uptime', () => {
    // Mean reversion is what keeps a long-running server off the boundaries. Without it a
    // driftless walk of this volatility reaches a clamp within days and stays there, which
    // is a dead market in one direction and a free option in the other.
    seededRandom(987654321);
    for (let i = 0; i < 20160; i++) __tickMarket();

    expect(getCurrentPrice()).toBeGreaterThan(FLOOR * 2);
    expect(getCurrentPrice()).toBeLessThan(CEIL / 2);
  });
});

/**
 * MICA-130, part 3: the floor was a free option.
 *
 * At 50 a down-step rounded back to 50 and `next === currentPrice` made it a no-op, so a
 * holder sitting on the floor had zero downside and strictly positive expectation — buy at
 * 50, sell at 52, repeat, no restart required. The boundary now reflects instead of
 * flattening, so a step is turned around rather than swallowed, in both directions.
 */
describe('HodlrMarket boundaries', () => {
  it('turns a down-step at the floor into a real move rather than swallowing it', () => {
    __resetMarketState({ price: FLOOR });
    alwaysStep(MAX_DOWN);

    __tickMarket();

    expect(getCurrentPrice()).not.toBe(FLOOR);
    expect(getCurrentPrice()).toBeGreaterThanOrEqual(FLOOR);
    expect(snapshottedPrices()).toEqual([getCurrentPrice()]);
  });

  it('bounds the ceiling the same way it bounds the floor', () => {
    __resetMarketState({ price: CEIL });
    alwaysStep(MAX_UP);

    __tickMarket();

    expect(getCurrentPrice()).not.toBe(CEIL);
    expect(getCurrentPrice()).toBeLessThanOrEqual(CEIL);
    expect(snapshottedPrices()).toEqual([getCurrentPrice()]);
  });

  /**
   * The honest version of what reflection does at the boundary, pinned so the comment on
   * `bounded` cannot quietly drift back to claiming symmetry.
   *
   * At exactly `FLOOR` every draw is an up-move or a rounding no-op — reflection turns a
   * down-step into a paid up-move where the old clamp swallowed it, so a floor-sitter is
   * *better* off after MICA-130 than before it. No bounding rule fixes that; a hard bound
   * is one-way at the bound. The defence is the distance to it, which the test below pins.
   */
  it('is one-way at the floor itself, and no bounding rule makes it otherwise', () => {
    const outcomes = new Set<string>();

    for (let draw = 0; draw <= 100; draw++) {
      __resetMarketState({ price: FLOOR });
      alwaysStep(draw / 100);
      __tickMarket();
      const moved = getCurrentPrice();
      outcomes.add(moved > FLOOR ? 'up' : moved < FLOOR ? 'down' : 'flat');
    }

    expect(outcomes).toEqual(new Set(['up', 'flat']));
  });

  it('keeps the walk clear of the floor, which is what makes that one-way boundary safe', () => {
    // The invariant the floor is actually defended by, so a constant change fails loudly
    // rather than silently arming the boundary above. Lowering `REVERSION_PER_TICK`,
    // raising `MAX_STEP_PCT`, or moving `FLOOR` toward the band all land here. The minimum
    // along the whole path, not the endpoint — one price at the end proves nothing about
    // whether the walk ever visited the boundary.
    seededRandom(130130);
    let lowest = Infinity;

    for (let i = 0; i < 20160; i++) {
      __tickMarket();
      lowest = Math.min(lowest, getCurrentPrice());
    }

    expect(lowest).toBeGreaterThan(FLOOR * 2);
  });

  it('keeps a market pinned at the floor inside the band', () => {
    __resetMarketState({ price: FLOOR });
    alwaysStep(MAX_DOWN);
    for (let i = 0; i < 200; i++) __tickMarket();

    expect(Math.min(...snapshottedPrices())).toBeGreaterThanOrEqual(FLOOR);
    expect(Math.max(...snapshottedPrices())).toBeLessThanOrEqual(CEIL);
  });
});

/**
 * MICA-130, part 1: the price is state that survives a restart.
 *
 * `mica_hodlr.quantity` always did. The price did not, so every restart re-valued every
 * holding at the 500 written in the source — buy below it, wait for a restart, sell.
 */
describe('HodlrMarket restore', () => {
  it('reopens at the price the last snapshot recorded', async () => {
    __resetMarketState({ restored: false });
    dbMock.scalar.mockResolvedValue(172);

    await __restorePrice();

    expect(getCurrentPrice()).toBe(172);
    expect(isMarketReady()).toBe(true);
  });

  it('reads the newest row by id rather than by a timestamp that can tie', async () => {
    __resetMarketState({ restored: false });

    await __restorePrice();

    const [sql] = dbMock.scalar.mock.calls[0];
    expect(sql).toMatch(/ORDER BY .*`id`.*DESC/s);
    expect(sql).toMatch(/LIMIT 1/);
  });

  it('opens a fresh install at the opening price when nothing has ever traded', async () => {
    __resetMarketState({ restored: false });
    // Two reads now: no stored price, and nobody holding a coin. Both empty is the only
    // shape that may open at the constant — see the pair of tests below.
    dbMock.scalar.mockResolvedValueOnce(null).mockResolvedValueOnce(null);

    await __restorePrice();

    expect(getCurrentPrice()).toBe(STARTING_PRICE);
    expect(isMarketReady()).toBe(true);
  });

  it('clamps a stored price that is outside the band rather than trusting it', async () => {
    __resetMarketState({ restored: false });
    dbMock.scalar.mockResolvedValue(999999);

    await __restorePrice();

    expect(getCurrentPrice()).toBe(CEIL);
  });

  it('ignores a stored value that is not a price', async () => {
    __resetMarketState({ restored: false });
    dbMock.scalar.mockResolvedValueOnce('not a number').mockResolvedValueOnce(null);

    await __restorePrice();

    expect(getCurrentPrice()).toBe(STARTING_PRICE);
    expect(isMarketReady()).toBe(true);
  });

  it('leaves the market closed when the read fails, rather than opening it at 500', async () => {
    __resetMarketState({ restored: false });
    dbMock.scalar.mockRejectedValue(new Error('db down'));

    await expect(__restorePrice()).resolves.toBeUndefined();

    expect(isMarketReady()).toBe(false);
  });

  it('retries the restore on the next tick instead of trading off the opening price', async () => {
    __resetMarketState({ restored: false });
    dbMock.scalar.mockRejectedValue(new Error('db down'));
    await __restorePrice();

    // A tick before the restore lands must not move the price — the move would be recorded,
    // and that snapshot would then be the newest row, overwriting the price being restored.
    alwaysStep(MAX_UP);
    dbMock.scalar.mockResolvedValue(200);
    __tickMarket();
    await Promise.resolve();

    expect(dbMock.insert).not.toHaveBeenCalled();
    expect(getCurrentPrice()).toBe(200);
    expect(isMarketReady()).toBe(true);
  });

  /**
   * MICA-130 again, through this fix's own front door: an empty history is not
   * automatically a fresh install.
   *
   * `Math.round(Number(null))` is `NaN`, so a history that reads empty used to leave
   * `currentPrice` at `STARTING_PRICE` and set `restored`. That reopens every holding at
   * exactly the constant the original exploit was built on, with `mica_hodlr.quantity`
   * untouched — reachable by an operator truncating a table that still reads like a chart
   * cache, and by the pruning sweep on a server that has been down longer than the
   * retention window.
   */
  describe('an empty history', () => {
    /** No stored price; then the holdings probe answers. */
    const readsEmptyHistoryThen = (holdings: unknown) =>
      dbMock.scalar.mockResolvedValueOnce(null).mockResolvedValueOnce(holdings);

    it('stays closed when holdings exist, rather than reopening at the opening price', async () => {
      __resetMarketState({ restored: false });
      readsEmptyHistoryThen(1);

      await __restorePrice();

      expect(isMarketReady()).toBe(false);
    });

    it('opens at the opening price when nobody holds a coin', async () => {
      __resetMarketState({ restored: false });
      readsEmptyHistoryThen(null);

      await __restorePrice();

      expect(isMarketReady()).toBe(true);
      expect(getCurrentPrice()).toBe(STARTING_PRICE);
    });

    it('asks about holdings only when there is no price to restore', async () => {
      // The probe is a second indexed read on the restore path; a normal restore must not
      // pay for it.
      __resetMarketState({ restored: false });
      dbMock.scalar.mockResolvedValue(172);

      await __restorePrice();

      expect(dbMock.scalar).toHaveBeenCalledTimes(1);
    });

    it('retries rather than latching, so a restored history reopens the market', async () => {
      __resetMarketState({ restored: false });
      readsEmptyHistoryThen(1);
      await __restorePrice();
      expect(isMarketReady()).toBe(false);

      // The operator puts the history back; the next tick picks it up with no restart.
      dbMock.scalar.mockResolvedValue(240);
      __tickMarket();
      await vi.waitFor(() => expect(isMarketReady()).toBe(true));

      expect(getCurrentPrice()).toBe(240);
    });
  });

  /**
   * MICA-130's worst failure mode, and the one `restart oxmysql` reaches.
   *
   * FiveM drops an export callback when the exporting resource restarts, so an outstanding
   * `scalar_async` promise neither resolves nor rejects. `restoreInFlight` never cleared,
   * so `tickMarket` returned at its `!restored` guard every 30 seconds for the life of the
   * resource: every trade refused, no snapshots, a flat chart, and nothing short of
   * `restart mica` to recover. A *rejected* read was always fine and is covered above.
   */
  describe('a restore read that never settles', () => {
    /** A promise that will never settle, exactly as a dropped export callback leaves one. */
    const neverSettles = () => dbMock.scalar.mockReturnValueOnce(new Promise<never>(() => {}));

    it('is abandoned and retried, rather than latching the market closed forever', async () => {
      __resetMarketState({ restored: false });
      neverSettles();

      __tickMarket();
      await Promise.resolve();
      expect(isMarketReady()).toBe(false);

      dbMock.scalar.mockResolvedValue(210);
      __tickMarket(); // inside the budget: still waiting on the hung read
      expect(dbMock.scalar).toHaveBeenCalledTimes(1);

      __tickMarket(); // budget spent: abandon it and read again
      await vi.waitFor(() => expect(isMarketReady()).toBe(true));

      expect(getCurrentPrice()).toBe(210);
    });

    it('ignores the hung read if it ever answers, rather than rewinding the market', async () => {
      __resetMarketState({ restored: false });
      let answer: (value: number) => void = () => {};
      dbMock.scalar.mockReturnValueOnce(
        new Promise<number>((resolve) => {
          answer = resolve;
        })
      );

      __tickMarket();
      await Promise.resolve();
      dbMock.scalar.mockResolvedValue(210);
      __tickMarket();
      __tickMarket();
      await vi.waitFor(() => expect(isMarketReady()).toBe(true));

      // The market has opened at 210 and walked away from it.
      alwaysStep(MAX_UP);
      __tickMarket();
      const moved = getCurrentPrice();
      expect(moved).toBeGreaterThan(210);

      // The abandoned read finally answers, with a price two restores out of date.
      answer(99);
      await Promise.resolve();
      await Promise.resolve();

      expect(getCurrentPrice()).toBe(moved);
      expect(isMarketReady()).toBe(true);
    });
  });

  it('does not read twice for one restore', async () => {
    __resetMarketState({ restored: false });
    dbMock.scalar.mockResolvedValue(300);

    await __restorePrice();
    await __restorePrice();

    expect(dbMock.scalar).toHaveBeenCalledTimes(1);
  });
});

describe('HodlrMarket history', () => {
  it('reads the chart window oldest first', async () => {
    const rows = [{ price: 500, recorded_at: '2026-08-20T00:00:00Z' }];
    dbMock.query.mockResolvedValue(rows);

    expect(await getPriceHistory()).toEqual(rows);

    const [sql, params] = dbMock.query.mock.calls[0];
    expect(sql).toMatch(/ORDER BY .*ASC/s);
    expect(params).toEqual([24]);
  });

  it('returns an empty history rather than throwing when the read fails', async () => {
    dbMock.query.mockRejectedValue(new Error('db down'));

    expect(await getPriceHistory()).toEqual([]);
  });

  it('prunes snapshots older than the retention window', async () => {
    dbMock.scalar.mockResolvedValue(88);

    await __pruneHistory();

    const [sql, params] = dbMock.update.mock.calls[0];
    // Kept, as expired (MICA-429): the prune is a status change, never a delete.
    expect(sql).toMatch(/^UPDATE `mica_hodlr_price_history` SET `status` = 'expired'/);
    expect(sql).toMatch(/`status` = 'active' AND `recorded_at` </);
    expect(sql).not.toMatch(/DELETE/);
    expect(params).toEqual([7, 88]);
  });

  /**
   * The newest row is not a chart point, it is the price — `restorePrice` reads exactly it.
   * A server down longer than the retention window has *every* row past the window, so an
   * unguarded sweep deletes the price along with the history and hands the next restore an
   * empty table: MICA-130's precondition, reached through MICA-130's own retry path.
   */
  it('never prunes the newest row, which is the price rather than a chart point', async () => {
    dbMock.scalar.mockResolvedValue(88);

    await __pruneHistory();

    const [sql, params] = dbMock.update.mock.calls[0];
    expect(sql).toMatch(/`id` <> \?/);
    expect(params[1]).toBe(88);
  });

  it('deletes nothing extra when the table is empty and there is no newest row', async () => {
    // AUTO_INCREMENT starts at 1, so 0 excludes no real row — and an empty table has
    // nothing to prune anyway.
    dbMock.scalar.mockResolvedValue(null);

    await __pruneHistory();

    expect(dbMock.update.mock.calls[0][1]).toEqual([7, 0]);
  });

  it('swallows a failed prune rather than throwing into the sweep timer', async () => {
    dbMock.update.mockRejectedValue(new Error('db down'));

    await expect(__pruneHistory()).resolves.toBeUndefined();
  });
});

/**
 * MICA-148: one-off jumps. Whoever triggers one chooses its moment, so a jump is never wider
 * than the spread, one cooldown covers every trigger, and the step is a step like any tick:
 * bounded, reflected, recorded, and refused while the market is unrestored.
 */
describe('HodlrMarket jumps (MICA-148)', () => {
  const convars = (values: Record<string, string>) => {
    (globalThis as any).GetConvar = (name: string, fallback: string) => values[name] ?? fallback;
  };
  const defaultGetConvar = (globalThis as any).GetConvar;
  const trigger = (...args: unknown[]) =>
    callAsResource('heist', () => (publishedExport('TriggerHodlrJump') as Function)(...args));
  const MINUTE = 60_000;

  beforeEach(() => {
    (globalThis as any).GetConvar = defaultGetConvar;
    __resetExportRateLimits();
  });

  it('is bounded by the spread, whatever the jump size says', () => {
    expect(jumpBound()).toBeCloseTo(0.02);
    expect(takeJump('up', 1)).toEqual({ ok: true, previous: 500, price: 510 });

    convars({ mica_hodlr_jump_pct: '10', mica_hodlr_spread_pct: '2' });
    __resetMarketState();
    expect(takeJump('up', 1)).toEqual({ ok: true, previous: 500, price: 510 });

    convars({ mica_hodlr_jump_pct: '1', mica_hodlr_spread_pct: '5' });
    __resetMarketState();
    expect(takeJump('down', 1)).toEqual({ ok: true, previous: 500, price: 496 });
  });

  it('is recorded like a tick, and reflected off the ceiling rather than flattened', () => {
    expect(takeJump('up', 1)).toMatchObject({ ok: true, price: 510 });
    expect(snapshottedPrices()).toEqual([510]);

    __resetMarketState({ price: 4990 });
    dbMock.insert.mockClear();
    // floor(4990 * 1.02) = 5089, reflected to 2 * 5000 - 5089.
    expect(takeJump('up', 1)).toMatchObject({ ok: true, price: 4911 });
    expect(snapshottedPrices()).toEqual([4911]);
  });

  it('never pays a round trip across a jump the triggerer chose, at any price or spread', () => {
    const losses: string[] = [];
    for (const spread of [0.5, 1, 2, 3, 5]) {
      convars({ mica_hodlr_jump_pct: '100', mica_hodlr_spread_pct: String(spread) });
      for (let price = 50; price <= 5000; price += 7) {
        __resetMarketState({ price });
        const up = takeJump('up', 1);
        if (!up.ok) throw new Error('jump refused');
        // Bought before, sold after: never more back than paid.
        const bought = quoteSpread(price, spread).buy;
        const soldAfter = quoteSpread(up.price, spread).sell;
        if (soldAfter >= bought) losses.push(`up ${price} @${spread}: ${bought} -> ${soldAfter}`);

        __resetMarketState({ price });
        const down = takeJump('down', 1);
        if (!down.ok) throw new Error('jump refused');
        // Sold before, bought back after: never cheaper than sold.
        const sold = quoteSpread(price, spread).sell;
        const rebought = quoteSpread(down.price, spread).buy;
        if (rebought <= sold) losses.push(`down ${price} @${spread}: ${sold} -> ${rebought}`);
      }
    }
    expect(losses).toEqual([]);
  });

  it('is off at a spread of zero, at a jump size of zero, and when Hodlr is switched off', () => {
    const cases: Record<string, string>[] = [
      { mica_hodlr_spread_pct: '0' },
      { mica_hodlr_jump_pct: '0' },
      { mica_disabled_apps: 'hodlr' }
    ];
    for (const values of cases) {
      convars(values);
      __resetMarketState();
      expect(takeJump('up', 1), JSON.stringify(values)).toEqual({ ok: false, reason: 'off' });
      expect(getCurrentPrice()).toBe(STARTING_PRICE);
    }
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('is refused while the market is unrestored, so it cannot snapshot over the restore', () => {
    __resetMarketState({ restored: false });
    expect(takeJump('up', 1)).toEqual({ ok: false, reason: 'closed' });
    expect(getCurrentPrice()).toBe(STARTING_PRICE);
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('takes one jump per cooldown across every trigger, and the next once it has passed', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    expect(takeJump('up', 1)).toMatchObject({ ok: true, price: 510 });
    now.mockReturnValue(1_000_000 + 10 * MINUTE - 1);
    expect(takeJump('up', 1)).toEqual({ ok: false, reason: 'cooldown' });
    expect(saleJump(1_000_000)).toEqual({ ok: false, reason: 'cooldown' });
    now.mockReturnValue(1_000_000 + 10 * MINUTE);
    expect(takeJump('down', 1)).toMatchObject({ ok: true, previous: 510 });
  });

  it('starts no cooldown for a jump too small to move a coin', () => {
    // 0.0001 of the bound at 500 is a hundredth of a coin: no move, so no cooldown either.
    expect(takeJump('up', 0.0001)).toEqual({ ok: true, previous: 500, price: 500 });
    expect(dbMock.insert).not.toHaveBeenCalled();
    expect(takeJump('up', 1)).toEqual({ ok: true, previous: 500, price: 510 });
  });

  it('writes history in the order the price moved, a jump behind a tick still in flight', async () => {
    let settleFirst!: () => void;
    dbMock.insert.mockImplementationOnce(
      () => new Promise<number>((resolve) => (settleFirst = () => resolve(1)))
    );
    alwaysStep(MAX_UP);
    __tickMarket();
    const ticked = getCurrentPrice();
    expect(takeJump('up', 1)).toMatchObject({ ok: true, previous: ticked });

    // The jump's INSERT waits for the tick's to settle, so the newest row is the newest price.
    await Promise.resolve();
    expect(snapshottedPrices()).toEqual([ticked]);
    settleFirst();
    await vi.waitFor(() => expect(snapshottedPrices()).toEqual([ticked, getCurrentPrice()]));
  });

  describe('a Marketplace sale', () => {
    it('registers a listener that asks for a listing up half an hour', () => {
      expect(sale.listener?.minListedSeconds).toBe(30 * 60);
      expect(sale.listener?.wants()).toBe(true);
      __resetMarketState({ restored: false });
      expect(sale.listener?.wants()).toBe(false);
    });

    it('moves nothing below the 25 000 default, and a random-sign half-to-full jump at it', () => {
      stepSequence([0.2, 0]);
      sale.listener!.sold(24_999);
      expect(getCurrentPrice()).toBe(STARTING_PRICE);

      // Up (first draw below one half) by half the bound: floor(500 * 1.01).
      sale.listener!.sold(25_000);
      expect(getCurrentPrice()).toBe(505);

      __resetMarketState();
      // Down by the whole bound (second draw at the top): ceil(500 / 1.02).
      stepSequence([0.7, 1]);
      sale.listener!.sold(25_000);
      expect(getCurrentPrice()).toBe(491);
    });

    it('reads its threshold from mica_hodlr_sale_jump_min', () => {
      convars({ mica_hodlr_sale_jump_min: '1000' });
      stepSequence([0.2, 0]);
      expect(saleJump(999)).toBeNull();
      expect(saleJump(1000)).toMatchObject({ ok: true, price: 505 });
    });
  });

  describe('the TriggerHodlrJump export', () => {
    it('refuses a direction or strength it cannot act on, and moves nothing', async () => {
      for (const args of [[], ['sideways'], ['up', 0], ['up', 1.5], ['up', 'max'], ['up', NaN]]) {
        expect(await trigger(...args), JSON.stringify(args)).toMatchObject({
          ok: false,
          reason: 'invalid_args'
        });
      }
      expect(getCurrentPrice()).toBe(STARTING_PRICE);
    });

    it('takes a directed jump, names the calling resource read before any yield, and cools down', async () => {
      const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
      expect(await trigger('up')).toEqual({ ok: true, value: { previous: 500, price: 510 } });
      expect(logged.mock.calls.flat().join(' ')).toContain("'heist'");
      expect(await trigger('down', 0.5)).toMatchObject({ ok: false, reason: 'rate_limited' });
      expect(getCurrentPrice()).toBe(510);
    });

    it('answers not_ready while closed and app_disabled at a zero spread', async () => {
      __resetMarketState({ restored: false });
      expect(await trigger('up')).toMatchObject({ ok: false, reason: 'not_ready' });
      __resetMarketState();
      convars({ mica_hodlr_spread_pct: '0' });
      expect(await trigger('down')).toMatchObject({ ok: false, reason: 'app_disabled' });
      expect(dbMock.insert).not.toHaveBeenCalled();
    });

    it('draws a random direction from the CSPRNG', async () => {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      stepSequence([0.9]);
      expect(await trigger('random', 1)).toMatchObject({ ok: true, value: { price: 491 } });
      expect(rng.calls).toBeGreaterThan(0);
    });
  });
});
