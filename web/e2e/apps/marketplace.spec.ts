import { test, expect, type Page } from '../support/test';
import { seedHomeGrid } from '../support/homeGrid';

/**
 * Snatchr, end to end against the browser mock (MICA-59).
 *
 * `core: true`, so unlike Hodlr and Snek there is no Store install to walk: the app ships
 * with the phone and runs in-process, which is also why every locator here is page-level
 * rather than reaching into an add-on's iframe. It is absent from the dock, though, so the
 * home grid is seeded with it (MICA-5 left the real grid empty).
 *
 * Its four screens each have a component test already. What none of them can reach is the
 * navigation between them and the store both sides share — a listing posted on the create
 * screen appearing in the feed and in My Listings, and a status written from My Listings
 * being reflected back in the row. That is what this drives.
 *
 * Fixtures: `mockListings` in `web/src/nui/mocks/data.ts` — Dirt Bike (4500) and Burner
 * Phone (150), both active.
 */
test.describe('Snatchr', () => {
  test.beforeEach(async ({ page }) => {
    await seedHomeGrid(page, ['marketplace']);
    await page.goto('/');
    // The manifest id is `marketplace`; the display name is Snatchr, and the launcher
    // label is what a player clicks.
    await page.getByRole('button', { name: /Snatchr/ }).click();
    await expect(page.locator('h1', { hasText: 'Snatchr' })).toBeVisible();
  });

  const listingCard = (page: import('@playwright/test').Page, title: string) =>
    page.locator('button', { hasText: title });

  test('browses the feed, narrows it by search, and opens a listing', async ({ page }) => {
    await expect(listingCard(page, 'Dirt Bike')).toBeVisible();
    await expect(listingCard(page, 'Burner Phone')).toBeVisible();

    /**
     * The search is debounced by 300ms and answered by `marketplace:search`, which filters
     * on title *and* description — so a query that only matches a description is what
     * proves the request reached the mock rather than the input filtering rows locally.
     * "no questions" appears in Burner Phone's description and nowhere in its title.
     *
     * No sleep for the debounce: the assertions below retry until the results land, which
     * is the same condition without the race (MICA-34).
     */
    await page.getByPlaceholder('Search listings').fill('no questions');
    await expect(listingCard(page, 'Dirt Bike')).toHaveCount(0);
    await expect(listingCard(page, 'Burner Phone')).toBeVisible();

    await listingCard(page, 'Burner Phone').click();

    // The detail screen is a second read (`marketplace:view`), not a projection of the feed
    // row: the description and the seller's phone only exist on this response.
    await expect(page.getByText('Clean, no questions.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Call' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Text' })).toBeVisible();
  });

  test('posts a listing, caps its photos at four, and closes it off My Listings', async ({
    page
  }) => {
    await page.getByRole('button', { name: 'Create listing' }).click();

    await page.getByPlaceholder('Title').fill('Sandy Shores Trailer');
    await page.getByPlaceholder('Price').fill('7500');
    await page.getByPlaceholder('Description').fill('Off grid, no neighbours.');

    /**
     * The four-photo cap, end to end. `CreateListing.test.ts` asserts the guard on the
     * component; this drives the picker a player actually taps, and the counter on the
     * button is the only thing that tells them the fifth tap did nothing. The gallery mock
     * holds 24 items, so there is a fifth to tap.
     */
    await page.getByRole('button', { name: /Add photos/ }).click();
    const picker = page.locator('div.z-30', { has: page.getByRole('button', { name: 'Done' }) });
    const photos = picker.locator('button.aspect-square');
    for (let i = 0; i < 5; i += 1) await photos.nth(i).click();
    await expect(page.getByRole('button', { name: 'Add photos (4/4)' })).toBeVisible();
    await page.getByRole('button', { name: 'Done' }).click();

    await page.getByRole('button', { name: 'Post' }).click();

    // Posting lands on the new listing's own detail screen, which is a fresh `view` read of
    // the id the create returned — so this is the row as the server now holds it, not the
    // form's own state echoed back.
    await expect(page.getByText('Sandy Shores Trailer')).toBeVisible();
    await expect(page.getByText('Off grid, no neighbours.')).toBeVisible();

    await page.getByRole('button', { name: 'Go back' }).click();
    await expect(listingCard(page, 'Sandy Shores Trailer')).toBeVisible();

    await page.getByRole('button', { name: 'My Listings' }).click();
    const mine = page.locator('li', { hasText: 'Sandy Shores Trailer' });
    await expect(mine).toContainText('$7,500.00 · active');

    // Closing is the one thing a seller can do to a live listing (MICA-521): a sale is a
    // buyer's `buy`, so there is no "Mark Sold" to press any more.
    await expect(mine.getByRole('button', { name: 'Mark Sold' })).toHaveCount(0);
    await mine.getByTestId('marketplace-close-listing').click();

    // The status the row reports, and the disappearance of the action with it — a closed
    // listing has nothing left to do to it, and both halves come from the same write.
    await expect(mine).toContainText('$7,500.00 · removed');
    await expect(mine.getByTestId('marketplace-close-listing')).toHaveCount(0);

    // The seeded listing closes the same way.
    const dirtBike = page.locator('li', { hasText: 'Dirt Bike' });
    await dirtBike.getByTestId('marketplace-close-listing').click();
    await expect(dirtBike).toContainText('$4,500.00 · removed');
  });
});

/**
 * Buying a listing (MICA-521), end to end against the browser mock.
 *
 * The mock's `marketplace:buy` plays the server's refusal order and takes the price from the
 * same mock bank balance Bank reads, so the proof that money moved is Bank's own screen, not
 * Snatchr's. Mock state is page-scoped: every test starts at 12,450 with nothing bought.
 *
 * Fixtures: Burner Phone ($150, someone else's), Vintage Yacht ($50,000, above the balance)
 * and Dirt Bike ($4,500, this player's own).
 */
test.describe('Snatchr buy', () => {
  test.beforeEach(async ({ page }) => {
    await seedHomeGrid(page, ['marketplace', 'bank']);
    await page.goto('/');
    await page.getByRole('button', { name: /Snatchr/ }).click();
    await expect(page.locator('h1', { hasText: 'Snatchr' })).toBeVisible();
  });

  const open = async (page: Page, title: string) => {
    await page.locator('button', { hasText: title }).click();
    // The detail read has landed once the seller's contact buttons exist.
    await expect(page.getByRole('button', { name: 'Call' })).toBeVisible();
  };

  const confirmDialog = (page: Page, title: string) =>
    page.getByRole('dialog', { name: `Buy ${title}?` });

  /** Home, then Bank: the balance card is what a player checks after paying. */
  const openBank = async (page: Page) => {
    await page.locator("button[aria-label='Return to home screen']").click();
    await page.getByRole('button', { name: /Bank/ }).filter({ visible: true }).first().click();
    await expect(page.locator('h1', { hasText: 'Bank' })).toBeVisible();
  };

  const visibleText = (page: Page, text: string) =>
    page.getByText(text, { exact: true }).filter({ visible: true });

  test('a confirmed buy marks the listing sold and takes exactly the price from Bank', async ({
    page
  }) => {
    await open(page, 'Burner Phone');
    await expect(page.getByTestId('marketplace-buy')).toHaveText('Buy for $150.00');
    await page.getByTestId('marketplace-buy').click();

    const dialog = confirmDialog(page, 'Burner Phone');
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Pay $150.00' }).click();

    await expect(page.getByText('You bought Burner Phone').first()).toBeVisible();
    await expect(page.getByTestId('marketplace-listing-sold')).toBeVisible();
    // Sold, so there is nothing left to offer: the button goes with the status.
    await expect(page.getByTestId('marketplace-buy')).toHaveCount(0);
    await expect(dialog).toHaveCount(0);

    await openBank(page);
    // 12,450 − 150, and the history line the debit wrote.
    await expect(visibleText(page, '$12,300.00')).toBeVisible();
    await expect(visibleText(page, 'Snatchr')).toBeVisible();
  });

  test('cancelling the confirm moves nothing', async ({ page }) => {
    await open(page, 'Burner Phone');
    await page.getByTestId('marketplace-buy').click();

    const dialog = confirmDialog(page, 'Burner Phone');
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();

    await expect(dialog).toHaveCount(0);
    await expect(page.getByTestId('marketplace-buy')).toBeVisible();
    await expect(page.getByTestId('marketplace-listing-sold')).toHaveCount(0);

    await openBank(page);
    await expect(visibleText(page, '$12,450.00')).toBeVisible();
    await expect(visibleText(page, 'Snatchr')).toHaveCount(0);
  });

  test('a buy the balance cannot cover is refused and leaves everything as it was', async ({
    page
  }) => {
    await open(page, 'Vintage Yacht');
    await expect(page.getByTestId('marketplace-buy')).toHaveText('Buy for $50,000.00');
    await page.getByTestId('marketplace-buy').click();
    await confirmDialog(page, 'Vintage Yacht')
      .getByRole('button', { name: 'Pay $50,000.00' })
      .click();

    await expect(page.getByText('Not enough money in your bank account.').first()).toBeVisible();
    await expect(page.getByText('You bought Vintage Yacht')).toHaveCount(0);
    await expect(page.getByTestId('marketplace-listing-sold')).toHaveCount(0);
    // Still on offer: a refusal is not a sale.
    await expect(page.getByTestId('marketplace-buy')).toBeVisible();

    await openBank(page);
    await expect(visibleText(page, '$12,450.00')).toBeVisible();
    await expect(visibleText(page, 'Snatchr')).toHaveCount(0);
  });

  test("a player's own listing offers no Buy button", async ({ page }) => {
    await open(page, 'Dirt Bike');
    // The detail has loaded (`open` waited on Call), so this absence is a decision the
    // screen made, not a screen still loading.
    await expect(page.getByText('Runs great, needs a new chain.')).toBeVisible();
    await expect(page.getByTestId('marketplace-buy')).toHaveCount(0);
  });
});
