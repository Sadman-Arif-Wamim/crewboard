// The OpenAPI description comes from the routes' Zod schemas. The Zod transform turns a JSON body
// into JSON Schema, but not a body described per media type, such as a runner's bundle upload
// (fenced-write.ts): this one converts those bodies itself and hands the rest on.
import { createJsonSchemaTransform } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { openApiComponents } from './problems.ts';

type Transform = ReturnType<typeof createJsonSchemaTransform>;

/** A body described per media type: `{ content: { [type]: { schema } } }` with Zod schemas. */
function contentBodyOf(body: unknown): Readonly<Record<string, z.ZodType>> | undefined {
  if (typeof body !== 'object' || body === null || !('content' in body)) {
    return undefined;
  }
  const { content } = body;
  if (typeof content !== 'object' || content === null) {
    return undefined;
  }
  const schemas: Record<string, z.ZodType> = {};
  for (const [type, media] of Object.entries(content) as [string, unknown][]) {
    const schema: unknown =
      typeof media === 'object' && media !== null && 'schema' in media ? media.schema : undefined;
    if (!(schema instanceof z.ZodType)) {
      throw new Error(`The ${type} body is not described by a Zod schema.`);
    }
    schemas[type] = schema;
  }
  return schemas;
}

/** The server's OpenAPI transform: the Zod one, plus bodies described per media type. */
export function createOpenApiTransform(): Transform {
  const zodTransform = createJsonSchemaTransform({ schemaRegistry: openApiComponents });
  return (document) => {
    const contentBody = contentBodyOf(document.schema.body);
    if (contentBody === undefined) {
      return zodTransform(document);
    }
    const transformed = zodTransform({
      ...document,
      schema: { ...document.schema, body: undefined },
    });
    return {
      ...transformed,
      schema: {
        ...transformed.schema,
        body: {
          content: Object.fromEntries(
            Object.entries(contentBody).map(([type, schema]) => [
              type,
              { schema: z.toJSONSchema(schema, { io: 'input', target: 'draft-2020-12' }) },
            ]),
          ),
        },
      },
    };
  };
}

/** The parts of an OpenAPI document that say what a JSON body is, and whether it is required. */
interface DocumentBodies {
  readonly paths?: Readonly<
    Record<
      string,
      Readonly<
        Record<
          string,
          {
            readonly requestBody?: {
              required?: boolean;
              readonly content: Readonly<Record<string, { schema?: object }>>;
            };
          }
        >
      >
    >
  >;
}

/** The one schema a body takes besides null, which Fastify hands over for a body left out. */
function schemaBesidesNull(schema: object | undefined): object | undefined {
  const options: unknown = schema !== undefined && 'anyOf' in schema ? schema.anyOf : undefined;
  if (!Array.isArray(options)) {
    return undefined;
  }
  const present = (options as readonly unknown[]).filter(
    (option): option is object =>
      typeof option === 'object' &&
      option !== null &&
      !('type' in option && option.type === 'null'),
  );
  return present.length === 1 && options.length === 2 ? present[0] : undefined;
}

/** Marks each body a request may leave out as optional; @fastify/swagger calls every one required. */
export function withOptionalBodies<Document extends object>(document: Document): Document {
  // Safe: @fastify/swagger builds the document, whose operations all have this shape.
  const { paths } = document as DocumentBodies;
  for (const { requestBody } of Object.values(paths ?? {}).flatMap((path) => Object.values(path))) {
    const media = requestBody?.content['application/json'];
    const present = schemaBesidesNull(media?.schema);
    if (requestBody !== undefined && media !== undefined && present !== undefined) {
      requestBody.required = false;
      media.schema = present;
    }
  }
  return document;
}
