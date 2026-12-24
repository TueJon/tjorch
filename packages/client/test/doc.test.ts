import { expect, it } from "vitest";
import { BODIES } from "../src/index.js";

/** What a schema says about itself, with one field to a line. */
const lines = (schema: object) => {
  const { fields, says } = schema as { fields?: Record<string, { says: string; optional?: true }>; says: string };
  if (!fields) return says;
  if (!Object.keys(fields).length) return "{}";
  return ["{", ...Object.entries(fields).map(([name, field]) => `  ${name}${field.optional ? "?" : ""}: ${field.says}`), "}"].join("\n");
};

it("docs/api.md says what every write takes, as the server checks it", async () => {
  const text = `# The bodies of the API

Every route that writes, below \`/api/v1\`, with what it takes. Made from the schemas in
[packages/client/src/requests.ts](../packages/client/src/requests.ts), which the server checks every request with; after
a change there: \`pnpm vitest run packages/client/test/doc.test.ts -u\`. A \`?\` marks what may be left out. Whatever else
is in a body is refused with 400 and the name of the field.

What the fields mean, and what every route returns, stands in
[packages/client/src/requests.ts](../packages/client/src/requests.ts) and
[packages/client/src/api.ts](../packages/client/src/api.ts). Every write needs an \`Idempotency-Key\` header.

What stands below \`/turn\` is for the agent of a running turn. The runner answers it, at the address the agent finds in
\`TJORCH_RUNNER\`; the server does not.

${Object.entries(BODIES).map(([route, schema]) => `### ${route}\n\n\`\`\`\n${lines(schema)}\n\`\`\`\n`).join("\n")}`;
  await expect(text).toMatchFileSnapshot("../../../docs/api.md");
});
