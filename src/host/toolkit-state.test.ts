import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { memoryIo } from "./storage/test-support.js";
import { nodeTextFileIo, type TextFileIo } from "./storage/text-file-io.js";
import {
  emptyToolkitState,
  parseToolkitState,
  serializeToolkitState,
  ToolkitStateStore,
} from "./toolkit-state.js";

describe("parseToolkitState", () => {
  it("falls back to the empty state for missing or broken content", () => {
    expect(parseToolkitState(undefined)).toEqual(emptyToolkitState());
    expect(parseToolkitState("   ")).toEqual(emptyToolkitState());
    expect(parseToolkitState("{oops")).toEqual(emptyToolkitState());
    expect(parseToolkitState("null")).toEqual(emptyToolkitState());
    expect(parseToolkitState('{"tools":[]}')).toEqual(emptyToolkitState());
  });

  it("keeps boolean switches and drops unknown value shapes", () => {
    const doc = parseToolkitState('{"tools":{"a":true,"b":false,"c":"yes","d":null}}');
    expect(doc.tools).toEqual({ a: true, b: false });
  });
});

describe("serializeToolkitState", () => {
  it("round-trips through the parser", () => {
    const doc = {
      version: 1,
      tools: { "nested-skill": false },
    };
    expect(parseToolkitState(serializeToolkitState(doc))).toEqual(doc);
  });
});

describe("nodeTextFileIo", () => {
  it("reads missing files as undefined, writes atomically, and round-trips", async () => {
    const directory = await mkdtemp(join(tmpdir(), "dsh-text-file-io-"));
    try {
      const target = join(directory, "nested", "state.json");
      const io = nodeTextFileIo(target);
      await expect(io.read()).resolves.toBeUndefined();

      await io.write('{"version":1,"tools":{"a":true}}\n');
      await expect(io.read()).resolves.toBe('{"version":1,"tools":{"a":true}}\n');

      // 并发写入使用独立临时文件名，互不踩踏且不遗留 .tmp 文件。
      await Promise.all([
        io.write('{"version":1,"tools":{"a":true,"b":false}}\n'),
        io.write('{"version":1,"tools":{"a":false,"b":true}}\n'),
      ]);
      const finalText = await io.read();
      expect(finalText).toBeDefined();
      expect(JSON.parse(finalText ?? "{}")).toMatchObject({ version: 1 });
      const files = await readdir(join(directory, "nested"));
      expect(files).toEqual(["state.json"]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("cleans up the temporary file when rename fails", async () => {
    const directory = await mkdtemp(join(tmpdir(), "dsh-text-file-io-fail-"));
    try {
      const targetDir = join(directory, "state.json");
      await mkdir(targetDir);
      const io = nodeTextFileIo(targetDir);
      await expect(io.write('{"version":1}\n')).rejects.toThrow();
      const entries = await readdir(directory);
      expect(entries).toEqual(["state.json"]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("ToolkitStateStore", () => {
  it("loads defaults and persists switches", async () => {
    const io = memoryIo();
    const store = new ToolkitStateStore(io);
    await store.load();
    expect(store.snapshot().tools).toEqual({});

    await store.setTool("nested-skill", false);
    expect(store.snapshot().tools).toEqual({ "nested-skill": false });
    expect(io.text()).toContain('"nested-skill": false');
  });

  it("serializes concurrent writes instead of losing them", async () => {
    const store = new ToolkitStateStore(memoryIo());
    await store.load();
    await Promise.all([store.setTool("a", true), store.setTool("b", true)]);
    expect(store.snapshot().tools).toEqual({ a: true, b: true });
  });

  it("propagates a failing read on load and keeps the empty state", async () => {
    const io: TextFileIo = {
      read: async () => {
        throw new Error("disk on fire");
      },
      write: async () => {},
    };
    const store = new ToolkitStateStore(io);
    await expect(store.load()).rejects.toThrow("disk on fire");
    expect(store.snapshot()).toEqual(emptyToolkitState());
  });

  it("keeps previous in-memory state when persisting a toggle fails", async () => {
    const io: TextFileIo = {
      read: async () => undefined,
      write: async () => {
        throw new Error("read-only fs");
      },
    };
    const store = new ToolkitStateStore(io);
    await store.load();
    await expect(store.setTool("nested-skill", true)).rejects.toThrow("read-only fs");
    expect(store.snapshot().tools).toEqual({});
  });
});
