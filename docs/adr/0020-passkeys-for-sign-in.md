# 20. Passkeys for signing in, replacing GitHub sign-in

- Status: Accepted
- Date: 2026-12-06
- Amended: 2026-12-12, organizations named in the path
- Amended: 2026-12-16, runner pairing adds two pre-auth writes of its own (ADR 0026)
- Amended: 2026-12-20, sign-in is rate limited and owners are admins (ADR 0041)
- Amended: 2026-12-31, signing out needs no organization and no longer goes through `writeRoute` (ADR 0059)
- Amended: 2026-12-31, a sign-up with an invite joins an organization instead of creating one (ADR 0060)

## Context

People using the board need to sign in. The earlier plan was GitHub sign-in through OAuth. It makes every user hold a GitHub account, makes every install register an OAuth application and keep its client secret, and ties sign-in to a service crewboard does not control. Passwords would avoid that, but they bring storage, resets and phishing.

Passkeys (WebAuthn) need no third party and cost nothing. They are phishing-resistant, because a passkey only signs for the domain it was created on. Agents never sign in this way; they use capability tokens (ADR 0011).

## Decision

**Passkeys are the only way people sign in.** Sign-up asks for a display name and nothing else: no email, no password. It creates the person, their first passkey and their first organization, which they own, in one transaction, and appends `organization.created` and `member.added` to the new organization's event log.

- **A maintained library verifies passkeys.** SimpleWebAuthn (`@simplewebauthn/server`) checks every registration and assertion; crewboard checks no signature by hand. Every ceremony requires user verification. Attestation is `none`: crewboard does not restrict which authenticators people use.
- **Discoverable passkeys and usernameless sign-in.** Sign-up requires a resident key, and refuses one the browser reports as not discoverable. The sign-in options request takes no user identifier and answers the same whether or not any account exists. A failed sign-in gets one answer, `SignInFailed`, whether the passkey is unknown or its signature is wrong.
- **The relying party comes from configuration.** `CREWBOARD_WEBAUTHN_RP_ID` and `CREWBOARD_ALLOWED_ORIGINS` are required. The server refuses to start if an origin is not an exact origin, is not served over https (or http on `localhost`), or is not on the relying-party domain or one of its subdomains.
- **Challenges** are 32 random bytes, valid for 5 minutes and used once: completing a ceremony deletes the challenge in the statement that reads it. Each challenge is bound to its ceremony (sign-up, sign-in or add-passkey). An add-passkey challenge is also bound to the signed-in person, and a sign-up challenge to the person it will create. Issuing a challenge clears away up to 100 expired ones.
- **A credential is registered once.** Credential IDs are unique across everyone. A sign-up whose passkey is already registered gets `409 PasskeyAlreadyRegistered`, telling the client to sign in instead, and this is checked before the challenge, so a retried sign-up never creates a second account.
- **Sessions.** Every sign-in starts a new session; none is reused. The token is 32 random bytes, and only its SHA-256 hash is stored. A session ends 7 days after sign-in, or after 24 hours unused; activity is recorded at most once a minute. Signing out revokes the session. Removing a passkey revokes every session it signed in, and a person can never remove their last passkey.
- **The cookie** is `__Host-crewboard_session`: `HttpOnly`, `Secure`, `SameSite=Strict` and `Path=/`, with no `Domain`. Browsers treat `http://localhost` as secure, so it works in local development.
- **Origin checks.** A write that sends an `Origin` must send an allowed one. A write that carries the session cookie, and every sign-up and sign-in request, must send one. Writes from the SDK outside a browser send neither and pass.
- **Selecting an organization.** From now on, every new organization-scoped route names its organization in the path, as `/v1/orgs/{org_id}/...`, which the live feed (ADR 0023) and the project endpoints already do. The routes that came before it, such as `/v1/me/passkeys`, act for the organization their `Crewboard-Org-Id` header names. Either way, `requestContextOf` resolves the session (`401` without one) and checks membership inside that organization's row-level security (`403 NotAMember` otherwise). On a route with the organization in its path, a `Crewboard-Org-Id` header is not needed, and one that names another organization gets `400 OrganizationMismatch`: a client that disagrees with itself has a bug, and acting for either organization could be wrong. `GET /v1/me` lists the person's organizations so a client can choose one.
- **Pre-auth writes.** Six endpoints run before the caller is known: the options and completion steps of sign-up and sign-in, completing a sign-up with an invite, and looking an invite up, which changes nothing (ADR 0060). `writeRoute` cannot scope an idempotency key to an unknown caller, so these are registered through `preAuthRoute`, which accepts only a fixed allowlist. They are safe to retry without a key: an options request only issues a fresh challenge, and a completion uses its challenge up. Every other write still goes through `writeRoute`, including sign-out and the passkey endpoints, whose changes commit in the same transaction as their idempotency record.
- **Storage scoped to a person.** `passkey_credentials`, `webauthn_challenges` and `sessions` belong to a person, not an organization, so like `users` they have no `org_id` and no row-level security. A `crewboard.user_id` setting and two `SELECT` policies let a person read their own memberships, and the organizations they belong to, before choosing one.

## Consequences

- Signing in needs no external account, OAuth application or secret, and a phishing page cannot use a passkey made for crewboard's domain.
- Someone who loses every passkey loses their account until account recovery exists. Recovery codes are a follow-up, and so is rate limiting sign-in attempts.
- Changing the relying-party ID orphans every passkey already created, so it is chosen once per install.
- A retried sign-up or sign-in may be refused (its challenge is used up), and the client starts the ceremony again. A retried sign-up whose first attempt succeeded is told to sign in.
- The application role can read every person's passkeys and sessions, as it can `users`. Sessions hold only token hashes, so reading the table signs nobody in.
- Expired sessions and revoked ones stay in the table until a cleanup job removes them, which is a follow-up.
- Two ways of naming the organization stay in the API until the older routes move under `/v1/orgs/{org_id}/`, which needs new paths beside the old ones, since a released API never breaks.

## Alternatives considered

- **The header for every route, the path for none.** One rule, but `EventSource` cannot send headers, and a path that names the organization keeps links, logs and caches unambiguous.

- **GitHub sign-in (OAuth).** Requires a GitHub account for every user, an OAuth application and a client secret per install, and an outside service in the sign-in path.
- **Email and password.** Needs password storage, reset emails and a mail service, and phishing remains possible.
- **Email magic links.** Needs a mail service and is only as safe as the inbox.
- **Passkeys verified by hand-written code.** Fewer dependencies, but signature and attestation checking is easy to get subtly wrong.
- **Usernames at sign-in, with non-discoverable credentials.** Works with older security keys, but the username prompt reveals whether an account exists.
