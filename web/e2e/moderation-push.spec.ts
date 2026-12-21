import type { FrameLocator, Page } from '@playwright/test';
import { test, expect } from './support/test';
import { seedHomeGrid } from './support/homeGrid';
import { addOnFrame, dismissToasts, installAddOn } from './support/addon';

/**
 * MICA-427: a moderation decision reaches the apps that show the row.
 *
 * A takedown or a restore is a server push, `mica:client:shell:appEvent` with the event name
 * `moderation` and `{ service, id, action, parent_id }`. Every case here sends exactly that,
 * through the harness's `window.pushAppEvent`, which posts the real `appEvent` message down the
 * real path — so the app's own `useAppEvents` subscription is what is exercised, not its store.
 * One test also drives it the way a moderator does: resolving a report in Admin, whose mock
 * posts `hidden`, and reopening it, which posts `restored` (`nui/mocks/services/reports.ts`).
 *
 * What each case reads back is what a player would see: a row gone from a list, a row back at
 * its place, a detail screen that has left. A restore is asserted against its *neighbours*
 * (`id DESC`, never the top of the feed), because "it came back somewhere" would also pass for
 * a listing pinned above everything newer.
 *
 * What this cannot tell you: the mock transport answers every read from its own fixtures, so
 * Messages, which applies a decision by reading again, cannot show a bubble leave here — the
 * mock still holds the message. That case asserts the re-read instead. Nothing here reaches a
 * server or FiveM's CEF 103; the server half is `moderationPush.test.ts`.
 */

type Payload = { service: string; id: unknown; action: unknown; parent_id?: unknown };

const pushModeration = (page: Page, app: string, payload: Payload) =>
  page.evaluate(
    ({ app, payload }) =>
      (
        window as unknown as { pushAppEvent: (a: string, e: string, p: object) => void }
      ).pushAppEvent(app, 'moderation', payload),
    { app, payload }
  );

const hide = (page: Page, app: string, service: string, id: number, parent: number | null = null) =>
  pushModeration(page, app, { service, id, action: 'hidden', parent_id: parent });

const restore = (
  page: Page,
  app: string,
  service: string,
  id: number,
  parent: number | null = null
) => pushModeration(page, app, { service, id, action: 'restored', parent_id: parent });

const calls = (page: Page, event: string) =>
  page.evaluate(
    (name) => (window.mockCalls ?? []).filter((call) => call.event === name).length,
    event
  );

test.describe('Messages', () => {
  test('a decision about the open thread reads it again; one about another thread does not', async ({
    page
  }) => {
    await page.goto('/?app=messages');
    await expect(page.locator('h1', { hasText: 'Messages' })).toBeVisible();
    // Trevor Philips is conversation 3 (`conversationTitles` in `nui/mocks/data.ts`).
    await page.locator('[role="button"]').filter({ hasText: 'Trevor' }).first().click();
    await expect(page.locator('#messages-container')).toBeVisible();
    await expect.poll(() => calls(page, 'messages:get')).toBeGreaterThan(0);
    const settled = await calls(page, 'messages:get');

    // A thread that is not on screen: its inbox preview is read again, the open thread is not.
    const inbox = await calls(page, 'conversations:get');
    await hide(page, 'messages', 'messages', 2001, 2);
    await expect.poll(() => calls(page, 'conversations:get')).toBeGreaterThan(inbox);
    expect(await calls(page, 'messages:get')).toBe(settled);

    // The thread on screen: the newest page of it is read again, for a takedown and a restore.
    await hide(page, 'messages', 'messages', 3001, 3);
    await expect.poll(() => calls(page, 'messages:get')).toBe(settled + 1);
    await restore(page, 'messages', 'messages', 3001, 3);
    await expect.poll(() => calls(page, 'messages:get')).toBe(settled + 2);
  });
});

