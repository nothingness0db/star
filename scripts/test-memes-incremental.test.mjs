import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const KEY = "memes";
const SOURCE = readFileSync(new URL("../lib/memes.js", import.meta.url), "utf8");

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function meme(id) {
  return { id: id, text: "梗 " + id, cnt: id, tags: "t" + id };
}

function sorted(items) {
  return items.slice().sort(function (a, b) { return b.id - a.id; });
}

function cacheOf(items, fetchedAt) {
  const list = sorted(items);
  return {
    fetchedAt: fetchedAt,
    checkedAt: fetchedAt,
    count: list.length,
    items: list
  };
}

function apiPage(items, total, lastPage) {
  return {
    data: {
      list: items.map(function (item) {
        return { id: item.id, barrage: item.text, cnt: item.cnt, tags: item.tags };
      }),
      total: total,
      lastPage: Boolean(lastPage)
    }
  };
}

function createEnv(options) {
  const settings = options || {};
  const data = new Map();
  if (settings.cache) data.set(KEY, clone(settings.cache));
  const requests = [];
  const pages = settings.pages || [];

  const local = {
    async get(key) {
      if (typeof key === "string") {
        return data.has(key) ? { [key]: clone(data.get(key)) } : {};
      }
      return {};
    },
    async set(values) {
      for (const [name, value] of Object.entries(values || {})) {
        data.set(name, clone(value));
      }
    },
    async remove(key) {
      data.delete(key);
    }
  };

  globalThis.browser = { storage: { local: local } };
  globalThis.fetch = async function (url) {
    requests.push(String(url));
    const parsed = new URL(String(url));
    const pageNum = Number(parsed.searchParams.get("pageNum"));
    const payload = pages[pageNum - 1];
    if (!payload) throw new Error("unexpected request for page " + pageNum);
    const bytes = new TextEncoder().encode(JSON.stringify(payload));
    return {
      ok: true,
      status: 200,
      headers: { get: function () { return "application/json"; } },
      async arrayBuffer() {
        return bytes.buffer;
      }
    };
  };

  return { data: data, requests: requests };
}

async function loadLib() {
  // 每个用例用独立 VM 上下文重新执行 lib/memes.js，避免模块内的 cacheMemo 互相污染。
  const sandbox = {
    browser: globalThis.browser,
    fetch: globalThis.fetch,
    TextDecoder: globalThis.TextDecoder,
    TextEncoder: globalThis.TextEncoder,
    URL: globalThis.URL,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    console: console
  };
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: "lib/memes.js" });
  return sandbox.MemeLib;
}

test("空缓存时全量拉取并写入缓存", async function () {
  const env = createEnv({
    pages: [
      apiPage([meme(105), meme(104)], 3, false),
      apiPage([meme(103)], 3, true)
    ]
  });
  const lib = await loadLib();
  const phases = [];
  const result = await lib.refresh({
    onProgress: function (progress) { phases.push(progress.phase); }
  });

  assert.equal(result.full, true);
  assert.equal(result.added, 3);
  assert.equal(result.count, 3);
  assert.equal(env.requests.length, 2);
  const stored = env.data.get(KEY);
  assert.deepEqual(stored.items.map(function (item) { return item.id; }), [105, 104, 103]);
  assert.ok(phases.includes("fetching"));
  assert.equal(phases[phases.length - 1], "done");
});

test("无新增时只请求第 1 页并更新检查时间", async function () {
  const old = cacheOf([meme(105), meme(104), meme(103)], 1000);
  const env = createEnv({
    cache: old,
    pages: [apiPage([meme(105), meme(104), meme(103)], 3, false)]
  });
  const lib = await loadLib();
  const phases = [];
  const result = await lib.refresh({
    onProgress: function (progress) { phases.push(progress.phase); }
  });

  assert.equal(env.requests.length, 1);
  assert.equal(result.added, 0);
  assert.equal(result.count, 3);
  assert.equal(result.full, false);
  const stored = env.data.get(KEY);
  assert.deepEqual(stored.items.map(function (item) { return item.id; }), [105, 104, 103]);
  assert.ok(stored.fetchedAt > 1000);
  assert.equal(stored.checkedAt, stored.fetchedAt);
  assert.ok(phases.includes("checking"));
  assert.equal(phases[phases.length - 1], "done");
});

test("第 1 页有新增时只合并新 id", async function () {
  const old = cacheOf([meme(100), meme(99), meme(98)], 1000);
  const env = createEnv({
    cache: old,
    pages: [
      apiPage([meme(102), meme(101), meme(100), meme(99), meme(98)], 5, false),
      apiPage([meme(100), meme(99), meme(98)], 5, true)
    ]
  });
  const lib = await loadLib();
  const result = await lib.refresh();

  assert.equal(result.added, 2);
  assert.equal(result.count, 5);
  assert.deepEqual(
    env.data.get(KEY).items.map(function (item) { return item.id; }),
    [102, 101, 100, 99, 98]
  );
  assert.equal(env.requests.length, 2);
});

