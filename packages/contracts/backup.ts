export interface BackupStatus {
  configured: boolean;
  mode: "same-server";
  state: "not_configured" | "unverified" | "running" | "succeeded" | "failed";
  lastStartedAt?: string;
  lastSuccessAt?: string;
  lastFailureAt?: string;
  lastError?: string;
  latestBundleName?: string;
  retention?: number;
  restore?: {
    checkedAt: string;
    status: "verified" | "failed";
    seconds: number;
    originalTablesVerified: number;
    personalKeysVerified: number;
  };
  stale: boolean;
}
