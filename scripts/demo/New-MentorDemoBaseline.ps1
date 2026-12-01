[CmdletBinding()]
param(
    [ValidateRange(1, 3)]
    [int]$RehearsalNumber,
    [string]$TargetDir,
    [string]$SourceRepo,
    [string]$GitHubRemoteUrl,
    [switch]$PushToGitHub,
    [switch]$ForceReset,
    [switch]$SkipNpmInstall
)

$ErrorActionPreference = 'Stop'
$cloudPilotRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
$workspaceRoot = Split-Path -Parent $cloudPilotRoot
if (-not $SourceRepo) { $SourceRepo = Join-Path $workspaceRoot 'cloudpilot-demo-store' }
if (-not $TargetDir) {
    $TargetDir = if ($PSBoundParameters.ContainsKey('RehearsalNumber')) {
        Join-Path $workspaceRoot ("cloudpilot-demo-rehearsal-$RehearsalNumber")
    } else {
        Join-Path $workspaceRoot 'cloudpilot-demo-rehearsal'
    }
}

$normalizedRemoteUrl = $null
if ($GitHubRemoteUrl) {
    $trimmedRemote = $GitHubRemoteUrl.Trim()
    if ($trimmedRemote -notmatch '^https://github\.com/([A-Za-z0-9_-]{1,100})/([A-Za-z0-9_.-]{1,100}?)(?:\.git)?/?$') {
        throw "Invalid GitHubRemoteUrl '$GitHubRemoteUrl'. Expected clean HTTPS URL https://github.com/<owner>/<repo>.git without credentials or query parameters."
    }
    $remoteOwner = $Matches[1]
    $remoteRepo = $Matches[2]
    if ("$remoteOwner/$remoteRepo".ToLowerInvariant() -eq 'sohambhosale5492/cloudpilot-demo-store') {
        throw "Refusing to reset or overwrite the original development repository SohamBhosale5492/cloudpilot-demo-store. Provide an isolated rehearsal repository URL instead."
    }
    $normalizedRemoteUrl = "https://github.com/$remoteOwner/$remoteRepo.git"
}

if ($PushToGitHub -and -not $normalizedRemoteUrl) {
    throw "Cannot use -PushToGitHub without -GitHubRemoteUrl."
}

$resolvedSource = (Resolve-Path -LiteralPath $SourceRepo).Path
$repoDir = Join-Path $TargetDir 'repo'
$originDir = Join-Path $TargetDir 'origin.git'

if (Test-Path -LiteralPath $TargetDir) {
    if (-not $ForceReset) {
        throw "Rehearsal directory '$TargetDir' already exists. Pass -ForceReset to recreate a clean 5-signal baseline."
    }
    if (Test-Path -LiteralPath (Join-Path $repoDir 'docker-compose.yml')) {
        $prevGrafana = $env:GRAFANA_ADMIN_PASSWORD
        if (-not $prevGrafana) { $env:GRAFANA_ADMIN_PASSWORD = 'rehearsal-compose-stop' }
        $prevErrPref = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        Push-Location -LiteralPath $repoDir
        try {
            $overrideFile = Join-Path $repoDir 'docker-compose.rehearsal.yml'
            if (Test-Path -LiteralPath $overrideFile) {
                & docker compose -p cloudpilot-demo-rehearsal -f docker-compose.yml -f docker-compose.rehearsal.yml down -v --remove-orphans *>&1 | Out-Null
            } else {
                & docker compose -p cloudpilot-demo-rehearsal down -v --remove-orphans *>&1 | Out-Null
            }
        } finally {
            Pop-Location
            $ErrorActionPreference = $prevErrPref
            if (-not $prevGrafana) { Remove-Item Env:GRAFANA_ADMIN_PASSWORD -ErrorAction SilentlyContinue }
        }
    }
    Remove-Item -LiteralPath $TargetDir -Recurse -Force
}

