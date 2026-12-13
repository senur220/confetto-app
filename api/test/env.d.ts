/// <reference types="@cloudflare/vitest-plugin/types" />
declare namespace Cloudflare {
  interface Env {
    DB: D1Database;
    FILES: R2Bucket;
    ASSETS: Fetcher;
    ADMIN_KEY: string;
    RUNNER_KEY: string;
    VERIFIER_MODE: string;
    FIXTURE_PHOTOS: string;
    TEST_MIGRATIONS: import('cloudflare:test').D1Migration[];
  }
}
