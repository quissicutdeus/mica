// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Report } from '@mica/shared/types';
import {
  MODERATION_APP_EVENT,
  type ModerationAction,
  type ModerationEventPayload
} from '@mica/shared/moderationEvents';
import { mockMessages } from '../data';
import { mockDarkchatMembers, mockDarkchatMessages, myDarkchatMember } from '../darkchat';
import type { MockHandler } from '../registry';
import { mockDms, mockGlimpseComments, mockOwnedAccountIds } from '../social';
import { mockSparkProfiles } from '../spark';

const mockReports: Report[] = [
  {
    id: 1,
    citizenid: 'REPORTER',
    target_table: 'mica_messages',
    target_id: 4,
    category: 'harassment',
    note: 'Kept messaging after I asked them to stop.',
    resolution: 'pending',
    target_preview: 'you are going to regret that',
    target_author: 'AUTHOR1',
    status: 'active',
    created_at: '2026-07-30T10:00:00Z',
    updated_at: '2026-07-30T10:00:00Z'
  }
];

/**
 * The edit history of the seeded report's message (MICA-430), in `reports:versions`' shape:
 * what each edit replaced, oldest first. The author softened it twice before it was
 * reported, and one older version is sealed under a key the server no longer holds, which
 * the server answers as the padlock. `by_owner: null` is a write the server made itself.
 */
const mockVersions = new Map<string, unknown[]>([
  [
    'mica_messages:4',
    [
      {
        id: 11,
        reason: 'edit',
        replaced_at: '2026-07-30T09:41:00Z',
        written_at: '2026-07-30T09:38:00Z',
        by_owner: true,
        values: [
          { column: 'body', value: 'I know where you park. <b>You are going to regret that.</b>' }
        ]
      },
      {
        id: 12,
        reason: 'handover',
        replaced_at: '2026-07-30T09:47:00Z',
        written_at: null,
        by_owner: null,
        values: [{ column: 'body', value: '\u{1F512}' }]
      },
      {
        id: 13,
        reason: 'edit',
        replaced_at: '2026-07-30T09:52:00Z',
        written_at: '2026-07-30T09:41:00Z',
        by_owner: true,
        values: [{ column: 'body', value: 'you are really going to regret that' }]
      }
    ]
  ]
]);

let nextReportId = 100;

/**
 * A report on a Dark Chat message joins the queue the way the server files it (MICA-254): the
 * preview captured, the author's citizenid, and `reporter_label` — the reporter's alias in that
 * channel, read from their member row, never from the payload. Spark profiles and direct
 * messages queue too (below); every other table is still the fixed answer it was, and no table
 * is seeded with a report, so the one seeded report stays the only one the admin specs count.
 */
const fileDarkchatReport = (data: { targetId?: number; category?: string; note?: string }) => {
  const message = mockDarkchatMessages.find((m) => m.id === data.targetId);
  const reporter = message ? myDarkchatMember(message.channel_id) : undefined;
  if (!message || !reporter || message.bot || message.member_id === reporter.id) {
    throw new Error('That message cannot be reported.');
  }
  const author = mockDarkchatMembers.find((m) => m.id === message.member_id);
  const now = new Date().toISOString();
  const id = nextReportId++;
  mockReports.push({
    id,
    citizenid: 'PLAYER',
    target_table: 'mica_darkchat_messages',
    target_id: message.id,
    category: (data.category as Report['category'] | undefined) ?? 'other',
    note: data.note,
    resolution: 'pending',
    target_preview: message.body,
    target_author: author?.citizenid,
    reporter_label: reporter.alias,
    status: 'active',
    created_at: now,
    updated_at: now
  });
  return { ok: true, id };
};

type ReportInput = { targetId?: number; category?: string; note?: string };

/** The mock's stand-in for an author's citizenid: the player is `PLAYER`, anyone else per account. */
const ownerOf = (accountId: number) =>
  mockOwnedAccountIds.has(accountId) ? 'PLAYER' : `CITIZEN_${accountId}`;

/**
 * Queue a report the way `Reports.ts` files it: a target the caller cannot see is "no longer
 * exists" (the same answer as a missing row), their own content is refused, and the preview
 * is captured at filing. No `reporter_label` — only Dark Chat derives one.
 */
const queueReport = (
  table: string,
  data: ReportInput,
  target: { id: number; author: string; preview: string | null } | undefined
) => {
  if (!target) throw new Error('That content no longer exists.');
  if (target.author === 'PLAYER') throw new Error('You cannot report your own content.');
  const now = new Date().toISOString();
  const id = nextReportId++;
  mockReports.push({
    id,
    citizenid: 'PLAYER',
    target_table: table,
    target_id: target.id,
    category: (data.category as Report['category'] | undefined) ?? 'other',
    note: data.note,
    resolution: 'pending',
    target_preview: target.preview ?? undefined,
    target_author: target.author,
    status: 'active',
    created_at: now,
    updated_at: now
  });
  return { ok: true, id };
};

/** A Spark profile (MICA-255), previewed by its bio as `reportable` declares. */
const fileSparkReport = (data: ReportInput) => {
  const profile = mockSparkProfiles.find((p) => p.id === data.targetId && p.status === 'active');
  return queueReport(
    'mica_spark',
    data,
    profile && { id: profile.id, author: ownerOf(profile.account_id), preview: profile.bio }
  );
};

