import { cpSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, posix, relative } from "node:path";

// Only the two stages and shell-form COPY instructions used by our Dockerfile.
export function imageLayout(context: string, stage: string) {
  const dockerfile = readFileSync(join(context, "Dockerfile"), "utf8");
  const [, buildStage, runtimeStage, ...extra] = dockerfile.split(/^FROM[ \t]+/im);
  if (!buildStage || !runtimeStage || extra.length || !/^\S+[ \t]+AS[ \t]+build\s*$/im.test(buildStage)) {
    throw new Error("Expected a build stage followed by a runtime stage");
  }
  const [manifests, sources, ...otherInstalls] = buildStage.split(/^RUN[ \t]+bun install\b.*$/im);
  if (!manifests || !sources || otherInstalls.length) throw new Error("Expected one bun install in the build stage");

  const buildRoot = join(stage, "build");
  const runtimeRoot = join(stage, "runtime");
  const build = join(buildRoot, "app");
  const app = join(runtimeRoot, "app");
  const include = (path: string) => {
    const rel = relative(context, path);
    return !/(^|\/)(node_modules|dist|\.git|\.data|\.design|\.worktrees|backups|\.env(\.[^/]*)?)(\/|$)/.test(rel)
      && !/^(ops\/secrets|tests)(\/|$)|\.(pem|key|passphrase)$/.test(rel);
  };

  function copy(instructions: string, imageRoot: string) {
    for (const [, args] of instructions.matchAll(/^COPY[ \t]+(.+)$/gim)) {
      const parts = args!.trim().split(/\s+/);
      const dest = parts.pop()!;
      let from = context;
      while (parts[0]?.startsWith("--")) {
        const flag = parts.shift()!;
        if (flag === "--from=build" && imageRoot === runtimeRoot) from = buildRoot;
        else if (!flag.startsWith("--chown=")) throw new Error(`Unsupported COPY flag: ${flag}`);
      }
      // Both stages use WORKDIR /app. Absolute paths belong to the image, never the host.
      const target = join(imageRoot, posix.resolve("/app", dest));
      for (const src of parts) {
        const source = join(from, posix.resolve("/", src));
        // Docker copies a directory's contents, not its basename, even with a trailing slash.
        const to = dest.endsWith("/") && !statSync(source).isDirectory() ? join(target, basename(src)) : target;
        mkdirSync(dirname(to), { recursive: true });
        cpSync(source, to, { recursive: true, filter: from === context ? include : undefined });
      }
    }
  }

  return {
    build, app,
    copyManifests: () => copy(manifests, buildRoot),
    copySources: () => copy(sources, buildRoot),
    copyRuntime: () => copy(runtimeStage, runtimeRoot),
  };
}
