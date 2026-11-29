export const keepEffort = (effort: string, efforts: readonly string[]) =>
  efforts.includes(effort) ? effort : (efforts[0] ?? "");

export const bindingText = (setting: { harness: string; model: string; effort: string }) =>
  [setting.harness, setting.model, setting.effort].filter(Boolean).join(" · ");

export type Refused = { status: 400 | 401 | 404 | 409 | 422 | 500; data: { error: string } };

export type Recorded = { status: 200; data: { record: string } } | Refused;

export type Reply = Recorded | { status: 204 };
