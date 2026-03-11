# gateway-shift

> A hands-on lab documenting the migration from NGINX to Kong API Gateway on Kubernetes, implementing JWT authentication, rate limiting, observability, and SSL/TLS termination — mirroring a production AWS EKS architecture at local scale.

---

## What This Lab Covers

This project walks through five phases:

- **Phase 1** — Deploy a Node.js REST API behind NGINX as a reverse proxy on Kubernetes
- **Phase 2** — Migrate from NGINX to Kong API Gateway, adding JWT authentication and rate limiting
- **Phase 3** — Add Prometheus + Grafana observability with the official Kong dashboard
- **Phase 4** — Two-tier gateway: NGINX as edge proxy in front of Kong
- **Phase 5** — SSL/TLS termination at NGINX with self-signed certificate and HTTP → HTTPS redirect

Every concept practiced here maps directly to a production AWS EKS deployment with Kong, ALB, ACM, and ElastiCache.

---

## Architecture

### Phase 1 — NGINX only
```
Browser / curl
      │
      ▼
NGINX (reverse proxy, basic rate limiting)
      │
      ▼
mini-api (Node.js — /health, /products, /orders)
```

### Phase 2 — Kong only
```
Browser / curl
      │
      ▼
Kong Gateway (JWT auth, rate limiting, metrics)
      │
      ├── JWT plugin      → blocks /orders without valid token
      ├── Rate limiting   → 429 after 30 req/min on /products
      └── Prometheus      → metrics scraped every 15s
      │
      ▼
mini-api (same app, zero changes)

      ↕

Prometheus → Grafana (Kong official dashboard)
```

### Phase 4 — Two-tier: NGINX + Kong
```
Browser / curl
      │
      ▼
NGINX (edge proxy — connection handling, header forwarding)
      │
      ▼
Kong Gateway (JWT auth, rate limiting, routing, plugins)
      │
      ▼
mini-api (Node.js — untouched throughout all phases)

      ↕

Prometheus → Grafana
```

### Phase 5 — SSL/TLS termination
```
Browser / curl (HTTPS)
      │
      ▼
NGINX :443 (SSL termination — decrypts TLS here)
      │  plain HTTP internally
      │  X-Forwarded-Proto: https
      ▼
Kong (JWT auth, rate limiting, plugins)
      │
      ▼
mini-api

HTTP :80 → 301 redirect → HTTPS :443
```

---

## Why Two Tiers? (Phase 4 & 5)

| Layer | Role | Responsibility |
|---|---|---|
| **NGINX** | Edge proxy | SSL termination, HTTP→HTTPS redirect, connection handling, X-Real-IP forwarding |
| **Kong** | API Gateway | JWT validation, rate limiting, consumer identity, plugin enforcement |

This mirrors how AWS ALB + Kong work together in production — ALB handles SSL termination and raw traffic, Kong handles API intelligence. Clean separation of concerns.

---

## Project Structure
```
gateway-shift/
├── app/
│   ├── index.js                  ← Node.js Express API (3 endpoints)
│   ├── package.json
│   └── Dockerfile
└── k8s/
    ├── 01-app.yaml               ← mini-api Deployment + ClusterIP Service
    ├── 02-nginx.yaml             ← NGINX ConfigMap + Deployment + NodePort
    │                               Phase 1: proxies to mini-api
    │                               Phase 4: proxies to Kong
    │                               Phase 5: adds SSL/TLS termination
    ├── certs/
    │   ├── nginx.crt             ← Self-signed certificate (not committed to git)
    │   └── nginx.key             ← Private key (not committed to git)
    ├── kong-config.yaml          ← Kong declarative config (routes, plugins, consumers)
    ├── kong-values.yaml          ← Helm values for Kong installation
    ├── kong-metrics-service.yaml ← Exposes Kong metrics port 8100
    └── kong-servicemonitor.yaml  ← Tells Prometheus to scrape Kong
```

> ⚠️ Add `k8s/certs/` to `.gitignore` — never commit private keys to version control.

---

## API Endpoints

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/health` | None | Health check |
| GET | `/products` | None | List products (rate limited: 30/min) |
| GET | `/products/:id` | None | Get single product |
| POST | `/orders` | JWT (Phase 2+) | Create order |

---

## Prerequisites

- [minikube](https://minikube.sigs.k8s.io/docs/start/) v1.32+
- [kubectl](https://kubernetes.io/docs/tasks/tools/)
- [Helm](https://helm.sh/docs/intro/install/) v3+
- [Docker Desktop](https://www.docker.com/products/docker-desktop/)
- [OpenSSL](https://www.openssl.org/) (for Phase 5)

---

## Phase 1 — NGINX Setup

### 1. Start minikube
```powershell
minikube start --cpus=4 --memory=6144 --driver=docker --kubernetes-version=v1.29.0
```

### 2. Create namespace
```powershell
kubectl create namespace mini-app-nginx-kong
```

### 3. Load app image into minikube
```powershell
docker build -t mini-api:latest ./app/
minikube image load mini-api:latest
```

### 4. Deploy app and NGINX
```powershell
kubectl apply -f k8s/01-app.yaml
kubectl apply -f k8s/02-nginx.yaml
```

### 5. Access and test
```powershell
minikube service nginx-gateway -n mini-app-nginx-kong --url
```
```powershell
# Health check
Invoke-WebRequest -Uri http://127.0.0.1:<PORT>/health -UseBasicParsing | Select-Object -ExpandProperty Content

