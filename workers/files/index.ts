/**
 * files.pixeltrunk.com — serves gallery downloads from our own domain so
 * corporate web filters that block *.r2.cloudflarestorage.com ("FileHost")
 * do not stop a guest's download. All logic: src/lib/r2/file-server.ts;
 * link format: src/lib/r2/file-link.ts. Deploy and secret steps: README.md.
 */
import { handleFileRequest, type FileServerEnv } from "../../src/lib/r2/file-server";

export default {
  fetch(request: Request, env: FileServerEnv): Promise<Response> {
    return handleFileRequest(request, env);
  },
};
