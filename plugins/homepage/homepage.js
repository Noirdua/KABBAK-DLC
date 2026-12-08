/* homepage.js — DLC plugin: admin-curated homepage.
 * Fetches this plugin's index.html and injects it into the app's home welcome
 * container, replacing the built-in welcome content.
 */
(function () {
  "use strict";

  const HOMEPAGE_FILE = "index.html";

  // The homepage is admin-curated HTML, so markup is kept, but anything that
  // can run script is removed before it touches the live DOM: script-capable
  // elements, on* handlers, and javascript:/vbscript:/data: URLs (data: images
  // are kept). Inline styles and <style> blocks stay, so existing layouts work. DOMPurify is used when the host app provides it.
  const BLOCKED_TAGS = new Set([
    "SCRIPT", "IFRAME", "FRAME", "FRAMESET", "OBJECT", "EMBED", "APPLET", "BASE",
    "META", "LINK", "TEMPLATE", "NOSCRIPT", "PORTAL"
  ]);
  const URL_ATTRS = new Set(["href", "src", "xlink:href", "action", "formaction", "poster", "background", "srcset", "data", "ping"]);
  const SAFE_DATA_IMAGE = /^data:image\/(png|gif|jpe?g|webp|avif|bmp);/i;

  function isSafeUrl(value, attrName) {
    const compact = String(value || "").replace(/[\u0000-\u0020\u007f-\u009f]/g, "").toLowerCase();
    const scheme = /^([a-z][a-z0-9+.-]*):/.exec(compact);
    if (!scheme) return true; // relative, fragment, or protocol-relative
    if (["http", "https", "mailto", "tel"].includes(scheme[1])) return true;
    return scheme[1] === "data" && attrName === "src" && SAFE_DATA_IMAGE.test(compact);
  }

  function sanitizeHomepageHtml(html, doc) {
    const purifier = typeof window !== "undefined" ? window.DOMPurify : null;
    if (purifier && typeof purifier.sanitize === "function") {
      return purifier.sanitize(String(html || ""), { ADD_ATTR: ["target"] });
    }
    const template = doc.createElement("template");
    template.innerHTML = String(html || "");
    const walker = [template.content];
    while (walker.length) {
      const parent = walker.pop();
      Array.from(parent.children || []).forEach((node) => {
        const tag = String(node.tagName || "").toUpperCase();
        if (BLOCKED_TAGS.has(tag) || (node.namespaceURI === "http://www.w3.org/2000/svg" && tag === "SCRIPT")) {
          node.remove();
          return;
        }
        Array.from(node.attributes || []).forEach((attr) => {
          const name = attr.name.toLowerCase();
          if (name.startsWith("on") || name === "srcdoc"
            || (URL_ATTRS.has(name) && !isSafeUrl(attr.value, name))) {
            node.removeAttribute(attr.name);
          }
        });
        if (String(node.tagName).toLowerCase() === "a" && node.getAttribute("target") === "_blank") {
          node.setAttribute("rel", "noopener noreferrer");
        }
        walker.push(node);
      });
    }
    return template.innerHTML;
  }

  async function applyHomepage(helpers) {
    const container = document.getElementById("home-welcome");
    if (!container) {
      return;
    }
    try {
      const url = helpers?.assetUrl(HOMEPAGE_FILE);
      if (!url) return;
      const response = await fetch(url, { cache: "no-store" });
      if (!response.ok) return;
      const html = await response.text();
      if (!String(html || "").trim()) return;
      container.innerHTML = sanitizeHomepageHtml(html, document);
    } catch (_error) {
      // Leave the home container empty when the plugin page is unavailable.
    }
  }

  const onContentUpdated = (event) => {
    if (String(event?.detail?.pluginName || "") === "homepage") {
      void applyHomepage(window.homepageHelpers);
    }
  };

  const host = window.TaroTimePluginHost;
  if (!host || typeof host.register !== "function") {
    console.warn("[homepage] TaroTimePluginHost is not available.");
    return;
  }

  host.register({
    id: "homepage",
    name: "Homepage",
    version: "1.0.0",
    mount(containerEl, helpers) {
      window.homepageHelpers = helpers;
      containerEl.style.display = "none"; // replaces home content, not a topbar widget
      void applyHomepage(helpers);
      document.addEventListener("taro-plugin-content-updated", onContentUpdated);
      return () => {
        document.removeEventListener("taro-plugin-content-updated", onContentUpdated);
      };
    }
  });
})();
