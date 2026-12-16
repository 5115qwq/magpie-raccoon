// The base suite expects one network attempt per loader call. Disable the
// optional throttle in the shared test process; integration.test.mjs explicitly
// turns it back on for its own cases.
for (const key of [
  "RACCOON_MIN_REQUEST_INTERVAL_MS",
  "RACCOON_REQUEST_JITTER_MS",
  "RACCOON_RISK_THRESHOLD",
  "RACCOON_RETRY_MAX",
  "RACCOON_NET_RETRY_MAX",
  "RACCOON_NONSTREAM_TIMEOUT_MS",
  "RACCOON_STREAM_IDLE_MS",
  "RACCOON_STREAM_TOTAL_MS",
]) process.env[key] = "0"
