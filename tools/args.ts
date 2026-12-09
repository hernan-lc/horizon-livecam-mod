/**
 * Minimal shared CLI argument parsing for the Bun/TypeScript tools.
 *
 * Supports `--name value`, `--name=value`, boolean `--flag` options (declared
 * by the caller), and `-h`/`--help` detection. It deliberately mirrors the
 * parts of argparse behaviour the Python CLIs relied on: unknown/missing/
 * invalid options are usage errors (exit code 2 from `main`), and positional
 * tokens are returned in order so each tool can pick its subcommand.
 */

import * as path from "node:path";
import { fileURLToPath } from "node:url";

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

export interface ParsedArgv {
  /** Non-option tokens, in order. */
  positionals: string[];
  /** Option values by long name (without `--`); `true` for boolean flags. */
  options: Map<string, string | true>;
  help: boolean;
}

/** Parse argv; `booleanOptions` names flags that never consume a value. */
export function parseArgv(
  argv: string[],
  booleanOptions: Iterable<string> = [],
): ParsedArgv {
  const booleans = new Set(booleanOptions);
  const positionals: string[] = [];
  const options = new Map<string, string | true>();
  let help = false;
  let onlyPositionals = false;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] as string;
    if (onlyPositionals) {
      positionals.push(token);
      continue;
    }
    if (token === "--") {
      onlyPositionals = true;
      continue;
    }
    if (token === "-h" || token === "--help") {
      help = true;
      continue;
    }
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      const name = eq >= 0 ? token.slice(2, eq) : token.slice(2);
      if (!name) throw new UsageError(`unrecognized argument: ${token}`);
      if (booleans.has(name)) {
        if (eq >= 0) {
          throw new UsageError(`argument --${name}: ignored explicit argument`);
        }
        options.set(name, true);
        continue;
      }
      if (eq >= 0) {
        options.set(name, token.slice(eq + 1));
        continue;
      }
      const next: string | undefined = argv[i + 1];
      if (next === undefined) {
        throw new UsageError(`argument --${name}: expected one argument`);
      }
      options.set(name, next);
      i += 1;
      continue;
    }
    if (token.startsWith("-") && token.length > 1 && token !== "-") {
      throw new UsageError(`unrecognized argument: ${token}`);
    }
    positionals.push(token);
  }
  return { positionals, options, help };
}

export function hasOpt(parsed: ParsedArgv, name: string): boolean {
  return parsed.options.has(name);
}

/** String option value, or undefined when absent. Boolean-use is an error. */
export function optString(parsed: ParsedArgv, name: string): string | undefined {
  const value = parsed.options.get(name);
  if (value === undefined) return undefined;
  if (value === true) throw new UsageError(`argument --${name}: expected one argument`);
  return value;
}

export function optBool(parsed: ParsedArgv, name: string): boolean {
  return parsed.options.get(name) === true;
}

const FLOAT_RE = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;
const INT_RE = /^[+-]?\d+$/;

export function parseFloatValue(raw: string, label: string): number {
  if (!FLOAT_RE.test(raw.trim())) {
    throw new UsageError(`argument ${label}: invalid float value: '${raw}'`);
  }
  return Number(raw);
}

export function parseIntValue(raw: string, label: string): number {
  if (!INT_RE.test(raw.trim())) {
    throw new UsageError(`argument ${label}: invalid int value: '${raw}'`);
  }
  return Number.parseInt(raw.trim(), 10);
}

export function optFloat(
  parsed: ParsedArgv,
  name: string,
  opts: { required?: boolean; defaultValue?: number } = {},
): number | undefined {
  const value = optString(parsed, name);
  if (value === undefined) {
    if (opts.required) throw new UsageError(`the following arguments are required: --${name}`);
    return opts.defaultValue;
  }
  return parseFloatValue(value, `--${name}`);
}

export function optInt(
  parsed: ParsedArgv,
  name: string,
  opts: { required?: boolean; defaultValue?: number } = {},
): number | undefined {
  const value = optString(parsed, name);
  if (value === undefined) {
    if (opts.required) throw new UsageError(`the following arguments are required: --${name}`);
    return opts.defaultValue;
  }
  return parseIntValue(value, `--${name}`);
}

export function requiredString(
  parsed: ParsedArgv,
  name: string,
  opts: { defaultValue?: string } = {},
): string {
  const value = optString(parsed, name) ?? opts.defaultValue;
  if (value === undefined) {
    throw new UsageError(`the following arguments are required: --${name}`);
  }
  return value;
}

/**
 * True when the caller's module is the process entry point. Pass the
 * caller's own `import.meta.url` (this helper's `import.meta` describes
 * args.ts, not the CLI entry point).
 */
export function isMainModule(metaUrl: string): boolean {
  const entry: string | undefined = process.argv[1];
  if (!entry) return false;
  try {
    return path.resolve(entry) === fileURLToPath(metaUrl);
  } catch {
    return false;
  }
}
