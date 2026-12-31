# SDK reference

The package has no runtime dependencies. It ships ES2022 ESM, an IIFE exposing `window.Assinafy`, declarations and source maps. Use a modern browser supporting ES2022, private fields, `URL`, `postMessage` and `queueMicrotask`. Node.js is used for development and backend examples, not signing UI execution.

## Public request and event types

```ts
export type AssinafyErrorCode =
  | "origin_not_allowed"
  | "session_expired"
  | "not_embedded"
  | "document_unavailable"
  | "already_signed"
  | "access_closed"
  | "handshake_timeout"
  | (string & {});

export type SigningVia = "embed" | "external" | (string & {});

export interface SigningEventPayloads {
  ready: {
    readonly document_id: string;
    readonly signer_id: string;
  };
  signed: {
    readonly document_id: string;
    readonly signer_id: string;
    readonly via: SigningVia;
    /** Envelope sessions only: the documents completed in the frame's final step. */
    readonly document_ids?: readonly string[];
  };
  declined: SigningEventPayloads["signed"];
  resize: {
    readonly height: number;
  };
  error: {
    readonly code: AssinafyErrorCode;
    readonly message: string;
  };
}

export type SigningEventName = keyof SigningEventPayloads;

export interface CreateOptions {
  /** Fresh, single-use HTTPS URL minted by your backend. Never an API key or OAuth token. */
  readonly sessionUrl: string;
}

export interface Signing {
  /** Register a typed event handler. Returns void; duplicate handlers are registered once. */
  on<Name extends SigningEventName>(
    event: Name,
    handler: (payload: SigningEventPayloads[Name]) => void,
  ): void;
  /** Append the signing iframe to a CSS selector or element. Mount once per instance. */
  mount(target: string | HTMLElement): void;
  /** Remove the iframe, timers and handlers. Safe to call repeatedly; the instance cannot be reused. */
  destroy(): void;
}

export function create(options: CreateOptions): Signing;
```

`create` reads `sessionUrl` once and returns an unmounted instance without fetching the URL. Missing, non-string, invalid, relative, non-HTTPS or credential-bearing URLs throw `TypeError`. Accept URLs only from your trusted backend. HTTPS validation alone cannot identify the service.

`on` returns `void`, accepts multiple handlers and deduplicates the same handler function. Unknown event names or non-function handlers throw `TypeError`; registering after destruction throws `Error`. Callbacks receive the validated payload above; fields the frame adds beyond it pass through unvalidated, so rely only on the typed fields. Unknown error codes and future `via` strings remain compatible. Error messages missing from older frames are normalized to an empty string. Exceptions from one callback are rethrown asynchronously without preventing the other callbacks from receiving the current event. Handler changes during delivery apply to subsequent events.

`mount` returns `void` and creates a titled iframe with clipboard/fullscreen permissions, 100% width and 600 px initial height. It accepts a CSS selector or an element, including one in another browser window. Missing document/container/window, repeat mounts and mounts after destruction throw `Error`. Invalid selector syntax throws the browser's `DOMException`. Resize events apply a 200 px minimum. Non-finite heights are ignored.

If insertion throws, the SDK removes the frame, listeners and handshake timer, resets the frame error state and rethrows the original exception. You can retry with the same handlers if the frame never loaded. If loading may have consumed the URL, destroy the instance and get a new session.

`destroy` returns `void`. It removes the frame, load/message listeners, timers and handlers; repeated calls are harmless. Create another instance with a fresh URL to restart.

## Protocol and lifecycle

The parent sends `{ "v": 1, "type": "assinafy:hello" }` to the session URL's exact origin. After each iframe load it sends at most 20 hellos, 500 ms apart. A valid ready/error or signing outcome stops the handshake; resize alone does not. If unanswered, the SDK emits `{ "code": "handshake_timeout", "message": "Assinafy signing iframe did not become ready." }` after 12.5 seconds, allowing time for the frame's own origin check. After the frame reports an error, the SDK still sends hellos on the next load but emits no `handshake_timeout` until the frame answers `ready`.

Incoming messages use `{ "v": 1, "type": "assinafy:<event>", "payload": ... }`. Both the origin and the mounted iframe's `contentWindow` must match. Invalid versions, unknown event names and malformed payloads are ignored, including a `document_ids` that is not an array of strings. The frame validates the registered parent origin; API/session validation remains the server's responsibility.

`ready` confirms that the frame accepted the parent origin. Document loading and signer verification can still be pending. `ready` can repeat on reload. `signed` and `declined` are deduplicated independently by `document_id`, including across reloads.

In an [envelope session](backend.md#envelopes) the frame loads the list of documents still waiting for the signer after the handshake. It posts `signed` or `declined` once the signer has no document left, with `document_id` set to the session's document and `document_ids` naming the documents completed in that final step; earlier documents completed in the frame post nothing. `document_ids` is absent after a reload on the done screen and on `via: "external"` outcomes. The SDK does not track envelope completion itself: confirm every expected document on the backend.

The frame supplies `via` on both outcomes. A status update can report `"external"` even if the signer just submitted a signature in the frame. Use the backend record to confirm what happened.

Errors require application cleanup and, where appropriate, a new session. Confirm signing outcomes on the backend.

See the README for every error code and recovery action, and [backend integration](backend.md) for authentication, notifications, envelopes and contracts.
