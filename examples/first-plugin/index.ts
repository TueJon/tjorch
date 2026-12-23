import type { TjorchPlugin } from "@tjorch/plugin-api";

export default {
  name: "website",
  apiVersion: 2,
  register(api) {
    // tjorch turn wait "the release" --check website:shows --arg url=https://example.com --arg text="Version 2" --until +1h
    api.checks.register("shows", {
      spaces: "*",
      validate({ url, text }) {
        if (!URL.canParse(String(url)) || !text) throw new Error("it needs url, the address of a page, and text, what has to be on it");
      },
      async poll({ url, text }) {
        const page = await fetch(String(url), { signal: AbortSignal.timeout(10_000) });
        const found = (await page.text()).includes(String(text));
        return { done: page.ok && found, evidence: { status: page.status, found } };
      },
    });
  },
} satisfies TjorchPlugin;
