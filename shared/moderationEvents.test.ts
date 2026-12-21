// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from 'vitest';
import { APP_EVENT_NAME_PATTERN } from './appEvents';
import { MODERATION_APP_EVENT, parseModerationEvent } from './moderationEvents';

/**
 * MICA-427's payload, as an app receives it. Every field arrives off the wire, so each is
 * checked rather than cast: an id that is not an id would drop nothing, or the wrong row.
 */
describe('a moderation push', () => {
  it('travels under an event name the app-event channel accepts', () => {
    expect(APP_EVENT_NAME_PATTERN.test(MODERATION_APP_EVENT)).toBe(true);
  });

  it('parses a takedown of a row read on its own', () => {
    expect(
      parseModerationEvent({ service: 'marketplace', id: 7, action: 'hidden', parent_id: null })
    ).toEqual({ service: 'marketplace', id: 7, action: 'hidden', parent_id: null });
  });

  it('parses a restore of a row that lives inside a parent', () => {
    expect(
      parseModerationEvent({ service: 'messages', id: 41, action: 'restored', parent_id: 9 })
    ).toEqual({ service: 'messages', id: 41, action: 'restored', parent_id: 9 });
  });

  it('reads a missing parent as none rather than refusing the push', () => {
    expect(parseModerationEvent({ service: 'glimpse', id: 3, action: 'hidden' })).toEqual({
      service: 'glimpse',
      id: 3,
      action: 'hidden',
      parent_id: null
    });
  });

  it('keeps only the fields it declares', () => {
    expect(
      parseModerationEvent({
        service: 'dms',
        id: 2,
        action: 'hidden',
        parent_id: 5,
        table: 'mica_blabber_dms'
      })
    ).toEqual({ service: 'dms', id: 2, action: 'hidden', parent_id: 5 });
  });

  for (const [label, bad] of [
    ['not an object', 'hidden'],
    ['null', null],
    ['an array', [1]],
    ['no service', { id: 1, action: 'hidden' }],
    ['a service that is not a name', { service: 'Mica Blabber', id: 1, action: 'hidden' }],
    ['a service that is the wildcard', { service: '*', id: 1, action: 'hidden' }],
    ['an id of zero', { service: 'blabber', id: 0, action: 'hidden' }],
    ['a fractional id', { service: 'blabber', id: 1.5, action: 'hidden' }],
    ['an id as a string', { service: 'blabber', id: '1', action: 'hidden' }],
    ['an unknown action', { service: 'blabber', id: 1, action: 'deleted' }],
    ['no action', { service: 'blabber', id: 1 }],
    ['a parent that is not an id', { service: 'messages', id: 1, action: 'hidden', parent_id: -2 }],
    ['a parent as a string', { service: 'messages', id: 1, action: 'hidden', parent_id: '9' }]
  ] as const) {
    it(`refuses ${label}`, () => {
      expect(parseModerationEvent(bad)).toBeNull();
    });
  }
});
