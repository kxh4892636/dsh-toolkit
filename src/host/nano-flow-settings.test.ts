import { describe, expect, it, vi } from "vite-plus/test";

import { DEFAULT_NANO_FLOW_SETTINGS, type NanoFlowSettings } from "../contract.js";
import {
  createNanoFlowSettingsStore,
  InvalidNanoFlowSettingsError,
  parseNanoFlowSettings,
} from "./nano-flow-settings.js";
import { memoryIo } from "./storage/test-support.js";
import type { TextFileIo } from "./storage/text-file-io.js";

describe("parseNanoFlowSettings", () => {
  it("accepts partial patches and rejects invalid values", () => {
    expect(parseNanoFlowSettings({})).toEqual(DEFAULT_NANO_FLOW_SETTINGS);
    expect(parseNanoFlowSettings({ noteMaxBytes: 2048 }).noteMaxBytes).toBe(2048);
    expect(parseNanoFlowSettings({ rotateAt: 0.5 }).rotateAt).toBe(0.5);
    expect(() => parseNanoFlowSettings(null)).toThrow(InvalidNanoFlowSettingsError);
    expect(() => parseNanoFlowSettings([])).toThrow(/对象/u);
    expect(() => parseNanoFlowSettings({ noteMaxBytes: "x" })).toThrow(/noteMaxBytes/u);
    expect(() => parseNanoFlowSettings({ noteMaxBytes: 0 })).toThrow(InvalidNanoFlowSettingsError);
    expect(() => parseNanoFlowSettings({ rotateAt: 0 })).toThrow(/rotateAt/u);
    expect(() => parseNanoFlowSettings({ rotateAt: 1.2 })).toThrow(InvalidNanoFlowSettingsError);
  });

  it("accepts and validates the GUIDE budget", () => {
    expect(parseNanoFlowSettings({ guideMaxBytes: 2048 }).guideMaxBytes).toBe(2048);
    expect(() => parseNanoFlowSettings({ guideMaxBytes: 0 })).toThrow(/guideMaxBytes/u);
  });

  it("ignores unknown legacy fields", () => {
    const next = parseNanoFlowSettings({
      storyMaxBytes: 1,
      noteMaxBytes: 2,
    } as unknown as NanoFlowSettings);
    expect(next.noteMaxBytes).toBe(2);
    expect("storyMaxBytes" in next).toBe(false);
  });
});

describe("settings store", () => {
  it("loads a missing file as defaults", async () => {
    const store = createNanoFlowSettingsStore(memoryIo(), { warn: vi.fn() });
    await expect(store.load()).resolves.toEqual(DEFAULT_NANO_FLOW_SETTINGS);
  });

  it("falls back to defaults and logs readable error messages for read/parse/validation failures", async () => {
    const readWarn = vi.fn();
    const unreadable: TextFileIo = {
      read: async () => {
        throw new Error("permission denied");
      },
      write: async () => {},
    };
    const fromUnreadable = createNanoFlowSettingsStore(unreadable, { warn: readWarn });
    await expect(fromUnreadable.load()).resolves.toEqual(DEFAULT_NANO_FLOW_SETTINGS);
    expect(readWarn).toHaveBeenCalledWith(expect.stringContaining("permission denied"));

    const parseWarn = vi.fn();
    const broken = createNanoFlowSettingsStore(memoryIo("{"), { warn: parseWarn });
    await expect(broken.load()).resolves.toEqual(DEFAULT_NANO_FLOW_SETTINGS);
    expect(parseWarn).toHaveBeenCalled();

    const invalidWarn = vi.fn();
    const invalid = createNanoFlowSettingsStore(
      memoryIo(JSON.stringify({ version: 1, noteMaxBytes: -1 })),
      { warn: invalidWarn },
    );
    await expect(invalid.load()).resolves.toEqual(DEFAULT_NANO_FLOW_SETTINGS);
    expect(invalidWarn).toHaveBeenCalledWith(expect.stringContaining("noteMaxBytes"));
  });

  it("merges and persists updates, and keeps the old value on validation or write failure", async () => {
    const io = memoryIo();
    const store = createNanoFlowSettingsStore(io, { warn: vi.fn() });
    await store.load();
    const next = await store.update({ noteMaxBytes: 4096 });
    expect(next.noteMaxBytes).toBe(4096);
    expect(String(io.text())).toContain('"noteMaxBytes": 4096');
    await expect(store.update({ noteMaxBytes: 0 })).rejects.toBeInstanceOf(
      InvalidNanoFlowSettingsError,
    );
    expect(store.current().noteMaxBytes).toBe(4096);

    const failingWrite: TextFileIo = {
      read: async () => undefined,
      write: async () => {
        throw new Error("disk full");
      },
    };
    const storeWithFailingWrite = createNanoFlowSettingsStore(failingWrite, { warn: vi.fn() });
    const caught = await storeWithFailingWrite.update({ noteMaxBytes: 4096 }).catch((e) => e);
    expect(caught).toBeInstanceOf(Error);
    expect(caught).not.toBeInstanceOf(InvalidNanoFlowSettingsError);
    expect((caught as Error).message).toBe("disk full");
    expect(storeWithFailingWrite.current()).toEqual(DEFAULT_NANO_FLOW_SETTINGS);
  });
});
