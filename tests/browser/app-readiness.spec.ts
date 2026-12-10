import { test, expect } from "./checker-fixture";

test("startup shows progress, then the library with no sign-in or access controls", async ({page}) => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/health", async route => { await held; await route.continue(); });
  await page.goto("/");
  await expect(page.getByRole("heading", {name: "Starting PAMAS…"})).toBeVisible();
  await expect(page.getByRole("status")).toContainText("Still starting", {timeout: 10_000});
  await expect(page.getByRole("heading", {name: "Your report templates"})).toHaveCount(0);
  release();
  await expect(page.getByRole("heading", {name: "Your report templates"})).toBeVisible();
  await expect(page.getByRole("link", {name: "Create new template"})).toBeVisible();
  await expect(page.getByText(/sign.?(in|out)|log.?in|manage access|local development/i)).toHaveCount(0);
});

test("a failed connection offers Try again and recovers", async ({page}) => {
  let available = false;
  await page.route("**/api/health", route => available
    ? route.continue()
    : route.fulfill({status: 503, json: {detail: "Service unavailable"}}));
  await page.goto("/");
  await expect(page.getByRole("heading", {name: "We couldn’t connect to PAMAS"})).toBeVisible();
  await expect(page.getByRole("heading", {name: "Your report templates"})).toHaveCount(0);
  available = true;
  await page.getByRole("button", {name: "Try again", exact: true}).click();
  await expect(page.getByRole("heading", {name: "Your report templates"})).toBeVisible();
});
