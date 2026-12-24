/** Environment variable that marks every process started for a turn, a terminal or a probe. */
export const MARKER = "TJORCH_RUN";

/** As which user the process runs: nobody else can find and end it. The name of a user may have an "@" in it, what comes before has none. */
export const userOf = (marker: string): string | null => /@(.+)$/s.exec(marker)?.[1] ?? null;