# Products
Invoke-WebRequest -Uri http://127.0.0.1:<PORT>/products -UseBasicParsing | Select-Object -ExpandProperty Content

# Orders — succeeds with NO token (Phase 1 weakness)
Invoke-WebRequest -Uri http://127.0.0.1:<PORT>/orders -Method POST -ContentType "application/json" -Body '{"productId": 1, "quantity": 2}' -UseBasicParsing | Select-Object -ExpandProperty Content
```

> ⚠️ Notice `"consumer": "anonymous"` — anyone can place an order with zero authentication. This is the gap Kong fixes in Phase 2.

---

## Phase 2 — Kong Migration

### 1. Add Kong Helm repo
```powershell
helm repo add kong https://charts.konghq.com
helm repo update
```

### 2. Create namespace and apply config
```powershell
kubectl create namespace kong
kubectl apply -f k8s/kong-config.yaml
```

### 3. Install Kong
```powershell
helm install kong kong/kong --namespace kong --values k8s/kong-values.yaml
```

### 4. Access Kong proxy
```powershell
minikube service kong-kong-proxy -n kong --url
```

### 5. Test JWT protection
```powershell
# Should return 401 — Kong blocks unauthenticated requests
Invoke-WebRequest -Uri http://127.0.0.1:<PORT>/orders -Method POST -ContentType "application/json" -Body '{"productId": 1, "quantity": 2}' -UseBasicParsing | Select-Object -ExpandProperty Content
```

### 6. Generate JWT token and test authenticated access
```powershell
$header = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes('{"alg":"HS256","typ":"JWT"}')).TrimEnd('=').Replace('+','-').Replace('/','_')
$expiry = [int][double]::Parse((Get-Date -UFormat %s)) + 3600
$payload = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes("{`"iss`":`"test-user-key`",`"exp`":$expiry}")).TrimEnd('=').Replace('+','-').Replace('/','_')
$secret = [System.Text.Encoding]::UTF8.GetBytes("test-user-secret-12345")
$hmac = New-Object System.Security.Cryptography.HMACSHA256
$hmac.Key = $secret
$signature = [Convert]::ToBase64String($hmac.ComputeHash([System.Text.Encoding]::UTF8.GetBytes("$header.$payload"))).TrimEnd('=').Replace('+','-').Replace('/','_')
$JWT = "$header.$payload.$signature"

