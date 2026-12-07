import {
  DEFAULT_NANO_FLOW_SETTINGS,
  NANO_FLOW_SETTING_KEYS,
  type NanoFlowSettings,
} from "../contract.js";
import { describeError } from "../shared/errors.js";
import { isRecord } from "../shared/record.js";
import { createSerialQueue, type TextFileIo } from "./storage/text-file-io.js";

const INTEGER_KEYS = NANO_FLOW_SETTING_KEYS.filter(
  (key): key is Exclude<keyof NanoFlowSettings, "rotateAt"> => key !== "rotateAt",
);

/** 设置项校验失败：路由层据此返回 400，区别于底层 I/O 失败的 500。 */
export class InvalidNanoFlowSettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidNanoFlowSettingsError";
  }
}

/**
 * 校验并合并一份设置：未知键忽略，已知键必须是正整数，`rotateAt` 必须在 (0, 1]。
 * @param raw - 待校验的值（可为已有设置的部分字段）。
 * @param base - 缺省字段的来源。
 * @returns 完整设置。
 * @throws {InvalidNanoFlowSettingsError} 任一已知字段非法时。
 */
export const parseNanoFlowSettings = (
  raw: unknown,
  base: NanoFlowSettings = DEFAULT_NANO_FLOW_SETTINGS,
): NanoFlowSettings => {
  if (!isRecord(raw)) throw new InvalidNanoFlowSettingsError("设置必须是对象");
  const result: Record<string, number> = { ...base };
  for (const key of INTEGER_KEYS) {
    if (raw[key] === undefined) continue;
    const value = raw[key];
    if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
      throw new InvalidNanoFlowSettingsError(`${key} 必须是正整数，实际为 ${describeValue(value)}`);
    }
    result[key] = value;
  }
  if (raw["rotateAt"] !== undefined) {
    const value = raw["rotateAt"];
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 1) {
      throw new InvalidNanoFlowSettingsError(
        `rotateAt 必须落在 (0, 1]，实际为 ${describeValue(value)}`,
      );
    }
    result["rotateAt"] = value;
  }
  return result as unknown as NanoFlowSettings;
};

const serialize = (settings: NanoFlowSettings): string => {
  return `${JSON.stringify({ version: 1, ...settings }, null, 2)}\n`;
};

/** 设置存储：内存快照 + 串行落盘。 */
interface NanoFlowSettingsStore {
  /** 当前生效值（加载完成前是默认值）。 */
  current(): NanoFlowSettings;
  /** 从磁盘加载；损坏时回落默认值。 */
  load(): Promise<NanoFlowSettings>;
  /** 合并并落盘，返回新值。 */
  update(patch: unknown): Promise<NanoFlowSettings>;
}

/**
 * 创建设置存储。
 * @param io - 文件 I/O 边界。
 * @param logger - 损坏文件的告警出口。
 * @returns 设置存储。
 */
export const createNanoFlowSettingsStore = (
  io: TextFileIo,
  logger: { warn(message: string): void },
): NanoFlowSettingsStore => {
  let value = DEFAULT_NANO_FLOW_SETTINGS;
  const enqueue = createSerialQueue();
  return {
    current: (): NanoFlowSettings => value,
    load: (): Promise<NanoFlowSettings> =>
      enqueue(async () => {
        let text: string | undefined;
        try {
          text = await io.read();
        } catch (error) {
          logger.warn(`nano-flow: 读取设置失败，使用默认值: ${describeError(error)}`);
          return value;
        }
        if (text === undefined || text.trim() === "") return value;
        let raw: unknown;
        try {
          raw = JSON.parse(text);
        } catch {
          logger.warn("nano-flow: 设置文件不是合法 JSON，使用默认值");
          return value;
        }
        try {
          value = parseNanoFlowSettings(isRecord(raw) && raw["version"] === 1 ? raw : {}, value);
        } catch (error) {
          logger.warn(`nano-flow: 设置无效，使用默认值: ${describeError(error)}`);
        }
        return value;
      }),
    update: (patch: unknown): Promise<NanoFlowSettings> =>
      enqueue(async () => {
        const next = parseNanoFlowSettings(patch, value);
        await io.write(serialize(next));
        value = next;
        return value;
      }),
  };
};

const describeValue = (value: unknown): string => {
  if (typeof value === "string") return `"${value}"`;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value) ?? typeof value;
};