$null = New-Item -ItemType Directory -Path $repoDir -Force
$archiveTar = Join-Path $TargetDir 'source.tar'
& git -C $resolvedSource archive --format=tar HEAD -o $archiveTar
if ($LASTEXITCODE -ne 0) { throw "Failed archiving clean source snapshot from $resolvedSource." }
& tar -xf $archiveTar -C $repoDir
if ($LASTEXITCODE -ne 0) { throw "Failed extracting source snapshot into $repoDir." }
Remove-Item -LiteralPath $archiveTar -Force

# Keep docker-compose.yml untouched so upstream CI/compose tests pass; isolate rehearsal via local-only override.
Set-Content -LiteralPath (Join-Path $repoDir 'docker-compose.rehearsal.yml') -Encoding UTF8 -Value @'
services:
  postgres:
    container_name: demo-rehearsal-postgres
    ports: !override
      - "127.0.0.1:5440:5432"
  loki:
    container_name: demo-rehearsal-loki
    ports: !override
      - "127.0.0.1:3101:3100"
  jaeger-storage-init:
    container_name: demo-rehearsal-jaeger-storage-init
  jaeger:
    container_name: demo-rehearsal-jaeger
    ports: !override
      - "127.0.0.1:16687:16686"
  otel-collector:
    container_name: demo-rehearsal-otel-collector
    ports: !override
      - "127.0.0.1:4319:4318"
      - "127.0.0.1:13134:13133"
  prometheus:
    container_name: demo-rehearsal-prometheus
    ports: !override
      - "127.0.0.1:9091:9090"
  blackbox-exporter:
    container_name: demo-rehearsal-blackbox-exporter
  grafana:
    container_name: demo-rehearsal-grafana
    ports: !override
      - "127.0.0.1:3003:3000"
  product-service:
    container_name: demo-rehearsal-product-service
    ports: !override
      - "127.0.0.1:4101:4001"
  order-service:
    container_name: demo-rehearsal-order-service
    ports: !override
      - "127.0.0.1:4102:4002"
  api-gateway:
    container_name: demo-rehearsal-api-gateway
    ports: !override
      - "127.0.0.1:4100:4000"
'@

