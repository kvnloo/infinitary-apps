import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { type ProjectServer, serveProjectFolder } from "./projectServer";

const dirs: string[] = [];
const servers: ProjectServer[] = [];

function tempDir(prefix: string): string {
  const dir = scratchDir(prefix);
  dirs.push(dir);
  return dir;
}

async function rawRequest(
  origin: string,
  path: string,
  options: { method?: string; host?: string } = {},
): Promise<{
  status: number;
  body: string;
  headers: Record<string, string | string[] | undefined>;
}> {
  const url = new URL(origin);
  return await new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path,
        method: options.method ?? "GET",
        headers: { Host: options.host ?? url.host },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
            headers: res.headers,
          }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

afterEach(() => {
  while (servers.length) servers.pop()?.close();
  while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

describe("serveProjectFolder (#3371)", () => {
  it("serves the working copy and relative assets before merge, avoids asset mixing, keeps containment checks, and falls back after working-copy removal", async () => {
    const projectDir = tempDir("infinitary-srv-main-");
    const worktreeDir = tempDir("infinitary-srv-wt-");
    const outsideDir = tempDir("infinitary-srv-outside-");

    mkdirSync(join(projectDir, "game"), { recursive: true });
    mkdirSync(join(worktreeDir, "game"), { recursive: true });
    writeFileSync(join(projectDir, "game", "index.html"), "<h1>old main</h1>");
    writeFileSync(join(projectDir, "game", "app.js"), "console.log('old');");
    writeFileSync(join(projectDir, "game", "removed-in-wt.js"), "console.log('stale');");

    writeFileSync(join(worktreeDir, "game", "index.html"), "<h1>proposed update</h1>");
    writeFileSync(join(worktreeDir, "game", "app.js"), "console.log('new');");
    writeFileSync(join(worktreeDir, "game", "level2.js"), "console.log('level2');");
    writeFileSync(join(outsideDir, "secret.js"), "console.log('secret');");
    symlinkSync(join(outsideDir, "secret.js"), join(worktreeDir, "game", "link.js"));

    const server = await serveProjectFolder(worktreeDir, projectDir);
    servers.push(server);
    expect(server.folder).toBe(worktreeDir);
    expect(server.fallbackFolder).toBe(projectDir);

    // Pre-merge: HTML and relative assets come strictly from the working copy.
    const html = await rawRequest(server.origin, "/game/index.html");
    expect(html.status).toBe(200);
    expect(html.body).toBe("<h1>proposed update</h1>");
    expect(html.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(html.headers["cache-control"]).toBe("no-store");
    expect(html.headers["x-content-type-options"]).toBe("nosniff");

    const js = await rawRequest(server.origin, "/game/app.js");
    expect(js.status).toBe(200);
    expect(js.body).toBe("console.log('new');");
    expect(js.headers["content-type"]).toBe("text/javascript; charset=utf-8");

    const added = await rawRequest(server.origin, "/game/level2.js");
    expect(added.status).toBe(200);
    expect(added.body).toBe("console.log('level2');");

    const head = await rawRequest(server.origin, "/game/index.html", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.body).toBe("");

    // While the working copy exists, a file removed in it must NOT leak from the main folder.
    const removed = await rawRequest(server.origin, "/game/removed-in-wt.js");
    expect(removed.status).toBe(404);

    // Symlink, traversal, wrong Host, and non-GET/HEAD requests are refused.
    expect((await rawRequest(server.origin, "/game/link.js")).status).toBe(404);
    expect((await rawRequest(server.origin, "/game/%2e%2e/%2e%2e/secret.js")).status).toBe(404);
    expect(
      (await rawRequest(server.origin, "/game/index.html", { host: "evil.example" })).status,
    ).toBe(403);
    expect((await rawRequest(server.origin, "/game/index.html", { method: "POST" })).status).toBe(
      405,
    );

    // Post-merge: main project folder has the merged update and the working copy is removed.
    writeFileSync(join(projectDir, "game", "index.html"), "<h1>merged main</h1>");
    writeFileSync(join(projectDir, "game", "app.js"), "console.log('merged');");
    symlinkSync(join(outsideDir, "secret.js"), join(projectDir, "game", "main-link.js"));
    rmSync(worktreeDir, { recursive: true, force: true });

    const afterHtml = await rawRequest(server.origin, "/game/index.html");
    expect(afterHtml.status).toBe(200);
    expect(afterHtml.body).toBe("<h1>merged main</h1>");

    const afterJs = await rawRequest(server.origin, "/game/app.js");
    expect(afterJs.status).toBe(200);
    expect(afterJs.body).toBe("console.log('merged');");

    // Fallback still enforces the same symlink and containment safeguards.
    expect((await rawRequest(server.origin, "/game/main-link.js")).status).toBe(404);
  });
});
