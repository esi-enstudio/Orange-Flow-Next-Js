import { expect, test } from "@playwright/test";

test("shows a live countdown after a rate-limited login attempt", async ({
  page,
}) => {
  await page.route("**/api/settings/brand", (route) =>
    route.fulfill({ json: { logo: null } })
  );
  await page.route(/\/auth\/login(?:\?.*)?$/, (route) =>
    route.fulfill({
      status: 429,
      headers: {
        "Retry-After": "2",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Expose-Headers": "Retry-After",
      },
      json: {
        detail: "Too many login attempts. Please try again later.",
      },
    })
  );

  await page.goto("/login");
  await page.locator('input[type="text"]').fill("demo");
  await page.locator('input[type="password"]').fill("invalid");
  const submitButton = page.locator('form button[type="submit"]');
  await submitButton.click();

  const countdown = page.getByText("00:02");
  await expect(countdown).toBeVisible();
  await expect(submitButton).toBeDisabled();
  await expect(page.getByText("00:01")).toBeVisible({
    timeout: 3_000,
  });
  await expect(submitButton).toBeEnabled({ timeout: 3_000 });
});
