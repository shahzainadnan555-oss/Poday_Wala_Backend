/** Types for scripts/lib/test-db.mjs (so TypeScript test setup files can import it). */
export declare const BACKEND_ROOT: string;
export declare function testDbName(): string;
export declare function testDatabaseUrl(): string;
export declare function maintenanceDatabaseUrl(): string;
export declare function schemaHash(): string;
export declare function ensureTestDatabase(options?: {
  ifChanged?: boolean;
  log?: (message: string) => void;
}): Promise<{ database: string; created: boolean; pushed: boolean }>;
