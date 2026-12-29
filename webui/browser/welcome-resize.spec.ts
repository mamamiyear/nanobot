import { expect, test } from "@playwright/test";

test.describe("mobile new chat", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test("keeps the composer visible as browser controls and the keyboard change the visual viewport", async ({ page }) => {
    await page.route("**/api/commands", route => route.fulfill({ json: { commands: [] } }));
    await page.goto("/browser/fixture.html?case=new-chat-skeleton");
    const draft = page.getByRole("textbox");
    const dock = page.getByTestId("thread-composer-dock");
    await draft.waitFor();
    await page.evaluate(() => document.fonts.ready);
    const bottom = () => dock.evaluate(el => el.getBoundingClientRect().bottom);
    const gap = page.viewportSize()!.height - await bottom();
    expect(gap).toBeGreaterThanOrEqual(0);

    // The layout viewport stays the same size while Safari changes the visible area.
    async function fit(height: number, offsetTop = 0) {
      await page.evaluate(({ height, offsetTop }) => {
        const viewport = window.visualViewport!;
        Object.defineProperties(viewport, {
          height: { configurable: true, value: height },
          offsetTop: { configurable: true, value: offsetTop },
        });
        viewport.dispatchEvent(new Event("resize"));
      }, { height, offsetTop });
      await expect.poll(async () => Math.abs(offsetTop + height - await bottom() - gap)).toBeLessThanOrEqual(1);
    }

    await fit(724);
    await fit(810);
    await draft.fill("中文草稿");
    await fit(396, 130);
    await fit(810);
    await expect(draft).toBeFocused();
    await expect(draft).toHaveValue("中文草稿");
  });
});

test("a new chat returns its focused draft to the same position after resizing", async ({ page }) => {
  const size = { width: 1270, height: 646 };
  await page.setViewportSize(size);
  await page.route("**/api/commands", route => route.fulfill({ json: { commands: [] } }));
  await page.goto("/browser/fixture.html?case=new-chat-skeleton");
  const draft = page.getByRole("textbox");
  await draft.fill("hi");
  await page.evaluate(() => document.fonts.ready);
  const composer = page.locator(".thread-composer-surface");
  const top = () => composer.evaluate(el => el.getBoundingClientRect().top);
  const initial = await top();

  for (let cycle = 0; cycle < 2; cycle++) {
    await page.setViewportSize({ ...size, height: 1040 });
    await expect.poll(top).toBeGreaterThan(initial);
    await page.setViewportSize(size);
    await expect.poll(top).toBe(initial);
    await expect(draft).toHaveValue("hi");
    await expect(draft).toBeFocused();
  }
});
