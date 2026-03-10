# gateway-shift

> A hands-on lab documenting the migration from NGINX to Kong API Gateway on Kubernetes, implementing JWT authentication, rate limiting, and observability — mirroring a production AWS EKS architecture at local scale.

---

## What This Lab Covers

This project walks through two phases:

- **Phase 1** — Deploy a Node.js REST API behind NGINX as a reverse proxy on Kubernetes
- **Phase 2** — Migrate from NGINX to Kong API Gateway, adding JWT authentication, rate limiting, and Prometheus/Grafana metrics

Every concept practiced here maps directly to a production AWS EKS deployment with Kong, ALB, ACM, and ElastiCache.

---

## Architecture

### Phase 1 — NGINX
```
Browser / curl
      │
      ▼
NGINX (reverse proxy, basic rate limiting)
      │
      ▼
mini-api (Node.js — /health, /products, /orders)
```

### Phase 2 — Kong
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

---

## Project Structure
```
gateway-shift/
├── app/
│   ├── index.js          ← Node.js Express API (3 endpoints)
│   ├── package.json
│   └── Dockerfile
└── k8s/
    ├── 01-app.yaml               ← mini-api Deployment + ClusterIP Service
    ├── 02-nginx.yaml             ← NGINX ConfigMap + Deployment + NodePort
    ├── kong-config.yaml          ← Kong declarative config (routes, plugins, consumers)
    ├── kong-values.yaml          ← Helm values for Kong installation
    ├── kong-metrics-service.yaml ← Exposes Kong metrics port 8100
    └── kong-servicemonitor.yaml  ← Tells Prometheus to scrape Kong
```

---

## API Endpoints

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/health` | None | Health check |
| GET | `/products` | None | List products (rate limited: 30/min) |
| GET | `/products/:id` | None | Get single product |
| POST | `/orders` | JWT (Phase 2) | Create order |

---

## Prerequisites

- [minikube](https://minikube.sigs.k8s.io/docs/start/) v1.32+
- [kubectl](https://kubernetes.io/docs/tasks/tools/)
- [Helm](https://helm.sh/docs/intro/install/) v3+
- [Docker Desktop](https://www.docker.com/products/docker-desktop/)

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
Invoke-WebRequest -Uri http://127.0.0.1:<PORT>/health | Select-Object -ExpandProperty Content

# Products
Invoke-WebRequest -Uri http://127.0.0.1:<PORT>/products | Select-Object -ExpandProperty Content

# Orders — succeeds with NO token (Phase 1 weakness)
Invoke-WebRequest -Uri http://127.0.0.1:<PORT>/orders -Method POST -ContentType "application/json" -Body '{"productId": 1, "quantity": 2}' | Select-Object -ExpandProperty Content
```

> ⚠️ Notice `"consumer": "anonymous"` — anyone can place an order. This is the gap Kong fixes.

---

## Phase 2 — Kong Migration

### 1. Add Helm repos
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
# Should return 401 — no token
Invoke-WebRequest -Uri http://127.0.0.1:<PORT>/orders -Method POST -ContentType "application/json" -Body '{"productId": 1, "quantity": 2}'

# Generate JWT token
$header = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes('{"alg":"HS256","typ":"JWT"}')).TrimEnd('=').Replace('+','-').Replace('/','_')
$expiry = [int][double]::Parse((Get-Date -UFormat %s)) + 3600
$payload = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes("{`"iss`":`"test-user-key`",`"exp`":$expiry}")).TrimEnd('=').Replace('+','-').Replace('/','_')
$secret = [System.Text.Encoding]::UTF8.GetBytes("test-user-secret-12345")
$hmac = New-Object System.Security.Cryptography.HMACSHA256
$hmac.Key = $secret
$signature = [Convert]::ToBase64String($hmac.ComputeHash([System.Text.Encoding]::UTF8.GetBytes("$header.$payload"))).TrimEnd('=').Replace('+','-').Replace('/','_')
$JWT = "$header.$payload.$signature"

# Should return 201 with consumer identity
Invoke-WebRequest -Uri http://127.0.0.1:<PORT>/orders -Method POST -ContentType "application/json" -Headers @{"Authorization" = "Bearer $JWT"} -Body '{"productId": 1, "quantity": 2}' | Select-Object -ExpandProperty Content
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

## NGINX vs Kong Comparison

| Feature | Phase 1 NGINX | Phase 2 Kong |
|---------|--------------|--------------|
| Reverse proxy | ✅ | ✅ |
| Rate limiting | ⚠️ Basic IP only | ✅ Per-consumer, per-route |
| JWT Authentication | ❌ | ✅ |
| Consumer identity | ❌ Always anonymous | ✅ Injected per request |
| Metrics/Observability | ❌ Access logs only | ✅ Prometheus + Grafana |
| Config changes | ❌ Requires pod restart | ✅ Dynamic via Admin API |
| Plugin ecosystem | ❌ | ✅ 60+ plugins |

---

## Production Mapping (AWS EKS)

| This Lab | AWS Production |
|----------|---------------|
| minikube | Amazon EKS |
| minikube service tunnel | AWS ALB + ACM certificate |
| Kong DB-less mode | Kong Hybrid mode (CP + DP) |
| kubectl port-forward Admin API | VPN → bastion → port-forward |
| JWT secret in kong-config.yaml | AWS Secrets Manager + External Secrets Operator |
| Rate limiting `policy: local` | Rate limiting `policy: redis` + ElastiCache |
| kong-servicemonitor.yaml | Same — kube-prometheus-stack on EKS |
| Grafana NodePort | Grafana behind internal ALB |
