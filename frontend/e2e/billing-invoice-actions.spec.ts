import { expect, test, type Page } from "@playwright/test";

const invoices = [
  {
    id: 41,
    invoice_no: "INV-OPEN",
    amount: 100,
    tax: 0,
    total: 100,
    currency: "BDT",
    status: "issued",
    description: "Open invoice",
    created_at: "2025-01-01T10:00:00",
    due_date: "2025-02-01",
  },
  {
    id: 42,
    invoice_no: "INV-PAID",
    amount: 200,
    tax: 0,
    total: 200,
    currency: "BDT",
    status: "paid",
    description: "Paid invoice",
    created_at: "2025-01-01T10:00:00",
    due_date: "2025-02-01",
  },
];

async function mockBillingPage(
  page: Page,
  roleName: string
) {
  await page.addInitScript(() => {
    document.cookie = "token=billing-invoice-test-token; path=/";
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
        username: "billing-tester",
        name: "Billing Tester",
        email: "billing@example.com",
        status: "Active",
        selected_house_id: 10,
        houses: [{ id: 10, name: "Billing House", code: "BILL", is_active: true }],
        roles: [
          {
            id: 1,
            name: roleName,
            permissions: [{ name: "billing.view" }],
          },
        ],
      },
    })
  );
  await page.route("**/api/settings/brand", (route) =>
    route.fulfill({
      json: { app_name: "OrangeFlow", logo: null, favicon: null },
    })
  );
  await page.route("**/api/houses/accessible", (route) =>
    route.fulfill({
      json: [{ id: 10, name: "Billing House", code: "BILL", is_active: true }],
    })
  );
  await page.route("**/api/v1/billing/invoices", (route) =>
    route.fulfill({
      json: {
        success: true,
        data: invoices,
        pagination: {
          page: 1,
          per_page: 20,
          total: invoices.length,
          total_pages: 1,
          has_next: false,
          has_prev: false,
        },
      },
    })
  );
  await page.route("**/api/v1/billing/payments", (route) =>
    route.fulfill({
      json: { success: true, data: [], pagination: {} },
    })
  );
  await page.route("**/api/v1/billing/payment-methods", (route) =>
    route.fulfill({ json: { data: [] } })
  );
  await page.route("**/api/v1/billing/overview", (route) =>
    route.fulfill({ json: { data: null } })
  );
  await page.route("**/api/v1/subscription/current", (route) =>
    route.fulfill({ json: null })
  );
  await page.goto("/billing");
  await expect(page.getByRole("table").getByText("INV-OPEN")).toBeVisible();
}

test("Super Admin can reject open invoices but not paid invoices", async ({
  page,
}) => {
  await mockBillingPage(page, "Super Admin");

  const paidRow = page.getByRole("row").filter({ hasText: "INV-PAID" });
  await expect(paidRow.getByRole("button", { name: "Reject invoice" })).toHaveCount(0);
  await expect(paidRow.getByRole("button", { name: "Delete invoice" })).toHaveCount(0);

  const rejectRequest = page.waitForRequest(
    (request) =>
      request.method() === "POST" &&
      new URL(request.url()).pathname.endsWith("/billing/invoices/41/reject")
  );
  await page.getByRole("button", { name: "Reject invoice" }).click();
  await page.getByRole("button", { name: "Reject invoice" }).last().click();
  await rejectRequest;

  await page.setViewportSize({ width: 375, height: 812 });
  await page.getByRole("button", { name: /INV-OPEN/ }).click();
  await expect(page.getByRole("button", { name: "Delete invoice" })).toBeVisible();
});

test("tenant Admin does not see invoice delete or reject actions", async ({
  page,
}) => {
  await mockBillingPage(page, "Admin");

  await expect(
    page.getByRole("button", { name: "Reject invoice" })
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Delete invoice" })
  ).toHaveCount(0);
});
