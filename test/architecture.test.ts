// ADR-01 compliance (README "Dependency rules"), checked on every CI run instead of by review only:
//   1. domain depends on nothing.
//   2. a module depends only on @tmc/domain (and its own npm libraries), never on another module.
//   3. modules are imported by package name, never by a path into another package.
//   4. concrete classes of the modules are created only in apps/site-api/src/composition-root.ts.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..");
const MODULES = readdirSync(join(ROOT, "packages")).filter((name) => statSync(join(ROOT, "packages", name)).isDirectory());

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "node_modules" || name === "dist" ? [] : sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

/** Module specifiers of every import / export ... from / dynamic import in a file. */
function importsOf(file: string): string[] {
  // Comments out first: module headers say things like `import from "@tmc/x"` in prose.
  const text = readFileSync(file, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|\s)\/\/.*$/gm, "$1");
  const specifiers: string[] = [];
  for (const match of text.matchAll(/(?:^|\s)(?:import|export)\s[^;]*?from\s+["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)|^\s*import\s+["']([^"']+)["']/gm)) {
    specifiers.push((match[1] ?? match[2] ?? match[3])!);
  }
  return specifiers;
}

const rel = (file: string) => relative(ROOT, file).split(sep).join("/");

function packageJson(dir: string): { name: string; dependencies?: Record<string, string> } {
  return JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
}

describe("ADR-01 dependency rules", () => {
  it("finds the modules", () => {
    expect(MODULES).toEqual(expect.arrayContaining(["domain", "gate-access", "identity-qr", "turnstile-adapter", "event-pipeline", "attendance"]));
  });

  it.each(MODULES)("packages/%s/src imports only relative files, @tmc/domain and its declared npm libraries", (module) => {
    const dir = join(ROOT, "packages", module);
    const declared = Object.keys(packageJson(dir).dependencies ?? {});
    const violations: string[] = [];
    for (const file of sourceFiles(join(dir, "src"))) {
      for (const spec of importsOf(file)) {
        if (spec.startsWith("./") || spec.startsWith("../")) {
          if (!resolve(file, "..", spec).startsWith(join(dir, "src"))) violations.push(`${rel(file)}: "${spec}" leaves the module`);
        } else if (spec.startsWith("node:")) {
          continue;
        } else if (spec.startsWith("@tmc/")) {
          if (module === "domain") violations.push(`${rel(file)}: domain must not import "${spec}"`);
          else if (spec !== "@tmc/domain") violations.push(`${rel(file)}: module imports another module "${spec}"`);
        } else if (!declared.some((dep) => spec === dep || spec.startsWith(`${dep}/`))) {
          violations.push(`${rel(file)}: "${spec}" is not in package.json dependencies`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it.each(MODULES)("packages/%s/package.json depends on no other @tmc module", (module) => {
    const deps = Object.keys(packageJson(join(ROOT, "packages", module)).dependencies ?? {}).filter((d) => d.startsWith("@tmc/"));
    expect(deps).toEqual(module === "domain" ? [] : ["@tmc/domain"]);
  });

  it("tests and apps import modules by package name, never by a path into another package", () => {
    const files = [...MODULES.map((m) => join(ROOT, "packages", m, "test")), ...readdirSync(join(ROOT, "apps")).map((a) => join(ROOT, "apps", a))]
      .filter((dir) => {
        try {
          return statSync(dir).isDirectory();
        } catch {
          return false;
        }
      })
      .flatMap(sourceFiles);
    const violations = files.flatMap((file) =>
      importsOf(file)
        .filter((spec) => /^@tmc\/[^/]+\/./.test(spec) || /(^|\/)packages\//.test(spec) || /\.\.\/\.\.\/[^"']*\/src\//.test(spec))
        .map((spec) => `${rel(file)}: "${spec}"`),
    );
    expect(violations).toEqual([]);
  });
});

describe("Concrete classes are created only in the composition root (DIP)", () => {
  /** Runtime names exported by each module except domain (domain value types like ManualClock are fine anywhere). */
  const moduleExports = new Set(
    MODULES.filter((m) => m !== "domain").flatMap((m) => {
      const index = readFileSync(join(ROOT, "packages", m, "src", "index.ts"), "utf8");
      return [...index.matchAll(/^export\s+\{([^}]*)\}\s+from/gm)].flatMap((match) => match[1]!.split(",").map((s) => s.trim()).filter(Boolean));
    }),
  );

  it("knows the exported classes", () => {
    expect(moduleExports).toContain("GateAccessHandler");
    expect(moduleExports).toContain("SimulatedTurnstile");
  });

  it("no site-api source file except composition-root.ts creates a module class", () => {
    const dir = join(ROOT, "apps", "site-api", "src");
    const violations = sourceFiles(dir)
      .filter((file) => !file.endsWith("composition-root.ts"))
      .flatMap((file) =>
        [...readFileSync(file, "utf8").matchAll(/\bnew\s+([A-Z]\w*)/g)]
          .map((m) => m[1]!)
          .filter((name) => moduleExports.has(name))
          .map((name) => `${rel(file)}: new ${name}`),
      );
    // DemoPhones creates DynamicQrGenerator: it is the simulated phone, a client of Identity & QR, not wiring.
    expect(violations).toEqual(["apps/site-api/src/demo-phones.ts: new DynamicQrGenerator"]);
  });
});
