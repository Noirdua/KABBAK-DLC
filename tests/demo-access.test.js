/* Regression tests for DLC H3: the demo-users /demo-access route.
 *  - off by default (settings.enabled defaults to false)
 *  - the "local only" check uses req.ip (real client IP with trust proxy) and
 *    refuses requests that carry proxy headers while trust proxy is off. */
const { after, before, beforeEach, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const API_ROOT = process.env.KABBAK_API_ROOT || path.resolve(__dirname, "..", "..", "KABBAK-API");
const express = require(path.join(API_ROOT, "node_modules", "express"));
const register = require("../plugins/demo-users/server.js");
const { createHttpError, createNotFoundError } = require(path.join(API_ROOT, "src/lib/http-errors"));

let config = {};
let server;
let base;

function createContext() {
  return {
    createHttpError,
    createNotFoundError,
    readConfig: () => config,
    writeConfig: (next) => { config = next; return next; },
    requireApi(relative) {
      if (relative === "src/services/api-client-registry") {
        return {
          readManagedApiClients: () => [{ id: "cli_demo_1", name: "Demo", key: "demo-secret-key", accessLevel: "premium" }],
          isClientExpired: () => false
        };
      }
      return require(path.join(API_ROOT, relative));
    }
  };
}

before(async () => {
  const app = express();
  app.set("trust proxy", "loopback");
  const router = express.Router();
  register(router, createContext());
  app.use("/plugins/demo-users/server", router);
  server = await new Promise((resolve) => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });
  base = `http://127.0.0.1:${server.address().port}/plugins/demo-users/server/demo-access`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  config = {};
  delete process.env.KABBAK_DEMO_ACCESS;
  delete process.env.KABBAK_DEMO_ACCESS_ALLOW_PRIVATE;
});

async function demoAccess(headers = {}) {
  const response = await fetch(base, { headers });
  return response.json();
}

describe("demo-users /demo-access", () => {
  test("is off by default, even for loopback clients", async () => {
    const body = await demoAccess();
    assert.equal(body.enabled, false);
    assert.equal(body.apiKey, undefined);
  });

  test("when enabled, a direct loopback client gets the demo key", async () => {
    config = { enabled: true };
    const body = await demoAccess();
    assert.equal(body.enabled, true);
    assert.equal(body.apiKey, "demo-secret-key");
  });

  test("when enabled, a proxied public client (X-Forwarded-For) does not get the key", async () => {
    config = { enabled: true };
    const body = await demoAccess({ "x-forwarded-for": "203.0.113.20" });
    assert.equal(body.enabled, false);
    assert.equal(body.apiKey, undefined);
  });

  test("when enabled, a proxied loopback client still counts as local", async () => {
    config = { enabled: true };
    const body = await demoAccess({ "x-forwarded-for": "127.0.0.1" });
    assert.equal(body.enabled, true);
  });

  test("trust proxy off: proxy headers mean the visitor is not provably local", async () => {
    config = { enabled: true };
    const app = express();
    // trust proxy left off (API default)
    const router = express.Router();
    register(router, createContext());
    app.use("/plugins/demo-users/server", router);
    const local = await new Promise((resolve) => {
      const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
    });
    try {
      const url = `http://127.0.0.1:${local.address().port}/plugins/demo-users/server/demo-access`;
      const proxied = await (await fetch(url, { headers: { "x-forwarded-for": "127.0.0.1" } })).json();
      assert.equal(proxied.enabled, false);
      const direct = await (await fetch(url)).json();
      assert.equal(direct.enabled, true);
    } finally {
      await new Promise((resolve) => local.close(resolve));
    }
  });

  test("KABBAK_DEMO_ACCESS=1 allows remote clients when enabled", async () => {
    config = { enabled: true };
    process.env.KABBAK_DEMO_ACCESS = "1";
    const body = await demoAccess({ "x-forwarded-for": "203.0.113.20" });
    assert.equal(body.enabled, true);
  });

  test("disabled plugin stays off even with KABBAK_DEMO_ACCESS=1", async () => {
    config = { enabled: false };
    process.env.KABBAK_DEMO_ACCESS = "1";
    const body = await demoAccess();
    assert.equal(body.enabled, false);
  });
});
