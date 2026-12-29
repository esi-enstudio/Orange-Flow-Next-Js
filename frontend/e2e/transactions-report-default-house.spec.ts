import { expect, test } from "@playwright/test";

test("loads the default transaction report for the assigned house", async ({
  page,
}) => {
  await page.addInitScript(() => {
    document.cookie = "token=transactions-report-test-token; path=/";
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
        username: "transactions-tester",
        name: "Transactions Tester",
        email: "transactions@example.com",
        status: "Active",
        selected_house_id: 17,
        houses: [
          { id: 17, name: "Assigned House", code: "ASSIGNED", is_active: true },
        ],
        roles: [{ id: 1, name: "admin", permissions: [] }],
      },
    })
  );
  await page.route("**/api/settings/brand", (route) =>
    route.fulfill({
      json: { app_name: "OrangeFlow", logo: null, favicon: null },
    })
  );

  const reportRequest = page.waitForRequest((request) => {
    const url = new URL(request.url());
    return (
      url.pathname.endsWith("/reports/transactions") &&
      url.searchParams.get("house_id") === "17"
    );
  });
  await page.route(/\/api\/reports\/transactions(?:\?.*)?$/, (route) =>
    route.fulfill({
      json: {
        success: true,
        house_id: 17,
        summary: {
          total_value: 100,
          total_records: 1,
          active_days: 1,
          active_retailers: 1,
          daily_average: 100,
        },
        trend: [],
        data: [
          {
            date: "2025-01-01",
            total_value: 100,
            record_count: 1,
            retailer_count: 1,
            retailers: [],
          },
        ],
        pagination: {
          page: 1,
          per_page: 15,
          total: 1,
          total_pages: 1,
          has_next: false,
          has_prev: false,
        },
        enabled_retailers: null,
      },
    })
  );

  await page.goto("/reports/transactions");

  const request = await reportRequest;
  expect(new URL(request.url()).searchParams.get("report_type")).toBe("C2C");
  await expect(
    page.getByRole("table").getByText("01 Jan 2025")
  ).toBeVisible();
});
