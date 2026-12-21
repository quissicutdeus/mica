import { tick } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { mountAddon, type MountedAddon } from '@mica/sdk/dev';
import App from './index.svelte';
import manifest from './manifest';
import mock from './mock';

/**
 * Your screen, mounted the way the phone mounts it, with `src/mock.ts` as its server half.
 *
 * `mountAddon` stands in for the phone: your app is in the foreground, so `onAppForeground`
 * runs, and a few common features (toasts, notifications, the back ladder, the locale) are
 * answered and recorded, for `screen.calls(...)`. Anything else fails, naming the feature, and
 * a hook your manifest does not declare throws, as it does in game. Answers arrive a tick
 * later, as they do over the wire, so wait before you look.
 */
let screen: MountedAddon | undefined;
afterEach(() => screen?.unmount());

it('shows an empty list, then a note once one is added', async () => {
  screen = mountAddon(App, { manifest, mock });
  const { target } = screen;
  await vi.waitFor(() => expect(target.textContent).toContain('No notes yet'));

  const input = target.querySelector('input, textarea') as HTMLInputElement;
  input.value = 'Buy milk';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await tick();
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

  await vi.waitFor(() => expect(target.textContent).toContain('Buy milk'));
  expect(target.textContent).not.toContain('No notes yet');
});
