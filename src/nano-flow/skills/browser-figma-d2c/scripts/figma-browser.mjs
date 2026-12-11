#!/usr/bin/env node
/**
 * figma-browser.mjs — Extract Figma nodes, CSS, paints, comments, and lossless PNG/SVG
 * directly from a logged-in browser via bsk (no Dev Mode or Figma REST API token required).
 *
 * Read-only scene inspection only: never reads cookies, localStorage, sessionStorage, or auth tokens.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const TMP_DIR = mkdtempSync(join(tmpdir(), "figma-browser-"));
process.on("exit", () => {
  try {
    rmSync(TMP_DIR, { recursive: true, force: true });
  } catch {}
});

function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "-h" || a === "--help") {
      flags.help = true;
    } else if (a.startsWith("--")) {
      const k = a.slice(2);
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[k] = next;
        i++;
      } else {
        flags[k] = true;
      }
    }
  }
  return { cmd, flags };
}

function runBsk(args, { allowFail = false, timeout = 90_000 } = {}) {
  try {
    const stdout = execFileSync("bsk", args, {
      encoding: "utf8",
      timeout,
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, stdout, stderr: "" };
  } catch (err) {
    if (allowFail) {
      return {
        ok: false,
        code: err.status ?? 1,
        stdout: String(err.stdout ?? ""),
        stderr: String(err.stderr ?? err.message ?? ""),
      };
    }
    const detail = String(err.stderr || err.stdout || err.message || "").trim();
    throw new Error(`bsk ${args[0]} failed: ${detail.slice(0, 600)}`);
  }
}

function sleep(ms) {
  runBsk(["wait-ms", `${ms}ms`], { allowFail: true });
}

function syncCtx(sessionId, retries = 5) {
  let lastErr = "";
  for (let i = 0; i < retries; i++) {
    const res = runBsk(["sync", "--session", sessionId, "--json"], { allowFail: true });
    if (res.ok) {
      const data = JSON.parse(res.stdout);
      return {
        ctx: data.ctx || data.context_id || "",
        observationId: data.observation_id || data.obs || "",
        vom: data.vom || "",
        data,
      };
    }
    lastErr = res.stderr || res.stdout;
    sleep(600);
  }
  throw new Error(`bsk sync failed after ${retries} attempts: ${lastErr.slice(0, 400)}`);
}

function evalJs(sessionId, ctx, jsCode) {
  const tmpJs = join(TMP_DIR, `eval-${Date.now()}-${Math.random().toString(36).slice(2)}.js`);
  writeFileSync(tmpJs, jsCode, "utf8");
  const args = ["evaluate", "--unverified", "--session", sessionId];
  if (ctx) args.push("--context", ctx);
  args.push(jsCode, "--json");
  // Pass JS directly via execFileSync argv (no shell interpolation!)
  const res = runBsk(args);
  const parsed = JSON.parse(res.stdout);
  if (parsed.ok === false) {
    throw new Error(`Page JS error: ${JSON.stringify(parsed.error)}`);
  }
  return parsed.value;
}

function clickSelector(sessionId, ctx, selector, extra = []) {
  const args = ["click", selector, "--session", sessionId];
  if (ctx) args.push("--context", ctx);
  args.push(...extra);
  runBsk(args);
}

function ensurePropertiesTab(sessionId) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const s = syncCtx(sessionId);
    if (/@e\d+\s+tab\s+"Properties"\s+\[selected\]/.test(s.vom)) return s.ctx;
    const m = s.vom.match(/(@e\d+)\s+tab\s+"Properties"/);
    if (m) {
      const r = runBsk(["click", m[1], "--session", sessionId, "--context", s.ctx], {
        allowFail: true,
      });
      if (r.ok) {
        sleep(600);
        return syncCtx(sessionId).ctx;
      }
    }
    sleep(900);
  }
  return syncCtx(sessionId).ctx;
}

function installExportHook(sessionId, ctx) {
  evalJs(
    sessionId,
    ctx,
    `(() => {
    if (window.__agExportHooked) return true;
    window.__agExports = [];
    window.__agBlobMap = new Map();
    const origCreate = URL.createObjectURL.bind(URL);
    URL.createObjectURL = function(obj) {
      const u = origCreate(obj);
      if (obj instanceof Blob) window.__agBlobMap.set(u, obj);
      return u;
    };
    const origClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function() {
      if (this.download && this.href && window.__agBlobMap.has(this.href)) {
        const blob = window.__agBlobMap.get(this.href);
        window.__agExports.push({ filename: this.download, type: blob.type, size: blob.size, blob });
        return;
      }
      return origClick.apply(this, arguments);
    };
    window.__agExportHooked = true;
    return true;
  })()`,
  );
}

function waitForFigmaReady(sessionId, maxWaitMs = 25_000) {
  const started = Date.now();
  while (Date.now() - started < maxWaitMs) {
    const s = syncCtx(sessionId);
    try {
      const ready = evalJs(
        sessionId,
        s.ctx,
        `(() => {
        const m = window.store?.getState?.()?.mirror;
        const propTab = [...document.querySelectorAll('[role="tab"]')].find(el => (el.innerText || '').trim().includes('Properties'));
        const rect = propTab?.getBoundingClientRect();
        return Boolean(m?.appModel?.isInitialized && document.querySelector('canvas') && rect && rect.width > 0);
      })()`,
      );
      if (ready) {
        sleep(1200);
        return syncCtx(sessionId).ctx;
      }
    } catch {}
    sleep(1000);
  }
  return syncCtx(sessionId).ctx;
}

function buildNodeUrl(currentUrl, guid) {
  try {
    const u = new URL(currentUrl);
    u.searchParams.set("node-id", String(guid).replace(":", "-"));
    u.searchParams.delete("t");
    return u.toString();
  } catch {
    return currentUrl;
  }
}

function rgbaToHex(c, opacityOverride) {
  if (!c) return null;
  const r = Math.round((c.r ?? 0) * 255);
  const g = Math.round((c.g ?? 0) * 255);
  const b = Math.round((c.b ?? 0) * 255);
  const a = opacityOverride !== undefined ? opacityOverride : (c.a ?? 1);
  const hex =
    "#" +
    [r, g, b]
      .map((x) => x.toString(16).padStart(2, "0"))
      .join("")
      .toUpperCase();
  return a < 0.999 ? `rgba(${r}, ${g}, ${b}, ${Number(a.toFixed(3))})` : hex;
}

function formatGeneratedCSS(arr) {
  if (!Array.isArray(arr)) return "";
  const lines = [];
  for (const item of arr) {
    if (!Array.isArray(item)) continue;
    if (item[0] === 0 && item[1]) lines.push(`/* ${item[1]} */`);
    else if (item[0] === 2 && item[1] !== undefined) lines.push(`${item[1]}: ${item[2]};`);
  }
  return lines.join("\n");
}

function formatPaints(selectionPaints) {
  const list = selectionPaints?.paints || [];
  return list.slice(0, 40).map((entry) => {
    const p = entry.paint || {};
    if (p.type === "SOLID") {
      return {
        type: "SOLID",
        value: rgbaToHex(p.color, p.opacity),
        opacity: p.opacity ?? 1,
        count: entry.count,
        direct: Boolean(entry.isOnlyDirectlySelected),
        variableKey: p.colorVar?.value?.alias?.assetRef?.key || null,
        nodeIds: (entry.uniqueNodeIds || []).slice(0, 10),
      };
    }
    if (p.type && p.type.startsWith("GRADIENT")) {
      const stops = (p.stops || []).map((st) => ({
        offset: Number((st.position ?? 0).toFixed(3)),
        color: rgbaToHex(st.color),
      }));
      return {
        type: p.type,
        stops,
        count: entry.count,
        direct: Boolean(entry.isOnlyDirectlySelected),
        nodeIds: (entry.uniqueNodeIds || []).slice(0, 10),
      };
    }
    return { type: p.type || "OTHER", count: entry.count };
  });
}

function readVisibleLayerRows(sessionId, ctx) {
  return evalJs(
    sessionId,
    ctx,
    `(() => {
    const rows = [...document.querySelectorAll('[role="row"]')];
    const items = [];
    for (const r of rows) {
      const levelAttr = r.getAttribute('aria-level');
      if (levelAttr === null) continue;
      const fKey = Object.keys(r).find(k => k.startsWith('__reactFiber'));
      let guid = null, name = null;
      if (fKey) {
        let cur = r[fKey];
        for (let i = 0; i < 8 && cur; i++) {
          const p = cur.memoizedProps || {};
          if (!guid && (p.guid || p.id)) guid = p.guid || p.id;
          if (!name && p.layerName) name = p.layerName;
          cur = cur.return;
        }
      }
      if (!guid) continue;
      items.push({
        guid,
        name: name || (r.innerText || '').trim().replace(/s+/g, ' '),
        level: Number(levelAttr),
        expanded: r.getAttribute('aria-expanded'),
        selected: r.getAttribute('aria-selected') === 'true',
        hasCaret: Boolean(r.querySelector('[data-testid="layers-panel-expand-caret"]')),
      });
    }
    return items;
  })()`,
  );
}

function getLayersScrollContainerScript() {
  return `(() => {
    const left = document.querySelector('[aria-label="Left sidebar"]');
    if (!left) return null;
    const row = left.querySelector('[role="row"][aria-level]');
    let el = row?.parentElement;
    while (el && el !== left) {
      const st = getComputedStyle(el);
      if (/(auto|scroll|overlay)/.test(st.overflowY) && el.scrollHeight > el.clientHeight + 5) {
        return el;
      }
      el = el.parentElement;
    }
    el = row?.parentElement;
    while (el && el !== left) {
      if (el.scrollHeight > el.clientHeight + 20) return el;
      el = el.parentElement;
    }
    return null;
  })()`;
}

function scrollAndFindLayerRow(sessionId, ctx, { guid, name }, maxScrolls = 25) {
  const matchScript = (targetGuid, targetName) => `(() => {
    const rows = [...document.querySelectorAll('[role="row"][aria-level]')];
    for (const r of rows) {
      r.removeAttribute('data-ag-match');
      const c = r.querySelector('[data-testid="layers-panel-expand-caret"]');
      if (c) c.removeAttribute('data-ag-match-caret');
    }
    for (const r of rows) {
      const fKey = Object.keys(r).find(k => k.startsWith('__reactFiber'));
      let g = null, nm = null;
      if (fKey) {
        let cur = r[fKey];
        for (let i = 0; i < 8 && cur; i++) {
          const p = cur.memoizedProps || {};
          if (!g && (p.guid || p.id)) g = p.guid || p.id;
          if (!nm && p.layerName) nm = p.layerName;
          cur = cur.return;
        }
      }
      const txt = nm || (r.innerText || '').trim().replace(/s+/g, ' ');
      const ok = (${JSON.stringify(targetGuid)} && g === ${JSON.stringify(targetGuid)}) ||
                 (!${JSON.stringify(targetGuid)} && ${JSON.stringify(targetName)} && txt === ${JSON.stringify(targetName)});
      if (ok) {
        const sc = ${getLayersScrollContainerScript()};
        if (sc) {
          const scRect = sc.getBoundingClientRect();
          const rRect = r.getBoundingClientRect();
          const safeTop = scRect.top + Math.min(80, scRect.height * 0.25);
          const safeBot = scRect.bottom - Math.min(80, scRect.height * 0.25);
          if (rRect.top < safeTop || rRect.bottom > safeBot) {
            const delta = (rRect.top + rRect.height / 2) - (scRect.top + scRect.height * 0.5);
            sc.scrollTop += delta;
          }
        } else {
          r.scrollIntoView({ block: 'center' });
        }
        r.setAttribute('data-ag-match', '1');
        const c = r.querySelector('[data-testid="layers-panel-expand-caret"]');
        if (c) c.setAttribute('data-ag-match-caret', '1');
        const rr = r.getBoundingClientRect();
        const topEl = document.elementFromPoint(rr.left + Math.min(100, rr.width * 0.5), rr.top + rr.height / 2);
        const unoccluded = Boolean(topEl && (r === topEl || r.contains(topEl)));
        return {
          found: true,
          guid: g,
          name: txt,
          level: Number(r.getAttribute('aria-level')),
          expanded: r.getAttribute('aria-expanded'),
          hasCaret: Boolean(c),
          unoccluded,
        };
      }
    }
    return { found: false };
  })()`;

  // Check current viewport first
  let hit = evalJs(sessionId, ctx, matchScript(guid || null, name || null));
  if (hit.found) return hit;

  // Scroll to top, then sweep downward through virtualized list
  evalJs(
    sessionId,
    ctx,
    `(() => { const sc = ${getLayersScrollContainerScript()}; if (sc) sc.scrollTop = 0; return Boolean(sc); })()`,
  );
  sleep(250);
  for (let i = 0; i < maxScrolls; i++) {
    hit = evalJs(sessionId, ctx, matchScript(guid || null, name || null));
    if (hit.found) return hit;
    const moved = evalJs(
      sessionId,
      ctx,
      `(() => {
      const sc = ${getLayersScrollContainerScript()};
      if (!sc) return false;
      const before = sc.scrollTop;
      sc.scrollTop = Math.min(sc.scrollHeight, sc.scrollTop + Math.max(240, sc.clientHeight * 0.7));
      return sc.scrollTop > before;
    })()`,
    );
    if (!moved) break;
    sleep(200);
  }
  return { found: false };
}

function selectNode(sessionId, { guid, name, url }) {
  let ctx = ensurePropertiesTab(sessionId);
  if (!guid && !name && !url) return ctx;

  if (guid || name) {
    const hit = scrollAndFindLayerRow(sessionId, ctx, { guid, name });
    if (hit.found) {
      sleep(250);
      ctx = syncCtx(sessionId).ctx;
      // Re-mark after scroll settle in case virtual list re-rendered the DOM node
      const hit2 = scrollAndFindLayerRow(sessionId, ctx, { guid: hit.guid, name: hit.name }, 3);
      if (hit2.found) {
        const clickRes = runBsk(
          ["click", '[data-ag-match="1"]', "--session", sessionId, "--context", ctx],
          { allowFail: true },
        );
        if (clickRes.ok) {
          sleep(450);
          return syncCtx(sessionId).ctx;
        }
      }
    }
  }

  // Fallback: navigate to ?node-id= when node is not currently visible in Layers tree
  const targetUrl =
    url || (guid ? buildNodeUrl(evalJs(sessionId, ctx, "location.href"), guid) : null);
  if (!targetUrl) {
    throw new Error(`Node not found in visible Layers tree: ${guid || name}`);
  }
  const sNav = syncCtx(sessionId);
  const navArgs = [
    "navigate",
    targetUrl,
    "--session",
    sessionId,
    "--wait-until",
    "domcontentloaded",
    "--timeout",
    "60s",
  ];
  if (sNav.ctx) navArgs.push("--context", sNav.ctx);
  if (sNav.observationId) navArgs.push("--observation", sNav.observationId);
  runBsk(navArgs, { timeout: 90_000 });
  ctx = waitForFigmaReady(sessionId);
  ctx = ensurePropertiesTab(sessionId);
  installExportHook(sessionId, ctx);
  return ctx;
}

function readSelectedSpec(sessionId, ctx) {
  const raw = evalJs(
    sessionId,
    ctx,
    `(() => {
    const mirror = window.store?.getState?.()?.mirror;
    const sp = mirror?.selectionProperties || {};
    const right = document.querySelector('[aria-label="Right sidebar"]');
    const pick = (keys) => {
      const obj = {};
      for (const k of keys) {
        const v = sp[k];
        if (v !== undefined && v !== null && v !== false && !(typeof v === 'object' && v.__mixed__)) {
          try { obj[k] = JSON.parse(JSON.stringify(v)); } catch {}
        }
      }
      return obj;
    };
    return {
      url: location.href,
      selectedGuids: Object.keys(mirror?.sceneGraphSelection || {}),
      name: sp.name ?? null,
      types: sp.numSelectedByType ?? null,
      bounds: sp.selectionBounds ?? null,
      layout: pick([
        'width', 'height', 'x', 'y', 'cornerRadius',
        'rectangleTopLeftCornerRadius', 'rectangleTopRightCornerRadius',
        'rectangleBottomLeftCornerRadius', 'rectangleBottomRightCornerRadius',
        'stackMode', 'stackSpacing', 'stackPrimarySizing', 'stackCounterSizing',
        'stackPrimaryAlignItems', 'stackCounterAlignItems',
        'stackHorizontalPadding', 'stackVerticalPadding',
        'stackPaddingTop', 'stackPaddingRight', 'stackPaddingBottom', 'stackPaddingLeft',
        'borderTopWeight', 'borderRightWeight', 'borderBottomWeight', 'borderLeftWeight',
        'strokeWeight', 'opacity', 'clipsContent',
      ]),
      typography: pick([
        'fontSize', 'fontName', 'lineHeight', 'letterSpacing',
        'textAlignHorizontal', 'textAlignVertical', 'textDecoration', 'textCase',
        'inheritTextStyleName',
      ]),
      textContent: typeof sp.textContent === 'string' ? sp.textContent : null,
      generatedCSS: Array.isArray(sp.generatedCSS) ? sp.generatedCSS : [],
      selectionPaints: mirror?.selectionPaints ?? null,
      propertiesPanelText: (right?.innerText || '').slice(0, 3000),
    };
  })()`,
  );

  return {
    guid: raw.selectedGuids?.[0] || null,
    selectedGuids: raw.selectedGuids,
    url: raw.url,
    name: raw.name,
    types: raw.types,
    bounds: raw.bounds,
    layout: raw.layout,
    typography: raw.typography,
    textContent: raw.textContent,
    css: formatGeneratedCSS(raw.generatedCSS),
    paints: formatPaints(raw.selectionPaints),
    propertiesPanelText: raw.propertiesPanelText,
  };
}

function collectTree(sessionId, { guid, name, depth = 1, maxScrolls = 25 }) {
  let ctx = ensurePropertiesTab(sessionId);
  let targetLevel = -1;

  if (guid || name) {
    const hit = scrollAndFindLayerRow(sessionId, ctx, { guid, name }, maxScrolls);
    if (!hit.found) {
      throw new Error(`Layer not found in Layers tree: ${guid || name}`);
    }
    targetLevel = hit.level;
    if (hit.hasCaret && hit.expanded !== "true" && depth >= 1) {
      sleep(250);
      ctx = syncCtx(sessionId).ctx;
      scrollAndFindLayerRow(sessionId, ctx, { guid: hit.guid }, 5);
      runBsk(["click", '[data-ag-match="1"]', "--session", sessionId, "--context", ctx], {
        allowFail: true,
      });
      sleep(350);
      ctx = syncCtx(sessionId).ctx;
      scrollAndFindLayerRow(sessionId, ctx, { guid: hit.guid }, 5);
      runBsk(["click", '[data-ag-match-caret="1"]', "--session", sessionId, "--context", ctx], {
        allowFail: true,
      });
      sleep(650);
      ctx = syncCtx(sessionId).ctx;
      let after = scrollAndFindLayerRow(sessionId, ctx, { guid: hit.guid }, 5);
      if (after.found && after.expanded !== "true") {
        evalJs(
          sessionId,
          ctx,
          `(() => {
          const c = document.querySelector('[data-ag-match-caret="1"]');
          if (c) { c.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); c.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })); c.click(); }
          return Boolean(c);
        })()`,
        );
        sleep(600);
        ctx = syncCtx(sessionId).ctx;
        after = scrollAndFindLayerRow(sessionId, ctx, { guid: hit.guid }, 5);
      }
      if (after.found && after.expanded !== "true") {
        runBsk(["press", "ArrowRight", "--session", sessionId, "--context", ctx], {
          allowFail: true,
        });
        sleep(500);
        ctx = syncCtx(sessionId).ctx;
      }
    }
  }

  // Optional deeper expansion (depth >= 2)
  const expandedSet = new Set();
  for (let d = 1; d < depth; d++) {
    const targetExpandLevel = targetLevel + d;
    let expandedAny = false;
    const rows = readVisibleLayerRows(sessionId, ctx);
    for (const r of rows) {
      if (
        r.level === targetExpandLevel &&
        r.hasCaret &&
        r.expanded !== "true" &&
        !expandedSet.has(r.guid)
      ) {
        const hit = scrollAndFindLayerRow(sessionId, ctx, { guid: r.guid }, 5);
        if (hit.found && hit.hasCaret && hit.expanded !== "true") {
          clickSelector(sessionId, ctx, '[data-ag-match="1"]');
          sleep(250);
          ctx = syncCtx(sessionId).ctx;
          scrollAndFindLayerRow(sessionId, ctx, { guid: r.guid }, 5);
          clickSelector(sessionId, ctx, '[data-ag-match-caret="1"]');
          sleep(500);
          ctx = syncCtx(sessionId).ctx;
          expandedSet.add(r.guid);
          expandedAny = true;
        }
      }
    }
    if (!expandedAny) break;
  }

  // Sweep virtualized scroll container to capture all expanded rows under target
  const currentUrl = evalJs(sessionId, ctx, "location.href");
  const byGuid = new Map();
  const ordered = [];
  const ingest = (rows) => {
    for (const r of rows) {
      if (!byGuid.has(r.guid)) {
        const item = { ...r, nodeUrl: buildNodeUrl(currentUrl, r.guid) };
        byGuid.set(r.guid, item);
        ordered.push(item);
      }
    }
  };

  evalJs(
    sessionId,
    ctx,
    `(() => { const sc = ${getLayersScrollContainerScript()}; if (sc) sc.scrollTop = 0; return true; })()`,
  );
  sleep(200);
  for (let i = 0; i < maxScrolls; i++) {
    ingest(readVisibleLayerRows(sessionId, ctx));
    const moved = evalJs(
      sessionId,
      ctx,
      `(() => {
      const sc = ${getLayersScrollContainerScript()};
      if (!sc) return false;
      const before = sc.scrollTop;
      sc.scrollTop = Math.min(sc.scrollHeight, sc.scrollTop + Math.max(240, sc.clientHeight * 0.7));
      return sc.scrollTop > before;
    })()`,
    );
    if (!moved) break;
    sleep(200);
  }

  // If a target node was specified, slice only the subtree belonging to it
  if (guid || name) {
    const startIdx = ordered.findIndex((x) => (guid ? x.guid === guid : x.name === name));
    if (startIdx >= 0) {
      const rootLevel = ordered[startIdx].level;
      const sub = [ordered[startIdx]];
      for (let i = startIdx + 1; i < ordered.length; i++) {
        if (ordered[i].level <= rootLevel) break;
        sub.push(ordered[i]);
      }
      return sub;
    }
  }
  return ordered;
}

function exportSelectedNode(sessionId, { guid, name, url, format = "png", scale = "2x", outPath }) {
  if (!outPath) throw new Error("--out is required for export");
  let ctx = selectNode(sessionId, { guid, name, url });
  installExportHook(sessionId, ctx);

  // Ensure an export setting row exists
  const hasExportBtn = evalJs(
    sessionId,
    ctx,
    `(() => {
    const right = document.querySelector('[aria-label="Right sidebar"]');
    return Boolean([...(right?.querySelectorAll('button') || [])].find(b => (b.innerText || '').trim().startsWith('Export ')));
  })()`,
  );

  if (!hasExportBtn) {
    evalJs(
      sessionId,
      ctx,
      `(() => {
      const btn = document.querySelector('[aria-label="Add export settings"]');
      if (btn) { btn.scrollIntoView({ block: 'center' }); btn.setAttribute('data-ag-add-exp', '1'); }
      return Boolean(btn);
    })()`,
    );
    sleep(200);
    ctx = syncCtx(sessionId).ctx;
    clickSelector(sessionId, ctx, '[data-ag-add-exp="1"]');
    sleep(600);
    ctx = syncCtx(sessionId).ctx;
  }

  // Remove extra export rows if there are > 1, so only the first export setting triggers a single deterministic blob
  for (let guard = 0; guard < 5; guard++) {
    const removeCount = evalJs(
      sessionId,
      ctx,
      `(() => {
      const right = document.querySelector('[aria-label="Right sidebar"]');
      const rems = [...(right?.querySelectorAll('button[aria-label="Remove"]') || [])];
      if (rems.length > 1) {
        rems[rems.length - 1].setAttribute('data-ag-rem-exp', '1');
        return rems.length;
      }
      return rems.length;
    })()`,
    );
    if (removeCount <= 1) break;
    clickSelector(sessionId, ctx, '[data-ag-rem-exp="1"]');
    sleep(300);
    ctx = syncCtx(sessionId).ctx;
  }

  // Set export format (PNG / JPEG / SVG / PDF)
  const targetFmt = format.toUpperCase() === "JPG" ? "JPEG" : format.toUpperCase();
  const currentFmt = evalJs(
    sessionId,
    ctx,
    `(() => {
    const right = document.querySelector('[aria-label="Right sidebar"]');
    const btn = [...(right?.querySelectorAll('button') || [])].find(b => /^(PNG|JPEG|SVG|PDF)$/.test((b.innerText || '').trim()));
    if (btn) { btn.scrollIntoView({ block: 'center' }); btn.setAttribute('data-ag-fmt-btn', '1'); }
    return btn ? btn.innerText.trim() : null;
  })()`,
  );

  if (currentFmt && currentFmt !== targetFmt) {
    sleep(200);
    ctx = syncCtx(sessionId).ctx;
    clickSelector(sessionId, ctx, '[data-ag-fmt-btn="1"]');
    sleep(350);
    ctx = syncCtx(sessionId).ctx;
    const foundOpt = evalJs(
      sessionId,
      ctx,
      `(() => {
      const opt = [...document.querySelectorAll('[role="option"], [role="menuitem"], [role="menuitemradio"]')].find(el => (el.innerText || '').trim() === ${JSON.stringify(targetFmt)});
      if (opt) { opt.scrollIntoView({ block: 'center' }); opt.setAttribute('data-ag-fmt-opt', '1'); }
      return Boolean(opt);
    })()`,
    );
    if (!foundOpt) throw new Error(`Export format option not found: ${targetFmt}`);
    sleep(150);
    ctx = syncCtx(sessionId).ctx;
    clickSelector(sessionId, ctx, '[data-ag-fmt-opt="1"]');
    sleep(350);
    ctx = syncCtx(sessionId).ctx;
  }

  // Set scale for raster formats (PNG/JPEG)
  if ((targetFmt === "PNG" || targetFmt === "JPEG") && scale) {
    const scaleInputMarked = evalJs(
      sessionId,
      ctx,
      `(() => {
      const right = document.querySelector('[aria-label="Right sidebar"]');
      const inp = right?.querySelector('input[aria-label*="Export constraints"]');
      if (inp) {
        inp.setAttribute('data-ag-scale-inp', '1');
        return { found: true, val: inp.value };
      }
      return { found: false };
    })()`,
    );
    if (scaleInputMarked.found && scaleInputMarked.val !== scale) {
      evalJs(
        sessionId,
        ctx,
        `document.querySelector('[data-ag-scale-inp="1"]')?.scrollIntoView({ block: 'center' })`,
      );
      sleep(150);
      ctx = syncCtx(sessionId).ctx;
      runBsk([
        "fill",
        '[data-ag-scale-inp="1"]',
        "--value",
        scale,
        "--session",
        sessionId,
        "--context",
        ctx,
      ]);
      sleep(200);
      ctx = syncCtx(sessionId).ctx;
      runBsk(["press", "Enter", "--session", sessionId, "--context", ctx], { allowFail: true });
      evalJs(sessionId, ctx, `document.activeElement?.blur?.()`);
      sleep(400);
      ctx = syncCtx(sessionId).ctx;
    }
  }

  // Reset export capture queue, scroll Export button into view, & click
  const btnInfo = evalJs(
    sessionId,
    ctx,
    `(() => {
    window.__agExports = [];
    const right = document.querySelector('[aria-label="Right sidebar"]');
    const btn = [...(right?.querySelectorAll('button') || [])].find(b => (b.innerText || '').trim().startsWith('Export '));
    if (btn) { btn.scrollIntoView({ block: 'center' }); btn.setAttribute('data-ag-export-go', '1'); }
    return { found: Boolean(btn), text: btn?.innerText?.trim() || null };
  })()`,
  );
  if (!btnInfo.found) throw new Error("Export submit button not found in Properties panel");

  sleep(200);
  ctx = syncCtx(sessionId).ctx;
  clickSelector(sessionId, ctx, '[data-ag-export-go="1"]');

  // Wait up to 15s for WASM blob capture (retry click once at 5s if focus swallowed first click)
  let captured = null;
  for (let i = 0; i < 30; i++) {
    sleep(500);
    ctx = syncCtx(sessionId).ctx;
    if (i === 10) {
      evalJs(
        sessionId,
        ctx,
        `document.querySelector('[data-ag-export-go="1"]')?.scrollIntoView({ block: 'center' })`,
      );
      runBsk(["click", '[data-ag-export-go="1"]', "--session", sessionId, "--context", ctx], {
        allowFail: true,
      });
    }
    const check = evalJs(
      sessionId,
      ctx,
      `(async () => {
      const last = (window.__agExports || []).at(-1);
      if (!last) return { ready: false };
      const buf = await last.blob.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let bin = '';
      for (let j = 0; j < bytes.length; j += 8192) {
        bin += String.fromCharCode(...bytes.subarray(j, j + 8192));
      }
      window.__agB64 = btoa(bin);
      return { ready: true, filename: last.filename, type: last.type, size: last.size, b64Len: window.__agB64.length };
    })()`,
    );
    if (check.ready) {
      captured = check;
      break;
    }
  }
  if (!captured) throw new Error("Timed out waiting for Figma export Blob");

  // Stream base64 in 24KB chunks to avoid stdout truncation
  const chunkSize = 24_000;
  let fullB64 = "";
  for (let off = 0; off < captured.b64Len; off += chunkSize) {
    fullB64 += evalJs(sessionId, ctx, `window.__agB64.slice(${off}, ${off + chunkSize})`);
  }
  const absOut = resolve(outPath);
  mkdirSync(dirname(absOut), { recursive: true });
  const buf = Buffer.from(fullB64, "base64");
  writeFileSync(absOut, buf);

  return {
    ok: true,
    outPath: absOut,
    filename: captured.filename,
    type: captured.type,
    bytes: buf.length,
    format: targetFmt,
    scale: targetFmt === "SVG" || targetFmt === "PDF" ? null : scale,
  };
}

function readComments(sessionId) {
  let s = syncCtx(sessionId);
  const cm = s.vom.match(/(@e\d+)\s+tab\s+"Comments"/);
  if (cm) {
    runBsk(["click", cm[1], "--session", sessionId, "--context", s.ctx]);
    sleep(700);
    s = syncCtx(sessionId);
  }
  const comments = evalJs(
    sessionId,
    s.ctx,
    `(() => {
    const panel = document.querySelector('[role="dialog"][aria-label*="Comments"], [aria-label="Right sidebar"]');
    const btns = [...(panel?.querySelectorAll('button[aria-label^="Select comment by"]') || [])];
    return btns.map(b => b.getAttribute('aria-label'));
  })()`,
  );
  ensurePropertiesTab(sessionId);
  return { count: comments.length, comments };
}

function printHelp() {
  console.log(`figma-browser.mjs — Browser-native Figma parser via bsk (no Dev Mode / API token)

