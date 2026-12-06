import { randomUUID } from "crypto";
import { execFile } from "child_process";
import { mkdirSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { basename, join } from "path";
import { promisify } from "util";
import { resolveOmpBin, wrapWindowsScript } from "@/lib/omp/omp-cli";
import { inlineExportVendorScripts } from "@/lib/omp/export-vendor";
import { apiErrorResponse, opErrorResponse, resolveSessionHostOr404 } from "@/lib/api-utils";
import { LOCAL_HOST_ID } from "@/lib/hosts/registry";
import { resolveSessionPath } from "@/lib/session-reader";

const execFileAsync = promisify(execFile);

function encodeHeaderValue(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function getContentDisposition(fileName: string): string {
  const fallback = fileName.replace(/[^\x20-\x7E]|["\\;\r\n]/g, "_") || "session.html";
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeHeaderValue(fileName)}`;
}

/**
 * Render a session to self-contained HTML by shelling out to the user's omp
 * binary: `omp --export <sessionPath> <outPath>` (the output path is the first
 * positional argument; verified against oh-my-pi main.ts/flag-tables.ts).
 */
async function exportSession(filePath: string, outputPath: string): Promise<void> {
  const bin = resolveOmpBin();
  if (!bin) {
    throw new Error("omp binary not found. Install oh-my-pi or set OMP_WEB_OMP_BIN.");
  }
  const target = wrapWindowsScript(bin, ["--export", filePath, outputPath]);
  await execFileAsync(target.file, target.args, {
    cwd: tmpdir(),
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  });
}


export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  try {
    const resolved = await resolveSessionHostOr404(id);
    if ("response" in resolved) return resolved.response;
    if (resolved.host.id === LOCAL_HOST_ID) {
      // This machine's export keeps the fork's own pipeline: the HTML is
      // post-processed to inline the vendored scripts, and the omp shim needs
      // wrapWindowsScript — neither happens in the host facade.
      const filePath = await resolveSessionPath(id);
      if (!filePath) return Response.json({ error: "Session not found", code: "session_not_found" }, { status: 404 });

      const tempDir = join(tmpdir(), "omp-web-export");
      mkdirSync(tempDir, { recursive: true });

      const sessionBase = basename(filePath, ".jsonl");
      const fileName = `omp-session-${sessionBase}.html`;
      const outputPath = join(tempDir, `${randomUUID()}.html`);

      try {
        await exportSession(filePath, outputPath);

        const html = inlineExportVendorScripts(readFileSync(outputPath, "utf8"));
        return new Response(html, {
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            // Attachment-only here too: the exported HTML carries unescaped
            // transcript text, so inline rendering is XSS regardless of which
            // host's omp rendered it (see the remote-host branch below).
            "Content-Disposition": getContentDisposition(fileName),
            "Cache-Control": "no-cache",
          },
        });
      } finally {
        rmSync(outputPath, { force: true });
      }
    }

    // A session on another host is rendered by that host's omp; its HTML is
    // untrusted, so it is never served inline on this origin.
    const result = await resolved.host.sessionOps.exportSession(id);
    if (!result.ok) return opErrorResponse(result);
    // Attachment-only, even when ?inline=1 is requested: omp embeds
    // transcript text into the exported HTML without escaping it, so an
    // attacker-influenced message (event-handler attributes survive
    // innerHTML parsing) would execute in omp-web's origin if the export
    // were rendered inline — with the owner's cookies and same-origin API
    // access. That holds for this machine's daemon too, not just remote
    // hosts: the HTML is the exporter's output either way. A route-level
    // sandboxed CSP cannot fix this: finalizeResponse (server/http.ts)
    // overwrites a handler's security headers with the global CSP, whose
    // `script-src` includes `unsafe-inline`. Downloading keeps the feature
    // working without ever rendering untrusted HTML as omp-web.
    return new Response(result.value.html, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Disposition": getContentDisposition(result.value.fileName),
        "Cache-Control": "no-cache",
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("omp binary not found")) {
      return Response.json({ error: message, code: "omp_not_found" }, { status: 500 });
    }
    return apiErrorResponse(error);
  }
}