# Should return 201 with consumer identity injected by Kong
Invoke-WebRequest -Uri http://127.0.0.1:<PORT>/orders -Method POST -ContentType "application/json" -Headers @{"Authorization" = "Bearer $JWT"} -Body '{"productId": 1, "quantity": 2}' -UseBasicParsing | Select-Object -ExpandProperty Content
```

### 7. Test rate limiting
```powershell
# Triggers 429 after 30 requests
1..35 | ForEach-Object { try { $r = Invoke-WebRequest -Uri http://127.0.0.1:<PORT>/products -UseBasicParsing; "Request $_ : $($r.StatusCode)" } catch { "Request $_ : $($_.Exception.Response.StatusCode.value__)" } }
```

---

## Phase 3 — Prometheus + Grafana

### 1. Install kube-prometheus-stack
```powershell
helm repo add prometheus-community https://prometheus-community.github.io/helm-charts
helm repo update
kubectl create namespace monitoring

helm install kube-prometheus-stack prometheus-community/kube-prometheus-stack `
  --namespace monitoring `
  --set grafana.adminPassword=admin123 `
  --set grafana.service.type=NodePort `
  --set grafana.service.nodePort=30030 `
  --set prometheus.prometheusSpec.retention=12h `
  --set alertmanager.enabled=false
```

### 2. Apply metrics service and ServiceMonitor
```powershell
kubectl apply -f k8s/kong-metrics-service.yaml
kubectl apply -f k8s/kong-servicemonitor.yaml
```

### 3. Access Grafana
```powershell
minikube service kube-prometheus-stack-grafana -n monitoring --url
```
Login: `admin` / `admin123`

### 4. Import Kong dashboard
- Go to **Dashboards → New → Import**
- Enter ID: `7424`
- Set datasource: **Prometheus**
- Click **Import**

---

## Phase 4 — Two-Tier Gateway: NGINX as Edge Proxy in Front of Kong

### What changes
Only the NGINX upstream target changes — from pointing to `mini-api` directly to pointing to `kong-kong-proxy` instead. Kong remains unchanged.
```nginx
# Before (Phase 1)
upstream mini_api {
  server mini-api.mini-app-nginx-kong.svc.cluster.local:80;
}

# After (Phase 4)
upstream kong_gateway {
  server kong-kong-proxy.kong.svc.cluster.local:80;
}
```

### Apply the update
```powershell
kubectl apply -f k8s/02-nginx.yaml
kubectl rollout restart deployment/nginx-gateway -n mini-app-nginx-kong
```

### Test the full two-tier flow
```powershell
minikube service nginx-gateway -n mini-app-nginx-kong --url
```
```powershell
# Health — NGINX → Kong → mini-api
Invoke-WebRequest -Uri http://127.0.0.1:<PORT>/health -UseBasicParsing | Select-Object -ExpandProperty Content

# Orders without token — NGINX → Kong → 401
Invoke-WebRequest -Uri http://127.0.0.1:<PORT>/orders -Method POST -ContentType "application/json" -Body '{"productId": 1, "quantity": 2}' -UseBasicParsing | Select-Object -ExpandProperty Content

# Orders with token — NGINX → Kong → mini-api → 201
Invoke-WebRequest -Uri http://127.0.0.1:<PORT>/orders -Method POST -ContentType "application/json" -Headers @{"Authorization" = "Bearer $JWT"} -Body '{"productId": 1, "quantity": 2}' -UseBasicParsing | Select-Object -ExpandProperty Content
```

---

## Phase 5 — SSL/TLS Termination

### 1. Generate self-signed certificate
```powershell
mkdir k8s\certs

openssl req -x509 -nodes -days 365 -newkey rsa:2048 `
  -keyout k8s\certs\nginx.key `
  -out k8s\certs\nginx.crt `
  -subj "/CN=mini-api.local/O=gateway-shift/C=TN"
```

### 2. Create Kubernetes TLS secret
```powershell
kubectl create secret tls nginx-tls `
  --cert=k8s\certs\nginx.crt `
  --key=k8s\certs\nginx.key `
  -n mini-app-nginx-kong
```

### 3. Apply updated NGINX config
```powershell
kubectl apply -f k8s/02-nginx.yaml
kubectl rollout restart deployment/nginx-gateway -n mini-app-nginx-kong
```

### 4. Access and test
```powershell
minikube service nginx-gateway -n mini-app-nginx-kong --url
# First URL = HTTP (port 30080)
# Second URL = HTTPS (port 30443)
```
```powershell
# HTTP → HTTPS redirect (expect 301)
Invoke-WebRequest -Uri http://127.0.0.1:<HTTP_PORT>/health -UseBasicParsing -MaximumRedirection 0

# HTTPS health check
curl.exe -k https://127.0.0.1:<HTTPS_PORT>/health

# HTTPS orders without token (expect 401)
curl.exe -k -X POST https://127.0.0.1:<HTTPS_PORT>/orders -H "Content-Type: application/json" -d "{`"productId`": 1, `"quantity`": 2}"

# HTTPS orders with JWT (expect 201)
curl.exe -k -X POST https://127.0.0.1:<HTTPS_PORT>/orders -H "Content-Type: application/json" -H "Authorization: Bearer $JWT" -d "{`"productId`": 1, `"quantity`": 2}"
```

---

## Feature Comparison Across Phases

| Feature | Ph1 NGINX | Ph2 Kong | Ph3 | Ph4 Two-Tier | Ph5 SSL |
|---------|-----------|----------|-----|--------------|---------|
| Reverse proxy | ✅ | ✅ | ✅ | ✅ | ✅ |
| Rate limiting | ⚠️ IP only | ✅ Per-consumer | ✅ | ✅ | ✅ |
| JWT Authentication | ❌ | ✅ | ✅ | ✅ | ✅ |
| Consumer identity | ❌ | ✅ | ✅ | ✅ | ✅ |
| Metrics/Observability | ❌ | ✅ | ✅ | ✅ | ✅ |
| Edge connection handling | ✅ | ❌ | ❌ | ✅ | ✅ |
| SSL/TLS termination | ❌ | ❌ | ❌ | ❌ | ✅ |
| HTTP → HTTPS redirect | ❌ | ❌ | ❌ | ❌ | ✅ |

---

## Production Mapping (AWS EKS)

| This Lab | AWS Production |
|----------|---------------|
| minikube | Amazon EKS |
| NGINX (Phase 4 & 5) | AWS ALB — SSL termination, DDoS mitigation |
| Self-signed certificate | AWS ACM — free, auto-renewing certificates |
| minikube service tunnel | AWS ALB + ACM certificate |
| Kong DB-less mode | Kong Hybrid mode (CP + DP) |
| kubectl port-forward Admin API | VPN → bastion → port-forward |
| JWT secret in kong-config.yaml | AWS Secrets Manager + External Secrets Operator |
| Rate limiting `policy: local` | Rate limiting `policy: redis` + ElastiCache |
| kong-servicemonitor.yaml | Same — kube-prometheus-stack on EKS |
| Grafana NodePort | Grafana behind internal ALB |
| `k8s/certs/` (local files) | ACM — no files, AWS manages everything |