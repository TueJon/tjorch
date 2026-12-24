/** Environment variable that marks every process started for a turn, a terminal or a probe. */
export const MARKER = "TJORCH_RUN";

/** As which user the process runs: nobody else can find and end it. */
export const userOf = (marker: string): string | null => marker.split("@")[1] ?? null;
