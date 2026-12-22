import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { chromium } from "playwright";

const PARENT_ORIGIN = "http://parent.assinafy.test";
const FRAME_ORIGIN = "https://frame.assinafy.test";

test("the built CDN SDK works across a real cross-origin iframe", { timeout: 30_000 }, async (t) => {
  const bundle = await readFile(new URL("../dist/index.global.js", import.meta.url), "utf8");
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());

  const page = await browser.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.route("**/*", async (route) => {
    const url = route.request().url();
    if (url === `${PARENT_ORIGIN}/`) {
      await route.fulfill({
        contentType: "text/html",
        body: `<!doctype html>
          <div id="signing"></div>
          <script src="/index.global.js"></script>
          <script>
            window.events = [];
            window.signing = Assinafy.create({ sessionUrl: "${FRAME_ORIGIN}/embed/token" });
            for (const name of ["ready", "resize", "signed", "declined", "error"]) {
              signing.on(name, (payload) => events.push({ name, payload }));
            }
            signing.mount("#signing");
          </script>`,
      });
      return;
    }
    if (url === `${PARENT_ORIGIN}/index.global.js`) {
      await route.fulfill({ contentType: "application/javascript", body: bundle });
      return;
    }
    if (url === `${FRAME_ORIGIN}/embed/expired`) {
      await route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><script>
          parent.postMessage({ v: 1, type: "assinafy:error", payload: { code: "session_expired" } }, "*");
        </script>`,
      });
      return;
    }
    if (url === `${FRAME_ORIGIN}/embed/token`) {
      await route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><script>
          let hellos = 0;
          addEventListener("message", ({ data }) => {
            if (data?.v !== 1 || data?.type !== "assinafy:hello") return;
            const send = (type, payload) => parent.postMessage({ v: 1, type, payload }, "${PARENT_ORIGIN}");
            if (++hellos === 1) {
              send("assinafy:resize", { height: 300 });
              return;
            }
            send("assinafy:ready", { document_id: "document-id", signer_id: "signer-id" });
            send("assinafy:signed", { document_id: "document-id", signer_id: "signer-id", via: "embed" });
            const envelope = { document_id: "attachment-id", signer_id: "signer-id", via: "embed" };
            if (performance.getEntriesByType("navigation")[0].type !== "reload") {
              envelope.document_ids = ["attachment-id", "annex-id"];
            }
            send("assinafy:signed", envelope);
            send("assinafy:declined", { ...envelope, document_id: "declined-id" });
            send("assinafy:declined", { document_id: "other-id", signer_id: "signer-id", via: "external" });
            send("assinafy:resize", { height: 684 });
          });
        </script>`,
      });
      return;
    }
    await route.fulfill({ status: 404, body: "not found" });
  });

  await page.goto(`${PARENT_ORIGIN}/`);
  // The final resize arrives after every outcome, including duplicates on reload.
  const waitForOutcomes = (loads) => page.waitForFunction((count) =>
    window.events.filter(({ name, payload }) => name === "resize" && payload.height === 684).length === count,
    loads,
  );
  await waitForOutcomes(1);

  const result = await page.evaluate(() => ({
    events: window.events,
    iframeHeight: document.querySelector("iframe")?.style.height,
  }));
  assert.deepEqual(result.events.map(({ name }) => name), [
    "resize", "ready", "signed", "signed", "declined", "declined", "resize",
  ]);
  const ids = ["attachment-id", "annex-id"];
  assert.deepEqual(result.events.slice(2, 6).map(({ payload }) => payload.document_ids), [
    undefined, ids, ids, undefined,
  ]);
  assert.equal(result.iframeHeight, "684px");

  // An error from a second signing frame at the same origin belongs only to that instance.
  await page.evaluate((sessionUrl) => {
    const other = Assinafy.create({ sessionUrl });
    other.on("error", ({ code }) => {
      window.otherError = code;
      other.destroy();
    });
    other.mount(document.body);
  }, `${FRAME_ORIGIN}/embed/expired`);
  await page.waitForFunction(() => window.otherError === "session_expired");
  assert.equal(await page.locator("iframe").count(), 1);

  await page.frames()[1].evaluate(() => location.reload());
  await waitForOutcomes(2);
  const afterReload = await page.evaluate(() => window.events.map(({ name }) => name));
  assert.deepEqual(afterReload.slice(result.events.length), ["resize", "ready", "resize"]);

  await page.evaluate(() => window.signing.destroy());
  assert.equal(await page.locator("iframe").count(), 0);
  assert.deepEqual(pageErrors, []);
});
