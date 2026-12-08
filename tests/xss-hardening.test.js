/* Regression tests for DLC XSS hardening:
 *  - homepage.js sanitizes the admin homepage HTML before innerHTML
 *    (fallback sanitizer, and DOMPurify when the host provides it)
 *  - links.js only turns http/https/mailto and relative URLs into hrefs.
 * Uses jsdom (and DOMPurify) from the KABBAK-GUI checkout. */
const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const GUI_ROOT = process.env.KABBAK_GUI_ROOT || path.resolve(__dirname, "..", "..", "KABBAK-GUI");
const { JSDOM } = require(path.join(GUI_ROOT, "node_modules", "jsdom"));
const createDOMPurify = require(path.join(GUI_ROOT, "node_modules", "dompurify"));

const PLUGINS = path.resolve(__dirname, "..", "plugins");
const PAYLOAD = `<h1 style="color:red">Welcome</h1>
<script>window.__pwned = 1</script>
<img src="x" onerror="window.__pwned = 2">
<a href="javascript:window.__pwned=3" id="js">bad</a>
<a href=" JaVa&#x09;script:alert(1)" id="js2">bad2</a>
<a href="/docs" id="rel" target="_blank">docs</a>
<a href="https://example.com" id="abs">ok</a>
<iframe src="https://evil.example"></iframe>
<svg><script>window.__pwned = 4</script><a href="javascript:alert(1)" id="svga">s</a></svg>
<div onclick="window.__pwned=5" id="div">text</div>
<img src="data:text/html;base64,PHNjcmlwdD4=" id="dataimg">
<img src="data:image/png;base64,iVBORw0KGgo=" id="pngimg">
<style>.x{color:blue}</style>`;

function setup({ withPurify = false } = {}) {
  const dom = new JSDOM(`<!doctype html><div id="home-welcome"></div><div id="mount"></div>`, {
    url: "https://kabbak.test/", runScripts: "outside-only"
  });
  const { window } = dom;
  let registered;
  window.TaroTimePluginHost = { register(def) { registered = def; } };
  if (withPurify) window.DOMPurify = createDOMPurify(window);
  window.__files = {};
  window.fetch = async (url) => ({ ok: true, text: async () => window.__files[String(url)] || "", json: async () => JSON.parse(window.__files[String(url)] || "null") });
  return { window, get registered() { return registered; } };
}

async function flush() { for (let i = 0; i < 5; i += 1) await new Promise((r) => setTimeout(r, 0)); }

function assertHomepageClean(window) {
  const home = window.document.getElementById("home-welcome");
  assert.match(home.textContent, /Welcome/);
  assert.equal(home.querySelector("script"), null);
  assert.equal(home.querySelector("iframe"), null);
  assert.equal(home.querySelector("[onerror],[onclick]"), null);
  for (const id of ["js", "js2", "svga"]) {
    const link = home.querySelector(`#${id}`);
    const href = link ? String(link.getAttribute("href") || link.getAttribute("xlink:href") || "") : "";
    assert.doesNotMatch(href.replace(/\s/g, "").toLowerCase(), /javascript:/, id);
  }
  assert.equal(home.querySelector("#rel").getAttribute("href"), "/docs");
  assert.equal(home.querySelector("#abs").getAttribute("href"), "https://example.com");
  assert.equal(window.__pwned, undefined);
}

describe("homepage.js", () => {
  for (const withPurify of [false, true]) {
    test(`strips script vectors from the homepage HTML (${withPurify ? "DOMPurify" : "built-in fallback"})`, async () => {
      const env = setup({ withPurify });
      env.window.__files["https://kabbak.test/plugins/homepage/index.html"] = PAYLOAD;
      env.window.eval(fs.readFileSync(path.join(PLUGINS, "homepage", "homepage.js"), "utf8"));
      const container = env.window.document.getElementById("mount");
      env.registered.mount(container, { assetUrl: (file) => `https://kabbak.test/plugins/homepage/${file}` });
      await flush();
      assertHomepageClean(env.window);
      const home = env.window.document.getElementById("home-welcome");
      assert.equal(home.querySelector("h1").getAttribute("style"), "color:red", "inline styles are kept");
      if (!withPurify) {
        assert.ok(home.querySelector("style"), "style blocks are kept");
        assert.equal(home.querySelector("#dataimg").getAttribute("src"), null, "non-image data: URL removed");
        assert.equal(home.querySelector("#pngimg").getAttribute("src"), "data:image/png;base64,iVBORw0KGgo=");
        assert.equal(home.querySelector("#rel").getAttribute("rel"), "noopener noreferrer");
      }
    });
  }
});

describe("links.js", () => {
  test("only http, https, mailto and relative URLs become hrefs", async () => {
    const env = setup();
    env.window.eval(fs.readFileSync(path.join(PLUGINS, "links", "links.js"), "utf8"));
    const def = env.registered;
    assert.ok(def, "links plugin registered");
    const config = { links: [
      { title: "web", url: "https://example.com/a" },
      { title: "plain", url: "http://example.com/b" },
      { title: "mail", url: "mailto:me@example.com" },
      { title: "rel", url: "/library" },
      { title: "js", url: "javascript:alert(1)" },
      { title: "js-ws", url: " \tjava\nscript:alert(1)" },
      { title: "upper", url: "JAVASCRIPT:alert(1)" },
      { title: "data", url: "data:text/html,<script>alert(1)</script>" },
      { title: "vb", url: "vbscript:msgbox(1)" }
    ] };
    env.window.__files["https://kabbak.test/plugins/links/config.json"] = JSON.stringify(config);
    const root = env.window.document.getElementById("mount");
    def.mount(root, {
      pluginName: "links",
      assetUrl: (file) => `https://kabbak.test/plugins/links/${file}`,
      fileUrl: (dir, file) => `https://kabbak.test/plugins/links/files/${dir}/${file}`,
      requestJson: async () => ({ config })
    });
    await flush();
    const cards = [...root.querySelectorAll("a.links-card")];
    assert.equal(cards.length, 9, root.innerHTML.slice(0, 300));
    const byTitle = Object.fromEntries(cards.map((card) => [card.querySelector("strong").textContent, card.getAttribute("href")]));
    assert.equal(byTitle.web, "https://example.com/a");
    assert.equal(byTitle.plain, "http://example.com/b");
    assert.equal(byTitle.mail, "mailto:me@example.com");
    assert.equal(byTitle.rel, "/library");
    for (const bad of ["js", "js-ws", "upper", "data", "vb"]) {
      assert.equal(byTitle[bad], null, bad);
    }
  });
});
