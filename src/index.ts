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

type ParsedMessage = {
  [Name in SigningEventName]: {
    readonly name: Name;
    readonly payload: SigningEventPayloads[Name];
  };
}[SigningEventName];

const VALIDATORS: {
  readonly [Name in SigningEventName]: (payload: Record<string, unknown>) => boolean;
} = {
  ready: (p) => typeof p.document_id === "string" && typeof p.signer_id === "string",
  signed: (p) =>
    VALIDATORS.ready(p) &&
    typeof p.via === "string" &&
    (p.document_ids === undefined ||
      // Spread turns holes in a sparse array into undefined, which every() would skip.
      (Array.isArray(p.document_ids) && [...p.document_ids].every((id) => typeof id === "string"))),
  declined: (p) => VALIDATORS.signed(p),
  resize: (p) => Number.isFinite(p.height),
  // Older frames omit the descriptive message; handlers still receive a string.
  error: (p) => typeof p.code === "string" && (p.message === undefined || typeof p.message === "string"),
};

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseMessage(value: unknown): ParsedMessage | null {
  if (!isObject(value) || value.v !== 1 || typeof value.type !== "string" || !isObject(value.payload)) {
    return null;
  }

  const name = value.type.startsWith("assinafy:") ? value.type.slice("assinafy:".length) : "";
  if (!Object.hasOwn(VALIDATORS, name) || !VALIDATORS[name as SigningEventName](value.payload)) {
    return null;
  }

  const payload = name === "error" ? { ...value.payload, message: value.payload.message ?? "" } : value.payload;
  return { name, payload } as ParsedMessage;
}

class SigningClient implements Signing {
  readonly #sessionUrl: string;
  readonly #origin: string;
  readonly #handlers: Record<
    SigningEventName,
    Set<(payload: unknown) => void>
  > = {
    ready: new Set(),
    signed: new Set(),
    declined: new Set(),
    resize: new Set(),
    error: new Set(),
  };

  readonly #delivered = new Set<string>();
  #destroyed = false;
  #frameFailed = false;
  #frame: HTMLIFrameElement | null = null;
  #hostWindow: Window | null = null;
  #helloTimer: number | null = null;

  constructor(options: CreateOptions) {
    const sessionUrl = options?.sessionUrl;
    let url: URL | undefined;
    try {
      if (typeof sessionUrl === "string") url = new URL(sessionUrl);
    } catch {
      // Unparseable input falls through to the single error below.
    }

    if (!url || url.protocol !== "https:" || url.username || url.password) {
      throw new TypeError("sessionUrl must be an absolute HTTPS URL without credentials.");
    }

    this.#sessionUrl = url.href;
    this.#origin = url.origin;
  }

  on<Name extends SigningEventName>(
    event: Name,
    handler: (payload: SigningEventPayloads[Name]) => void,
  ): void {
    if (this.#destroyed) throw new Error("This signing instance has been destroyed.");
    if (typeof event !== "string" || !Object.hasOwn(this.#handlers, event)) {
      throw new TypeError(`Unsupported event "${event}".`);
    }
    if (typeof handler !== "function") throw new TypeError("handler must be a function.");
    this.#handlers[event].add(handler as (payload: unknown) => void);
  }

  mount(target: string | HTMLElement): void {
    if (this.#destroyed) throw new Error("This signing instance has been destroyed.");
    if (this.#frame) throw new Error("This signing instance is already mounted.");

    const documentRef =
      typeof target === "string"
        ? globalThis.document
        : target?.ownerDocument;
    if (!documentRef) throw new Error("mount() requires a browser document.");

    const container =
      typeof target === "string"
        ? documentRef.querySelector<HTMLElement>(target)
        : target;
    if (!container) throw new Error(`No element matches "${target}".`);

    const hostWindow = documentRef.defaultView;
    if (!hostWindow) throw new Error("The target is not attached to a browser window.");

    const frame = documentRef.createElement("iframe");
    frame.src = this.#sessionUrl;
    frame.title = "Assinafy signing";
    frame.allow = "clipboard-write; fullscreen";
    frame.style.border = "0";
    frame.style.display = "block";
    frame.style.height = "600px";
    frame.style.width = "100%";

    frame.addEventListener("load", this.#startHello);
    hostWindow.addEventListener("message", this.#onMessage);
    this.#frame = frame;
    this.#hostWindow = hostWindow;
    try {
      container.appendChild(frame);
    } catch (error) {
      this.#detachFrame();
      throw error;
    }
  }

  destroy(): void {
    if (this.#destroyed) return;

    this.#destroyed = true;
    this.#detachFrame();
    for (const handlers of Object.values(this.#handlers)) handlers.clear();
  }

  #detachFrame(): void {
    this.#stopHello();
    this.#hostWindow?.removeEventListener("message", this.#onMessage);
    this.#frame?.removeEventListener("load", this.#startHello);
    this.#frame?.remove();
    this.#frame = null;
    this.#frameFailed = false;
    this.#hostWindow = null;
  }

  readonly #startHello = (): void => {
    if (!this.#frame) return;

    this.#stopHello();
    let attempts = 0;

    // Hello every 500 ms for 10 s, as documented; give up at 12.5 s so the frame's own
    // 10 s origin check (origin_not_allowed) arrives before handshake_timeout.
    const hello = (): void => {
      attempts += 1;
      if (attempts <= 20) {
        this.#frame?.contentWindow?.postMessage(
          { v: 1, type: "assinafy:hello" },
          this.#origin,
        );
      } else if (attempts > 25) {
        this.#stopHello();
        // A frame that already reported an error, even before load, owes no answer.
        if (this.#frameFailed) return;
        this.#emit("error", {
          code: "handshake_timeout",
          message: "Assinafy signing iframe did not become ready.",
        });
      }
    };

    hello();
    this.#helloTimer = this.#hostWindow!.setInterval(hello, 500);
  };

  readonly #stopHello = (): void => {
    if (this.#helloTimer !== null) {
      this.#hostWindow!.clearInterval(this.#helloTimer);
      this.#helloTimer = null;
    }
  };

  readonly #onMessage = (event: MessageEvent): void => {
    if (event.origin !== this.#origin) return;
    const frameWindow = this.#frame?.contentWindow;
    if (!frameWindow || event.source !== frameWindow) return;

    const message = parseMessage(event.data);
    if (!message) return;

    // Per the protocol only ready, error or an outcome ends the handshake; resize does not.
    if (message.name !== "resize") {
      this.#stopHello();
      this.#frameFailed = message.name === "error";
    }

    if (message.name === "resize" && this.#frame) {
      this.#frame.style.height = `${Math.max(message.payload.height, 200)}px`;
    }

    // signed/declined may repeat: deliver each outcome once per document.
    if (message.name === "signed" || message.name === "declined") {
      const key = `${message.name}:${message.payload.document_id}`;
      if (this.#delivered.has(key)) return;
      this.#delivered.add(key);
    }

    this.#emit(message.name, message.payload);
  };

  readonly #emit = <Name extends SigningEventName>(
    name: Name,
    payload: SigningEventPayloads[Name],
  ): void => {
    // Snapshot so a handler calling destroy() or on() can't change who hears this
    // event, and isolate errors so one failing handler can't swallow it for the rest.
    for (const handler of [...this.#handlers[name]]) {
      try {
        handler(payload);
      } catch (error) {
        queueMicrotask(() => {
          throw error;
        });
      }
    }
  };
}

/** Create an unmounted signing session. Throws TypeError for non-HTTPS or credential-bearing URLs. */
export function create(options: CreateOptions): Signing {
  return new SigningClient(options);
}
