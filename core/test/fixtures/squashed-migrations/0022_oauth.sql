-- The owner MCP's OAuth authorization server (Better Auth `oauthProvider`): generated once from its schema at 1.7.28
-- (ADR 0011), keyed by user, so tenancy flows through core.users.
create table auth.oauth_client ("id" uuid default gen_random_uuid() not null primary key, "clientId" text not null unique, "clientSecret" text, "clientDiscoveryId" text, "disabled" boolean, "skipConsent" boolean, "enableEndSession" boolean, "subjectType" text, "scopes" jsonb, "clientCredentialsScopes" jsonb, "userId" uuid references core.users (id) on delete cascade, "createdAt" timestamptz, "updatedAt" timestamptz, "name" text, "uri" text, "icon" text, "contacts" jsonb, "tos" text, "policy" text, "softwareId" text, "softwareVersion" text, "softwareStatement" text, "redirectUris" jsonb not null, "postLogoutRedirectUris" jsonb, "backchannelLogoutUri" text, "backchannelLogoutSessionRequired" boolean, "tokenEndpointAuthMethod" text, "applicationType" text, "jwks" text, "jwksUri" text, "grantTypes" jsonb, "responseTypes" jsonb, "requirePKCE" boolean, "dpopBoundAccessTokens" boolean, "referenceId" text, "metadata" jsonb);
create table auth.oauth_resource ("id" uuid default gen_random_uuid() not null primary key, "identifier" text not null unique, "name" text not null, "accessTokenTtl" integer, "refreshTokenTtl" integer, "signingAlgorithm" text, "signingKeyId" text, "allowedScopes" jsonb, "customClaims" jsonb, "dpopBoundAccessTokensRequired" boolean, "disabled" boolean, "createdAt" timestamptz, "updatedAt" timestamptz, "policyVersion" integer, "metadata" jsonb);
create table auth.oauth_client_resource ("id" uuid default gen_random_uuid() not null primary key, "clientId" text not null references auth.oauth_client ("clientId") on delete cascade, "resourceId" text not null references auth.oauth_resource ("identifier") on delete cascade, "metadata" jsonb, "createdAt" timestamptz);
create table auth.oauth_refresh_token ("id" uuid default gen_random_uuid() not null primary key, "token" text not null unique, "clientId" text not null references auth.oauth_client ("clientId") on delete cascade, "sessionId" uuid references auth.session (id) on delete set null, "userId" uuid not null references core.users (id) on delete cascade, "referenceId" text, "authorizationCodeId" text, "resources" jsonb, "requestedUserInfoClaims" jsonb, "expiresAt" timestamptz not null, "createdAt" timestamptz not null, "revoked" timestamptz, "rotatedAt" timestamptz, "rotationReplayResponse" text, "rotationReplayExpiresAt" timestamptz, "authTime" timestamptz, "confirmation" jsonb, "scopes" jsonb not null);
create table auth.oauth_access_token ("id" uuid default gen_random_uuid() not null primary key, "token" text not null unique, "clientId" text not null references auth.oauth_client ("clientId") on delete cascade, "sessionId" uuid references auth.session (id) on delete set null, "userId" uuid references core.users (id) on delete cascade, "referenceId" text, "authorizationCodeId" text, "resources" jsonb, "requestedUserInfoClaims" jsonb, "refreshId" uuid references auth.oauth_refresh_token (id) on delete cascade, "expiresAt" timestamptz not null, "createdAt" timestamptz not null, "revoked" timestamptz, "confirmation" jsonb, "scopes" jsonb not null);
create table auth.oauth_consent ("id" uuid default gen_random_uuid() not null primary key, "clientId" text not null references auth.oauth_client ("clientId") on delete cascade, "userId" uuid references core.users (id) on delete cascade, "referenceId" text, "resources" jsonb, "requestedUserInfoClaims" jsonb, "scopes" jsonb not null, "createdAt" timestamptz not null, "updatedAt" timestamptz not null);
create table auth.oauth_client_assertion ("id" uuid default gen_random_uuid() not null primary key, "expiresAt" timestamptz not null);
create index oauth_client_user_idx on auth.oauth_client ("userId");
create index oauth_client_resource_client_idx on auth.oauth_client_resource ("clientId");
create index oauth_client_resource_resource_idx on auth.oauth_client_resource ("resourceId");
create unique index oauth_client_resource_pair_key on auth.oauth_client_resource ("clientId", "resourceId");
create index oauth_refresh_token_client_idx on auth.oauth_refresh_token ("clientId");
create index oauth_refresh_token_session_idx on auth.oauth_refresh_token ("sessionId");
create index oauth_refresh_token_user_idx on auth.oauth_refresh_token ("userId");
create index oauth_refresh_token_code_idx on auth.oauth_refresh_token ("authorizationCodeId");
create index oauth_access_token_client_idx on auth.oauth_access_token ("clientId");
create index oauth_access_token_session_idx on auth.oauth_access_token ("sessionId");
create index oauth_access_token_user_idx on auth.oauth_access_token ("userId");
create index oauth_access_token_code_idx on auth.oauth_access_token ("authorizationCodeId");
create index oauth_access_token_refresh_idx on auth.oauth_access_token ("refreshId");
create index oauth_consent_client_idx on auth.oauth_consent ("clientId");
create index oauth_consent_user_idx on auth.oauth_consent ("userId");

grant select, insert, update, delete on auth.oauth_client, auth.oauth_resource, auth.oauth_client_resource, auth.oauth_refresh_token,
  auth.oauth_access_token, auth.oauth_consent, auth.oauth_client_assertion to aidenhq_app;
