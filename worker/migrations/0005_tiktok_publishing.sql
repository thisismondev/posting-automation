-- Dukungan PKCE S256 untuk TikTok OAuth v2
ALTER TABLE oauth_states ADD COLUMN code_verifier TEXT;

-- Dukungan refresh token rotation TikTok (access_token 2-24 jam, refresh_token 180-365 hari)
ALTER TABLE social_accounts ADD COLUMN refresh_token_enc TEXT;
ALTER TABLE social_accounts ADD COLUMN refresh_expires_at TEXT;
