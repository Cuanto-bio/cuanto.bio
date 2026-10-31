import { chromium, type FullConfig } from '@playwright/test';
import postgres from 'postgres';
import { seedProtocol, sessionCookie, teardownDid } from './fixtures.js';

const DB_URL = 'postgresql://cuanto:cuanto@localhost:5432/cuanto_test';
const DID = 'did:test:global-setup';
// Vite compiles on first request, so on a fresh CI runner the first page can
// take far longer than the 5s an assertion allows.
const WARM_UP_TIMEOUT_MS = 120_000;

// Pays for the dev server's cold compile here rather than in whichever browser
// test happens to run first. Signed in because the guard would otherwise send
// this to the sign-in page without ever compiling the /app routes.
async function warmUpDevServer(config: FullConfig, sql: postgres.Sql) {
  const { baseURL } = config.projects[0].use;
  await seedProtocol(sql, DID);
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ baseURL });
    await context.addCookies([await sessionCookie(DID)]);
    const page = await context.newPage();
    await page.goto('/app/log', { timeout: WARM_UP_TIMEOUT_MS });
    // Rendered only once the app has hydrated and read IndexedDB.
    await page
      .getByText(/nothing recorded/i)
      .waitFor({ timeout: WARM_UP_TIMEOUT_MS });
  } finally {
    await browser.close();
    await teardownDid(sql, DID);
  }
}

export default async function globalSetup(config: FullConfig) {
  const sql = postgres(DB_URL, { max: 1, connect_timeout: 3 });
  try {
    await sql`SELECT 1`;
  } catch {
    await sql.end();
    throw new Error(
      `Cannot connect to PostgreSQL at localhost:5432.\n` +
        `Is Docker running? Try: docker compose up -d`,
    );
  }
  try {
    await warmUpDevServer(config, sql);
  } finally {
    await sql.end();
  }
}
