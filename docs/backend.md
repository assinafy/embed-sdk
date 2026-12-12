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
{"access_token":"ACCESS_TOKEN","token_type":"Bearer","expires_in":3600,"scope":"documents:read documents:write offline_access openid","refresh_token":"REFRESH_TOKEN","id_token":"ID_TOKEN"}
```

`refresh_token` exists only with `offline_access`; `id_token` only with `openid`. Token errors are `{ "error": "...", "error_description": "..." }` (`invalid_grant`, `invalid_client`, `invalid_target`, `unsupported_grant_type`). The access token lasts one hour and belongs to the single workspace returned by `GET /v1/accounts`. Send it only as `Authorization: Bearer`; inspect the granted scopes. A `403` with `WWW-Authenticate: Bearer error="insufficient_scope"` names the scope to request on reconnection.

Refresh with `grant_type=refresh_token`, `refresh_token`, `client_id` and, for confidential apps, `client_secret` at the same endpoint; a refresh may repeat the original `resource` but never change it. Serialize refreshes and atomically save the rotated refresh token, valid for 30 days; replaying an old one revokes the connection. Revoke on disconnect with `POST /v1/oauth/revoke` using form fields `token`, `client_id` and the confidential client secret; it always answers `200`.

**OAuth application tokens cannot manage embed origins or mint embed sessions.** `documents:write` does not lift that restriction. An OAuth-only marketplace integration must use the supported external invitation flow; embedded signing requires an authorized backend API key or user bearer token. This browser SDK does not authenticate to the API or change its authorization rules.

## Request and response conventions

Ordinary JSON responses use `{ "status": 200, "message": "", "data": ... }`. Examples labeled `data` omit that wrapper. The [OpenAPI document](https://api.assinafy.com.br/v1/docs/openapi.json) defines the request bodies, response schemas and optional expansions by path and HTTP method.

Check the HTTP status before reading `data`. Errors can include `code` and `errors: [{ field, code, message }]`. Branch on codes, since messages are localized. Respect `Retry-After` on `429`. A `429 FreePlanEmailLimit` refusal creates no assignment or envelope and sends no invitations. After a timeout, read the resource first or reuse its supported idempotency key.

## 0. Check the entitlement

`GET /v1/accounts/{accountId}?expand=signing_features` (OAuth: `account:read`) reports what the workspace's subscription includes:

```json
{"status":200,"message":"","data":{"resource":"account","id":"ACCOUNT_ID","name":"Example","primary_color":null,"secondary_color":null,"notification_sender_type":"User","roles":["owner"],"is_delete_allowed":true,"created_at":"2026-11-24T12:00:00Z","limits":{"webhook_endpoints":1},"signing_features":{"Embed":true,"WhatsappNotification":true,"DigitalCertificate":false,"VerificationIdDocumentFaceMatchBasic":false,"VerificationBypass":false}}}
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

`GET` lists origins oldest first, with `data` like `[{"id":"ORIGIN_ID","origin":"https://app.example.com","created_at":"2026-11-24T12:00:00Z"}]`. `PUT /v1/accounts/{accountId}/embed-origins/{originId}` takes the same body as creation and returns the updated origin with its original ID. `DELETE` takes no body and returns `data: []`. Removing the last origin makes new sessions answer `409 embed_origins_missing`.

Register up to ten exact HTTPS origins. HTTP works only on localhost and 127.0.0.1. Omit paths, queries, fragments, credentials and wildcards. The service lowercases the host and drops a trailing `/` and the default port. Invalid and duplicate origins return `400` with `errors[].code` set to `invalid` or `duplicate`. In nested frames, register every ancestor origin that the browser reports to the signing frame.

## 2. Upload and select the signer

Upload a PDF with `POST /v1/accounts/{accountId}/documents`, `multipart/form-data` field `file`. Let your HTTP client set the multipart boundary. Save `data.id` as `documentId`. `GET /v1/documents/{documentId}` returns status, pages and assignment; wait for `metadata_ready` when placing fields or creating an envelope. A virtual assignment may be created earlier, but a session can return `409 document_not_ready` until processing finishes.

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

The document read includes `has_contract` and an `assignment` that starts as `null`. Once prepared, expect a thumbnail in `artifacts` and a `pages` entry per page, for example `{"id":"PAGE_ID","number":1,"width":1275,"height":1650,"download_url":"https://api.assinafy.com.br/v1/documents/DOCUMENT_ID/pages/PAGE_ID/download"}`. Use the session URL from step 4 for the iframe. Never pass the document's `signing_url` to `create`.

