# Backend integration

The browser package exports `create`, `Signing.on`, `Signing.mount` and `Signing.destroy`. It makes no account API requests. Your backend uploads documents, selects signers, creates assignments or envelopes, tracks contracts, sends reminders and confirms results. The [API reference](https://api.assinafy.com.br/v1/docs) holds the complete REST schemas and optional fields.

API base: `https://api.assinafy.com.br/v1`. Use one environment throughout a flow. Always use the returned session URL unchanged; do not construct an iframe URL from an access code.

## Authentication

Own-workspace integrations use `X-Api-Key: <server-secret>` or a user token in `Authorization: Bearer <token>`. Never put these credentials in browser code, URLs, logs, examples or source control. Authenticate your own session route, protect it against CSRF, and verify that the logged-in user may sign the requested document as that signer.

Marketplace applications use OAuth authorization code flow with PKCE S256. Discover the endpoints from `https://auth.assinafy.com.br/.well-known/oauth-authorization-server` instead of hardcoding them. Store a fresh verifier (43 to 128 characters) and random `state` in the user's server session; validate both returned `state` and `iss` before exchanging the code, which expires 60 seconds after approval. Redirect URIs must be registered HTTPS URLs with exact matching.

The server sends `POST /v1/oauth/token` as `application/x-www-form-urlencoded`:

```text
grant_type=authorization_code&code=CODE&redirect_uri=https%3A%2F%2Fapp.example.com%2Foauth%2Fcallback&client_id=CLIENT_ID&client_secret=CLIENT_SECRET&code_verifier=VERIFIER&resource=https%3A%2F%2Fapi.assinafy.com.br
```

Public applications omit `client_secret`. A successful response is a plain object, without the usual `data` wrapper:

```json
{"access_token":"ACCESS_TOKEN","token_type":"Bearer","expires_in":3600,"scope":"documents:read documents:write","refresh_token":"REFRESH_TOKEN","id_token":"ID_TOKEN"}
```

`refresh_token` exists only with `offline_access`; `id_token` only with `openid`. Token errors are `{ "error": "...", "error_description": "..." }` (`invalid_grant`, `invalid_client`, `invalid_target`, `unsupported_grant_type`). The access token lasts one hour and belongs to the single workspace returned by `GET /v1/accounts`. Send it only as `Authorization: Bearer`; inspect the granted scopes. A `403` with `WWW-Authenticate: Bearer error="insufficient_scope"` names the scope to request on reconnection.

Refresh with `grant_type=refresh_token`, `refresh_token`, `client_id` and, for confidential apps, `client_secret` at the same endpoint; a refresh may repeat the original `resource` but never change it. Serialize refreshes and atomically save the rotated refresh token, valid for 30 days; replaying an old one revokes the connection. Revoke on disconnect with `POST /v1/oauth/revoke` using form fields `token`, `client_id` and the confidential client secret; it always answers `200`.

**OAuth application tokens cannot manage embed origins or mint embed sessions.** `documents:write` does not lift that restriction. An OAuth-only marketplace integration must use the supported external invitation flow; embedded signing requires an authorized backend API key or user bearer token. This browser SDK does not authenticate to the API or change its authorization rules.

## Request and response conventions

Ordinary JSON responses use `{ "status": 200, "message": "", "data": ... }`. The examples below show complete request bodies for the illustrated operation; displayed assignment fields are the subset the embed integration consumes. The linked OpenAPI schemas define every response property. Check the HTTP status before reading `data`. Errors can include `code` and `errors: [{ field, code, message }]`; branch on the codes, never on the translated `message` text. Respect `Retry-After` on `429`, including `FreePlanEmailLimit` when a free workspace has used its daily signer e-mails. Do not blindly retry a write after a timeout: read the resource first or reuse its supported idempotency key.

## 0. Check the entitlement

`GET /v1/accounts/{accountId}?expand=signing_features` (OAuth: `account:read`) reports what the workspace's subscription includes:

```json
{"status":200,"message":"","data":{"id":"ACCOUNT_ID","name":"Example","signing_features":{"Embed":true,"WhatsappNotification":true,"DigitalCertificate":false,"VerificationIdDocumentFaceMatchBasic":false,"VerificationBypass":false}}}
```

With `Embed: false`, the embed origin endpoints, `"embedded": true` on a signer and session minting answer `403 PlanRestricted`. `true` is not a promise: credits and assignment rules still apply.

## 1. Register an origin

`POST /v1/accounts/{accountId}/embed-origins`, JSON request:

```json
{"origin":"https://app.example.com"}
```

Response:

```json
{"status":200,"message":"","data":{"resource":"account_embed_origin","id":"ORIGIN_ID","origin":"https://app.example.com","created_at":"2026-11-24T12:00:00Z"}}
```

`GET` lists origins, oldest first, in `data: []`. `PUT /v1/accounts/{accountId}/embed-origins/{originId}` accepts the same request body and keeps the ID; `DELETE` removes that origin and answers `data: []`. There are at most ten. Only exact HTTPS origins are allowed, except HTTP localhost/127.0.0.1. Do not send a path, query, fragment, credentials or wildcard. The host is lowercased and a trailing `/` and the default port are dropped. Refusals are `400` with `errors[].code` `invalid` or `duplicate`, or with the ten-origin limit. Removing the last origin makes new sessions answer `409 embed_origins_missing`. A missing Embed entitlement returns `403 PlanRestricted`.

## 2. Upload and select the signer

Upload a PDF with `POST /v1/accounts/{accountId}/documents`, `multipart/form-data` field `file`. Let your HTTP client set the multipart boundary. Save `data.id` as `documentId`. `GET /v1/documents/{documentId}` returns status, pages and assignment; wait for `metadata_ready` when placing fields or creating an envelope. A virtual assignment may be created earlier, but a session can return `409 document_not_ready` until processing finishes.

Create a signer with `POST /v1/accounts/{accountId}/signers`:

```json
{"full_name":"Example Signer","email":"signer@example.com","whatsapp_phone_number":"+5511999999999"}
```

`full_name` is required; `email` is needed for Email verification and `whatsapp_phone_number` (E.164) for WhatsApp. An undeliverable e-mail returns `400 InvalidEmail`. Save `data.id`. If that email already exists, find the exact signer with `GET /v1/accounts/{accountId}/signers?search=` instead of creating duplicates or changing unrelated contacts.

## 3. Create an assignment

`POST /v1/documents/{documentId}/assignments`:

```json
{"method":"virtual","signers":[{"id":"SIGNER_ID","verification_method":"Email","notification_methods":["Email"],"embedded":true}]}
```

Save `data.id` as `assignmentId`. In `data.signing_urls`, an embedded signer's entry is:

```json
{"signer_id":"SIGNER_ID","url":null,"embedded":true}
```

The response also contains the assignment's signers, items, summary and copy receivers. Optional fields include `message`, `expires_at`, `copy_receivers`, `step`, `sign_as` and `max_total_credits`. A document takes one assignment: a retry after a lost response answers `400`, so read the document to see whether the first request went through.

`notification_methods` always takes exactly one channel; sending two returns `400`. Verification and notification are coupled: send either and the other is inferred; omit both and both default to Email.

| Verification | Notification | Embedded | Additional requirements |
|---|---|---|---|
| `Email` | `["Email"]` | Yes | Signer email |
| `Whatsapp` | `["Whatsapp"]` | Yes | Signer `whatsapp_phone_number`, `WhatsappNotification` feature |
| `Bypass` | None sent | Yes | `VerificationBypass` feature, enabled per account; no invitation or code, so your application identifies the signer |
| `DigitalCertificate` | `["Email"]` or `["Whatsapp"]` | No | ICP-Brasil certificate, CPF/CNPJ in `government_id`, `DigitalCertificate` feature, `virtual`, alone in the signing step |
| `IdDocumentFaceMatchBasic` | `["Email"]` or `["Whatsapp"]` | No | Full name and valid CPF, `VerificationIdDocumentFaceMatchBasic` feature |

A mismatched pairing, or an embedded signer with a certificate or identity-document method, returns `400` before anything is sent or charged. Preview pairings and cost with `POST /v1/documents/{documentId}/assignments/estimate-cost`, which takes the assignment body and sends nothing; send the returned `total_credits` as `max_total_credits` when creating it to cap spending (`409 CreditCeilingExceeded` otherwise).

For placed fields, select field definitions from `GET /v1/accounts/{accountId}/fields`, read page IDs from the prepared document, and send:

```json
{"method":"collect","signers":[{"id":"SIGNER_ID","verification_method":"Email","notification_methods":["Email"],"embedded":true}],"entries":[{"page_id":"PAGE_ID","fields":[{"signer_id":"SIGNER_ID","field_id":"FIELD_ID","display_settings":{"left":72,"top":72,"width":240,"height":80,"fontSize":22}}]}]}
```

Geometry is in pixels of the 150-DPI page image, from the upper-left corner; keep it inside the page's `width` and `height`. Each signer must own at least one placed field. Digital certificates cannot sign `collect` assignments. For sequential signing, every signer must provide `step`, contiguous from 1; later steps cannot mint a usable session until activated (`409 document_unavailable`).

## 4. Mint and mount

`POST /v1/documents/{documentId}/assignments/{assignmentId}/signers/{signerId}/embed-sessions` has no request body. Successful response:

```json
{"status":200,"message":"","data":{"url":"https://app.assinafy.com.br/embed/SESSION_TOKEN","expires_at":"2026-11-24T12:05:00Z"}}
```

Return only `{ "url": "..." }` from your authenticated application route, with `Cache-Control: no-store`. The URL is a bearer credential, expires in five minutes and is consumed once. Request a fresh URL for each new SDK instance. The signing frame exchanges the token; your application must not prefetch or exchange it first. Limit: 30 sessions per signer per hour. The refusal codes and their handling are in the README.

Use `create({ sessionUrl: url })`, register handlers, then `mount(target)` as in the README. Destroy on leaving the screen. A frame resize is not handshake completion; wait for `ready`. For errors and all event payload types, see [the SDK reference](sdk.md).

## Envelopes

Prepare each document to `metadata_ready` without an assignment, then `POST /v1/accounts/{accountId}/envelopes`:

```json
{"name":"Example agreement and attachment","signers":[{"id":"SIGNER_ID","verification_method":"Email","notification_methods":["Email"],"embedded":true}],"documents":[{"id":"DOCUMENT_1","method":"virtual","signer_ids":["SIGNER_ID"]},{"id":"DOCUMENT_2","method":"virtual","signer_ids":["SIGNER_ID"]}]}
```

Send a stable `Idempotency-Key` header so a retry after a lost response returns the same envelope (`409 IdempotencyKeyInUse` while the first request runs). The response's `data` is a `DocumentEnvelope` with its ID, ordered documents, statuses, signers, counts and `signing_urls`. Each document has its own assignment, certificate and final status; read its assignment ID from `GET /v1/documents/{documentId}`. Estimate first with `POST /v1/accounts/{accountId}/envelopes/estimate-cost`; creation accepts `max_total_credits`. Each document can also take its own `expires_at` and `copy_receiver_ids`.

Mint on any document still waiting for this signer. The frame lists every envelope document they still have to sign, and one invitation code verifies them across the envelope. The frame posts `signed` or `declined` once the signer has no document left: `document_id` is the session's document and `document_ids` lists the documents completed in that final step. Earlier documents completed in the frame post nothing, and an outcome detected outside the frame carries no `document_ids`. Confirm every expected document on the backend before closing the iframe or unlocking anything.

Envelopes allow up to 20 documents and 20 signers (three distinct signers on the free plan), with no sequential `step`. Documents can also use `collect` with `entries` and exact matching `signer_ids`. Add a prepared document through `POST /v1/accounts/{accountId}/envelopes/{envelopeId}/documents`; it inherits the envelope signers' embedded setting. Manage the envelope through its documented read, rename (`PATCH`), activities, download, document-removal, cancel and delete endpoints. Cancel is safe to repeat; deletion requires all documents to be closed (`409 EnvelopeOpen` otherwise) and leaves the documents intact.

## Contracts

Contract tracking attaches business terms to a document; it does not change the iframe protocol or signing method. `PUT /v1/accounts/{accountId}/documents/{documentId}/contract`:

```json
{"status":"draft","counterparty_name":"Example Company","value":1200,"currency":"BRL","start_date":"2026-11-24","end_date":"2027-11-24","auto_renew":false}
```

Response:

```json
{"status":200,"message":"","data":{"resource":"document_contract","document_id":"DOCUMENT_ID","status":"draft","counterparty_name":"Example Company","counterparty_taxpayer_id":null,"value":1200,"currency":"BRL","start_date":"2026-11-24","end_date":"2027-11-24","auto_renew":false,"renewal_term_months":null,"notice_period_days":null,"term":1,"owner_id":null,"metadata":null,"external_references":[],"created_at":"2026-11-24T12:00:00Z","updated_at":"2026-11-24T12:00:00Z"}}
```

`GET` on the same path returns the same terms plus `amendments`, or `404 NoContractTerms` for a document without terms. Send the returned `updated_at` with subsequent writes to detect concurrent changes (`409 ContractChanged`). Omitted attributes stay unchanged; nullable attributes can be cleared with `null`. Renew with `POST .../contract/renew` and `{"term":1}` (the current term) or `{"end_date":"2028-11-24"}`; terminate with `POST .../contract/terminate` and `{"reason":"..."}`. Both accept `updated_at`. An amendment, linked with `parent_document_id` and `relation_type`, returns `document_contract_amendment`; inspect the `resource` discriminator rather than assuming every response holds root contract terms. The complete term, amendment and lifecycle schemas are in the [Contracts reference](https://api.assinafy.com.br/v1/docs#tag/contracts).

## Notifications and completion

Invitations and reminders are backend operations, not SDK events. A successful assignment/envelope response does not prove notification delivery. `GET /v1/documents/{documentId}/notification-history` answers each signer's sends:

```json
{"status":200,"message":"","data":[{"signer_id":"SIGNER_ID","notification_history":[{"event":"signature_request","status":"delivered","error_code":null,"error_message":null,"sent_at":"2026-11-24T12:00:00Z","failed_at":null,"delivered_at":"2026-11-24T12:00:05Z","opened_at":null}]}]}
```

`status` is the furthest stage reached: `sent`, `delivered`, `opened` or `failed` (then with `error_code`, such as `AddressNotFound` or `NotOnWhatsapp`). An open is a hint, not proof. A signer without invitations, such as `Bypass`, has an empty list.

- Resend one document's invitation with `PUT /v1/documents/{documentId}/assignments/{assignmentId}/signers/{signerId}/resend` (no body). It is refused within two minutes of the previous reminder and after ten in 24 hours; price it first with `POST .../signers/{signerId}/estimate-resend-cost`.
- Remind an envelope signer with `PUT /v1/accounts/{accountId}/envelopes/{envelopeId}/signers/{signerId}/resend` (no body), priced by `POST .../estimate-resend-cost` on the same path.
- Both resend the existing code; changing signer email/phone before verification changes the access code and invalidates an open session.
- Changing contact details is a separate backend operation; the SDK reports `session_expired` and needs a newly minted session.
- Invitations also work outside the iframe. An open frame can report `signed` with `via: "external"`.

Verify webhook authenticity using the API's webhook signing contract, handle duplicate deliveries idempotently, and reconcile by reading document/assignment state. Treat browser events only as UI signals. A signer can close their browser before any event reaches your application. Contract business status, signer completion and document certification are distinct states.
