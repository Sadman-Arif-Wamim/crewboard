// Bundles people upload to import (ADR 0051). They are saved in the repositories folder, which the
// worker shares, so handing one over is a rename. The worker does all the work git is needed for;
// here only the bundle's header is read, so an obvious mistake is refused at once.
import { mkdir, rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import { defaultBranchOf, type ImportRefused } from '@crewboard/domain';
import {
  importUploadPath,
  maxImportHeaderBytes,
  pathInside,
  readBundleHeader,
  uploadsRoot,
} from '@crewboard/git';
import type { ImportId, OrgId, Result } from '@crewboard/kernel';

/** How long a refused upload should wait before trying again. */
export const uploadRetryAfterSeconds = 30;

export interface ImportUploads {
  /**
   * Admits one upload of the organization, and says where to save it. Undefined while the
   * organization has another under way, or the server as many as it takes. Call `end` when the
   * request is over, however it ended.
   */
  begin(orgId: OrgId): Promise<{ readonly folder: string; end(): void } | undefined>;
  /** The ref of the saved bundle that would become `main`, or why it cannot be imported. */
  check(path: string): Promise<Result<string, ImportRefused>>;
  /** Hands the saved bundle to the worker, as the upload of `importId`. */
  handOver(path: string, orgId: OrgId, importId: ImportId): Promise<void>;
}

export function createImportUploads(deps: {
  readonly reposDir: string;
  /** Uploads arriving at once, in every organization together. Defaults to 2. */
  readonly maxConcurrent?: number;
}): ImportUploads {
  const maxConcurrent = deps.maxConcurrent ?? 2;
  const arriving = new Set<OrgId>();
  return {
    begin: async (orgId) => {
      if (arriving.has(orgId) || arriving.size >= maxConcurrent) {
        return undefined;
      }
      arriving.add(orgId);
      let hasEnded = false;
      const end = () => {
        if (!hasEnded) {
          hasEnded = true;
          arriving.delete(orgId);
        }
      };
      try {
        const folder = pathInside(uploadsRoot(deps.reposDir), orgId);
        await mkdir(folder, { recursive: true, mode: 0o700 });
        return { folder, end };
      } catch (error) {
        end();
        throw error;
      }
    },
    check: async (path) => defaultBranchOf(await readBundleHeader(path, maxImportHeaderBytes)),
    handOver: async (path, orgId, importId) => {
      const final = importUploadPath(deps.reposDir, orgId, importId);
      await mkdir(dirname(final), { recursive: true, mode: 0o700 });
      await rename(path, final);
    },
  };
}
