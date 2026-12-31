# Backend integration

The browser package exports `create`, `Signing.on`, `Signing.mount` and `Signing.destroy`. It makes no account API requests. Your backend uploads documents, selects signers, creates assignments or envelopes, tracks contracts, sends reminders and confirms results. The [API reference](https://api.assinafy.com.br/v1/docs) holds the complete REST schemas and optional fields.

API base: `https://api.assinafy.com.br/v1`. Use one environment throughout a flow. Always use the returned session URL unchanged; do not construct an iframe URL from an access code.

## Authentication

Own-workspace integrations use `X-Api-Key: <server-secret>` or a user token in `Authorization: Bearer <token>`. Never put these credentials in browser code, URLs, logs, examples or source control. Authenticate your own session route, protect it against CSRF, and verify that the logged-in user may sign the requested document as that signer.

Marketplace applications use OAuth authorization code flow with PKCE S256. Discover the endpoints from `https://auth.assinafy.com.br/.well-known/oauth-authorization-server` instead of hardcoding them. Store a fresh verifier (43 to 128 characters) and random `state` in the user's server session; validate both returned `state` and `iss` before exchanging the code, which expires 60 seconds after approval. Redirect URIs must be registered HTTPS URLs with exact matching.

Redirect the browser to the discovered authorization endpoint. Use the unpadded base64url encoding of the SHA-256 digest of the verifier for `CHALLENGE`. Request only needed scopes.

```text
GET https://auth.assinafy.com.br/oauth/authorize?response_type=code&client_id=CLIENT_ID&redirect_uri=https%3A%2F%2Fapp.example.com%2Foauth%2Fcallback&scope=documents%3Aread%20documents%3Awrite%20offline_access%20openid&state=STATE&code_challenge=CHALLENGE&code_challenge_method=S256&resource=https%3A%2F%2Fapi.assinafy.com.br
GET /oauth/callback?code=CODE&state=STATE&iss=https%3A%2F%2Fauth.assinafy.com.br
```

On refusal the callback carries `error=access_denied` and may include `error_description`. Validate the state and issuer on this path too, then stop. On approval, the server sends `POST /v1/oauth/token` as `application/x-www-form-urlencoded`.

```text
grant_type=authorization_code&code=CODE&redirect_uri=https%3A%2F%2Fapp.example.com%2Foauth%2Fcallback&client_id=CLIENT_ID&client_secret=CLIENT_SECRET&code_verifier=VERIFIER&resource=https%3A%2F%2Fapi.assinafy.com.br
```

Public applications omit `client_secret`. A successful response is a plain object, without the usual `data` wrapper:

```json
{"access_token":"ACCESS_TOKEN","token_type":"Bearer","expires_in":3600,"scope":"documents:read documents:write openid","refresh_token":"REFRESH_TOKEN","id_token":"ID_TOKEN"}
```

`refresh_token` exists only with `offline_access`; `id_token` only with `openid`. The returned scope omits `offline_access`. Validate the ID token signature, issuer, audience and expiry with an OpenID Connect library before using its subject. Token errors are `{ "error": "...", "error_description": "..." }` (`invalid_grant`, `invalid_client`, `invalid_target`, `invalid_scope`, `invalid_request`, `unsupported_grant_type`). The access token lasts one hour and belongs to the single workspace returned by `GET /v1/accounts`. Send it only as `Authorization: Bearer`; inspect the granted scopes. For `403 InsufficientScope`, read the missing scope from `WWW-Authenticate` or the response message and reconnect with the required permission. Request `account:read` for the workspace profile and signing features.

Use `documents:read` for documents, capacities and notification history, and `documents:write` to request signatures. The workspace list has the usual response wrapper with an array of accounts in `data`. Bind the returned account ID to the connection. The token exchange grant advertised in discovery is reserved for internal service clients. An unverified application can hold up to 25 active connections, each one user in one workspace. The authorize and token endpoints accept 50 requests per minute per IP.

For OpenID Connect, request `openid` and add `profile` for a name and `email` for an email address. If you sent a `nonce`, verify it in the ID token. Send the access token to `GET /v1/oauth/userinfo` with no body. Check that `sub` matches the validated ID token. A response with all three scopes looks like this.

```json
{"sub":"USER_ID","name":"Example User","email":"user@example.com","email_verified":true}
```

On expiry, send this form to the same token endpoint. The optional `resource` must match the original value. Omit `client_secret` for public clients on both refresh and revocation.

```text
grant_type=refresh_token&refresh_token=REFRESH_TOKEN&client_id=CLIENT_ID&client_secret=CLIENT_SECRET
```

The response uses the token shape above without `id_token`. Serialize refreshes per connection and atomically save the new refresh token, valid for 30 days. Reusing the previous token revokes the connection. If refresh fails with `invalid_grant`, ask the user to reconnect.

On disconnect, send the current refresh token to `POST /v1/oauth/revoke` as form data to end the authorization. If no refresh token exists, send the access token.

```text
token=REFRESH_TOKEN&client_id=CLIENT_ID&client_secret=CLIENT_SECRET
```

Authenticated requests return `200` with `{"status":200,"message":"","data":[]}` even for an unknown or revoked token. Failed client authentication returns `401` with `{"error":"invalid_client","error_description":"Client authentication failed."}`.

**OAuth application tokens cannot manage embed origins or mint embed sessions.** `documents:write` does not lift that restriction. An OAuth-only marketplace integration must use the supported external invitation flow; embedded signing requires an authorized backend API key or user bearer token. This browser SDK does not authenticate to the API or change its authorization rules.

## Request and response conventions

Ordinary JSON responses use `{ "status": 200, "message": "", "data": ... }`. Examples labeled `data` omit that wrapper. Replace the sample dates with your own: `send_at` and `expires_at` must be in the future. The [OpenAPI document](https://api.assinafy.com.br/v1/docs/openapi.json) defines the request bodies, response schemas and optional expansions by path and HTTP method.

Check the HTTP status before reading `data`. Errors can include `code` and `errors: [{ field, code, message }]`. Branch on codes, since messages are localized. Respect `Retry-After` on `429`. A `429 FreePlanEmailLimit` refusal creates no assignment or envelope and sends no invitations. A free workspace above its signer limit answers `403 FreePlanSignerLimit`. If the invitations exceed the entire daily allowance, creation returns `429 FreePlanEmailLimitExceeded`. Waiting does not help, so reduce the number of recipients. A `503` during the free plan email limit check also leaves nothing created or charged. Retry later.

```json
{"status":429,"data":null,"message":"The free plan has reached its daily signer email limit. Try again in 3 hours.","code":"FreePlanEmailLimit"}
```

After a timeout, repeat a document upload or a signer, assignment or envelope creation with its original `Idempotency-Key`. For other writes, read the resource before retrying. On uploads and signers the key belongs to the user, workspace and route: a retry returns the first resource, `404` if it was deleted, or `409 IdempotencyKeyInUse` while the first request runs. An OAuth token needs `documents:read` for the key to count.

## 0. Check the entitlement

`GET /v1/accounts/{accountId}?expand=signing_features` (OAuth: `account:read`) reports what the workspace's subscription includes:

```json
{"status":200,"message":"","data":{"resource":"account","id":"ACCOUNT_ID","name":"Example","primary_color":null,"secondary_color":null,"notification_sender_type":"User","require_mfa":false,"roles":["owner"],"is_delete_allowed":true,"created_at":"2026-11-24T12:00:00Z","limits":{"webhook_endpoints":1},"signing_features":{"Embed":true,"WhatsappNotification":true,"DigitalCertificate":false,"VerificationIdDocumentFaceMatchBasic":false,"Teams":false,"VerificationBypass":false}}}
```

`require_mfa` governs member logins. It does not change signer verification. With `Embed: false`, the embed origin endpoints, `"embedded": true` on a signer and session minting answer `403 PlanRestricted`. `true` is not a promise: credits and assignment rules still apply.

## 1. Register an origin

`POST /v1/accounts/{accountId}/embed-origins`, JSON request:

```json
{"origin":"https://app.example.com"}
```

Response:

```json
{"status":200,"message":"","data":{"resource":"account_embed_origin","id":"ORIGIN_ID","origin":"https://app.example.com","created_at":"2026-11-24T12:00:00Z"}}
```

`GET` lists origins oldest first, with `data` like `[{"id":"ORIGIN_ID","origin":"https://app.example.com","created_at":"2026-11-24T12:00:00Z"}]`. `PUT /v1/accounts/{accountId}/embed-origins/{originId}` takes the same body as creation and returns the updated origin with its original ID. `DELETE` takes no body and returns `data: []`. Removing the last origin makes new sessions answer `409 embed_origins_missing`.

Register up to ten exact HTTPS origins. HTTP works only on localhost and 127.0.0.1. Omit paths, queries, fragments, credentials and wildcards. The service lowercases the host and drops a trailing `/` and the default port. Invalid and duplicate origins return `400` with `errors[].code` set to `invalid` or `duplicate`. In nested frames, register every ancestor origin that the browser reports to the signing frame.

## 2. Upload and select the signer

Upload a PDF, DOC, DOCX or ODT with `POST /v1/accounts/{accountId}/documents`, `multipart/form-data` field `file`, up to 25 MB and 2,000 pages. Other content returns `415`. Send a unique `Idempotency-Key`. Let your HTTP client set the multipart boundary. Save `data.id` as `documentId`. `GET /v1/documents/{documentId}` returns status, pages and assignment; wait for `metadata_ready` when placing fields or creating an envelope. A virtual assignment may be created earlier, but a session can return `409 document_not_ready` until processing finishes.

Example upload response `data` for `file=@agreement.pdf` with no team selected

```json
{
  "resource":"document","id":"DOCUMENT_ID","account_id":"ACCOUNT_ID","team_id":null,
  "name":"agreement.pdf","status":"uploaded","pages":[],"is_closed":false,
  "artifacts":{"original":"https://api.assinafy.com.br/v1/documents/DOCUMENT_ID/download/original"},
  "signing_url":"https://app.assinafy.com.br/sign/DOCUMENT_ID","verification_code":null,"verification_url":null,
  "decline_reason":null,"declined_by":null,"tags":[],"template_id":null,
  "created_at":"2026-11-24T12:00:00Z","updated_at":"2026-11-24T12:00:00Z"
}
```

Read the document with no request body. The response uses the upload shape above and includes `has_contract` and an `assignment` that starts as `null`. Once prepared, expect a thumbnail in `artifacts` and a `pages` entry per page, for example `{"id":"PAGE_ID","number":1,"width":1275,"height":1650,"download_url":"https://api.assinafy.com.br/v1/documents/DOCUMENT_ID/pages/PAGE_ID/download"}`. Use the session URL from step 4 for the iframe. Never pass the document's `signing_url` to `create`.

Create a signer with `POST /v1/accounts/{accountId}/signers`:

```json
{"full_name":"Example Signer","email":"signer@example.com","whatsapp_phone_number":"+5511999999999"}
```

Response

```json
{"status":200,"message":"","data":{"resource":"signer","id":"SIGNER_ID","full_name":"Example Signer","email":"signer@example.com","whatsapp_phone_number":"+5511999999999","government_id":null,"has_accepted_terms":false,"language":null}}
```

`full_name` is required. Supply `email` for Email verification and `whatsapp_phone_number` (E.164) for WhatsApp. An undeliverable email returns `400 InvalidEmail`. Save `data.id`. For an existing contact, search with `GET /v1/accounts/{accountId}/signers?search=signer%40example.com&page=1&per-page=20`. Check the exact address and contact ID before using a result. The `data` array contains signer objects like the one above, which can omit `resource`. Page through results as needed (up to 50 per page).

## 3. Create an assignment

`POST /v1/documents/{documentId}/assignments`, with a unique `Idempotency-Key` header:

```json
{"method":"virtual","signers":[{"id":"SIGNER_ID","verification_method":"Email","notification_methods":["Email"],"embedded":true}]}
```

Example response `data` for one embedded signer

```json
{
  "resource":"assignment","id":"ASSIGNMENT_ID","document_id":"DOCUMENT_ID",
  "created_at":"2026-11-24T12:01:00Z","sender_email":"sender@example.com",
  "method":"virtual","expires_at":null,"message":null,"copy_receivers":[],
  "signers":[{
    "id":"SIGNER_ID","full_name":"Example Signer","email":"signer@example.com",
    "whatsapp_phone_number":"+5511999999999","government_id":null,"has_accepted_terms":false,"language":null,
    "completed":false,"verification_method":"Email","notification_methods":["Email"],
    "step":1,"notified":true,"identity_verification_status":null,
    "notification_history":[{"event":"signature_request","status":"sent","error_code":null,"error_message":null,"sent_at":"2026-11-24T12:01:00Z","failed_at":null}]
  }],
  "items":[{
    "id":"ITEM_ID","page":null,"completed":false,"display_settings":[],"value":null,
    "signer":{"id":"SIGNER_ID","full_name":"Example Signer","email":"signer@example.com","whatsapp_phone_number":"+5511999999999","government_id":null,"has_accepted_terms":false,"language":null},
    "field":{"id":"FIELD_ID","name":"Virtual","type":"virtual","regex":null,"is_pre_defined":true,"is_active":true,"is_required":false,"is_standard":false,"is_read_only":false,"is_visible":false}
  }],
  "summary":{"signer_count":1,"completed_count":0,"signers":[{"id":"SIGNER_ID","full_name":"Example Signer","email":"signer@example.com","whatsapp_phone_number":"+5511999999999","government_id":null,"has_accepted_terms":false,"language":null,"completed":false}]},
  "signing_urls":[{"signer_id":"SIGNER_ID","url":null,"embedded":true}]
}
```

Save `data.id` as `assignmentId`. Read-only members may receive no `signing_urls`. Only signers whose turn has arrived appear there. Check `embedded` because WhatsApp-only invitations also have a null URL. The nested assignment in a document read omits the top-level `resource` marker.

A document takes one assignment. Retrying with the same `Idempotency-Key` after a lost response returns the assignment as it stands, without sending or charging again, even if the body changed. The key is case-sensitive, belongs to the document and does not expire. `409 IdempotencyKeyInUse` means that the first request is still running, so try again shortly. Any other key, or none, returns `400` once an assignment exists. The API ignores the key of an OAuth token without `documents:read`. In that case, reconnect with the scope or check the document in the dashboard before retrying.

Optional creation fields include `message`, `copy_receiver_ids` (contact IDs for signed copies), `reminder` and `expires_at`. Send an ISO 8601 deadline with a time zone at least an hour ahead. The response lists copy recipients in `copy_receivers`. To change the deadline later, send `{"expires_at":"2026-12-31T23:59:59-03:00"}`, or `null` to remove it, to `PUT /v1/documents/{documentId}/assignments/{assignmentId}/reset-expiration`. It returns the updated assignment and emails the pending signers invited by email whose turn has come.

Send one channel in `notification_methods`. Two return `400`. An empty array or omitted field infers the channel from verification. When only the channel is supplied, the API infers the matching verification method. When both fields are absent, the default is Email for both. Supply a compatible contact address for the chosen channel, including for external methods.

| Verification | Notification | Embedded | Additional requirements |
|---|---|---|---|
| `Email` | `["Email"]` | Yes | Signer email |
| `Whatsapp` | `["Whatsapp"]` | Yes | Signer `whatsapp_phone_number`, `WhatsappNotification` feature |
| `Bypass` | None sent | Yes | `VerificationBypass` feature, enabled per account; no invitation or code, so your application identifies the signer |
| `DigitalCertificate` | `["Email"]` or `["Whatsapp"]` | No | ICP-Brasil certificate, CPF/CNPJ in `government_id`, `DigitalCertificate` feature, `virtual`, alone in the signing step |
| `IdDocumentFaceMatchBasic` | `["Email"]` or `["Whatsapp"]` | No | Full name and valid CPF, `VerificationIdDocumentFaceMatchBasic` feature |

For an account authorized to identify its own signers, send `{"id":"SIGNER_ID","verification_method":"Bypass","embedded":true}` inside `signers`. Omit `notification_methods`. The response can report `notification_methods: ["Bypass"]` and `notified: true` with an empty history.

For certificate or identity verification, omit `embedded` or set it to `false`. A certificate request uses the same assignment response shape.

```json
{"method":"virtual","signers":[{"id":"SIGNER_ID","verification_method":"DigitalCertificate","notification_methods":["Email"]}]}
```

With `IdDocumentFaceMatchBasic`, inspect `signers[].identity_verification_status`. An `InReview` signer can sign and advance the signing order. The document can then wait in `pending_identity_review`. Approval releases it for certification once all reviews and signatures are complete. Rejection cancels the document or the whole envelope. A third-party OAuth app cannot decide the review. A signer can restart an `Expired` capture. A `Declined` or `Abandoned` check requires a new request on another document.

Mismatched channels and embedded certificate or identity checks return `400`. Price an assignment with `POST /v1/documents/{documentId}/assignments/estimate-cost` using the assignment body. The envelope estimate has the same response shape.

```json
{"status":200,"message":"","data":{"documents":1,"credits":0,"needs_extra_document":false,"extra_document_cost":0,"total_credits":0,"breakdown":[],"document_balance":5,"credit_balance":10,"has_sufficient_resources":true,"blocking_reason":null,"message":null}}
```

For a priced method, `breakdown` contains entries such as `{"code":"NotificationWhatsapp","name":"WhatsApp Notification","cost":0.45,"quantity":1,"unit_cost":0.45}`. Use the returned price for the workspace. Certificate signatures add `SignatureDigitalCertificate` and identity checks add `VerificationIdDocumentFaceMatchBasic`.

Estimates send nothing. They can succeed even when creation would reject the signing order, duplicate contacts or reminder schedule, or exceed the daily email limit. Check `has_sufficient_resources` and `blocking_reason`. Pass `total_credits` as `max_total_credits` at creation to cap spending. A higher price returns `409 CreditCeilingExceeded`.

### Review, transfer and scrolling

An assignment can require approval before the first signing step. On eligible paid plans, list distinct approver contacts and at least one signer. Approvers verify by `Email` or `Whatsapp` and all must approve. Rejection stops the document. Only mint for a signer whose step is active.

```json
{"method":"virtual","approvers":[{"id":"APPROVER_ID","verification_method":"Email"}],"require_scroll_to_end":true,"signers":[{"id":"SIGNER_ID","embedded":true}]}
```

`require_scroll_to_end` is an assignment creation option. Send a JSON boolean. When enabled, the signing page waits for the signer to reach the end before submitting. A missing scroll confirmation returns `400 ScrollToEndRequired`. This records the signer's declaration.

On eligible paid plans, `"allow_handoff":true` on an assignment or envelope lets a verified Email or Whatsapp signer transfer the request once. **An embedded signer cannot transfer (`403`)**, so this option serves the other signers of the document. In an envelope it covers all their remaining eligible documents. The new invitation uses the original channel at the current price. These options use the regular assignment or envelope response. Neither approval nor handoff adds an SDK event.

Set `"require_signature_image":true` on an assignment or envelope to require each signer to have a signature image before signing. An image from an earlier document counts, and a digital certificate signer needs none. Signing without one returns `400 SignatureMissing`. It matters for `virtual` documents, since `collect` always needs an image. Send a JSON boolean at creation. The assignment estimate does not check it.

On a paid plan, `"hide_signers":true` on an assignment or envelope hides the signers from each other on the signing page, in the messages they get and in each signer's certified copy. You, the approvers and the copy recipients still get the whole document, with every name. Add `"hide_signer_count":true` to hide how many there are too; alone it returns `400`. Your backend still reads every signer, and the assignment then reports the options that are on. A `DigitalCertificate` signer cannot be combined with them (`400`). Both estimates check these options. Text inside the document is not changed.

### Replace a pending signer

**An embedded signer cannot be replaced (`403`).** To change the person, cancel the request and create a new one. To correct their email or phone, update the contact with `PUT /v1/accounts/{accountId}/signers/{signerId}` before they verify, then resend the code as described in [manual reminders](#manual-reminders).

On a paid plan, the member who sent the document can hand the pending signature of an Email or Whatsapp signer who is not embedded to another workspace contact. Use an API key or user token, since OAuth applications cannot call these endpoints. First read `GET /v1/documents/{documentId}/signers/{signerId}/replacement` (no body):

```json
{"status":200,"message":"","data":{"documents":[{"id":"DOCUMENT_ID","name":"agreement.pdf"}],"channels":["Email"],"credits":0}}
```

`channels` lists the contact details the new person needs, and `credits` is the invitation price. Confirm them, then send `POST` to the same path:

```json
{"document_ids":["DOCUMENT_ID"],"signer_id":"NEW_SIGNER_ID","reason":"The signer left the company","max_total_credits":0}
```

Send every listed document ID, in the same order. `reason` is required, up to 255 characters without HTML. `max_total_credits` caps the charge (`409 CreditCeilingExceeded`). Success returns `data: []` and keeps existing signatures and fields. Any other `409` means that the pending documents or the recipient changed, so read the preview again. `404` means that the signer has nothing pending on that document.

### Placed fields and signing order

Use `GET /v1/accounts/{accountId}/fields?include_standard=true` to include the built-in `signature`, `initial` and `signatureDate` fields. The response is an array of field definitions in `data`, with the same keys as `items[].field` above. Use each selected field's `id` and the prepared document's page IDs.

```json
{"method":"collect","signers":[{"id":"SIGNER_ID","verification_method":"Email","notification_methods":["Email"],"embedded":true}],"entries":[{"page_id":"PAGE_ID","fields":[{"signer_id":"SIGNER_ID","field_id":"FIELD_ID","display_settings":{"left":72,"top":72,"width":240,"height":80,"fontSize":22}}]}]}
```

Geometry is in pixels of the 150-DPI page image, from the upper-left corner; keep it inside the page's `width` and `height`. Each signer must own at least one placed field. On fields other than `signature`, `initial` and `signatureDate`, `field_name` (up to 255 characters) and `field_required` (boolean) replace the definition's name and requirement for this document only. Digital certificates cannot sign `collect` assignments. For sequential signing, every signer must provide `step`, contiguous from 1; later steps cannot mint a usable session until activated (`409 document_unavailable`).

For example, to invite a witness after the first signer finishes and enable weekly email reminders on an eligible plan, send the following assignment body.

```json
{"method":"virtual","reminder":"weekly","signers":[{"id":"SIGNER_ID","embedded":true,"step":1},{"id":"WITNESS_ID","embedded":true,"step":2,"sign_as":"Witness"}]}
```

Signers sharing a step sign in parallel. The response follows the same assignment shape, with `notified: false` for waiting signers. With `collect`, each item also identifies the page, field and display settings. Read the capacities separately via `GET /v1/documents/{documentId}/signer-capacities`. Its `data` is `[{"signer_id":"SIGNER_ID","sign_as":"Sign"},{"signer_id":"WITNESS_ID","sign_as":"Witness"}]`. A capacity labels the certificate and leaves verification unchanged.

### One person signing in two capacities

On a standalone assignment, use the same exact ID twice with distinct `sign_as` values and identical verification, notification, step and embed settings.

```json
{"method":"virtual","signers":[{"id":"SIGNER_ID","sign_as":"Party","embedded":true},{"id":"SIGNER_ID","sign_as":"LegalRepresentative","embedded":true}]}
```

The signer receives one invitation, verifies once and signs once. The assignment has one signer and two virtual items. The capacities endpoint returns `[{"signer_id":"SIGNER_ID","sign_as":"Party"},{"signer_id":"SIGNER_ID","sign_as":"LegalRepresentative"}]` in `data`. With `collect`, set `sign_as` on each of that person's fields and place at least one per capacity. Other duplicate contacts return `400`. Envelopes take each signer once, with one capacity across all their documents.

### Schedule the request

On an active paid plan or contract, `POST /v1/documents/{documentId}/scheduled-sends` keeps an assignment request and creates it later. Send the assignment body plus `send_at`, from one hour to 90 days ahead. An `expires_at` must be at least two hours after `send_at`.

```json
{"send_at":"2026-12-01T12:00:00Z","method":"virtual","signers":[{"id":"SIGNER_ID","verification_method":"Email","notification_methods":["Email"],"embedded":true}]}
```

Response

```json
{"status":200,"message":"","data":{"resource":"scheduled_send","id":"SCHEDULED_SEND_ID","type":"assignment","document_ids":["DOCUMENT_ID"],"status":"pending","send_at":"2026-12-01T12:00:00Z","next_attempt_at":null,"assignment_id":null,"envelope_id":null,"failure_reason":null,"created_at":"2026-11-24T12:00:00Z","processed_at":null}}
```

For an envelope, send the envelope body plus `send_at` to `POST /v1/accounts/{accountId}/scheduled-sends`. This route ignores `Idempotency-Key`, so list the scheduled sends before retrying. A document takes one pending scheduled send at a time.

| Method and path | Request | Result |
|---|---|---|
| `GET /v1/accounts/{accountId}/scheduled-sends` | Optional `page`, `per-page` and `document_id` query | Array of scheduled sends, newest first |
| `PUT /v1/accounts/{accountId}/scheduled-sends/{scheduledSendId}/cancel` | No body | Scheduled send with `status: "cancelled"` |
| `PUT /v1/accounts/{accountId}/scheduled-sends/{scheduledSendId}/send` | No body | Scheduled send made now |

OAuth applications need `documents:write` for all of them. The list also requires `documents:read`. `status` moves from `pending` to `processing`, then to `sent` or `failed`, with the cause in `failure_reason`. Only a `pending` send can be cancelled or sent now, otherwise the API returns `409`. Nothing is sent or charged before `send_at` or a send-now request, and balance is checked at that time. Mint a session only after `status` is `sent`: use `assignment_id`, or read each document's assignment for an `envelope_id`.

## 4. Mint and mount

`POST /v1/documents/{documentId}/assignments/{assignmentId}/signers/{signerId}/embed-sessions` has no request body. Successful response:

```json
{"status":200,"message":"","data":{"url":"https://app.assinafy.com.br/embed/SESSION_TOKEN","expires_at":"2026-11-24T12:06:00Z"}}
```

Return only `{ "url": "..." }` from your authenticated application route, with `Cache-Control: no-store`. The URL is a bearer credential, expires in five minutes and is consumed once. Request a fresh URL for each new SDK instance. The signing frame exchanges the token; your application must not prefetch or exchange it first. Mint with the API key or user token of an owner or organizer of the workspace; other members get `403` without a code. Limit: 30 sessions per hour for each signer of an assignment, then `429` with `Retry-After`. The refusal codes and their handling are in the README.

Use `create({ sessionUrl: url })`, register handlers, then `mount(target)` as in the README. Destroy on leaving the screen. Wait for `ready` to confirm the origin handshake. Document preparation can continue after this event. For errors and all event payload types, see [the SDK reference](sdk.md).

## Envelopes

Prepare each document to `metadata_ready` without an assignment, then `POST /v1/accounts/{accountId}/envelopes`:

```json
{"name":"Example agreement and attachment","signers":[{"id":"SIGNER_ID","verification_method":"Email","notification_methods":["Email"],"embedded":true}],"documents":[{"id":"DOCUMENT_1","method":"virtual","signer_ids":["SIGNER_ID"]},{"id":"DOCUMENT_2","method":"virtual","signer_ids":["SIGNER_ID"]}]}
```

Send a unique `Idempotency-Key` per envelope. Reuse it for retries only. The key is case-sensitive and scoped to the workspace. A different body with the same key still refers to the first creation. After deletion the original envelope can no longer be retrieved with the key. A retry returns the original envelope or `409 IdempotencyKeyInUse` while creation is in progress. Estimate first with `POST /v1/accounts/{accountId}/envelopes/estimate-cost` and the same JSON body. Creation accepts `max_total_credits`. Each document can also take its own `expires_at` and `copy_receiver_ids`.

Example `data` from creation or `GET /v1/accounts/{accountId}/envelopes/{envelopeId}`

```json
{
  "resource":"envelope","id":"ENVELOPE_ID","name":"Example agreement and attachment",
  "team_id":null,"message":null,"created_at":"2026-11-24T12:01:00Z",
  "counts":{"pending_signature":2},
  "documents":[
    {
      "id":"DOCUMENT_1","position":1,"name":"agreement.pdf","status":"pending_signature",
      "artifacts":{"original":"https://api.assinafy.com.br/v1/documents/DOCUMENT_1/download/original","thumbnail":"https://api.assinafy.com.br/v1/documents/DOCUMENT_1/thumbnail"},
      "signers":[{"id":"SIGNER_ID","full_name":"Example Signer","email":"signer@example.com","whatsapp_phone_number":null,"completed":false,"signed_at":null}]
    },
    {
      "id":"DOCUMENT_2","position":2,"name":"attachment.pdf","status":"pending_signature",
      "artifacts":{"original":"https://api.assinafy.com.br/v1/documents/DOCUMENT_2/download/original","thumbnail":"https://api.assinafy.com.br/v1/documents/DOCUMENT_2/thumbnail"},
      "signers":[{"id":"SIGNER_ID","full_name":"Example Signer","email":"signer@example.com","whatsapp_phone_number":null,"completed":false,"signed_at":null}]
    }
  ],
  "signing_urls":[{"signer_id":"SIGNER_ID","url":null,"embedded":true}]
}
```

Each document has its own assignment, certificate and final status. Read `data.assignment.id` from `GET /v1/documents/{documentId}`. The envelope groups document statuses in `counts`, which is null when no documents remain. It has no single signing status.

List with `GET /v1/accounts/{accountId}/envelopes?page=1&per-page=20`. The `data` array contains envelopes with only the thumbnail URL under each document's `artifacts`. Read the individual envelope for available downloads. To resolve membership from a document, use `GET /v1/documents/{documentId}?expand=envelope` for `"envelope":{"id":"ENVELOPE_ID","name":"Example agreement and attachment"}` or `?expand=envelope_id` for `"envelope_id":"ENVELOPE_ID"`. Either field is null without a current envelope.

Mint on any document still waiting for this signer. One invitation code verifies them across the envelope. Wait for the list of pending documents to load after `ready`. An embedded envelope with `Bypass` can remain on the preparation screen. If the list fails to load, check each document and signing step on the backend before offering another attempt. Keep the existing envelope and assignments.

The frame posts `signed` or `declined` once the signer has no document left: `document_id` is the session's document and `document_ids` lists the documents completed in that final step. Earlier documents completed in the frame post nothing, and an outcome detected outside the frame carries no `document_ids`. Confirm every expected document on the backend before granting access.

Creation requires the Envelopes feature (`403 PlanRestricted`) and counts as one document for billing. Envelopes allow 20 documents at a time, 60 over their lifetime and 20 signers (three distinct signers by default on the free plan). Every signer must appear on a document. Omit sequential `step`. For `collect`, supply `entries` and matching `signer_ids`. An external certificate signer signs alone on each virtual document and incurs a charge on each. Identity checks and initial notifications are priced once per signer across the envelope.

Use the envelope path above as the base for these operations.

| Method and suffix | Request body | Result |
|---|---|---|
| `PATCH` | `{"name":"Revised agreement","message":"Please review both files.","document_ids":["DOCUMENT_2","DOCUMENT_1"]}` | Updated envelope. Send only changed fields. Reordering requires every document exactly once. No new invitation is sent. |
| `PUT /team` | `{"team_id":"TEAM_ID"}` | Updated envelope and team placement for its documents. Owners can send `null` for the team ID to remove it. |
| `POST /documents` | `{"id":"DOCUMENT_3","method":"virtual","signer_ids":["SIGNER_ID"]}` | Updated envelope. Selected existing signers keep their embed settings and invitation methods. The request accepts its own `max_total_credits` ceiling. |
| `DELETE /documents/{documentId}` | None | Updated envelope. The service cancels the removed open document and sends notices. A closed document returns `409 DocumentClosed`. The original invitation can still lead to other documents. Deleting the detached document can return `409 EnvelopeOpen` until the others close. |
| `GET /activities` | None | Array of document activities with `document_id` and `document_name`. |
| `GET /download/original` | None | ZIP of originals in envelope order. Use `certificated`, `certificate-page`, `pades` or `bundle` for available certified files. No matching files returns `404`. |
| `PUT /cancel` | None | An array of results such as `[{"id":"DOCUMENT_1","status":"rejected_by_user","cancelled":true}]`. Repeating leaves closed documents alone. |
| `DELETE` | None | `[]` after closure, otherwise `409 EnvelopeOpen`. Documents remain available separately. |

Example activity `data` for `GET /activities`. The payload depends on the event. The document endpoint `GET /v1/documents/{documentId}/activities` omits the two envelope-specific document fields.

```json
[{"id":4,"event":"document_uploaded","message":"Document uploaded.","payload":[],"origin":null,"created_at":"2026-11-24T12:00:00Z","document_id":"DOCUMENT_1","document_name":"agreement.pdf"}]
```

## Contracts

Contract tracking attaches business terms to a document; it does not change the iframe protocol or signing method. `PUT /v1/accounts/{accountId}/documents/{documentId}/contract`:

```json
{"status":"draft","counterparty_name":"Example Company","value":1200,"currency":"BRL","start_date":"2026-11-24","end_date":"2027-11-24","auto_renew":false}
```

Response:

```json
{"status":200,"message":"","data":{"resource":"document_contract","document_id":"DOCUMENT_ID","status":"draft","counterparty_name":"Example Company","counterparty_taxpayer_id":null,"value":1200,"currency":"BRL","start_date":"2026-11-24","end_date":"2027-11-24","auto_renew":false,"renewal_term_months":null,"notice_period_days":null,"term":1,"owner_id":null,"metadata":null,"external_references":[],"created_at":"2026-11-24T12:00:00Z","updated_at":"2026-11-24T12:00:00Z"}}
```

`GET` on the same path returns the same terms plus `amendments`, or `404 NoContractTerms` for an untracked document. List with `GET /v1/accounts/{accountId}/contracts?page=1&per-page=20` for an array of root contracts in `data`, most recently updated first. Add `expand=document` for the associated document on each result.

Send the returned `updated_at` on subsequent writes to detect concurrent changes (`409 ContractChanged`). The API compares timestamps to the second. Omit this field on creation. For a pending amendment use the link's timestamp. Omitted attributes stay unchanged. Clear nullable attributes with `null`. Sending `external_references` replaces that entire list. For example, `{"external_references":[{"system":"crm","id":"123"}],"metadata":{"region":"South"}}` replaces the references and stores a text field. Use `[]` to remove all references.

A new contract can start as `draft` or `active`. Historical records can start as `expired` with a past end date, or `terminated` with an end date. An active contract cannot return to draft. A document already cancelled, declined or expired can retain and update existing terms, but cannot acquire new ones.

Renew with `POST .../contract/renew` and `{"term":1}` (the current term) or `{"end_date":"2028-11-24"}`. Terminate with `POST .../contract/terminate` and `{"reason":"Agreement ended"}`. Both accept `updated_at` and return the root contract shape above. Renewal increments `term` and moves `end_date` forward by `renewal_term_months` (default 12) or to the later date supplied. A repeated request with the previous term returns `400`, or `409` with a stale timestamp. Renewal accepts a new `value` and can reopen an expired contract. Termination sets `status` to `terminated`, stops lifecycle alerts and prevents renewal.

To amend a contract, use the **amending document's** contract path with `PUT` and `{"parent_document_id":"DOCUMENT_ID","relation_type":"amendment","value":1250}`. Example response `data`

```json
{
  "resource":"document_contract_amendment","document_id":"AMENDMENT_ID","document_name":"amendment.pdf",
  "parent_document_id":"DOCUMENT_ID","relation_type":"amendment","number":null,"status":"pending",
  "document_status":"metadata_ready","apply_error":null,"currency":"BRL","terms":{"value":1250},
  "changes":{"value":{"from":1200,"to":1250}},"applied_at":null,
  "created_at":"2026-11-24T12:05:00Z","updated_at":"2026-11-24T12:05:00Z"
}
```

Check `resource` before reading the result. The change applies on certification. Read `GET .../contract/related` from any family member to retrieve root terms with the amendment array. Use the same link request and response for `relation_type: "renewal"` (changes to `end_date` and `value`) or `"termination"` (only `end_date`). While pending, send `{"parent_document_id":null}` to unlink. The response describes the removed link. Read the root again to confirm membership. Applied changes are read-only. Check `status` and `apply_error` before using the updated terms.

## Notifications and completion

Invitations and reminders are backend operations, not SDK events. A successful assignment/envelope response does not prove notification delivery. `GET /v1/documents/{documentId}/notification-history` answers each signer's sends:

```json
{"status":200,"message":"","data":[{"signer_id":"SIGNER_ID","notification_history":[{"event":"signature_request","status":"delivered","error_code":null,"error_message":null,"sent_at":"2026-11-24T12:00:00Z","failed_at":null,"delivered_at":"2026-11-24T12:00:05Z","opened_at":null}]}]}
```

`status` records the furthest stage reached, one of `sent`, `delivered`, `opened` or `failed`. Failures include an `error_code` such as `AddressNotFound` or `NotOnWhatsapp`. Opens can reflect automated link checks. A signer without invitations has an empty history. To follow delivery without polling, subscribe a webhook endpoint to `signature_request_delivery_failed`, which covers both channels, and to `signature_request_delivered` and `signature_request_opened`, which cover email only.

To see rendered WhatsApp content, use `GET /v1/documents/{documentId}/assignments/{assignmentId}/whatsapp-notifications` (OAuth scope `documents:read`). Button entries contain labels only.

```json
{"status":200,"message":"","data":[{"sent_at":"2026-11-24T12:01:00Z","header":"Agreement","body":"Please review this document.","buttons":[{"text":"Open document"}],"phone_number":"+5511999999999","signer_id":"SIGNER_ID"}]}
```

### Automatic email reminders

Set `reminder` to `"daily"` or `"weekly"` when creating an assignment or envelope. Omit it or use `null` to disable scheduling. Invalid values return `400`. The free plan returns `403 PlanRestricted` for either schedule. The envelope estimate validates the schedule and excludes future reminder charges. An assignment estimate can succeed with a schedule that creation refuses. Each automatic reminder costs the manual email reminder price. Insufficient balance postpones the attempt until the next hour.

Only Email recipients qualify. Up to five automatic reminders per signer go out on weekdays between 09:00 and 18:00 São Paulo time. The interval starts at the invitation or most recent reminder, including a manual one. Signing, closure or expiration ends the schedule. A permanent bounce or spam report pauses reminders until a later email succeeds. Each envelope reminder groups the signer's pending documents, including later additions.

The signer can opt out via the link in a reminder. The signer-facing `PUT /v1/signers/stop-reminders` uses that link's signer authorization, takes no body and returns `{"status":200,"message":"","data":[]}`. It covers the whole envelope and leaves manual reminders and deadline notices enabled.

### Manual reminders

- Resend one document's invitation with `PUT /v1/documents/{documentId}/assignments/{assignmentId}/signers/{signerId}/resend` (no body). It is refused within two minutes of the previous reminder and after ten in 24 hours; price it first with `POST .../signers/{signerId}/estimate-resend-cost`.
- Remind an envelope signer with `PUT /v1/accounts/{accountId}/envelopes/{envelopeId}/signers/{signerId}/resend` (no body), priced by `POST .../estimate-resend-cost` on the same path.
- Both resend the existing code and share the reminder limits across an envelope and its documents. Changing the contact before verification issues a new code without sending it and invalidates an open session. Resend to deliver the new code, and on `session_expired` mint a fresh session.
- Invitations also work outside the iframe. An open frame can report `signed` with `via: "external"`.

A closed envelope returns `409 EnvelopeClosed` on resend. On the free plan, a document reminder can return `429 FreePlanEmailLimit` with `Retry-After`. A `503` sends nothing but counts toward the reminder limits. Both reminder estimates take no body and return `data` like `{"total":0,"breakdown":[],"credit_balance":10,"has_sufficient_credits":true}`. Check the reminder response's `is_sent` and then consult notification history for delivery. Document responses carry `{"is_sent":true,"document_id":"DOCUMENT_ID","signer_id":"SIGNER_ID"}`. Envelope responses carry `{"is_sent":true,"envelope_id":"ENVELOPE_ID","signer_id":"SIGNER_ID"}`.

### Watchers

A watcher follows a document without signing it and receives one email when it ends, whether signed by all, declined, cancelled or expired. A free workspace past its daily signer email limit sends only the one for a document signed by all. Set up to ten contacts that have an email address with `PUT /v1/documents/{documentId}/watchers`. The list replaces the previous one, and an empty array removes everyone. OAuth applications cannot use this endpoint.

```json
{"watcher_ids":["CONTACT_ID"]}
```

`PUT` and `GET` on this path return the contacts:

```json
{"status":200,"message":"","data":[{"id":"CONTACT_ID","full_name":"Example Watcher","email":"watcher@example.com","whatsapp_phone_number":null,"government_id":null,"has_accepted_terms":false,"language":null}]}
```

An unknown contact, a contact without an email address or a document that already ended returns `400`.

### Workspace alerts

Read `GET /v1/accounts/{accountId}/notification-policy` for member alerts. Owners can send a partial `PUT` such as `{"events":{"ContractRenewed":true}}`. Both return the full policy in `data`.

```json
{
  "editable":true,"owners_receive_all":false,
  "events":{
    "DocumentCompleted":true,"SignerDeclined":true,"DocumentCancelled":true,
    "DocumentAboutToExpire":true,"DocumentExpired":true,"DocumentExpirationReset":true,
    "DocumentProcessingFailed":true,"TemplateProcessingFailed":true,"SignerWhatsappFailed":true,"SignerEmailFailed":true,
    "ContractRenewalNotice":true,"ContractExpiring":true,"ContractExpired":true,"ContractRenewed":true,
    "SignerViewed":true,"SignerSigned":true,"SignerIdentityReviewRequired":true
  }
}
```

Disabled events suppress member alerts across channels, except the mandatory identity review email. Third-party OAuth applications cannot access workspace policy or personal preferences.

For personal email preferences use `GET /v1/users/self/notification-preferences` or send a partial `PUT` to the same path, for example `{"ContractRenewed":false}`. Changes apply across that user's workspaces. Both return all 16 preferences in `data`. `PlanLimitNear` and `PlanLimitReached` control monthly usage notices for owners of free workspaces. They are personal preferences and have no workspace policy keys. Empty updates, unknown keys and non-boolean values return `400` without saving changes.

```json
{"DocumentCompleted":true,"SignerDeclined":true,"DocumentCancelled":true,"DocumentAboutToExpire":true,"DocumentExpired":true,"DocumentExpirationReset":true,"DocumentProcessingFailed":true,"TemplateProcessingFailed":true,"SignerWhatsappFailed":true,"SignerEmailFailed":true,"ContractRenewalNotice":true,"ContractExpiring":true,"ContractExpired":true,"ContractRenewed":false,"PlanLimitNear":true,"PlanLimitReached":true}
```

### Confirm completion

Register a webhook endpoint with `POST /v1/accounts/{accountId}/webhooks/endpoints` (OAuth: `webhooks:write`):

```json
{"url":"https://app.example.com/webhooks/assinafy","email":"ops@example.com","events":["signer_signed_document","signer_rejected_document","user_rejected_document","document_expired","document_ready"],"signing_enabled":true}
```

Response

```json
{"status":200,"message":"","data":{"resource":"activity_event_subscription","id":"ENDPOINT_ID","name":null,"url":"https://app.example.com/webhooks/assinafy","email":"ops@example.com","events":["signer_signed_document","signer_rejected_document","user_rejected_document","document_expired","document_ready"],"is_active":true,"is_held":false,"held_since":null,"signing_enabled":true,"created_at":"2026-11-24T12:00:00Z","updated_at":"2026-11-24T12:00:00Z","secret":"whsec_BASE64_KEY"}}
```

Store `secret` on the server. Signatures follow [Standard Webhooks](https://www.standardwebhooks.com), so any library for that specification can verify them. To verify by hand, compute the HMAC-SHA256 of `{webhook-id}.{webhook-timestamp}.{raw body}` with the base64-decoded part of the secret after `whsec_`. Compare its base64 value in constant time with each space-separated `v1,` entry in the `webhook-signature` header. Reject timestamps more than a few minutes from your clock, and use `webhook-id` to ignore repeated deliveries. Answer with any `2xx`. A connection error, `408`, `429` or `5xx` is retried up to six attempts in all. After ten failures in a row the endpoint is paused (`is_held`) and probed until it answers. An OAuth application that loses the secret must rotate it with `POST /v1/accounts/{accountId}/webhooks/endpoints/{endpointId}/secret/rotate`.

Without a body, rotation stops the old secret at once. Send `{"keep_previous":true}` to keep it signing beside the new one for 24 hours, so you can switch without rejecting deliveries:

```json
{"status":200,"message":"","data":{"secret":"whsec_NEW_BASE64_KEY","previous_secret_expires_at":"2026-11-25T12:00:00Z"}}
```

Each delivery is a `POST` with this shape. `object` is the document with its assignment and pages, shortened here. Dates in webhook bodies are Unix times in seconds.

```json
{"id":184410,"event":"signer_signed_document","message":null,"payload":{"signer_full_name":"Example Signer"},"origin":null,"created_at":1795522200,"subject":{"type":"Signer","id":"SIGNER_ID","full_name":"Example Signer","email":"signer@example.com"},"object":{"type":"Document","id":"DOCUMENT_ID","status":"pending_signature"},"account_id":"ACCOUNT_ID"}
```

Use `signer_signed_document` to trigger a status refresh. A signer who finishes from a verified Assinafy account can complete an Email request without a `signer_email_verified` event. Reconcile with `GET /v1/documents/{documentId}` for each expected document. Match the assignment and signer IDs, check the signer's `completed` flag and wait for `status: "certificated"` if the workflow needs a certified file.

A fully signed document can still be `pending_signature`. On `GET /v1/accounts/{accountId}/documents/search?expand=awaiting_certification`, the document in the result array includes `"awaiting_certification":true` while it waits for certification. The next status is `certificating`. A signer can close the browser before an event reaches your application. Contract business status, signer completion and document certification are distinct states.

### Document retention

The API cannot delete a certified document on request. Check `GET /v1/documents/statuses` before scheduling deletion. It takes no body and returns an array of status records in `data`, including `{"code":"certificated","deletable":false}`. For a deletable document, `DELETE /v1/documents/{documentId}` takes no body and returns `data: []` on success. Deleting a pending request cancels it and notifies participants. To remove an unused upload safely, pass `?unassigned_only=true`. An existing assignment then returns `409 DocumentAssigned`.

A workspace on an eligible plan can set a retention period. Finished documents past it, certified ones included, are hidden and then erased 30 days later. Download the certified file if your application needs to keep it.
