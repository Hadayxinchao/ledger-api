/**
 * Offline sanity checks for deploy/: every YAML parses, every object has apiVersion/kind/name,
 * every kustomization only references files that exist, and pods follow the security baseline.
 * CI additionally runs `kustomize build | kubeconform` for full schema validation.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { parseAllDocuments } from "yaml";

const root = path.resolve(import.meta.dirname, "..", "deploy");
const errors: string[] = [];
const fail = (file: string, msg: string) => errors.push(`${path.relative(root, file)}: ${msg}`);

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = path.join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

const files = walk(root);
for (const file of files.filter((f) => f.endsWith(".json"))) {
  try {
    JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    fail(file, `invalid JSON: ${(e as Error).message}`);
  }
}

for (const file of files.filter((f) => /\.ya?ml$/.test(f))) {
  const docs = parseAllDocuments(readFileSync(file, "utf8"));
  for (const doc of docs) {
    if (doc.errors.length) {
      fail(file, doc.errors.map((e) => e.message).join("; "));
      continue;
    }
    const obj = doc.toJS() as Record<string, any> | null;
    if (!obj) continue;

    if (obj.kind === "Kustomization") {
      for (const ref of [...(obj.resources ?? []), ...(obj.configMapGenerator ?? []).flatMap((g: any) => g.files ?? [])]) {
        if (!existsSync(path.resolve(path.dirname(file), ref))) fail(file, `missing resource ${ref}`);
      }
      continue;
    }
    if (!obj.apiVersion || !obj.kind || !obj.metadata?.name) {
      fail(file, `object without apiVersion/kind/metadata.name: ${JSON.stringify(obj).slice(0, 80)}`);
      continue;
    }

    const podSpec =
      obj.kind === "CronJob" ? obj.spec?.jobTemplate?.spec?.template?.spec
      : ["Deployment", "StatefulSet", "Job"].includes(obj.kind) ? obj.spec?.template?.spec
      : null;
    if (!podSpec) continue;
    const where = `${obj.kind}/${obj.metadata.name}`;
    if (podSpec.securityContext?.runAsNonRoot !== true) fail(file, `${where}: runAsNonRoot must be true`);
    if (typeof podSpec.securityContext?.runAsUser !== "number") fail(file, `${where}: needs a numeric runAsUser`);
    for (const c of podSpec.containers ?? []) {
      if (c.securityContext?.allowPrivilegeEscalation !== false) fail(file, `${where}/${c.name}: allowPrivilegeEscalation must be false`);
      if (!c.securityContext?.capabilities?.drop?.includes("ALL")) fail(file, `${where}/${c.name}: must drop ALL capabilities`);
      if (!c.resources?.requests || !c.resources?.limits?.memory) fail(file, `${where}/${c.name}: needs requests and a memory limit`);
    }
  }
}

if (errors.length) {
  console.error(errors.map((e) => `✗ ${e}`).join("\n"));
  process.exit(1);
}
console.log(`✓ ${files.length} files under deploy/ look valid`);
