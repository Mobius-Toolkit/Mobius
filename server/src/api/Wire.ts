import { Schema, SchemaGetter } from "effect";
import { HttpApiSchema } from "effect/http-api";

// The body of an error is {"error": message}, as the body of each other error of the API.
export const errorBody = <Tag extends string, Self>(
  tag: Tag,
  schema: Schema.Codec<Self, { readonly _tag: Tag; readonly error: string }>,
  status: number,
) =>
  Schema.Struct({ error: Schema.String }).pipe(
    Schema.decodeTo(schema, {
      decode: SchemaGetter.transform(({ error }) => ({ _tag: tag, error })),
      encode: SchemaGetter.transform(({ error }) => ({ error })),
    }),
    HttpApiSchema.status(status),
  );

export const Envelope = <S extends Schema.Top>(data: S) => Schema.Struct({ data });
