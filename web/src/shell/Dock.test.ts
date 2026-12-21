// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

// @vitest-environment jsdom
/**
 * MICA-176: which facet set this file's subject resolves against. A hook no longer
 * carries its facet — `src/main.ts` picks the in-process set for the shell and `bootAddOn`
 * picks the iframe twins for an add-on — so a test file, having neither entry point, says
 * which side it is standing in for. In-process, because a unit test stands in for the shell.
 */
import '../host/registerFacets';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, fireEvent } from '@testing-library/svelte';
import Dock from './Dock.svelte';
import { dockAppIds, DEFAULT_DOCK_APP_IDS } from './state/dock';
import { appDrawerHintSeen } from './state/onboarding';

if (!Element.prototype.animate) {
  Element.prototype.animate = vi.fn().mockReturnValue({
    cancel: () => {},
    finish: () => {},
    effect: { getComputedTiming: () => ({ duration: 0 }) }
  });
}

beforeEach(() => {
  dockAppIds.set([...DEFAULT_DOCK_APP_IDS]);
  appDrawerHintSeen.set(false);
});

describe('Dock', () => {
  it('renders exactly 4 slots', () => {
    const { container } = render(Dock, { props: { openApp: () => {} } });
    expect(container.querySelectorAll('[data-dock-index]')).toHaveLength(4);
  });

  it('tapping a configured slot opens that app', async () => {
    const openApp = vi.fn();
    const { getByText } = render(Dock, { props: { openApp } });
    await fireEvent.click(getByText('Phone'));
    expect(openApp).toHaveBeenCalledWith('phone');
  });

  it('renders a placeholder for an unconfigured slot rather than crashing', () => {
    dockAppIds.set(['phone', '', '', '']);
    const { container } = render(Dock, { props: { openApp: () => {} } });
    expect(container.querySelectorAll('[data-dock-index]')).toHaveLength(4);
    expect(container.querySelectorAll('button')).toHaveLength(1);
  });

  it('renders a placeholder for an id with no resolvable manifest', () => {
    dockAppIds.set(['not_a_real_app', 'messages', 'media', 'camera']);
    const { container } = render(Dock, { props: { openApp: () => {} } });
    expect(container.querySelectorAll('button')).toHaveLength(3);
  });

  it('shows the swipe-up hint until the drawer has been opened once', async () => {
    const { getByText, queryByText } = render(Dock, { props: { openApp: () => {} } });
    expect(getByText('Swipe up for apps')).toBeTruthy();

    appDrawerHintSeen.set(true);
    await Promise.resolve();
    expect(queryByText('Swipe up for apps')).toBeNull();
  });

  it('shapes every slot by the icon-shape setting, and only while one is chosen', async () => {
    // MICA-444. Each slot scopes `--radius-box` to its own subtree, where the tile is the one
    // thing reading it. The rounded square sets nothing, so the phone's token still applies.
    const { iconShapeSetting, setIconShape } = await import('./state/iconShape');
    iconShapeSetting.set('');
    const { container } = render(Dock, { props: { openApp: () => {} } });
    const slots = () => Array.from(container.querySelectorAll<HTMLElement>('[data-dock-index]'));
    expect(slots().map((slot) => slot.style.getPropertyValue('--radius-box'))).toEqual([
      '',
      '',
      '',
      ''
    ]);

    setIconShape('circle');
    await Promise.resolve();
    expect(slots().every((slot) => slot.style.getPropertyValue('--radius-box') === '50%')).toBe(
      true
    );
    iconShapeSetting.set('');
  });

  it('hides the hint immediately when already seen', () => {
    appDrawerHintSeen.set(true);
    const { queryByText } = render(Dock, { props: { openApp: () => {} } });
    expect(queryByText('Swipe up for apps')).toBeNull();
  });
});
