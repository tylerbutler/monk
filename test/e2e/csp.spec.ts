import { test, expect } from "@playwright/test";
import { cspViolations, recordCspViolations } from "./csp";

test("opens a room and prepares the QR download under the content security policy", async ({ page, context }) => {
  await recordCspViolations(context);
  const response = await page.goto("/");
  expect(response?.headers()["content-security-policy"]).toContain("default-src 'self'");
  await page.getByRole("button", { name: "Create room", exact: true }).click();
  await expect(page.locator("#invite-qr").getByRole("link", { name: "Download QR code", exact: true })).toBeVisible();
  // Blocked icons, styles, scripts, or eval each report a violation.
  expect(await cspViolations(page)).toEqual([]);
});
