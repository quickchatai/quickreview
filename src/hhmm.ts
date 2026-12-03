// "HH:MM" wall times: the EOD sweep's and the morning heartbeat's (`[eod]
// time`, `heartbeat_time`). A leaf, so the config parser refuses a value with
// the very function the timers arm on (src/eod.ts, src/anomalies.ts) without
// loading either.

/** Parse "HH:MM" strictly. */
export function parseHHMM(time: string): { hour: number; minute: number } {
  const m = /^(\d{2}):(\d{2})$/.exec(time.trim());
  if (!m) throw new Error(`bad eod time '${time}' — expected HH:MM`);
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour > 23 || minute > 59) throw new Error(`bad eod time '${time}'`);
  return { hour, minute };
}
