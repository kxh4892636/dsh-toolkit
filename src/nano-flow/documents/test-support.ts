import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const createTempRoots = (): {
  makeRoot: (prefix?: string) => Promise<string>;
  cleanup: () => Promise<void>;
} => {
  const roots: string[] = [];
  return {
    makeRoot: async (prefix = "nano-flow-check-"): Promise<string> => {
      const root = await mkdtemp(join(tmpdir(), prefix));
      roots.push(root);
      return root;
    },
    cleanup: async (): Promise<void> => {
      await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
    },
  };
};

export const writeDoc = async (root: string, file: string, content: string): Promise<void> => {
  const target = join(root, file);
  await mkdir(join(target, ".."), { recursive: true });
  await writeFile(target, content, "utf8");
};

export const contextMd = (name: string, description: string, relations = ""): string =>
  [
    "---",
    `name: '${name}'`,
    `description: '${description}'`,
    relations === "" ? "relations: []" : relations,
    "---",
    "",
    `# ${name}`,
    "",
  ].join("\n");

export const setupDomain = async (
  root: string,
  name: string,
  display: string,
  relations = "",
): Promise<void> => {
  await writeDoc(
    root,
    `.agents/domains/${name}/CONTEXT.md`,
    contextMd(display, `${display} 的职责。`, relations),
  );
  await writeDoc(
    root,
    `.agents/domains/${name}/questions/index.md`,
    "# Questions\n\n<!-- generated -->\n",
  );
  await mkdir(join(root, ".agents/domains", name, "adr"), { recursive: true });
  await mkdir(join(root, ".agents/domains", name, "workflows"), { recursive: true });
};

export const specMd = (
  name: string,
  status = "pending",
  options: { description?: string; body?: string } = {},
): string =>
  [
    "---",
    `name: '${name}'`,
    `description: '${options.description ?? `${name}。`}'`,
    `status: ${status}`,
    "---",
    "",
    `# ${name}`,
    "",
    ...(options.body === undefined ? [] : [options.body, ""]),
  ].join("\n");

export const noteMd = (
  name: string,
  status: string,
  options: {
    description?: string;
    extraHeaders?: readonly string[];
    body?: string;
    includeDefaultFields?: boolean;
  } = {},
): string => {
  const defaults =
    options.includeDefaultFields === false
      ? []
      : [
          ...(status === "blocked" ? ["reason: '等上游'"] : ["reason:"]),
          "related_noted: []",
          ...(status === "completed" ? [] : ["next_step: '继续'"]),
        ];
  return [
    "---",
    `name: '${name}'`,
    `description: '${options.description ?? `${name} 的摘要。`}'`,
    `status: ${status}`,
    ...defaults,
    ...(options.extraHeaders ?? []),
    "---",
    "",
    `# ${name}`,
    "",
    ...(options.body === undefined ? [] : [options.body, ""]),
  ].join("\n");
};