Commands:
  open             --url <figma-url> [--wait-ms 25000]
                   Open Figma in bsk Agent Window, switch to Properties tab, return sessionId + pages + top layers.
  tree             --session <id> [--guid <g> | --name <n>] [--depth 1] [--max-scrolls 25]
                   Expand and collect virtualized Layers subtree with exact GUIDs and node URLs.
  inspect          --session <id> [--guid <g> | --name <n> | --url <url>]
                   Select node and return generatedCSS, bounds, layout, typography, textContent, paints.
  inspect-children --session <id> --guid <g> [--depth 2] [--max-nodes 30] [--out <json>]
                   Expand node and batch-inspect its descendant nodes into structured JSON.
  export           --session <id> [--guid <g> | --name <n> | --url <url>] --format png|svg|jpg|pdf [--scale 2x] --out <path>
                   Export lossless PNG/SVG/JPG/PDF via Figma WASM Blob interception (no OS dialog).
  comments         --session <id>
                   Read Figma Comments panel annotations and return to Properties tab.
  close            --session <id>
                   Stop bsk session and close Agent Window (mandatory cleanup).
`);
}

function main() {
  const { cmd, flags } = parseArgs(process.argv.slice(2));
  if (!cmd || cmd === "help" || cmd === "-h" || cmd === "--help" || flags.help) {
    printHelp();
    return;
  }

  let result;
  if (cmd === "open") {
    if (!flags.url) throw new Error("--url is required");
    const startRes = runBsk(["session", "start", "--json"]);
    const startData = JSON.parse(startRes.stdout);
    const sessionId = startData.session_id || startData.id;
    if (!sessionId) throw new Error("Failed to obtain bsk session_id");
    try {
      runBsk(
        [
          "navigate",
          flags.url,
          "--session",
          sessionId,
          "--wait-until",
          "domcontentloaded",
          "--timeout",
          "60s",
        ],
        { timeout: 90_000 },
      );
      let ctx = waitForFigmaReady(sessionId, Number(flags["wait-ms"] || 25_000));
      ctx = ensurePropertiesTab(sessionId);
      installExportHook(sessionId, ctx);
      const meta = evalJs(
        sessionId,
        ctx,
        `(() => {
        const m = window.store?.getState?.()?.mirror;
        return {
          title: document.title,
          url: location.href,
          pagesList: m?.appModel?.pagesList || [],
          selectedGuids: Object.keys(m?.sceneGraphSelection || {}),
          copyExportRestricted: typeof window._fullscreen_?.isCopyExportRestricted === 'function'
            ? window._fullscreen_.isCopyExportRestricted() : null,
        };
      })()`,
      );
      const topLayers = readVisibleLayerRows(sessionId, ctx);
      result = { ok: true, sessionId, ...meta, topLayersCount: topLayers.length, topLayers };
    } catch (err) {
      runBsk(["session", "stop", sessionId], { allowFail: true });
      throw err;
    }
  } else if (cmd === "tree") {
    if (!flags.session) throw new Error("--session is required");
    const nodes = collectTree(flags.session, {
      guid: flags.guid,
      name: flags.name,
      depth: Number(flags.depth ?? 1),
      maxScrolls: Number(flags["max-scrolls"] ?? 25),
    });
    result = { ok: true, count: nodes.length, nodes };
  } else if (cmd === "inspect") {
    if (!flags.session) throw new Error("--session is required");
    const ctx = selectNode(flags.session, { guid: flags.guid, name: flags.name, url: flags.url });
    result = { ok: true, node: readSelectedSpec(flags.session, ctx) };
  } else if (cmd === "inspect-children") {
    if (!flags.session || !flags.guid) throw new Error("--session and --guid are required");
    const nodes = collectTree(flags.session, {
      guid: flags.guid,
      depth: Number(flags.depth ?? 2),
      maxScrolls: Number(flags["max-scrolls"] ?? 30),
    });
    const maxNodes = Number(flags["max-nodes"] ?? 30);
    const inspected = [];
    for (const n of nodes.slice(0, maxNodes)) {
      const ctx = selectNode(flags.session, { guid: n.guid });
      const spec = readSelectedSpec(flags.session, ctx);
      inspected.push({ level: n.level, hasCaret: n.hasCaret, ...spec });
    }
    const payload = {
      ok: true,
      rootGuid: flags.guid,
      totalTreeNodes: nodes.length,
      inspectedCount: inspected.length,
      nodes: inspected,
    };
    if (flags.out) {
      const absOut = resolve(flags.out);
      mkdirSync(dirname(absOut), { recursive: true });
      writeFileSync(absOut, JSON.stringify(payload, null, 2), "utf8");
      result = {
        ok: true,
        outPath: absOut,
        totalTreeNodes: nodes.length,
        inspectedCount: inspected.length,
      };
    } else {
      result = payload;
    }
  } else if (cmd === "export") {
    if (!flags.session) throw new Error("--session is required");
    result = exportSelectedNode(flags.session, {
      guid: flags.guid,
      name: flags.name,
      url: flags.url,
      format: flags.format || "png",
      scale: flags.scale || "2x",
      outPath: flags.out,
    });
  } else if (cmd === "comments") {
    if (!flags.session) throw new Error("--session is required");
    result = { ok: true, ...readComments(flags.session) };
  } else if (cmd === "close") {
    if (!flags.session) throw new Error("--session is required");
    runBsk(["session", "stop", flags.session], { allowFail: true });
    result = { ok: true, closed: flags.session };
  } else {
    throw new Error(`Unknown command: ${cmd}`);
  }

  console.log(JSON.stringify(result, null, 2));
}

try {
  main();
} catch (err) {
  console.log(
    JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }, null, 2),
  );
  process.exit(1);
}
