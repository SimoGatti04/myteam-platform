const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

/** Validates the connection target shape before destructive PostgreSQL integration tests start. */
export function assertSafeIntegrationDatabaseUrl(value: string | undefined): void {
  if (!value?.trim()) {
    throw new Error("TEST_DATABASE_URL is required for PostgreSQL integration tests");
  }

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("TEST_DATABASE_URL must be a valid PostgreSQL URL");
  }

  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new Error("TEST_DATABASE_URL must use the PostgreSQL protocol");
  }

  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!LOOPBACK_HOSTS.has(hostname)) {
    throw new Error("TEST_DATABASE_URL must target a loopback host");
  }

  let databaseName: string;
  try {
    databaseName = decodeURIComponent(url.pathname.slice(1));
  } catch {
    throw new Error("TEST_DATABASE_URL must name a valid *_test database");
  }
  if (!databaseName.endsWith("_test")) {
    throw new Error("TEST_DATABASE_URL database name must end in _test");
  }
}
