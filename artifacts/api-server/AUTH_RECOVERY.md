# Anonymous device sessions: release gate

Keep production and Play unchanged until the legacy recovery decision and staged checks below are complete. The feature flags are off by default.

## Isolation and configuration

- Apply additive migration `0005_device_sessions.sql` to a disposable database first. It does not update existing users or thoughts. No auto-enrollment job or legacy token exchange exists.
- In isolation set `ITV_SESSION_MODE=strict`, supply an independent, randomly generated `SESSION_V2_SECRET`, and build Android with `VITE_SECURE_DEVICE_SESSIONS=true`. Enable `ENABLE_HELD_ORBIT_COUNTS=true` only with strict sessions. Never use production credentials for fixtures.
- The Android smoke-test bundle built here targets `https://localhost/api`. It is not a production asset. Before signing, rebuild from the approved commit for the verified production API URL; inspect the packaged endpoint and mode.
- `ITV_AUTH_CONTAINMENT=true` is a separately gated compatibility bridge: removes author IDs from reaction responses, requires receipt for reaction and reporting, and refuses to transfer an already-registered notification token. It reduces exposure, but it **does not** fix legacy identity issuance, raw-ID access or ownership of new notification registrations. Test the shipped-client paths and agree on scope before enabling it.
- Access tokens last 15 minutes and stay in app memory. Android stores the 256-bit rotating credential encrypted with an Android Keystore key in a no-backup file. The server stores the credential hash and a sliding 180-day lifetime. Rotation uses an atomic replacement. A lost-response retry is accepted only if it proves possession of the already-current candidate credential. Existing legacy tokens are not accepted in strict mode.
- The release implementation does not provide cross-device recovery or a public operator enrollment endpoint. A proof fixture must be pre-bound to an existing ID in isolation, not installed from a v1 token, push token, device fingerprint, old app ID, or thought content.

## Legacy continuation

- Verified independent proof: retain the existing server ID, local stores, server history, and notification registrations. No rows are copied to another user.
- No independent proof: retain all records and expose locally saved Released/Held thoughts. Home and Orbit explain the separation and offer **Continue securely**. Only that action starts enrollment of a fresh ID; the request does not send the old ID. A local journal commits the new active ID after the secure credential is saved, and the old Held namespace is read as a local archive. No past server records, receive entitlements or reaction permissions transfer.
- Future online actions and Held lookups use the new credential and receipt history. The user still releases today before receiving up to three thoughts. The daily check is transactionally enforced across both Receive endpoints.
- Sound and notification preferences remain on the installation. For push, invalidate the old installation token and register a new one only if consent is still present. Never transfer an existing server-side registration on the strength of a new identity.
- An older app cannot perform strict renewal. No server-side migration can preserve private access for an installation that has only the forgeable v1 credential. Coordinate the compatible Android release and API cutover; do not restore the v1 fallback.

## No-data-loss cutover and rollback

1. Verify a current production backup and independently query a restore using row counts and schema checks only. Verify the exact source archive and secure deployment settings are recoverable separately.
2. After the recovery decision, test an isolated deployment and an upgrade from the published binary. Include offline legacy Orbit, rejected legacy proofs, an interrupted refresh, notification ownership, receive/report, and native restart.
3. Treat the app build flag, API mode and verified DB migration as a coordinated rollout. Keep Held disabled until the strict deployed mode and no-cross-user tests pass. Verify health and read-only smoke tests without creating real thoughts.
4. If anything fails, disable Held and roll back application/API changes only to a secure or maintenance configuration. Keep `0005` and all credentials and application records. Do not re-enable the insecure v1 fallback for enrolled identities or drop the session table. A later recovery can use the preserved data.

Incident review: preserve relevant logs securely; inspect aggregate counts by route, status, and time for anomalous session and write activity. Do not export tokens, IDs, thought bodies, or unrestricted logs. Lack of a log signal does not demonstrate lack of misuse. The data controller should assess whether any confirmed incident requires notification; this release gate is not a finding that a breach occurred.