test.describe('Snatchr', () => {
  test.beforeEach(async ({ page }) => {
    await seedHomeGrid(page, ['marketplace']);
    await page.goto('/');
    await page.getByRole('button', { name: /Snatchr/ }).click();
    await expect(page.locator('h1', { hasText: 'Snatchr' })).toBeVisible();
  });

  const card = (page: Page, title: string) => page.locator('button', { hasText: title });
  const feedOrder = (page: Page) =>
    page.evaluate(() => {
      const wanted = ['Dirt Bike', 'Burner Phone'];
      const buttons = [...document.querySelectorAll('button')];
      return buttons
        .map((b) => ({ b, title: wanted.find((t) => b.textContent?.includes(t)) }))
        .filter((x): x is { b: HTMLButtonElement; title: string } => Boolean(x.title))
        .sort((a, b) => a.b.getBoundingClientRect().top - b.b.getBoundingClientRect().top)
        .map((x) => x.title);
    });

  test('a hidden listing leaves the feed and is restored to its sorted place', async ({ page }) => {
    await expect(card(page, 'Dirt Bike')).toBeVisible();
    await expect(card(page, 'Burner Phone')).toBeVisible();

    // Burner Phone is listing 2 and Dirt Bike listing 1: newest first puts 2 above 1.
    await hide(page, 'marketplace', 'marketplace', 2);
    await expect(card(page, 'Burner Phone')).toHaveCount(0);
    await expect(card(page, 'Dirt Bike')).toBeVisible();

    await restore(page, 'marketplace', 'marketplace', 2);
    await expect(card(page, 'Burner Phone')).toBeVisible();
    await expect.poll(() => feedOrder(page)).toEqual(['Burner Phone', 'Dirt Bike']);

    // The other way round: the older one comes back *below* the newer, not on top of it.
    await hide(page, 'marketplace', 'marketplace', 1);
    await expect(card(page, 'Dirt Bike')).toHaveCount(0);
    await restore(page, 'marketplace', 'marketplace', 1);
    await expect(card(page, 'Dirt Bike')).toBeVisible();
    await expect.poll(() => feedOrder(page)).toEqual(['Burner Phone', 'Dirt Bike']);
  });

  test('an open detail screen goes back to the feed when its listing is taken down', async ({
    page
  }) => {
    await card(page, 'Burner Phone').click();
    await expect(page.getByText('Clean, no questions.')).toBeVisible();

    // Another listing's takedown leaves it alone.
    await hide(page, 'marketplace', 'marketplace', 1);
    await expect(page.getByText('Clean, no questions.')).toBeVisible();

    await hide(page, 'marketplace', 'marketplace', 2);
    await expect(page.getByText('Clean, no questions.')).toHaveCount(0);
    await expect(page.getByPlaceholder('Search listings')).toBeVisible();
  });

  test('a malformed or foreign payload changes nothing', async ({ page }) => {
    await expect(card(page, 'Dirt Bike')).toBeVisible();
    const malformed: Payload[] = [
      { service: 'marketplace', id: 'one', action: 'hidden' },
      { service: 'marketplace', id: 1.5, action: 'hidden' },
      { service: 'marketplace', id: 1, action: 'deleted' },
      { service: 'marketplace', id: -1, action: 'hidden' },
      { service: 'glimpse', id: 1, action: 'hidden' },
      { service: 'marketplace', action: 'hidden' } as Payload
    ];
    for (const payload of malformed) await pushModeration(page, 'marketplace', payload);
    await pushModeration(page, 'marketplace', null as unknown as Payload);
    // A real decision sent afterwards proves the subscription is alive and in order, so the
    // absences above are not just a dead handler.
    await hide(page, 'marketplace', 'marketplace', 1);
    await expect(card(page, 'Dirt Bike')).toHaveCount(0);
    await expect(card(page, 'Burner Phone')).toBeVisible();
  });
});

test.describe('Blabber', () => {
  test.beforeEach(async ({ page }) => {
    await seedHomeGrid(page, ['store']);
    await page.goto('/');
    await installAddOn(page, 'Blabber');
    await page.getByRole('button', { name: /Blabber/ }).click();
    await dismissToasts(page);
  });

  const rows = (frame: FrameLocator) => ({
    traffic: frame.getByText('traffic on the interstate'),
    anyone: frame.getByText('anyone up?'),
    first: frame.getByText('first', { exact: true })
  });
  const y = async (loc: ReturnType<FrameLocator['getByText']>) =>
    (await loc.first().boundingBox())?.y ?? Number.NaN;

  test('a hidden blab leaves the feed and is restored between its neighbours', async ({ page }) => {
    const frame = addOnFrame(page, 'blabber');
    const r = rows(frame);
    await expect(r.traffic).toBeVisible();
    await expect(r.anyone).toBeVisible();
    await expect(r.first).toBeVisible();

    // Blab 2 sits between 3 above and 1 below.
    await hide(page, 'blabber', 'blabber', 2);
    await expect(r.anyone).toHaveCount(0);
    await expect(r.traffic).toBeVisible();
    await expect(r.first).toBeVisible();

    await restore(page, 'blabber', 'blabber', 2);
    await expect(r.anyone).toBeVisible();
    await expect.poll(async () => (await y(r.traffic)) < (await y(r.anyone))).toBe(true);
    await expect.poll(async () => (await y(r.anyone)) < (await y(r.first))).toBe(true);
  });
});

