import { expect, test } from "@playwright/test";

test("expanding one house card does not resize its neighboring card", async ({
  page,
}) => {
  await page.addInitScript(() => {
    document.cookie = "token=houses-expansion-test-token; path=/";
  });

  await page.route("**/api/**", (route) =>
    route.fulfill({ json: { success: true, data: [] } })
  );
  await page.route("**/api/backend-ready", (route) =>
    route.fulfill({ json: { initialized: true } })
  );
  await page.route("**/api/auth/me", (route) =>
    route.fulfill({
      json: {
        id: 1,
        username: "houses-tester",
        name: "Houses Tester",
        email: "houses@example.com",
        status: "Active",
        selected_house_id: 1,
        houses: [{ id: 1, name: "House One", code: "ONE", is_active: true }],
        roles: [{ id: 1, name: "admin", permissions: [] }],
      },
    })
  );
  await page.route("**/api/settings/brand", (route) =>
    route.fulfill({
      json: { app_name: "OrangeFlow", logo: null, favicon: null },
    })
  );
  await page.route(/\/api\/houses\?/, (route) =>
    route.fulfill({
      json: {
        data: [
          {
            id: 1,
            name: "House One",
            code: "ONE",
            cluster: "Cluster One",
            region: "Region One",
            wh_region: "",
            district: "District One",
            email: "",
            address: "Address One",
            proprietor_name: "Owner One",
            proprietor_contact: "",
            poc_name: "Contact One",
            poc_mobile: "01000000001",
            lifting_date: "",
            latitude: "",
            longitude: "",
            bts_id: "",
            dms_user: "",
            dms_pass: "",
            dms_house_id: "",
            show_pull_button: false,
            is_active: true,
          },
          {
            id: 2,
            name: "House Two",
            code: "TWO",
            cluster: "Cluster Two",
            region: "Region Two",
            wh_region: "",
            district: "District Two",
            email: "",
            address: "Address Two",
            proprietor_name: "Owner Two",
            proprietor_contact: "",
            poc_name: "Contact Two",
            poc_mobile: "01000000002",
            lifting_date: "",
            latitude: "",
            longitude: "",
            bts_id: "",
            dms_user: "",
            dms_pass: "",
            dms_house_id: "",
            show_pull_button: false,
            is_active: true,
          },
        ],
      },
    })
  );

  await page.goto("/houses");

  const firstCard = page
    .getByRole("heading", { name: "House One" })
    .locator("xpath=ancestor::div[contains(@class, 'group')][1]");
  const secondCard = page
    .getByRole("heading", { name: "House Two" })
    .locator("xpath=ancestor::div[contains(@class, 'group')][1]");
  const secondCardHeightBefore = await secondCard.evaluate(
    (element) => element.getBoundingClientRect().height
  );

  await firstCard.getByRole("button").last().click();
  await expect(firstCard.getByText("Location Details")).toBeVisible();

  const secondCardHeightAfter = await secondCard.evaluate(
    (element) => element.getBoundingClientRect().height
  );
  expect(secondCardHeightAfter).toBeLessThanOrEqual(secondCardHeightBefore + 1);
});
