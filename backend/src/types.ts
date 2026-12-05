/** 环境绑定与共享类型。 */

export interface Env {
  DB: D1Database;
  KV: KVNamespace;

  // vars
  KAI_CHANNEL: string;
  AGREEMENT_VERSION: string;
  TG_PROXY: string;
  INLINE_MAX_BYTES: string;
  CHUNK_BYTES: string;
  SYNC_QUOTA_BYTES: string;
  STORAGE_BACKEND?: string;
  RATE_LIMIT_OFF?: string;
  PW_PEPPER?: string;
  PBKDF2_ITER?: string;
  ADMIN_TOKEN?: string;
  ASSETS?: Fetcher;

  // secrets
  TG_BOT_TOKEN?: string;
  TG_CHAT_ID?: string;
  SYNC_PRIV_KEY_B64?: string;
  PROXY_KEY?: string;
  SESSION_PEPPER?: string;
  // 测试注入点
  __TG_FETCH?: typeof fetch;
}

/** 客户端 SyncSignature.V2_HMAC_KEY 必须与此一致（公开常量，仅作域分隔）。 */
export const V2_HMAC_KEY = "kai-sync-v2-hmac-2026";

export interface UserRow {
  id: string;
  email: string;
  pw_hash: string;
  pw_salt: string;
  agreement_version: string;
  banned: number;
  created_at: number;
}

export interface MembershipRow {
  user_id: string;
  plan: string;
  expires_at: number;
  updated_at: number;
}

export interface SyncManifestRow {
  user_id: string;
  kind: string;
  key: string;
  rev: number;
  deleted: number;
  total_size: number;
  chunk_size: number;
  chunk_count: number;
  sha256: string;
  chunks_json: string;
  inline_json: string;
  updated_at: number;
}

export interface ChunkRef {
  i: number;
  file_id: string;
  size: number;
  sha256: string;
}

export interface UserStorageRow {
  user_id: string;
  chat_id: string;
  thread_id: number;
  created_at: number;
  note: string;
}

export interface UploadRow {
  id: string;
  user_id: string;
  size: number;
  received: number;
  storage: string;
  storage_ref: string;
  status: string;
  created_at: number;
  expires_at: number;
}

export interface UsageRow {
  user_id: string;
  month: string;
  runs_total: number;
  runs_ok: number;
  runs_failed: number;
  minutes_total: number;
  last_run_at: number;
  last_run_id: string;
  last_run_state: string;
  reported_at: number;
}