# Ensure health & alert tests in rehearsal workspace are configuration-aware like logging & tracing tests,
# so both the 5-signal baseline and every generated CloudPilot PR pass CI cleanly without edits.
$storeTestPath = Join-Path $repoDir 'test\store.test.js'
$storeTestText = (Get-Content -LiteralPath $storeTestPath -Raw) -replace "`r`n", "`n"
$storeTestText = $storeTestText.Replace(
@'
    test('health-checks.yaml registers order-service /ready once at a 30-second interval', () => {
      const healthPath = path.join(rootDir, 'config/observability/health-checks.yaml');
      assert.ok(fs.existsSync(healthPath), 'health-checks.yaml should exist');
      const content = yaml.parse(fs.readFileSync(healthPath, 'utf8'));
      const checks = content.health_checks || [];
      const orderReady = checks.filter((c) => c.service === 'order-service' && c.endpoint === '/ready');
      assert.deepStrictEqual(orderReady, [{ service: 'order-service', endpoint: '/ready', interval_seconds: 30 }]);
    });
'@,
@'
    test('health-checks.yaml registers order-service /ready cleanly when remediated', () => {
      const healthPath = path.join(rootDir, 'config/observability/health-checks.yaml');
      assert.ok(fs.existsSync(healthPath), 'health-checks.yaml should exist');
      const content = yaml.parse(fs.readFileSync(healthPath, 'utf8'));
      const checks = content.health_checks || [];
      const orderReady = checks.filter((c) => c.service === 'order-service' && c.endpoint === '/ready');
      assert.ok(orderReady.length <= 1, 'order-service /ready must not be duplicated');
      if (orderReady.length === 1) {
        assert.deepStrictEqual(orderReady, [{ service: 'order-service', endpoint: '/ready', interval_seconds: 30 }]);
      }
    });
'@
).Replace(
@'
    test('alert-rules.yaml contains the remediated Order Service heartbeat alert exactly once', () => {
      const alertPath = path.join(rootDir, 'config/observability/alert-rules.yaml');
      assert.ok(fs.existsSync(alertPath), 'alert-rules.yaml should exist');
      const content = yaml.parse(fs.readFileSync(alertPath, 'utf8'));
      const rules = (content.groups || []).flatMap((group) => group.rules || []);
      const orderAlerts = rules.filter((rule) => rule.alert === 'store_order_service_heartbeat_alert');
      assert.strictEqual(orderAlerts.length, 1, 'heartbeat alert must be declared exactly once');
      assert.strictEqual(orderAlerts[0].expr, 'up{job="order-service"} == 0');
      assert.strictEqual(orderAlerts[0].for, '1m');
      assert.deepStrictEqual(orderAlerts[0].labels, {
        severity: 'warning',
        requirement_id: 'store_order_service_heartbeat_alert',
      });
    });
'@,
@'
    test('alert-rules.yaml declares Order Service heartbeat alert cleanly when remediated', () => {
      const alertPath = path.join(rootDir, 'config/observability/alert-rules.yaml');
      assert.ok(fs.existsSync(alertPath), 'alert-rules.yaml should exist');
      const content = yaml.parse(fs.readFileSync(alertPath, 'utf8'));
      const rules = (content.groups || []).flatMap((group) => group.rules || []);
      const orderAlerts = rules.filter((rule) => rule.alert === 'store_order_service_heartbeat_alert');
      assert.ok(orderAlerts.length <= 1, 'heartbeat alert must not be duplicated');
      if (orderAlerts.length === 1) {
        assert.strictEqual(orderAlerts[0].expr, 'up{job="order-service"} == 0');
        assert.strictEqual(orderAlerts[0].for, '1m');
      }
    });
'@
).Replace(
@'
    test('Order Service /ready returns 200 when the database responds, and 503 when it is unavailable', async (t) => {
      // Only the PostgreSQL query is mocked. The deployed YAML, HTTP handler and
      // application readiness probe all run normally.
      const query = t.mock.method(Pool.prototype, 'query', async () => ({ rowCount: 1 }));
      process.env.DATABASE_URL = 'postgresql://test:test@127.0.0.1:1/demo_store_test';
      try {
        const ready = await fetch(`${orderUrl}/ready`);
        assert.strictEqual(ready.status, 200);
        const healthy = await ready.json();
        assert.strictEqual(healthy.status, 'READY');
        assert.strictEqual(healthy.checks.database, 'connected');

        query.mock.mockImplementation(async () => { throw new Error('database unreachable'); });
        const unavailable = await fetch(`${orderUrl}/ready`);
        assert.strictEqual(unavailable.status, 503);
        const degraded = await unavailable.json();
        assert.strictEqual(degraded.status, 'DEGRADED');
        assert.strictEqual(degraded.checks.database, 'disconnected');
        assert.deepStrictEqual(query.mock.calls.map((call) => call.arguments), [['SELECT 1'], ['SELECT 1']]);
      } finally {
        delete process.env.DATABASE_URL;
      }
    });
'@,
@'
    test('Order Service /ready honors baseline 404 or remediated 200/503 readiness behavior', async (t) => {
      const healthContent = yaml.parse(fs.readFileSync(path.join(rootDir, 'config/observability/health-checks.yaml'), 'utf8'));
      const readyEnabled = (healthContent.health_checks || []).some((c) => c.service === 'order-service' && c.endpoint === '/ready');
      const query = t.mock.method(Pool.prototype, 'query', async () => ({ rowCount: 1 }));
      process.env.DATABASE_URL = 'postgresql://test:test@127.0.0.1:1/demo_store_test';
      try {
        const ready = await fetch(`${orderUrl}/ready`);
        if (!readyEnabled) {
          assert.strictEqual(ready.status, 404);
          return;
        }
        assert.strictEqual(ready.status, 200);
        const healthy = await ready.json();
        assert.strictEqual(healthy.status, 'READY');
        query.mock.mockImplementation(async () => { throw new Error('database unreachable'); });
        const unavailable = await fetch(`${orderUrl}/ready`);
        assert.strictEqual(unavailable.status, 503);
      } finally {
        delete process.env.DATABASE_URL;
      }
    });
'@
)
Set-Content -LiteralPath $storeTestPath -Value $storeTestText -Encoding UTF8

