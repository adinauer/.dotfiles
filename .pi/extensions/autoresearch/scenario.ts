import * as path from "node:path";
import * as fsp from "node:fs/promises";
import { expandHome } from "./state";

export const EXTENSION_DIR = "/Users/adinauer/.pi/extensions/autoresearch";
export const SCENARIOS_DIR = path.join(EXTENSION_DIR, "scenarios");

export interface ScenarioDefinition {
  id: string;
  name: string;
  description: string;
  runnerType: "jvm-gradle-fake-relay" | "android-init-perfetto" | "android-pocket-casts-perfetto";
  path: string;
  regressionTolerance?: number;
  firstCaptureGuardTolerance?: number;
  variants?: Array<{ id: string; name: string; metricName: string; resetPolicy?: string }>;
}

export async function discoverScenarios(): Promise<ScenarioDefinition[]> {
  const entries = await fsp.readdir(SCENARIOS_DIR, { withFileTypes: true }).catch((error: any) => {
    if (error?.code === "ENOENT") return [];
    throw error;
  });

  const scenarios: ScenarioDefinition[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const scenarioPath = path.join(SCENARIOS_DIR, entry.name);
    const configPath = path.join(scenarioPath, "scenario.json");
    try {
      const raw = JSON.parse(await fsp.readFile(configPath, "utf8"));
      scenarios.push({
        id: String(raw.id ?? entry.name),
        name: String(raw.name ?? entry.name),
        description: String(raw.description ?? ""),
        runnerType: raw.runnerType,
        path: scenarioPath,
        regressionTolerance: typeof raw.regressionTolerance === "number" ? raw.regressionTolerance : undefined,
        firstCaptureGuardTolerance: typeof raw.firstCaptureGuardTolerance === "number" ? raw.firstCaptureGuardTolerance : undefined,
        variants: Array.isArray(raw.variants) ? raw.variants : undefined,
      });
    } catch (error: any) {
      throw new Error(`Invalid autoresearch scenario ${configPath}: ${error?.message || String(error)}`);
    }
  }
  return scenarios.sort((a, b) => a.id.localeCompare(b.id));
}

export async function resolveScenario(id: string): Promise<ScenarioDefinition> {
  const scenarios = await discoverScenarios();
  const normalized = id.trim().toLowerCase();
  const scenario = scenarios.find((item) => item.id.toLowerCase() === normalized || item.name.toLowerCase() === normalized);
  if (!scenario) throw new Error(`Unknown autoresearch scenario: ${id}. Known scenarios: ${scenarios.map((item) => item.id).join(", ") || "none"}`);
  return scenario;
}

export function inferScenarioId(text: string): string | null {
  if (/\b(pocket[- ]?casts|pocketcasts|open source app|oss app)\b/i.test(text)) return "android-pocket-casts-startup";
  if (/\b(android-init|sentryandroid|sentryandroid\.init|android startup|perfetto)\b/i.test(text)) return "android-init";
  if (/\b(jvm-mixed|jvm|core sdk|fake relay|allocation|gc)\b/i.test(text)) return "jvm-mixed";
  return null;
}

export function artifactRootForRun(runId: string): string {
  return path.join(expandHome("~/repos/sentry-java-autoresearch-artifacts"), runId);
}
