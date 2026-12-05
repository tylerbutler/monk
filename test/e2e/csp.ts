import type { BrowserContext, Page } from "@playwright/test";

declare global {
  interface Window { monkCspViolations: string[]; }
}

/** Records each Content-Security-Policy violation, so a test can require that there are none. */
export async function recordCspViolations(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    window.monkCspViolations = [];
    document.addEventListener("securitypolicyviolation", event => {
      window.monkCspViolations.push(`${event.effectiveDirective} ${event.blockedURI}`);
    });
  });
}

export function cspViolations(page: Page): Promise<string[]> {
  return page.evaluate(() => window.monkCspViolations);
}
