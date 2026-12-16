import { expect, test } from "@playwright/test";

test("shows route names and codes in the sales table and detail modal", async ({
  page,
}) => {
  await page.addInitScript(() => {
    document.cookie = "token=sales-test-token; path=/";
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
        username: "sales-tester",
        name: "Sales Tester",
        email: "sales@example.com",
        status: "Active",
        selected_house_id: 1,
        houses: [{ id: 1, name: "Test House", code: "TEST", is_active: true }],
        roles: [{ id: 1, name: "admin", permissions: [] }],
      },
    })
  );
  await page.route("**/api/settings/brand", (route) =>
    route.fulfill({
      json: { app_name: "OrangeFlow", logo: null, favicon: null },
    })
  );
  await page.route(/\/api\/v1\/sales(?:\?.*)?$/, (route) =>
    route.fulfill({
      json: {
        success: true,
        data: [
          {
            id: 1,
            sale_no: "SAL-2026-000001",
            status: "draft",
            business_date: "2026-12-16",
            employee_id: 1,
            employee_name: "Test Employee",
            dms_code: "EMP001",
            retailer_id: 1,
            retailer_name: "Retailer Should Not Display",
            retailer_code: "RET001",
            route: "TEST_ROUTE001",
            route_name: "Demo Route",
            payment_status: "cash",
            total_quantity: 2,
            total_amount: 40,
            paid_amount: 40,
            itopup_sold: 0,
            itopup_returned: 0,
            notes: "Sales note",
            lines: [
              {
                id: 1,
                product_id: 1,
                product_name: "Test Product",
                quantity: 2,
                unit_price: 20,
                total_amount: 40,
                payment_status: "cash",
              },
            ],
          },
        ],
        pagination: {
          page: 1,
          per_page: 20,
          total: 1,
          total_pages: 1,
          has_next: false,
          has_prev: false,
        },
      },
    })
  );

  await page.goto("/sales");

  await expect(page.getByRole("columnheader", { name: "Route" })).toBeVisible();
  await expect(page.getByRole("columnheader", { name: "Retailer" })).toHaveCount(0);
  await expect(page.getByText("Demo Route")).toBeVisible();
  await expect(page.getByText("TEST_ROUTE001")).toBeVisible();
  await page.getByRole("button", { name: "View" }).click();

  const dialog = page.getByRole("dialog", { name: "Sale details" });
  await expect(dialog.getByRole("table")).toHaveCount(2);
  const detailsTable = dialog.getByRole("table").first();
  await expect(
    detailsTable.getByRole("row", { name: "Employee Test Employee" })
  ).toBeVisible();
  await expect(detailsTable.getByRole("row", { name: "DMS code EMP001" })).toBeVisible();
  await expect(dialog.getByText("Demo Route")).toBeVisible();
  await expect(dialog.getByText("TEST_ROUTE001")).toBeVisible();
  await expect(dialog.getByText("Retailer Should Not Display")).toHaveCount(0);
  await expect(dialog.getByText("Sales note")).toBeVisible();

  await page.setViewportSize({ width: 375, height: 900 });
  await dialog.getByRole("button", { name: "Close" }).click();
  const mobileRow = page
    .locator("button[aria-expanded]")
    .filter({ hasText: "SAL-2026-000001" });
  await mobileRow.click();
  await expect(page.getByText("Route name")).toBeVisible();
  await expect(page.getByText("TEST_ROUTE001").last()).toBeVisible();
  await page.getByRole("button", { name: "View" }).click();
  await expect(dialog).toBeVisible();

  for (const width of [375, 768, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    const hasHorizontalOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth
    );
    expect(hasHorizontalOverflow).toBe(false);
  }

  await dialog.getByRole("button", { name: "Close" }).click();
  await page.getByRole("button", { name: "EN", exact: true }).click();
  await page.getByRole("button", { name: /Bengali/ }).click();
  await expect(page.getByRole("columnheader", { name: "রুট" })).toBeVisible();
  await page.getByRole("button", { name: "দেখুন" }).click();
  const bengaliDialog = page.getByRole("dialog");
  await expect(bengaliDialog.getByText("রুটের নাম")).toBeVisible();
  await expect(bengaliDialog.getByText("রুট কোড")).toBeVisible();
});
