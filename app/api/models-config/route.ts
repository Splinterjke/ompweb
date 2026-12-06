import { apiErrorResponse } from "@/lib/api-utils";
import { invalidateModelsCache } from "@/lib/models-cache";
import { pruneConfigProviderRefs } from "@/lib/omp/model-roles";
import { disposeUtilityRpc } from "@/lib/omp/rpc-utility";
import {
  ModelsConfigParseError,
  maskModelsConfigApiKeys,
  readModelsConfigFile,
  restoreModelsConfigApiKeys,
  validateModelsConfig,
  writeModelsConfig,
  type ModelsFileConfig,
} from "@/lib/omp/models-config";
import { isRecord } from "@/lib/type-guards";

export async function GET() {
  const file = readModelsConfigFile();
  if (file.parseError) {
    // The editor must show the failure instead of an empty form — an empty
    // form invites a Save that would wipe the user's real providers.
    return Response.json({
      providers: {},
      parseError: file.parseError,
      path: file.path,
      code: "models_config_unparseable",
    });
  }
  // Never emit a real credential: the file API denies models.yml outright,
  // and this route is the scoped alternative to that denial.
  return Response.json(maskModelsConfigApiKeys(file.config));
}

// PUT /api/models-config[?overwrite=true]
// Refuses to write while models.yml is unparseable unless ?overwrite=true.
export async function PUT(req: Request) {
  try {
    const overwriteUnparseable = new URL(req.url).searchParams.get("overwrite") === "true";
    const body = await req.json() as ModelsFileConfig;
    // A null body is a client error, not a server one: the restore step
    // below used to throw on it, turning a 400 into a 500.
    if (!isRecord(body)) {
      return Response.json({ error: "Config must be an object" }, { status: 400 });
    }
    // The editor echoes masked credentials back on every save; restore the
    // stored values for those, so an unrelated edit never wipes (or leaks,
    // then re-saves) a credential, and a placeholder is never written to disk.
    const stored = readModelsConfigFile();
    const restored = restoreModelsConfigApiKeys(body, stored.parseError ? { providers: {} } : stored.config);
    try {
      validateModelsConfig(restored);
    } catch (error) {
      return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 400 });
    }
    try {
      writeModelsConfig(restored, { overwriteUnparseable });
    } catch (error) {
      if (error instanceof ModelsConfigParseError) {
        return Response.json(
          { error: `${error.message} — fix it by hand; omp-web will not overwrite it`, code: "models_config_unparseable" },
          { status: 409 },
        );
      }
      throw error;
    }
    // A provider removal must also drop config.yml entries that referenced it
    // (model roles, fallback chains) — otherwise omp keeps
    // resolving the deleted provider to a random/unusable model, which reads
    // as "the CLI did not sync the deletion".
    pruneConfigProviderRefs(Object.keys(body.providers ?? {}));
    invalidateModelsCache();
    // The utility process loads models.yml once at startup. A cache flush alone
    // would still query that stale registry after a provider was added.
    disposeUtilityRpc();
    return Response.json({ success: true });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
