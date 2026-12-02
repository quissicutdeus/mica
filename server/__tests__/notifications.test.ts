// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { dbMock, handlers } = vi.hoisted(() => {
  const captured = new Map<string, Function>();
  const previous = (globalThis as any).onNet;
  (globalThis as any).onNet = (event: string, handler: Function) => {
    captured.set(event, handler);
    return typeof previous === 'function' ? previous(event, handler) : undefined;
  };

  return {
    dbMock: { query: vi.fn(), insert: vi.fn(), update: vi.fn(), scalar: vi.fn(), single: vi.fn() },
    handlers: captured
  };
});
vi.mock('../lib/Database', () => ({ Database: dbMock }));

const bridge = vi.hoisted(() => ({ current: 'CITIZEN_1' }));
vi.mock('../lib/FrameworkBridge', () => ({
  FrameworkBridge: {
    getPlayer: () => ({ citizenid: bridge.current, source: 5, setMeta: () => {} }),
    getCitizenId: () => bridge.current,
    registerUsableItem: () => {},
    getSourceByCitizenId: () => 5,
    getSourcesByCitizenId: () => new Map([['CITIZEN_1', 5]])
  }
}));

import { getNotificationsRepository } from '../services/Notifications';
import { appEventChannel } from '../lib/appEvents';
import { __setStatusWritesForTests } from '../lib/statusWrites';
import { TEST_PHONE_ID } from './phoneStub';

const CITIZEN = 'CITIZEN_1';
const SRC = 5;

const call = async (action: string, data: unknown, citizenid = CITIZEN) => {
  const handler = handlers.get(`mica:server:notifications:${action}`);
  if (!handler) throw new Error(`no handler for notifications:${action}`);

  bridge.current = citizenid;
  (globalThis as any).source = SRC;
  (globalThis as any).emitNet = vi.fn();
  await handler('cb-1', data);
  const reply = (globalThis.emitNet as any).mock.calls[0]?.[3];
  return reply;
};

describe('Notifications Service & Repository', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (globalThis as any).source = SRC;
  });

  it('fetches shade notifications for the authenticated owner', async () => {
    const mockRows = [
      {
        id: 1,
        citizenid: CITIZEN,
        app: 'blabber',
        kind: 'mention',
        title: 'Blabber',
        body: 'Mentioned you',
        cleared_at: null,
        created_at: '2026-08-05T00:00:00.000Z'
      }
    ];
    dbMock.query.mockResolvedValueOnce(mockRows);

    const reply = await call('getShadeNotifications', {});
    // Every field but the owner's citizenid, which no reply carries (MICA-433).
    const { citizenid: owner, ...wire } = mockRows[0];
    expect(owner).toBe(CITIZEN);
    expect(reply).toEqual([wire]);
  });

  it('fetches unread notification counts per app', async () => {
    dbMock.query.mockResolvedValueOnce([
      { app: 'blabber', unread: 2 },
      { app: 'messages', unread: 1 }
    ]);

    const reply = await call('getUnreadCounts', {});
    expect(reply).toEqual({ blabber: 2, messages: 1 });
  });

  it('marks notifications as read', async () => {
    dbMock.query.mockResolvedValueOnce([]);

    const reply = await call('markAsRead', { ids: [1, 2] });
    expect(reply).toBe(true);
    expect(dbMock.query).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE mica_notifications'),
      [expect.any(String), CITIZEN, TEST_PHONE_ID, 1, 2]
    );
  });

  it('clears individual notifications', async () => {
    dbMock.query.mockResolvedValueOnce([]);

    const reply = await call('clearNotifications', { ids: [1] });
    expect(reply).toBe(true);
    expect(dbMock.query).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE mica_notifications'),
      [expect.any(String), CITIZEN, TEST_PHONE_ID, 1]
    );
  });

  it('clears all notifications for an app', async () => {
    dbMock.query.mockResolvedValueOnce([]);

    const reply = await call('clearAllNotifications', { appId: 'blabber' });
    expect(reply).toBe(true);
    expect(dbMock.query).toHaveBeenCalledWith(
      expect.stringContaining(
        'WHERE citizenid = ? AND device_id = ? AND app = ? AND cleared_at IS NULL'
      ),
      expect.arrayContaining([CITIZEN, TEST_PHONE_ID, 'blabber'])
    );
  });

  it('persists notification asynchronously when appEvents push is called with notify option', async () => {
    dbMock.query.mockResolvedValueOnce([]);
    (globalThis as any).emitNet = vi.fn();

    const channel = appEventChannel('blabber');
    const outcome = channel.push(
      CITIZEN,
      'mention',
      { post_id: 10 },
      { notify: { title: 'New Mention', message: '@user mentioned you in a Blab' } }
    );

    expect(outcome.delivered).toBe(true);
    // The row lands on the recipient's phone (MICA-282), resolved before the insert — so the
    // write is a tick later than the push.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(dbMock.query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO mica_notifications'),
      expect.arrayContaining([
        CITIZEN,
        TEST_PHONE_ID,
        'blabber',
        'mention',
        'New Mention',
        '@user mentioned you in a Blab'
      ])
    );
  });

  describe('pruneStale', () => {
    afterEach(() => __setStatusWritesForTests(null));

    /**
     * MariaDB in strict mode (its default) refuses an ISO `toISOString()` cutoff in an UPDATE:
     * ERROR 1292 "Truncated incorrect datetime value", so the prune never expired anything. The
     * cutoff is the database's own clock, as in `contentRetention.ts`, with the days bound.
     */
    it('expires past a cutoff the database computes, binding only the day count', async () => {
      __setStatusWritesForTests(true);
      const repo = getNotificationsRepository();
      expect(repo).not.toBeNull();
      dbMock.query.mockResolvedValueOnce({ affectedRows: 3 });

      const expired = await repo!.pruneStale(30);

      expect(expired).toBe(3);
      expect(dbMock.query).toHaveBeenCalledTimes(1);
      const [sql, params] = dbMock.query.mock.calls[0] as [string, unknown[]];
      expect(sql).toMatch(/created_at < NOW\(\) - INTERVAL \? DAY/);
      expect(params).toEqual(['expired', 30]);
      for (const value of params) {
        expect(value).not.toBeInstanceOf(Date);
        expect(String(value)).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
      }
    });

    it('writes nothing while the schema is behind', async () => {
      __setStatusWritesForTests(false);
      const repo = getNotificationsRepository();
      expect(repo).not.toBeNull();

      expect(await repo!.pruneStale(30)).toBe(0);
      expect(dbMock.query).not.toHaveBeenCalled();
    });
  });
});
