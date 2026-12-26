import { fileURLToPath } from "node:url";
import { defineConfig } from "vite-plus";

import { TOOLKIT_CSS } from "./src/client/styles.js";

const CLIENT_BANNER = [
  "// @kxh4892636/dsh-toolkit — browser half, wrapped for the DSH client module loader.",
  "window.__ModuleLoader__.load({",
  '  id: "@kxh4892636/dsh-toolkit",',
  `  meta: () => ({ stylesheets: { "toolkit.css": { text: () => ${JSON.stringify(TOOLKIT_CSS)} } } }),`,
  "  factory: (require) => {",
  "    var module = { exports: {} };",
  "    var exports = module.exports;",
].join("\n");

const CLIENT_FOOTER = ["    return module.exports;", "  },", "});"].join("\n");

const VENDOR_SKILL_IGNORES = [
  "src/nano-flow/skills/diagram-design/**",
  "src/nano-flow/skills/hallmark/**",
  "src/nano-flow/skills/in-your-own-words/**",
  "src/nano-flow/skills/ponytail*/**",
  "src/nano-flow/skills/reframe/**",
  "src/nano-flow/skills/sharpen/**",
  "src/nano-flow/skills/show-me/**",
  "src/nano-flow/skills/writing-for-agents/**",
];

/** 宿主半与客户端半走两份 pack 配置：单次 `vp pack` 按顺序构建两者并直出 dist/client.js。 */
export default defineConfig({
  pack: [
    {
      entry: ["src/index.ts"],
      exports: false,
      deps: {
        resolveDepSubpath: true,
      },
    },
    {
      entry: { client: "src/client/index.tsx" },
      format: ["cjs"],
      platform: "browser",
      outDir: "dist",
      outExtensions: () => ({ js: ".js" }),
      minify: true,
      dts: false,
      sourcemap: false,
      clean: false,
      banner: { js: CLIENT_BANNER },
      footer: { js: CLIENT_FOOTER },
      deps: {
        neverBundle: [
          "react",
          "react/jsx-runtime",
          "react-dom",
          "react-dom/client",
          "@deepseek-ai/dsh-client-ui-primitives/client",
        ],
      },
    },
  ],
  lint: {
    ignorePatterns: VENDOR_SKILL_IGNORES,
    options: {
      typeAware: true,
      typeCheck: true,
    },
  },
  fmt: {
    ignorePatterns: VENDOR_SKILL_IGNORES,
  },
  test: {
    alias: {
      "@deepseek-ai/dsh-client-ui-primitives/client": fileURLToPath(
        new URL("./src/client/test-primitives.ts", import.meta.url),
      ),
    },
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts", "src/**/*.tsx"],
      exclude: [
        "src/**/*.test.ts",
        "src/**/*.test.tsx",
        "src/**/test-support.ts",
        "src/client/test-primitives.ts",
        "src/**/*.d.ts",
        "src/nano-flow/skills/**",
      ],
      thresholds: {
        statements: 80,
        branches: 80,
        functions: 80,
        lines: 80,
      },
    },
  },
});