test.describe('Glimpse', () => {
  test.beforeEach(async ({ page }) => {
    await seedHomeGrid(page, ['store', 'admin']);
    await page.goto('/');
    await installAddOn(page, 'Glimpse');
    await page.getByRole('button', { name: /Glimpse/ }).click();
    await dismissToasts(page);
  });

  const feedIds = (frame: FrameLocator) =>
    frame
      .getByTestId('glimpse-post')
      .evaluateAll((els) => els.map((el) => el.getAttribute('data-post-id')));

  test('a hidden post leaves the feed and is restored at its id-descending place', async ({
    page
  }) => {
    const frame = addOnFrame(page, 'glimpse');
    await expect(frame.getByTestId('glimpse-post')).toHaveCount(12);
    const all = Array.from({ length: 12 }, (_, i) => String(12 - i));

    await hide(page, 'glimpse', 'glimpse', 6);
    await expect.poll(() => feedIds(frame)).toEqual(all.filter((id) => id !== '6'));

    await restore(page, 'glimpse', 'glimpse', 6);
    await expect.poll(() => feedIds(frame)).toEqual(all);
  });

  test('a malformed payload changes nothing', async ({ page }) => {
    const frame = addOnFrame(page, 'glimpse');
    await expect(frame.getByTestId('glimpse-post')).toHaveCount(12);
    await pushModeration(page, 'glimpse', { service: 'glimpse', id: 'x', action: 'hidden' });
    await pushModeration(page, 'glimpse', { service: 'glimpse', id: 6, action: 'vanished' });
    await pushModeration(page, 'glimpse', { service: 'blabber', id: 6, action: 'hidden' });
    await hide(page, 'glimpse', 'glimpse', 12);
    await expect(frame.getByTestId('glimpse-post')).toHaveCount(11);
    await expect(frame.locator('[data-post-id="6"]')).toHaveCount(1);
  });
});

