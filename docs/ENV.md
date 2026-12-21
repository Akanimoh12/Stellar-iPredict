# Environment variables

## Backend API

| Variable | Default | Description |
| --- | --- | --- |
| `SLOW_REQUEST_THRESHOLD_MS` | `1000` | Requests whose duration meets or exceeds this threshold emit a structured `slow request` warn log with route, status, duration, and request ID. |
| `DB_SLOW_QUERY_THRESHOLD_MS` | `200` | Queries slower than this threshold emit the structured slow database query log. |
| `LOG_LEVEL` | `info` | Backend log level (`debug`, `info`, `warn`, or `error`). |

See `backend/.env.example` for the backend configuration template.
