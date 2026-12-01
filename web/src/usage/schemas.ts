import {
  Quality as QualitySchema,
  QualityValues as QualityValuesSchema,
  SkillUsage as SkillUsageSchema,
  TimeStat as TimeStatSchema,
  Usage as UsageSchema,
  UsageTimes as UsageTimesSchema,
  UsageValues as UsageValuesSchema,
} from "server/api/usage";

export const Usage = UsageSchema;
export const UsageTimes = UsageTimesSchema;
export const SkillUsage = SkillUsageSchema;
export const Quality = QualitySchema;
export const UsageValues = UsageValuesSchema;
export const QualityValues = QualityValuesSchema;
export const TimeStat = TimeStatSchema;
export const SkillUsageRow = SkillUsage.fields.rows.value;

export type Usage = typeof Usage.Type;
export type UsageTimes = typeof UsageTimes.Type;
export type SkillUsage = typeof SkillUsage.Type;
export type Quality = typeof Quality.Type;
export type UsageValues = typeof UsageValues.Type;
export type QualityValues = typeof QualityValues.Type;
export type TimeStat = typeof TimeStat.Type;
export type SkillUsageRow = typeof SkillUsageRow.Type;