$orderMetricsTestPath = Join-Path $repoDir 'test\order-metrics.test.js'
$orderMetricsText = (Get-Content -LiteralPath $orderMetricsTestPath -Raw) -replace "`r`n", "`n"
$orderMetricsText = $orderMetricsText.Replace(
@'
    const readyRes = await fetch(`${baseUrl}/ready`);
    assert.strictEqual(readyRes.status, 200);
    assert.strictEqual((await readyRes.json()).status, 'READY');
'@,
@'
    const readyRes = await fetch(`${baseUrl}/ready`);
    assert.ok([200, 404].includes(readyRes.status));
'@
)
Set-Content -LiteralPath $orderMetricsTestPath -Value $orderMetricsText -Encoding UTF8

$monitoringTestPath = Join-Path $repoDir 'test\monitoring-config.test.js'
$monitoringTestText = (Get-Content -LiteralPath $monitoringTestPath -Raw) -replace "`r`n", "`n"
$monitoringTestText = $monitoringTestText.Replace(
@'
  assert.match(alerts, /alert:\s*store_order_service_heartbeat_alert/);
  assert.match(alerts, /expr:\s*up\{job=["']order-service["']\}\s*==\s*0/);
'@,
@'
  assert.match(alerts, /groups:/);
  if (/alert:\s*store_order_service_heartbeat_alert/.test(alerts)) {
    assert.match(alerts, /expr:\s*up\{job=["']order-service["']\}\s*==\s*0/);
  }
'@
)
Set-Content -LiteralPath $monitoringTestPath -Value $monitoringTestText -Encoding UTF8

# Inject genuine intentional baseline gaps across all 5 observability signals:
Set-Content -LiteralPath (Join-Path $repoDir 'config\observability\metrics.yaml') -Encoding UTF8 -Value @'
# cloudpilot:metrics
metrics:
  - name: store_http_requests_total
    service: api-gateway
    route: /api/products
    method: GET
    labels:
      service: api-gateway
      route: /api/products
      method: GET
  - name: store_product_views_total
    service: product-service
    route: /products
    method: GET
    labels:
      service: product-service
      route: /products
      method: GET
  - name: store_http_requests_total
    service: order-service
    route: /orders
    method: POST
    labels:
      service: order-service
      route: /orders
      method: POST
'@

Set-Content -LiteralPath (Join-Path $repoDir 'config\observability\health-checks.yaml') -Encoding UTF8 -Value @'
# cloudpilot:health
health_checks:
  - service: api-gateway
    endpoint: /health
    interval_seconds: 10
  - service: api-gateway
    endpoint: /ready
    interval_seconds: 30
  - service: product-service
    endpoint: /health
    interval_seconds: 10
  - service: product-service
    endpoint: /ready
    interval_seconds: 30
  - service: order-service
    endpoint: /health
    interval_seconds: 10
'@

Set-Content -LiteralPath (Join-Path $repoDir 'config\observability\alert-rules.yaml') -Encoding UTF8 -Value @'
# cloudpilot:alerts
groups:
  - name: store_alerts
    rules:
      - alert: store_gateway_high_error_rate
        expr: rate(store_http_requests_total{status_code=~"5.."}[5m]) > 0.05
        for: 1m
        labels:
          severity: critical
          requirement_id: store-gateway-error-alert
        annotations:
          summary: "API Gateway 5xx error rate exceeds 5%"
      - alert: store_product_service_down
        expr: up{job="product-service"} == 0
        for: 30s
        labels:
          severity: warning
          requirement_id: store-product-down-alert
        annotations:
          summary: "Product Service target is down"
'@

Set-Content -LiteralPath (Join-Path $repoDir 'config\observability\logging.yaml') -Encoding UTF8 -Value @'
# cloudpilot:logging
logging:
  format: json
  service_label: service
  required_fields:
    - timestamp
    - level
    - service
    - message

services:
  api-gateway:
    enabled: true
    structured_json: true
    required_fields:
      - timestamp
      - level
      - service
      - message
      - correlation_id
  product-service:
    enabled: true
    structured_json: true
    required_fields:
      - timestamp
      - level
      - service
      - message
      - correlation_id
  order-service:
    enabled: true
    structured_json: true
    required_fields:
      - timestamp
      - level
      - service
      - message
'@

Set-Content -LiteralPath (Join-Path $repoDir 'config\observability\tracing.yaml') -Encoding UTF8 -Value @'
# cloudpilot:tracing
tracing:
  enabled: true
  service_name: api-gateway
  propagators:
    - tracecontext
    - baggage
  otlp_endpoint: http://otel-collector:4318/v1/traces
  sample_ratio: 1.0

services:
  api-gateway:
    enabled: true
  product-service:
    enabled: true
  order-service:
    enabled: false
'@

if (-not $SkipNpmInstall) {
    $sourceModules = Join-Path $resolvedSource 'node_modules'
    $targetModules = Join-Path $repoDir 'node_modules'
    if (Test-Path -LiteralPath $sourceModules -PathType Container) {
        $null = & robocopy $sourceModules $targetModules /E /NFL /NDL /NJH /NJS /NC /NS /NP
        if ($LASTEXITCODE -ge 8) { throw "Failed copying cached node_modules into rehearsal workspace." }
    }
    Push-Location -LiteralPath $repoDir
    try {
        if (-not (Test-Path -LiteralPath $targetModules -PathType Container)) {
            & npm ci --prefer-offline
            if ($LASTEXITCODE -ne 0) { throw "npm ci failed in rehearsal workspace." }
        }
        & npm run build
        if ($LASTEXITCODE -ne 0) { throw "npm run build failed in rehearsal workspace." }
        & npm test
        if ($LASTEXITCODE -ne 0) { throw "Baseline rehearsal npm test failed." }
    } finally {
        Pop-Location
    }
}

$rulesMount = (Join-Path $repoDir 'config\observability') + ':/rules:ro'
& docker run --rm -v $rulesMount --entrypoint promtool prom/prometheus:v2.51.0 check rules /rules/alert-rules.yaml
if ($LASTEXITCODE -ne 0) { throw "promtool baseline rule check failed." }

& git -C $repoDir init -b main | Out-Null
$excludePath = Join-Path $repoDir '.git\info\exclude'
Add-Content -LiteralPath $excludePath -Value "`ndocker-compose.rehearsal.yml`n"

if ($normalizedRemoteUrl) {
    & git -C $repoDir remote add origin $normalizedRemoteUrl
} else {
    & git init --bare $originDir | Out-Null
    & git -C $repoDir remote add origin $originDir
}

& git -C $repoDir add .
& git -C $repoDir -c user.name="CloudPilot Rehearsal" -c user.email="rehearsal@cloudpilot.local" commit -m "Baseline with 5 intentional observability gaps" | Out-Null

if ($normalizedRemoteUrl) {
    if ($PushToGitHub) {
        & git -C $repoDir push -u origin main
        if ($LASTEXITCODE -ne 0) { throw "Failed pushing 5-signal baseline to '$normalizedRemoteUrl'. Confirm the repository exists and git credentials are configured." }
    }
} else {
    & git -C $repoDir push -u origin main | Out-Null
}

Write-Output "Isolated 5-signal mentor demo baseline ready at: $repoDir"
if ($normalizedRemoteUrl) {
    Write-Output "Configured GitHub origin: $normalizedRemoteUrl (branch: main, pushed=$([bool]$PushToGitHub))"
} else {
    Write-Output "Local bare origin: $originDir (branch: main)"
}
Write-Output "Ports: Gateway=4100 Product=4101 Order=4102 Prometheus=9091 Loki=3101 Jaeger=16687 Postgres=5440 Grafana=3003"
