import { randomUUID } from "node:crypto";

/** Environment variable that marks every process started for a turn, a terminal or a probe. */
export const MARKER = "TJORCH_RUN";

/** A new marker. It also says as which user the process runs, because nobody else can find and end it. */
export const newMarker = (user: string | null): string => `${randomUUID()}${user === null ? "" : `@${user}`}`;
export const userOf = (marker: string): string | null => marker.split("@")[1] ?? null;
