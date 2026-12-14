// Bind a proof to the exact preview archive it was taken against.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

export const PREVIEW_ARCHIVE = "PITWALL-Race-local-preview.zip";

export function releaseArchiveSha256(release) {
  return createHash("sha256").update(readFileSync(path.join(release, PREVIEW_ARCHIVE))).digest("hex");
}
