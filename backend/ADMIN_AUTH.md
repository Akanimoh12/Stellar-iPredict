# Admin maintenance authentication

Set `ADMIN_WALLETS` to a comma-separated allowlist of Stellar public account
addresses and `ADMIN_AUTH_DOMAIN` to a stable, single-line identifier for this
deployment. Redis must be available; the server refuses to enable the routes
without it. Leave the allowlist unset to disable the admin routes.

1. POST `/admin/auth/challenge` with `{"address":"G..."}`.
2. Sign the exact UTF-8 bytes of the returned `message` with that account's
   Ed25519 key. POST `/admin/auth/session` with the returned `challengeId`
   and the 64-byte signature encoded as standard base64.
3. Supply the returned token as `Authorization: Bearer <token>` to GET or PUT
   `/admin/maintenance`. PUT accepts `{"mode":"off"|"read_only"|"full"}`.

Challenges expire after two minutes and can be used once. Tokens expire after
five minutes; Redis stores a digest of each token and the signing address.
Removing an address from the configured allowlist revokes its sessions after
the deployment is reconfigured. Use HTTPS, keep tokens private, and never send a
wallet secret to the server. Changing `ADMIN_AUTH_DOMAIN` separates signatures
for different deployments. This is a purpose-specific signed challenge and
does not claim full SEP-10 interoperability.
