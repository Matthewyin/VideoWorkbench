// 真实工程只读回放。WORKBENCH_MATRIX_FIXTURES 指向独立验收工程副本，缓存只写入临时目录。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createWorkbenchServer } from "../server/index.mjs";

test("A/B/C/D1 实际工程经 HTTP 回放 SEAM-01 至 SEAM-07", async (t) => {
  const root = process.env.WORKBENCH_MATRIX_FIXTURES;
  assert.ok(root && process.env.WORKBENCH_AGENTS_ROOT, "请指定工程副本与公共模板根目录");
  const templates = JSON.parse(fs.readFileSync(path.join(process.env.WORKBENCH_AGENTS_ROOT,
    "references/video-production/templates/design-tokens.json"), "utf8"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-replay-"));
  process.env.WORKBENCH_DEFAULT_ROOTS = JSON.stringify(["travel", "video", "xhs-minitools"].map((dir) =>
    ({ path: path.join(root, dir), kind: dir === "xhs-minitools" ? "minitool" : dir, external: true })));
  const app = createWorkbenchServer({ dataDir, host: "127.0.0.1", port: 0, orcaBin: "/usr/bin/false" });
  const { port } = await app.listen();
  t.after(async () => {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  assert.notEqual(port, 18420);
  const origin = `http://127.0.0.1:${port}`;
  const get = async (url) => {
    const response = await fetch(new URL(url, origin));
    assert.equal(response.status, 200, url);
    return response;
  };
  const detail = async (slug) => (await (await get("/api/projects/" + slug)).json()).project;
  const { projects } = await (await get("/api/projects")).json();
  assert.ok(!projects.some((p) => ["tests", "shared", "node_modules"].includes(p.slug)));
  for (const kind of ["scenic", "artifact", "cooking"]) {
    const p = await detail(kind + "-e2e");
    const c = p.cabinets;
    const track = (id) => p.tracksSummary.find((row) => row.id === id);
    assert.equal(p.generation, "modern");
    assert.equal(p.readOnlyLegacy, false);
    assert.deepEqual(Object.keys(p.profiles), ["9x16", "16x9"]);
    const wide = p.profiles["16x9"].designTokens;
    const template = templates[kind + "-16x9"];
    for (const key of ["safe", "subtitle", "canvas"]) {
      for (const [name, value] of Object.entries(template[key])) {
        if (value !== null) assert.deepEqual(wide[key][name], value, kind + "/" + name);
      }
    }
    assert.equal(track("youtube").status, "ready");
    assert.equal(c.youtubeDrafts.length, kind === "scenic" ? 3 : 1);
    assert.ok(c.youtubeDrafts.every((d) => d.zh && d.en && d.status === "ready"));
    assert.equal(c.xhsTopic.images.length, 6);
    assert.ok(c.xhsTopic.title);
    assert.equal(c.minitool.collection.id, kind + "-collection");
    assert.equal(c.minitool.collection.isPinned, true);
    await (await get(c.minitool.sandboxUrl)).text();
    const main = c.videos.filter((v) => v.track === "main" && ["master", "watermark"].includes(v.role));
    assert.equal(main.length, 4);
    assert.ok(main.every((v) => v.durationSec === ({ scenic: 62, artifact: 65, cooking: 8 / 24 })[kind]));
    if (kind === "cooking") {
      assert.equal(c.videos.filter((v) => v.role === "chunk_preview").length, 2);
      assert.ok(c.videos.every((v) => v.durationSec === 8 / 24));
      assert.equal(c.wechatArticle.enabled, false);
      continue;
    }
    assert.ok(c.wechatArticle.title);
    const html = await (await get(c.wechatArticle.html.url)).text();
    const urls = Array.from(html.matchAll(/<img[^>]+src="([^"]+)"/g), (m) => m[1]);
    assert.ok(urls.length);
    assert.deepEqual(urls, c.wechatArticle.images.map((img) => img.url));
    for (const url of urls) {
      const img = await get(url);
      assert.match(img.headers.get("content-type"), /^image\//);
      assert.ok((await img.arrayBuffer()).byteLength > 0);
    }
    if (kind === "scenic") {
      assert.equal(c.wechatArticle.draftStatus, "draft_saved");
      assert.equal(c.wechatSticker.draftStatus, "draft_saved");
      assert.equal(c.wechatSticker.images.length, 6);
      assert.equal(c.xhsArchival.images.length, 6);
      assert.equal(track("archival").status, "ready");
      const archive = c.videos.filter((v) => v.track === "archival");
      assert.equal(archive.length, 4);
      assert.equal(new Set(archive.map((v) => v.aspect + v.role)).size, 4);
      assert.ok(archive.every((v) => v.durationSec === 58 && !v.overLimit));
    }
  }
  const legacySlug = process.env.WORKBENCH_REPLAY_LEGACY_SLUG;
  const legacyAppId = process.env.WORKBENCH_REPLAY_LEGACY_APP_ID;
  const standaloneSummary = legacySlug
    ? projects.find((p) => p.slug === legacySlug)
    : projects.find((p) => p.tracksSummary?.some((t) => t.id === "minitool" && t.status !== "disabled") && !["scenic-e2e", "artifact-e2e", "cooking-e2e"].includes(p.slug));
  if (standaloneSummary) {
    const standalone = (await detail(standaloneSummary.slug)).cabinets.minitool;
    if (legacyAppId) {
      assert.equal(standalone.appId, legacyAppId);
    } else if (standalone.appId) {
      assert.match(standalone.appId, /^[0-9a-f]{16,32}$/i);
    }
    if (standalone.collection) {
      assert.equal(standalone.collection.isPinned, false);
    }
    if (standalone.sandboxUrl) {
      assert.match(standalone.sandboxUrl, /^\/sandbox\//);
      await (await get(standalone.sandboxUrl)).text();
    }
  }
  for (const slug of ["legacy-9x16", "ancient-9x16"]) {
    const p = await detail(slug);
    assert.deepEqual(Object.keys(p.profiles), ["9x16"]);
    assert.equal(p.readOnlyLegacy, slug === "ancient-9x16");
    assert.equal(p.tracksSummary.find((row) => row.id === "youtube").status, "disabled");
  }
});
