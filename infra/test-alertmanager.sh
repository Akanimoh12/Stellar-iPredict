#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
config="$repo_root/infra/alertmanager.yml"

docker run --rm \
  --entrypoint amtool \
  -v "$config:/config/alertmanager.yml:ro" \
  -e ALERT_WEBHOOK_URL=http://example.invalid \
  -e SLACK_WEBHOOK_URL=https://example.invalid \
  prom/alertmanager:v0.27.0 \
  check-config --config.expand-env=true /config/alertmanager.yml

critical_routes="$(docker run --rm \
  --entrypoint amtool \
  -v "$config:/config/alertmanager.yml:ro" \
  -e ALERT_WEBHOOK_URL=http://example.invalid \
  -e SLACK_WEBHOOK_URL=https://example.invalid \
  prom/alertmanager:v0.27.0 \
  config routes test --config.file=/config/alertmanager.yml --config.expand-env=true \
  severity=critical)"
grep -q "on-call-slack" <<<"$critical_routes"

warning_routes="$(docker run --rm \
  --entrypoint amtool \
  -v "$config:/config/alertmanager.yml:ro" \
  -e ALERT_WEBHOOK_URL=http://example.invalid \
  -e SLACK_WEBHOOK_URL=https://example.invalid \
  prom/alertmanager:v0.27.0 \
  config routes test --config.file=/config/alertmanager.yml --config.expand-env=true \
  severity=warning)"
grep -q "webhook" <<<"$warning_routes"

# amtool routes test covers routing. Inhibition behavior is not exposed by
# routes test, so assert the inhibition policy's source, target, and service
# label equality in addition to amtool's full config validation.
grep -q 'source_matchers:' "$config"
grep -q 'severity = "critical"' "$config"
grep -q 'severity =~ "warning|info"' "$config"
grep -q 'equal: \["service"\]' "$config"
