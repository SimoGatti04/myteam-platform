import { assertSafeIntegrationDatabaseUrl } from "./integration-database-safety.js";

assertSafeIntegrationDatabaseUrl(process.env.TEST_DATABASE_URL);
