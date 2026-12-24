/**
 * What a request may hold, written down once: the server checks what it is sent against it, the types of
 * requests are read off it (`Infer`), and so is docs/api.md.
 */
export interface Schema<T = unknown> {
  /** The whole sentence about what is wrong with a value, which stands at `at`; null if it is right. */
  check(value: unknown, at: string): string | null;
  /** What it takes, in the notation of docs/api.md. */
  says: string;
  optional?: true;
  /** Never there; it carries the type. */
  type?: T;
}

export type Infer<S> = S extends Schema<infer T> ? T : never;

type Fields = Record<string, Schema>;
type Flat<T> = { [K in keyof T]: T[K] } & {};
type FieldsOf<F extends Fields> = Flat<{ [K in keyof F as F[K] extends { optional: true } ? never : K]: Infer<F[K]> } & { [K in keyof F as F[K] extends { optional: true } ? K : never]?: Infer<F[K]> }>;

const simple = <T>(says: string, right: (value: unknown) => boolean, must: string): Schema<T> => ({ says, check: (value, at) => (right(value) ? null : `${at} must be ${must}`) });
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** Any text a database can hold. */
export const text = simple<string>("text", (value) => typeof value === "string" && !value.includes("\0"), "a text");
/** A name of something: one line, short enough to be shown everywhere. */
export const name = simple<string>("name", (value) => typeof value === "string" && value.length <= 500 && !/\p{Cc}/u.test(value), "a text of one line, at most 500 characters long");
export const flag = simple<boolean>("true or false", (value) => typeof value === "boolean", "true or false");
/** The number of a record, or of a revision of one. */
export const whole = simple<number>("whole number", (value) => Number.isSafeInteger(value) && (value as number) >= 0, "a whole number, 0 or more");
export const number = simple<number>("number", (value) => Number.isFinite(value), "a number");
/** A JSON object whose fields are not tjorch's business. */
export const record = simple<Record<string, unknown>>("object", isObject, "a JSON object");
/** What a table shows in one place. */
export const cell = simple<string | number | boolean>("text or number", (value) => ["string", "number", "boolean"].includes(typeof value), "a text or a number");

export const oneOf = <T extends string>(...values: T[]): Schema<T> => {
  const quoted = values.map((value) => `"${value}"`).join(" or ");
  return simple<T>(quoted, (value) => values.includes(value as T), quoted);
};

export const both = <A, B>(first: Schema<A>, second: Schema<B>): Schema<[A, B]> => ({
  says: `[${first.says}, ${second.says}]`,
  check: (value, at) => (Array.isArray(value) && value.length === 2 ? (first.check(value[0], `${at}[0]`) ?? second.check(value[1], `${at}[1]`)) : `${at} must be a list of two`),
});

export const nullable = <T>(schema: Schema<T>): Schema<T | null> => ({ says: `${schema.says} or null`, check: (value, at) => (value === null ? null : schema.check(value, at)) });

/** A field that can be left out. */
export const maybe = <T>(schema: Schema<T>): Schema<T> & { optional: true } => ({ ...schema, optional: true });

export const list = <T>(schema: Schema<T>, atLeast = 0): Schema<T[]> => ({
  says: `[${schema.says}, …]`,
  check(value, at) {
    if (!Array.isArray(value)) return `${at} must be a list`;
    if (value.length < atLeast) return `${at} must not be empty`;
    for (const [i, item] of value.entries()) {
      const wrong = schema.check(item, `${at}[${i}]`);
      if (wrong) return wrong;
    }
    return null;
  },
});

/** An object with these fields and no others: what is not understood is refused, or a misspelt field would be dropped in silence. */
export const object = <F extends Fields>(fields: F): Schema<FieldsOf<F>> & { fields: F } => ({
  fields,
  says: `{ ${Object.entries(fields).map(([key, { says, optional }]) => `${key}${optional ? "?" : ""}: ${says}`).join("; ")} }`.replace("{  }", "{}"),
  check(value, at) {
    if (!isObject(value)) return `${at || "the request"} must be a JSON object`;
    const unknown = Object.keys(value).find((key) => !Object.hasOwn(fields, key));
    if (unknown !== undefined) return `there is no field "${unknown}"${at ? ` in ${at}` : ""}; ${Object.keys(fields).length ? `there are: ${Object.keys(fields).join(", ")}` : "nothing is expected here"}`;
    for (const [key, schema] of Object.entries(fields)) {
      const place = at ? `${at}.${key}` : key;
      if (value[key] === undefined) {
        if (!schema.optional) return `${place} is missing`;
        continue;
      }
      const wrong = schema.check(value[key], place);
      if (wrong) return wrong;
    }
    return null;
  },
});

/** The same fields, none of them needed. */
export const partial = <F extends Fields>({ fields }: { fields: F }) => object(Object.fromEntries(Object.entries(fields).map(([key, schema]) => [key, maybe(schema)])) as { [K in keyof F]: Schema<Infer<F[K]>> & { optional: true } });

type Kinds = Record<string, Fields>;
type OneOf<V extends Kinds, S extends Fields> = { [K in keyof V]: Flat<{ kind: K } & FieldsOf<V[K]> & FieldsOf<S>> }[keyof V];

/** One of several objects, told apart by their `kind`. All of them may have the `shared` fields. */
export const kinds = <V extends Kinds, S extends Fields>(variants: V, shared: S): Schema<OneOf<V, S>> => {
  const schemas = Object.entries(variants).map(([kind, fields]) => [kind, object({ kind: oneOf(kind), ...fields, ...shared })] as const);
  const named = oneOf(...schemas.map(([kind]) => kind));
  return {
    says: schemas.map(([, schema]) => schema.says).join(" or "),
    check(value, at) {
      if (!isObject(value)) return `${at} must be a JSON object`;
      return named.check(value.kind, `${at}.kind`) ?? schemas.find(([kind]) => kind === value.kind)![1].check(value, at);
    },
  };
};