test("新增跨多页时继续翻页直到旧 id 边界", async function () {
  const old = cacheOf([meme(100)], 1000);
  const env = createEnv({
    cache: old,
    pages: [
      apiPage([meme(110), meme(109)], 6, false),
      apiPage([meme(108), meme(107)], 6, false),
      apiPage([meme(106), meme(100)], 6, true)
    ]
  });
  const lib = await loadLib();
  const result = await lib.refresh();

  assert.equal(result.added, 5);
  assert.equal(result.count, 6);
  assert.equal(env.requests.length, 3);
  assert.deepEqual(
    env.data.get(KEY).items.map(function (item) { return item.id; }),
    [110, 109, 108, 107, 106, 100]
  );
});

test("第 1 页全旧、第 2 页有新时继续向后找", async function () {
  const oldItems = [];
  for (let id = 100; id >= 91; id -= 1) oldItems.push(meme(id));
  const old = cacheOf(oldItems, 1000);
  const env = createEnv({
    cache: old,
    pages: [
      apiPage(oldItems, 11, false),
      apiPage([meme(101)], 11, true)
    ]
  });
  const lib = await loadLib();
  const result = await lib.refresh();

  assert.equal(result.added, 1);
  assert.equal(result.count, 11);
  assert.equal(env.requests.length, 2);
  assert.equal(env.data.get(KEY).items[0].id, 101);
});

test("total 增长但首屏无新时会越过空页继续找", async function () {
  const oldItems = [];
  for (let id = 100; id >= 91; id -= 1) oldItems.push(meme(id));
  const old = cacheOf(oldItems, 1000);
  const env = createEnv({
    cache: old,
    pages: [
      apiPage(oldItems, 12, false),
      apiPage([meme(100), meme(99)], 12, false),
      apiPage([meme(102), meme(101)], 12, true)
    ]
  });
  const lib = await loadLib();
  const result = await lib.refresh();

  assert.equal(result.added, 2);
  assert.equal(result.count, 12);
  assert.equal(env.requests.length, 3);
});

test("合并时按 id 去重、降序并正确计数", async function () {
  const old = cacheOf([meme(100), meme(102)], 1000);
  const env = createEnv({
    cache: old,
    pages: [
      apiPage([meme(105), meme(105), meme(104), meme(102), meme(100)], 4, true)
    ]
  });
  const lib = await loadLib();
  const result = await lib.refresh();

  assert.equal(result.added, 2);
  assert.equal(result.count, 4);
  const ids = env.data.get(KEY).items.map(function (item) { return item.id; });
  assert.deepEqual(ids, [105, 104, 102, 100]);
  assert.equal(new Set(ids).size, ids.length);
});

test("服务端删除条目不从本地缓存删除", async function () {
  const old = cacheOf([meme(105), meme(100), meme(90)], 1000);
  const env = createEnv({
    cache: old,
    pages: [apiPage([meme(105), meme(100)], 2, true)]
  });
  const lib = await loadLib();
  const result = await lib.refresh();

  assert.equal(result.added, 0);
  assert.equal(result.count, 3);
  assert.deepEqual(
    env.data.get(KEY).items.map(function (item) { return item.id; }),
    [105, 100, 90]
  );
  assert.equal(env.requests.length, 1);
});

test("API 顺序异常导致新增数量不足时明确报错且不静默写缓存", async function () {
  const old = cacheOf([meme(100)], 1000);
  const env = createEnv({
    cache: old,
    pages: [
      apiPage([meme(100)], 5, false),
      apiPage([meme(101)], 5, true)
    ]
  });
  const lib = await loadLib();

  await assert.rejects(lib.refresh(), function (error) {
    assert.match(String(error.message), /增量异常/);
    assert.match(String(error.message), /全量重建/);
    return true;
  });
  assert.equal(env.requests.length, 2);
  assert.deepEqual(env.data.get(KEY), old);
});

test("只有显式 full 参数才强制全量重建", async function () {
  const old = cacheOf([meme(100), meme(99)], 1000);
  const env = createEnv({
    cache: old,
    pages: [apiPage([meme(105), meme(104)], 2, true)]
  });
  const lib = await loadLib();
  const result = await lib.refresh({ full: true });

  assert.equal(result.full, true);
  assert.equal(result.added, 2);
  assert.equal(result.count, 2);
  assert.deepEqual(
    env.data.get(KEY).items.map(function (item) { return item.id; }),
    [105, 104]
  );
});

test("isStale 使用最后一次成功检查时间", async function () {
  const now = Date.now();
  const cache = cacheOf([meme(100)], now - 30 * 24 * 60 * 60 * 1000);
  cache.checkedAt = now;
  const lib = await loadLib();

  assert.equal(lib.isStale(cache), false);
  cache.checkedAt = now - 8 * 24 * 60 * 60 * 1000;
  assert.equal(lib.isStale(cache), true);
});
