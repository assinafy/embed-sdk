import {
  create,
  type AssinafyErrorCode,
  type SigningVia,
} from "@assinafy/embed-sdk";

declare const sessionUrl: string;
const signing = create({ sessionUrl });

signing.on("ready", (payload) => {
  const documentId: string = payload.document_id;
  const signerId: string = payload.signer_id;
  void [documentId, signerId];
});

signing.on("signed", (payload) => {
  const via: SigningVia = payload.via;
  const documentIds: readonly string[] | undefined = payload.document_ids;
  void [via, documentIds];
  // @ts-expect-error Envelope document IDs are read-only.
  payload.document_ids?.push("changed");
});

signing.on("declined", (payload) => {
  const via: SigningVia = payload.via;
  const documentIds: readonly string[] | undefined = payload.document_ids;
  void [via, documentIds];
});

signing.on("resize", (payload) => {
  const height: number = payload.height;
  void height;
});

signing.on("error", (payload) => {
  const code: AssinafyErrorCode = payload.code;
  const message: string = payload.message;
  void [code, message];
  // @ts-expect-error Event payloads cannot be mutated by consumers.
  payload.code = "changed";
});

declare const container: HTMLElement;
const mounted: void = signing.mount(container);
const subscribed: void = signing.on("ready", () => {});
const destroyed: void = signing.destroy();
void [mounted, subscribed, destroyed];

// @ts-expect-error A session URL is required.
create({});

// @ts-expect-error Mount targets must be selectors or HTML elements.
signing.mount(42);

// @ts-expect-error Only documented frame events are accepted.
signing.on("cancelled", () => {});

// @ts-expect-error Event payloads are event-specific.
signing.on("resize", (payload) => payload.document_id);