/** A direct message, any app: visible only to its two ends, previewed by its body. */
const fileDmReport = (data: ReportInput) => {
  const dm = mockDms.find((d) => d.id === data.targetId && d.status === 'active');
  const visible =
    dm && (mockOwnedAccountIds.has(dm.from_account) || mockOwnedAccountIds.has(dm.to_account));
  return queueReport(
    'mica_blabber_dms',
    data,
    dm && visible ? { id: dm.id, author: ownerOf(dm.from_account), preview: dm.body } : undefined
  );
};

/**
 * Where a reportable table's rows live in the phone, as the server's own declarations answer it
 * (MICA-427): the app the push is routed to, and the service the payload names. Only the tables
 * an app on this phone renders; a report against anything else resolves without a push.
 */
const MODERATED_ROWS: Record<string, { app: string; service: string }> = {
  mica_blabber: { app: 'blabber', service: 'blabber' },
  mica_blabber_dms: { app: 'blabber', service: 'dms' },
  mica_glimpse: { app: 'glimpse', service: 'glimpse' },
  mica_glimpse_comments: { app: 'glimpse', service: 'glimpse_comments' },
  mica_darkchat_messages: { app: 'darkchat', service: 'darkchat_messages' },
  mica_marketplace: { app: 'marketplace', service: 'marketplace' },
  mica_messages: { app: 'messages', service: 'messages' },
  mica_spark: { app: 'spark', service: 'spark' }
};

/**
 * The group a row is read through, the way `parent_id` is defined in
 * `shared/moderationEvents.ts`: a message's conversation, a Dark Chat message's channel, a
 * comment's post, and for a DM the other account as this player sees it. Null for a row read on
 * its own, and for one the mock data does not hold.
 */
const parentOf = (table: string, id: number): number | null => {
  switch (table) {
    case 'mica_messages': {
      const found = Object.entries(mockMessages).find(([, rows]) => rows.some((m) => m.id === id));
      return found ? Number(found[0]) : null;
    }
    case 'mica_darkchat_messages':
      return mockDarkchatMessages.find((m) => m.id === id)?.channel_id ?? null;
    case 'mica_glimpse_comments':
      return mockGlimpseComments.find((c) => c.id === id)?.post_id ?? null;
    case 'mica_blabber_dms': {
      const dm = mockDms.find((m) => m.id === id);
      if (!dm) return null;
      return mockOwnedAccountIds.has(dm.to_account) ? dm.from_account : dm.to_account;
    }
    default:
      return null;
  }
};

/**
 * The push a takedown or a restore sends to the phones that can see the row (MICA-427), down
 * the real `appEvent` path so the app's own subscription is what an e2e exercises. The mock has
 * one player, and it is always one who can see the row.
 */
const pushModeration = (report: Report, action: ModerationAction): void => {
  const target = MODERATED_ROWS[report.target_table];
  if (!target || typeof window === 'undefined') return;
  const payload: ModerationEventPayload = {
    service: target.service,
    id: report.target_id,
    action,
    parent_id: parentOf(report.target_table, report.target_id)
  };
  window.postMessage(
    {
      action: 'appEvent',
      data: { app: target.app, event: MODERATION_APP_EVENT, payload, at: Date.now() }
    },
    '*'
  );
};

export const mocks: Record<string, MockHandler> = {
  // Reports & moderation. Stateful, like the photo and mail mocks: resolving has to
  // actually empty the queue, or the browser cannot show what happens next and the undo
  // flow has nothing to undo.
  'reports:create': async (data?: {
    targetTable?: string;
    targetId?: number;
    category?: string;
    note?: string;
  }) => {
    switch (data?.targetTable) {
      case 'mica_darkchat_messages':
        return fileDarkchatReport(data);
      case 'mica_spark':
        return fileSparkReport(data);
      case 'mica_blabber_dms':
        return fileDmReport(data);
      default:
        return { ok: true, id: 1 };
    }
  },
  'reports:queue': async () => mockReports.filter((r) => r.resolution === 'pending'),
  // What edits replaced (MICA-430), oldest first as the server answers. Only the seeded
  // report's message has a history; every report filed in the browser was never edited.
  'reports:versions': async (data?: { id?: number }) => {
    const report = mockReports.find((r) => r.id === data?.id);
    if (!report) return [];
    return mockVersions.get(`${report.target_table}:${report.target_id}`) ?? [];
  },
  'reports:history': async () => mockReports.filter((r) => r.resolution !== 'pending'),
  'reports:resolve': async (data?: { id?: number; action?: string }) => {
    const report = mockReports.find((r) => r.id === data?.id);
    if (report) {
      report.resolution = data?.action === 'moderate' ? 'actioned' : 'dismissed';
      // After the write, as the server does: the push never decides whether the write happened.
      if (report.resolution === 'actioned') pushModeration(report, 'hidden');
    }
    return { ok: true, resolution: report?.resolution };
  },
  'reports:reopen': async (data?: { id?: number }) => {
    const report = mockReports.find((r) => r.id === data?.id);
    if (report) {
      // Only a takedown has anything to put back; reopening a dismissal changes no row.
      const wasActioned = report.resolution === 'actioned';
      report.resolution = 'pending';
      if (wasActioned) pushModeration(report, 'restored');
    }
    return { ok: true, resolution: 'pending' };
  }
};
