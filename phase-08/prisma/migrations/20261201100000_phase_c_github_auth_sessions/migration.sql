-- Phase C: Provider-neutral authentication, OAuth PKCE/state tracking, opaque sessions,
-- and isolated personal tenant provisioning helper.
-- Additive migration: preserves all existing tenants, users, identities, projects, scans, and bindings.

ALTER TABLE "identity_users" ADD COLUMN "personal_tenant_id" TEXT;

CREATE UNIQUE INDEX "uq_identity_users_personal_tenant" ON "identity_users"("personal_tenant_id");

ALTER TABLE "identity_users"
  ADD CONSTRAINT "identity_users_personal_tenant_fkey"
  FOREIGN KEY ("personal_tenant_id") REFERENCES "tenants"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "oauth_auth_states" (
  "id" UUID NOT NULL,
  "provider" VARCHAR(32) NOT NULL,
  "state_hash" CHAR(64) NOT NULL,
  "flow_nonce_hash" CHAR(64) NOT NULL,
  "code_challenge_hash" CHAR(64) NOT NULL,
  "return_path" VARCHAR(256) NOT NULL,
  "expires_at" TIMESTAMP(3) NOT NULL,
  "consumed_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "oauth_auth_states_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ck_oauth_auth_states_provider" CHECK ("provider" IN ('github')),
  CONSTRAINT "ck_oauth_auth_states_state_hash" CHECK ("state_hash" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "ck_oauth_auth_states_nonce_hash" CHECK ("flow_nonce_hash" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "ck_oauth_auth_states_challenge_hash" CHECK ("code_challenge_hash" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "ck_oauth_auth_states_return_path" CHECK ("return_path" ~ '^/[^/\\]' OR "return_path" = '/'),
  CONSTRAINT "ck_oauth_auth_states_expiry" CHECK ("expires_at" > "created_at")
);

CREATE UNIQUE INDEX "uq_oauth_auth_states_state_hash" ON "oauth_auth_states"("state_hash");
CREATE INDEX "idx_oauth_auth_states_expiry" ON "oauth_auth_states"("expires_at");

CREATE TABLE "auth_sessions" (
  "id" UUID NOT NULL,
  "token_hash" CHAR(64) NOT NULL,
  "csrf_token_hash" CHAR(64) NOT NULL,
  "identity_user_id" UUID NOT NULL,
  "tenant_id" TEXT NOT NULL,
  "issuer" TEXT NOT NULL,
  "subject" TEXT NOT NULL,
  "auth_provider" VARCHAR(32) NOT NULL,
  "display_name" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expires_at" TIMESTAMP(3) NOT NULL,
  "last_seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "revoked_at" TIMESTAMP(3),

  CONSTRAINT "auth_sessions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ck_auth_sessions_provider" CHECK ("auth_provider" IN ('github')),
  CONSTRAINT "ck_auth_sessions_token_hash" CHECK ("token_hash" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "ck_auth_sessions_csrf_hash" CHECK ("csrf_token_hash" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "ck_auth_sessions_issuer" CHECK (char_length(btrim("issuer")) > 0),
  CONSTRAINT "ck_auth_sessions_subject" CHECK (char_length(btrim("subject")) > 0),
  CONSTRAINT "ck_auth_sessions_expiry" CHECK ("expires_at" > "created_at"),
  CONSTRAINT "auth_sessions_user_fkey" FOREIGN KEY ("identity_user_id") REFERENCES "identity_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "auth_sessions_tenant_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "uq_auth_sessions_token_hash" ON "auth_sessions"("token_hash");
CREATE INDEX "idx_auth_sessions_user_active" ON "auth_sessions"("identity_user_id", "revoked_at", "expires_at");
CREATE INDEX "idx_auth_sessions_expiry" ON "auth_sessions"("expires_at");

-- Least-privilege personal tenant provisioning helper so cloudpilot_runtime never gains
-- direct SELECT/INSERT/UPDATE/DELETE privileges on public.tenants.
CREATE FUNCTION public.cloudpilot_provision_personal_tenant(p_tenant_id text, p_tenant_name text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_clean_id text;
  v_clean_name text;
BEGIN
  v_clean_id := btrim(coalesce(p_tenant_id, ''));
  v_clean_name := btrim(coalesce(p_tenant_name, ''));
  IF v_clean_id !~ '^gh:[A-Za-z0-9_-]{8,96}$' THEN
    RAISE EXCEPTION 'Invalid personal tenant identifier';
  END IF;
  IF char_length(v_clean_name) = 0 OR char_length(v_clean_name) > 120 THEN
    RAISE EXCEPTION 'Invalid personal tenant name';
  END IF;
  INSERT INTO public.tenants ("id", "name")
  VALUES (v_clean_id, v_clean_name)
  ON CONFLICT ("id") DO NOTHING;
  RETURN v_clean_id;
END;
$$;

REVOKE ALL ON FUNCTION public.cloudpilot_provision_personal_tenant(text, text) FROM PUBLIC;
