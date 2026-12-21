import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const manifestSchema = z.object({
  release: z.string(),
  commit: z.string(),
  source: z.string(),
  builtAt: z.string(),
  viewer: z.object({ scalar: z.string() }),
  groups: z.array(
    z.object({
      name: z.string(),
      nf: z.string(),
      order: z.number(),
      popularity: z.number(),
      other: z.boolean().optional(),
    }),
  ),
  specs: z.array(
    z.object({
      name: z.string(),
      label: z.string(),
      title: z.string(),
      ts: z.string(),
      version: z.string(),
      group: z.string(),
      groupKey: z.number(),
      order: z.number(),
      popularity: z.number(),
      operations: z.number(),
      usedBy: z.number(),
      file: z.string(),
    }),
  ),
});

/** The full API docs viewer's data, read from `api-docs/` by the server. */
export const rpcContract = defineRpcContract({
  docsManifest: { input: z.object({}).strict(), output: manifestSchema },
  /** One spec's bundled OpenAPI document as JSON text, or null for a name the manifest lacks. */
  docsSpec: { input: z.object({ name: z.string().min(1).max(200) }).strict(), output: z.object({ doc: z.string().nullable() }) },
  docsShell: { input: z.object({}).strict(), output: z.object({ template: z.string(), css: z.string(), js: z.string() }) },
  docsScalar: { input: z.object({}).strict(), output: z.object({ source: z.string() }) },
});
