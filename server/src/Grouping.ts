import { Array as Arr, Order } from "effect";

const compareGroups = Order.Array(Order.String);

export const passes = (filter: ReadonlyArray<string> | undefined, value: string) =>
  filter === undefined || filter.length === 0 || filter.includes(value);

export const distinct = (values: ReadonlyArray<string>) =>
  Arr.sort(Arr.dedupe(values), Order.String);

export const nonEmpty = (values: ReadonlyArray<string>) => values.filter((value) => value !== "");

// The group has the value of each selected field, in the order of the fields of the route.
export const groupOf = <Field extends string>(
  selected: ReadonlyArray<Field> | undefined,
  route: ReadonlyArray<Field>,
  values: Record<Field, string>,
) => route.filter((field) => selected?.includes(field)).map((field) => values[field]);

export const summarize = <Row, Values>(
  rows: ReadonlyArray<Row>,
  spec: {
    readonly day: (row: Row) => string;
    readonly group: (row: Row) => ReadonlyArray<string>;
    readonly values: (rows: ReadonlyArray<Row>) => Values;
  },
) => {
  const days = Object.values(
    Arr.groupBy(rows, (row) => JSON.stringify([spec.day(row), spec.group(row)])),
  ).map((set) => ({ day: spec.day(set[0]), group: spec.group(set[0]), values: spec.values(set) }));
  const groups = Object.values(Arr.groupBy(rows, (row) => JSON.stringify(spec.group(row)))).map(
    (set) => ({ group: spec.group(set[0]), values: spec.values(set) }),
  );
  return {
    totals: spec.values(rows),
    days: Arr.sort(
      days,
      Order.combine(
        Order.mapInput(Order.String, (item: (typeof days)[number]) => item.day),
        Order.mapInput(compareGroups, (item) => item.group),
      ),
    ),
    groups: Arr.sort(
      groups,
      Order.mapInput(compareGroups, (item: (typeof groups)[number]) => item.group),
    ),
  };
};
