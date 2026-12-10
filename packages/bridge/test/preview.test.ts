import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { parsePreviewAssetRef } from "../src/entry_file.ts";
import {
  externalPreviewCsp,
  hasExternalScripts,
  PreviewGrants,
} from "../src/preview.ts";

test("preview consent is single-use and fails closed for another device", () => {
  const grants = new PreviewGrants();
  const nonce = grants.beginConsent("s", "e", "page.html", "device-a");
  assert.equal(
    grants.confirmConsent(nonce, "s", "e", "page.html", "device-a"),
    true,
  );
  assert.equal(
    grants.confirmConsent(nonce, "s", "e", "page.html", "device-a"),
    false,
  );

  // A mismatched attempt burns the nonce rather than leaving it usable.
  const other = grants.beginConsent("s", "e", "page.html", "device-a");
  assert.equal(
    grants.confirmConsent(other, "s", "e", "page.html", "device-b"),
    false,
  );
  assert.equal(
    grants.confirmConsent(other, "s", "e", "page.html", "device-a"),
    false,
  );
  const otherFile = grants.beginConsent("s", "e", "page.html", "device-a");
  assert.equal(
    grants.confirmConsent(otherFile, "s", "e", "other.html", "device-a"),
    false,
  );
});

test("preview grant binds paired requests to the device and cookie-less ones to the address", () => {
  const grants = new PreviewGrants();
  const grant = grants.issue("s", "e", "page.html", "device-a", "10.0.0.5");
  const get = (requester: { deviceId?: string; clientKey?: string }) =>
    grants.get(grant.token, "s", "e", requester)?.token;

  assert.equal(get({ deviceId: "device-a" }), grant.token);
  assert.equal(get({ deviceId: "device-b", clientKey: "10.0.0.5" }), undefined);
  assert.equal(get({ clientKey: "10.0.0.5" }), grant.token);
  // A token leaked to another machine on the network does not work there.
  assert.equal(get({ clientKey: "10.0.0.9" }), undefined);
  assert.equal(get({}), undefined);
  assert.equal(
    grants.get(grant.token, "s", "other", { clientKey: "10.0.0.5" }),
    undefined,
  );
  // Without a known address, only the paired device can use the grant.
  const noAddress = grants.issue("s", "e", "page.html", "device-a", undefined);
  assert.equal(grants.get(noAddress.token, "s", "e", {}), undefined);
  assert.equal(
    grants.get(noAddress.token, "s", "e", { clientKey: "" }),
    undefined,
  );
});

test("HTML preview assets stay beside the document and reject traversal", () => {
  assert.equal(
    parsePreviewAssetRef("pages/page.html", "app.js"),
    path.join("pages", "app.js"),
  );
  assert.equal(
    parsePreviewAssetRef("pages/page.html", "js/app.js"),
    path.join("pages", "js", "app.js"),
  );
  for (const ref of [
    "../secret.js",
    "/tmp/app.js",
    "js/../../secret.js",
    "./app.js",
    "https://cdn.example.com/app.js",
  ]) {
    assert.equal(parsePreviewAssetRef("pages/page.html", ref), undefined, ref);
  }
  assert.equal(parsePreviewAssetRef("notes.md", "app.js"), undefined);
});

test("external script detection covers src, modulepreload and module imports", () => {
  for (const html of [
    '<script src="./app.js"></script>',
    "<SCRIPT defer SRC=app.js></SCRIPT>",
    '<link rel="modulepreload" href="./app.js">',
    '<script type="module">import { run } from "./app.js"; run();</script>',
    '<script type="module">import "./side-effect.js";</script>',
    "<script type=module>import * as m from 'https://esm.sh/x';</script>",
    '<script>import("./lazy.js").then((m) => m.run());</script>',
  ]) {
    assert.equal(hasExternalScripts(html), true, html);
  }
  for (const html of [
    "<script>console.log(1)</script>",
    "<p>We import data from customers every day.</p>",
    "<script>const important = 1;</script>",
    '<link rel="stylesheet" href="./app.css">',
  ]) {
    assert.equal(hasExternalScripts(html), false, html);
  }
});

test("confirmed preview CSP allows HTTPS and its own asset path only", () => {
  const prefix = "http://192.168.1.5:7420/api/sessions/s/entries/e/preview/t/";
  const csp = externalPreviewCsp(prefix);
  assert.match(csp, /^sandbox allow-scripts; default-src 'none';/);
  assert.match(
    csp,
    new RegExp(`script-src 'unsafe-inline' blob: ${prefix} https:;`),
  );
  assert.match(csp, /connect-src 'none'/);
  assert.match(csp, /base-uri 'none'/);
  assert.doesNotMatch(
    csp,
    /\shttp:[;\s]|allow-same-origin|allow-top-navigation|allow-popups|unsafe-eval/,
  );
  assert.doesNotMatch(externalPreviewCsp(), /\/preview\//);
});