test.describe('Dark Chat', () => {
  test.beforeEach(async ({ page }) => {
    await seedHomeGrid(page, ['store', 'admin']);
    await page.goto('/');
    await installAddOn(page, 'Dark Chat');
    await page.getByRole('button', { name: /Dark Chat/ }).click();
    await dismissToasts(page);
  });

  test('a hidden message leaves the open channel and a restore brings it back', async ({
    page
  }) => {
    const frame = addOnFrame(page, 'darkchat');
    await frame.getByTestId('darkchat-channel').filter({ hasText: 'Night Market' }).click();
    const messages = frame.getByTestId('darkchat-message');
    await expect(messages).toHaveCount(4);
    const ids = await messages.evaluateAll((els) =>
      els.map((el) => el.getAttribute('data-message-id'))
    );
    const victim = Number(ids[1]);
    // Night Market is channel 1 (`mockDarkchatChannels`). A takedown drops the row where it is
    // held; a restore reads the open channel again, and the mock still holds the message.
    await hide(page, 'darkchat', 'darkchat_messages', victim, 1);
    await expect(messages).toHaveCount(3);
    await expect(frame.locator(`[data-message-id="${victim}"]`)).toHaveCount(0);

    await restore(page, 'darkchat', 'darkchat_messages', victim, 1);
    await expect(messages).toHaveCount(4);
    await expect(frame.locator(`[data-message-id="${victim}"]`)).toHaveCount(1);
  });

  test('a moderator removes a reported message in Admin, it leaves the channel, and Undo brings it back', async ({
    page
  }) => {
    const frame = addOnFrame(page, 'darkchat');
    await frame.getByTestId('darkchat-channel').filter({ hasText: 'Night Market' }).click();
    const messages = frame.getByTestId('darkchat-message');
    await expect(messages).toHaveCount(4);
    const reported = frame.locator('[data-testid="darkchat-message"][data-message-id="1"]');

    // File a report on somebody else's message (the mock queues it with the thread's channel as
    // the decision's `parent_id`), the way a player does.
    await reported.getByRole('button', { name: 'Report message' }).click();
    await expect(frame.locator('text=Report content')).toBeVisible();
    await frame.getByRole('button', { name: 'Report', exact: true }).click();
    await expect(page.getByText('Report sent for review')).toBeVisible();

    const goHome = () => page.locator("button[aria-label='Return to home screen']").click();
    const openAdmin = async () => {
      await goHome();
      await page.getByRole('button', { name: /Admin/i }).first().click();
      await expect(page.locator('h1', { hasText: 'Admin' })).toBeVisible();
    };
    const backToDarkChat = async () => {
      await goHome();
      await page.getByRole('button', { name: /Dark Chat/ }).click();
      await dismissToasts(page);
    };

    // The seeded report and this one: ours is the second card. Take it down.
    await openAdmin();
    const remove = page.getByRole('button', { name: 'Remove for everyone' });
    await expect(remove).toHaveCount(2);
    await remove.last().click();
    await page.getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(remove).toHaveCount(1);

    // Read while Admin is still on screen: the resident frame is only hidden, and coming back
    // to Dark Chat reloads its channel, which the mock answers with every message, so the
    // takedown is only visible before that.
    await expect(messages).toHaveCount(3);
    await expect(reported).toHaveCount(0);
    await backToDarkChat();

    // Undo it from History: the push reads the open channel again and the message returns.
    await openAdmin();
    await page.getByRole('button', { name: 'History', exact: true }).click();
    await page.getByRole('button', { name: 'Undo' }).first().click();
    await expect(page.getByText('Reopened')).toBeVisible();

    await expect(messages).toHaveCount(4);
    await expect(reported).toHaveCount(1);
  });

  test('a decision about another channel leaves the open one alone', async ({ page }) => {
    const frame = addOnFrame(page, 'darkchat');
    await frame.getByTestId('darkchat-channel').filter({ hasText: 'Night Market' }).click();
    const messages = frame.getByTestId('darkchat-message');
    await expect(messages).toHaveCount(4);
    const ids = await messages.evaluateAll((els) =>
      els.map((el) => el.getAttribute('data-message-id'))
    );
    await hide(page, 'darkchat', 'darkchat_messages', Number(ids[0]), 99);
    await hide(page, 'darkchat', 'darkchat_messages', Number(ids[1]), 1);
    await expect(messages).toHaveCount(3);
    await expect(frame.locator(`[data-message-id="${ids[0]}"]`)).toHaveCount(1);
  });
});

test.describe('Spark', () => {
  test.beforeEach(async ({ page }) => {
    await seedHomeGrid(page, ['store', 'admin']);
    await page.goto('/');
    await installAddOn(page, 'Spark');
    await page.getByRole('button', { name: /Spark/ }).click();
    await dismissToasts(page);
  });

  const card = (frame: FrameLocator, id: number) =>
    frame.locator(`[data-testid="spark-card"][data-profile-id="${id}"]`);

  const optInToDeck = async (frame: FrameLocator) => {
    await expect(frame.getByTestId('spark-editor')).toBeVisible();
    await frame.getByTestId('spark-name').fill('Ada');
    await frame.getByTestId('spark-age').fill('29');
    await frame.getByTestId('spark-bio').fill('Night shifts and good coffee.');
    await frame.getByTestId('spark-add-photo').click();
    const picker = frame.getByRole('dialog', { name: 'Choose photos' });
    await expect(picker).toBeVisible();
    await picker.locator('.grid button').first().click();
    await picker.getByRole('button', { name: /^Done/ }).click();
    await expect(picker).toHaveCount(0);
    await frame.getByTestId('spark-save').click();
    await expect(frame.getByTestId('spark-editor')).toHaveCount(0);
    await expect(card(frame, 3)).toBeVisible();
  };

  test('a hidden profile leaves the deck, and the next one is dealt', async ({ page }) => {
    const frame = addOnFrame(page, 'spark');
    await optInToDeck(frame);

    // Maya is the top card (profile 3), Jordan (2) is next.
    await hide(page, 'spark', 'spark', 3);
    await expect(card(frame, 3)).toHaveCount(0);
    await expect(card(frame, 2)).toBeVisible();
  });
});
