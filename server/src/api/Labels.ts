import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { GitHubError, UnknownRepository } from "./GitHubErrors.ts";

export const MobiusLabel = Schema.Struct({
  name: Schema.String,
  color: Schema.String,
  description: Schema.String,
});

export const LabelStatus = Schema.Literals(["present", "missing", "wrong-color", "wrong-case"]);

export const LabelCheck = Schema.Struct({
  label: MobiusLabel,
  status: LabelStatus,
  found: Schema.String,
  fixable: Schema.Boolean,
});

export const LabelsResponse = Schema.Struct({
  labels: Schema.Array(MobiusLabel),
});

export const CheckLabelsRequest = Schema.Struct({
  repository: Schema.String,
});

export const CheckLabelsResponse = Schema.Struct({
  checks: Schema.Array(LabelCheck),
});

export const FixLabelsRequest = Schema.Struct({
  repository: Schema.String,
});

export class LabelsApiGroup extends HttpApiGroup.make("labels").add(
  HttpApiEndpoint.get("list", "/internal/labels", {
    success: LabelsResponse,
  }),
  HttpApiEndpoint.post("check", "/internal/labels/check", {
    payload: CheckLabelsRequest,
    success: CheckLabelsResponse,
    error: [GitHubError, UnknownRepository, DatabaseError],
  }),
  HttpApiEndpoint.post("fix", "/internal/labels/fix", {
    payload: FixLabelsRequest,
    success: Schema.Struct({}),
    error: [GitHubError, UnknownRepository, DatabaseError],
  }),
) {}
