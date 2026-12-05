// Configuration (ARCHITECTURE §13). Env-driven, no config file in the skeleton.
export interface Config {
  host: string;
  port: number;
  /** base URL devices use to reach the stub MDM (and shown in enroll profile) */
  publicUrl: string;
  dbPath: string;
  blobDir: string;
  maxConcurrentOutbound: number;
  /** DDM FullReport period in ms (accelerated clock for simulation; real is ~24h) */
  ddmFullReportMs: number;
  /** allow http:// MDM URLs (real devices require https; simulator + local stub need this) */
  allowInsecureMdmUrl: boolean;
  /** skip TLS verification for outbound MDM connections (local servers) */
  tlsInsecure: boolean;
  stubMdmEnabled: boolean;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const port = Number(env.PORT ?? 8787);
  const host = env.HOST ?? "127.0.0.1";
  return {
    host,
    port,
    publicUrl: env.SIM_PUBLIC_URL ?? `http://${host}:${port}`,
    dbPath: env.SIM_DB ?? "data/simulator.db",
    blobDir: env.SIM_BLOB_DIR ?? "data/blobs",
    maxConcurrentOutbound: Number(env.SIM_MAX_OUTBOUND ?? 32),
    ddmFullReportMs: Number(env.SIM_DDM_FULL_REPORT_MS ?? 24 * 60 * 60 * 1000),
    allowInsecureMdmUrl: env.SIM_ALLOW_HTTP_MDM !== "0",
    tlsInsecure: env.SIM_TLS_INSECURE === "1",
    stubMdmEnabled: env.SIM_STUB_MDM !== "0",
  };
}