Create a signer with `POST /v1/accounts/{accountId}/signers`:

```json
{"full_name":"Example Signer","email":"signer@example.com","whatsapp_phone_number":"+5511999999999"}
```

Response

```json
{"status":200,"message":"","data":{"resource":"signer","id":"SIGNER_ID","full_name":"Example Signer","email":"signer@example.com","whatsapp_phone_number":"+5511999999999","government_id":null,"has_accepted_terms":false,"language":null}}
```

`full_name` is required. Supply `email` for Email verification and `whatsapp_phone_number` (E.164) for WhatsApp. An undeliverable email returns `400 InvalidEmail`. Save `data.id`. For an existing contact, search with `GET /v1/accounts/{accountId}/signers?search=signer%40example.com` and select the exact match in the returned array. List entries can omit `resource`.

## 3. Create an assignment

`POST /v1/documents/{documentId}/assignments`:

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
    "whatsapp_phone_number":"+5511999999999","government_id":null,"has_accepted_terms":false,
    "completed":false,"verification_method":"Email","notification_methods":["Email"],
    "step":1,"notified":true,"identity_verification_status":null,
    "notification_history":[{"event":"signature_request","status":"sent","error_code":null,"error_message":null,"sent_at":"2026-11-24T12:01:00Z","failed_at":null}]
  }],
  "items":[{
    "id":"ITEM_ID","page":null,"completed":false,"display_settings":[],"value":null,
    "signer":{"id":"SIGNER_ID","full_name":"Example Signer","email":"signer@example.com","whatsapp_phone_number":"+5511999999999","government_id":null,"has_accepted_terms":false},
    "field":{"id":"FIELD_ID","name":"Virtual","type":"virtual","regex":null,"is_pre_defined":true,"is_active":true,"is_required":false,"is_standard":false,"is_read_only":false,"is_visible":false}
  }],
  "summary":{"signer_count":1,"completed_count":0,"signers":[{"id":"SIGNER_ID","full_name":"Example Signer","email":"signer@example.com","whatsapp_phone_number":"+5511999999999","government_id":null,"has_accepted_terms":false,"completed":false}]},
  "signing_urls":[{"signer_id":"SIGNER_ID","url":null,"embedded":true}]
}
```

Save `data.id` as `assignmentId`. Read-only members may receive no `signing_urls`. Only signers whose turn has arrived appear there. Check `embedded` because WhatsApp-only invitations also have a null URL. A document takes one assignment. If the response is lost, read `data.assignment` on the document before retrying. A second assignment returns `400`.

Optional creation fields include `message`, `copy_receiver_ids` (contact IDs for signed copies), `reminder` and `expires_at`. Send an ISO 8601 deadline with a time zone at least an hour ahead. The response lists copy recipients in `copy_receivers`.

Send one channel in `notification_methods`. Two return `400`. An empty array or omitted field infers the channel from verification. When both fields are absent, the default is Email for both. Supply a compatible contact address for the chosen channel, including for external methods.

| Verification | Notification | Embedded | Additional requirements |
|---|---|---|---|
| `Email` | `["Email"]` | Yes | Signer email |
| `Whatsapp` | `["Whatsapp"]` | Yes | Signer `whatsapp_phone_number`, `WhatsappNotification` feature |
| `Bypass` | None sent | Yes | `VerificationBypass` feature, enabled per account; no invitation or code, so your application identifies the signer |
| `DigitalCertificate` | `["Email"]` or `["Whatsapp"]` | No | ICP-Brasil certificate, CPF/CNPJ in `government_id`, `DigitalCertificate` feature, `virtual`, alone in the signing step |
| `IdDocumentFaceMatchBasic` | `["Email"]` or `["Whatsapp"]` | No | Full name and valid CPF, `VerificationIdDocumentFaceMatchBasic` feature |

The public method enums omit the account-specific `Bypass` option. Use it only with explicit enablement. Mismatched channels and embedded certificate or identity checks return `400`. Price an assignment with `POST /v1/documents/{documentId}/assignments/estimate-cost` using the assignment body. The envelope estimate has the same response shape.

```json
{"status":200,"message":"","data":{"documents":1,"credits":0,"needs_extra_document":false,"extra_document_cost":0,"total_credits":0,"breakdown":[],"document_balance":5,"credit_balance":10,"has_sufficient_resources":true,"blocking_reason":null,"message":null}}
```

Estimates send nothing. They can succeed even when creation would reject the signing order or exceed the daily email limit. Check `has_sufficient_resources` and `blocking_reason`. Pass `total_credits` as `max_total_credits` at creation to cap spending. A higher price returns `409 CreditCeilingExceeded`.

For placed fields, select field definitions from `GET /v1/accounts/{accountId}/fields`, read page IDs from the prepared document, and send:

```json
{"method":"collect","signers":[{"id":"SIGNER_ID","verification_method":"Email","notification_methods":["Email"],"embedded":true}],"entries":[{"page_id":"PAGE_ID","fields":[{"signer_id":"SIGNER_ID","field_id":"FIELD_ID","display_settings":{"left":72,"top":72,"width":240,"height":80,"fontSize":22}}]}]}
```

Geometry is in pixels of the 150-DPI page image, from the upper-left corner; keep it inside the page's `width` and `height`. Each signer must own at least one placed field. Digital certificates cannot sign `collect` assignments. For sequential signing, every signer must provide `step`, contiguous from 1; later steps cannot mint a usable session until activated (`409 document_unavailable`).

For example, to invite a witness after the first signer finishes and enable weekly email reminders on an eligible plan, send the following assignment body.

```json
{"method":"virtual","reminder":"weekly","signers":[{"id":"SIGNER_ID","embedded":true,"step":1},{"id":"WITNESS_ID","embedded":true,"step":2,"sign_as":"Witness"}]}
```

Signers sharing a step sign in parallel. The response follows the same assignment shape, with `notified: false` for waiting signers. With `collect`, each item also identifies the page, field and display settings. Read the capacities separately via `GET /v1/documents/{documentId}/signer-capacities`. Its `data` is `[{"signer_id":"SIGNER_ID","sign_as":"Sign"},{"signer_id":"WITNESS_ID","sign_as":"Witness"}]`. A capacity labels the certificate and leaves verification unchanged.

## 4. Mint and mount

`POST /v1/documents/{documentId}/assignments/{assignmentId}/signers/{signerId}/embed-sessions` has no request body. Successful response:

```json
{"status":200,"message":"","data":{"url":"https://app.assinafy.com.br/embed/SESSION_TOKEN","expires_at":"2026-11-24T12:06:00Z"}}
```

Return only `{ "url": "..." }` from your authenticated application route, with `Cache-Control: no-store`. The URL is a bearer credential, expires in five minutes and is consumed once. Request a fresh URL for each new SDK instance. The signing frame exchanges the token; your application must not prefetch or exchange it first. Limit: 30 sessions per signer per hour. The refusal codes and their handling are in the README.

Use `create({ sessionUrl: url })`, register handlers, then `mount(target)` as in the README. Destroy on leaving the screen. A frame resize is not handshake completion; wait for `ready`. For errors and all event payload types, see [the SDK reference](sdk.md).

## Envelopes

Prepare each document to `metadata_ready` without an assignment, then `POST /v1/accounts/{accountId}/envelopes`:

```json
{"name":"Example agreement and attachment","signers":[{"id":"SIGNER_ID","verification_method":"Email","notification_methods":["Email"],"embedded":true}],"documents":[{"id":"DOCUMENT_1","method":"virtual","signer_ids":["SIGNER_ID"]},{"id":"DOCUMENT_2","method":"virtual","signer_ids":["SIGNER_ID"]}]}
```

Send a unique `Idempotency-Key` per envelope. Reuse it for retries only. The key stays reserved in the workspace even if a later request body differs. A retry returns the original envelope or `409 IdempotencyKeyInUse` while creation is in progress. Estimate first with `POST /v1/accounts/{accountId}/envelopes/estimate-cost` and the same JSON body. Creation accepts `max_total_credits`. Each document can also take its own `expires_at` and `copy_receiver_ids`.

Example `data` from creation or `GET /v1/accounts/{accountId}/envelopes/{envelopeId}`

```json
{
  "resource":"envelope","id":"ENVELOPE_ID","name":"Example agreement and attachment",
  "team_id":null,"message":null,"created_at":"2026-11-24T12:01:00Z",
  "counts":{"pending_signature":2},
  "documents":[
    {
      "id":"DOCUMENT_1","position":1,"name":"agreement.pdf","status":"pending_signature",
      "artifacts":{"original":"https://api.assinafy.com.br/v1/documents/DOCUMENT_1/download/original"},
      "signers":[{"id":"SIGNER_ID","full_name":"Example Signer","email":"signer@example.com","whatsapp_phone_number":null,"completed":false,"signed_at":null}]
    },
    {
      "id":"DOCUMENT_2","position":2,"name":"attachment.pdf","status":"pending_signature",
      "artifacts":{"original":"https://api.assinafy.com.br/v1/documents/DOCUMENT_2/download/original"},
      "signers":[{"id":"SIGNER_ID","full_name":"Example Signer","email":"signer@example.com","whatsapp_phone_number":null,"completed":false,"signed_at":null}]
    }
  ],
  "signing_urls":[{"signer_id":"SIGNER_ID","url":null,"embedded":true}]
}
```

Each document has its own assignment, certificate and final status. Read `data.assignment.id` from `GET /v1/documents/{documentId}`. The envelope groups document statuses in `counts`, which is null when no documents remain. It has no single signing status.

Mint on any document still waiting for this signer. The frame lists every envelope document they still have to sign, and one invitation code verifies them across the envelope. The frame posts `signed` or `declined` once the signer has no document left: `document_id` is the session's document and `document_ids` lists the documents completed in that final step. Earlier documents completed in the frame post nothing, and an outcome detected outside the frame carries no `document_ids`. Confirm every expected document on the backend before closing the iframe or unlocking anything.

Envelopes allow 20 documents at a time, 60 over their lifetime and 20 signers (three distinct signers by default on the free plan). Every signer must appear on a document. Omit sequential `step`. For `collect`, supply `entries` and matching `signer_ids`. An external certificate signer signs alone on each virtual document and incurs a charge on each. Identity checks and initial notifications are priced once per signer across the envelope.

Use the envelope path above as the base for these operations.

| Method and suffix | Request body | Result |
|---|---|---|
| `PATCH` | `{"name":"Revised agreement","document_ids":["DOCUMENT_2","DOCUMENT_1"]}` | Updated envelope. For reordering, include every document exactly once. |
| `POST /documents` | `{"id":"DOCUMENT_3","method":"virtual","signer_ids":["SIGNER_ID"]}` | Updated envelope. Selected existing signers keep their embed settings and receive another invitation. |
| `DELETE /documents/{documentId}` | None | Updated envelope. The service cancels the removed open document and sends notices. |
| `GET /activities` | None | Array of document activities with `document_id` and `document_name`. |
| `GET /download/original` | None | ZIP of originals in envelope order. Other artifacts include only available files. |
| `PUT /cancel` | None | One result per document, e.g. `{"id":"DOCUMENT_1","status":"rejected_by_user","cancelled":true}`. Repeating leaves closed documents alone. |
| `DELETE` | None | `[]` after closure, otherwise `409 EnvelopeOpen`. Documents remain available separately. |

## Contracts

Contract tracking attaches business terms to a document; it does not change the iframe protocol or signing method. `PUT /v1/accounts/{accountId}/documents/{documentId}/contract`:

```json
{"status":"draft","counterparty_name":"Example Company","value":1200,"currency":"BRL","start_date":"2026-11-24","end_date":"2027-11-24","auto_renew":false}
```

Response:

```json
{"status":200,"message":"","data":{"resource":"document_contract","document_id":"DOCUMENT_ID","status":"draft","counterparty_name":"Example Company","counterparty_taxpayer_id":null,"value":1200,"currency":"BRL","start_date":"2026-11-24","end_date":"2027-11-24","auto_renew":false,"renewal_term_months":null,"notice_period_days":null,"term":1,"owner_id":null,"metadata":null,"external_references":[],"created_at":"2026-11-24T12:00:00Z","updated_at":"2026-11-24T12:00:00Z"}}
```

`GET` on the same path returns the same terms plus `amendments`, or `404 NoContractTerms` for an untracked document. Send the returned `updated_at` on subsequent writes to detect concurrent changes (`409 ContractChanged`). Omitted attributes stay unchanged. Clear nullable attributes with `null`. Sending `external_references` replaces that entire list.

Renew with `POST .../contract/renew` and `{"term":1}` (the current term) or `{"end_date":"2028-11-24"}`. Terminate with `POST .../contract/terminate` and `{"reason":"Agreement ended"}`. Both accept `updated_at` and return the root contract shape above. Renewal increments `term` and moves `end_date` forward. Termination sets `status` to `terminated` and stops lifecycle alerts.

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

Check `resource` before reading the result. The change applies on certification. Read `GET .../contract/related` from any family member to retrieve root terms with the amendment array. See the [Contracts reference](https://api.assinafy.com.br/v1/docs#tag/contracts) for renewal and termination instruments.

## Notifications and completion

Invitations and reminders are backend operations, not SDK events. A successful assignment/envelope response does not prove notification delivery. `GET /v1/documents/{documentId}/notification-history` answers each signer's sends:

```json
{"status":200,"message":"","data":[{"signer_id":"SIGNER_ID","notification_history":[{"event":"signature_request","status":"delivered","error_code":null,"error_message":null,"sent_at":"2026-11-24T12:00:00Z","failed_at":null,"delivered_at":"2026-11-24T12:00:05Z","opened_at":null}]}]}
```

`status` records the furthest stage reached, one of `sent`, `delivered`, `opened` or `failed`. Failures include an `error_code` such as `AddressNotFound` or `NotOnWhatsapp`. Opens can reflect automated link checks. A signer without invitations has an empty history.

To see rendered WhatsApp content, use `GET /v1/documents/{documentId}/assignments/{assignmentId}/whatsapp-notifications` (OAuth scope `documents:read`). Button entries contain labels only.

```json
{"status":200,"message":"","data":[{"sent_at":"2026-11-24T12:01:00Z","header":"Agreement","body":"Please review this document.","buttons":[{"text":"Open document"}],"phone_number":"+5511999999999","signer_id":"SIGNER_ID"}]}
```

### Automatic email reminders

Set `reminder` to `"daily"` or `"weekly"` when creating an assignment or envelope. Omit it or use `null` to disable scheduling. Invalid values return `400`. The free plan returns `403 PlanRestricted` for either schedule. Envelope estimates exclude future reminder charges.

Only Email recipients qualify. Up to five automatic reminders per signer go out on weekdays between 09:00 and 18:00 São Paulo time. The interval starts at the invitation or most recent reminder, including a manual one. Signing, closure, expiration, permanent bounces and spam reports stop reminders. Each envelope reminder groups the signer's pending documents, including later additions.

The signer can opt out via the link in a reminder. The signer-facing `PUT /v1/signers/stop-reminders` uses that link's signer authorization, takes no body and returns `{"status":200,"message":"","data":[]}`. It covers the whole envelope and leaves manual reminders and deadline notices enabled.

### Manual reminders

- Resend one document's invitation with `PUT /v1/documents/{documentId}/assignments/{assignmentId}/signers/{signerId}/resend` (no body). It is refused within two minutes of the previous reminder and after ten in 24 hours; price it first with `POST .../signers/{signerId}/estimate-resend-cost`.
- Remind an envelope signer with `PUT /v1/accounts/{accountId}/envelopes/{envelopeId}/signers/{signerId}/resend` (no body), priced by `POST .../estimate-resend-cost` on the same path.
- Both resend the existing code and share the reminder limits across an envelope and its documents. Changing the contact before verification invalidates an open session. On `session_expired`, mint a fresh session.
- Invitations also work outside the iframe. An open frame can report `signed` with `via: "external"`.

Both reminder estimates take no body and return `data` like `{"total":0,"breakdown":[],"credit_balance":10,"has_sufficient_credits":true}`. Check the reminder response's `is_sent` and then consult notification history for delivery. Document responses carry `{"is_sent":true,"document_id":"DOCUMENT_ID","signer_id":"SIGNER_ID"}`. Envelope responses carry `{"is_sent":true,"envelope_id":"ENVELOPE_ID","signer_id":"SIGNER_ID"}`.

### Workspace alerts

Read `GET /v1/accounts/{accountId}/notification-policy` for member alerts. Owners can send a partial `PUT` such as `{"events":{"ContractRenewed":true}}`. Both return the full policy in `data`.

```json
{
  "editable":true,"owners_receive_all":false,
  "events":{
    "DocumentCompleted":true,"SignerDeclined":true,"DocumentCancelled":true,
    "DocumentAboutToExpire":true,"DocumentExpired":true,"DocumentExpirationReset":true,
    "DocumentProcessingFailed":true,"TemplateProcessingFailed":true,"SignerWhatsappFailed":true,
    "ContractRenewalNotice":true,"ContractExpiring":true,"ContractExpired":true,"ContractRenewed":true,
    "SignerViewed":true,"SignerSigned":true,"SignerIdentityReviewRequired":true
  }
}
```

Disabled events suppress member alerts across channels, except the mandatory identity review email. Personal email preferences live at `/v1/users/self/notification-preferences`. Third-party OAuth applications cannot access either setting. Configure signer invitations on each assignment or envelope.

### Confirm completion

Verify webhook authenticity using the API's webhook signing contract and handle duplicate deliveries idempotently. Reconcile with `GET /v1/documents/{documentId}` for each expected document. Match the assignment and signer IDs, check the signer's `completed` flag and wait for `status: "certificated"` if the workflow needs a certified file. A signer can close the browser before an event reaches your application. Contract business status, signer completion and document certification are distinct states.
