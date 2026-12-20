import { test } from "node:test";
import assert from "node:assert/strict";
import { remoteImageHost } from "./remoteImage";

test("remote http(s) and protocol-relative images are reported with their host", () => {
  assert.equal(remoteImageHost("https://evil.example/x.png?d=secret"), "evil.example");
  assert.equal(remoteImageHost("HTTP://evil.example:8080/x.png"), "evil.example:8080");
  assert.equal(remoteImageHost("//evil.example/x.png"), "evil.example");
});

test("data, asset and relative images are not remote", () => {
  assert.equal(remoteImageHost("data:image/png;base64,AAAA"), null);
  assert.equal(remoteImageHost("asset://localhost/tmp/a.png"), null);
  assert.equal(remoteImageHost("http://asset.localhost/a.png"), null);
  assert.equal(remoteImageHost("./a.png"), null);
  assert.equal(remoteImageHost(undefined), null);
});
