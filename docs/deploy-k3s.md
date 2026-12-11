# Deploying to k3s with Argo CD

The cluster is managed by GitOps: Argo CD watches this repository and applies whatever is on `main`. CI never runs `kubectl`. It builds an image, then commits the new tag to `deploy/k8s/overlays/dev`.

```
git push ──► GitHub Actions ──► test, validate manifests, build image ──► ghcr.io/…/ledger-api:<sha>
                                         │
                                         └─► commit "newTag: <sha>" to deploy/k8s/overlays/dev
                                                          │
             Argo CD (in cluster) ◄── watches main ───────┘
                  │  wave 0 config + Postgres → wave 1 migration Job → wave 2 Deployments (maxUnavailable 0)
                  ▼
   ingress-nginx ─► ledger-api ×N ─► PostgreSQL ◄─ ledger-worker ×N ─► partner webhooks
                         │                 ▲
                         │                 └── CronJob ledger-reconcile (02:00 Asia/Ho_Chi_Minh)
                         ▼
   Prometheus (ServiceMonitors, alerts) · Loki (logs via Alloy) · Grafana (dashboard) · Sentry (errors)
```

## 1. Install k3s without Traefik

ingress-nginx replaces Traefik, so the same rate-limit policies apply in Compose and in the cluster.

```bash
curl -sfL https://get.k3s.io | sh -s - --disable traefik
mkdir -p ~/.kube && sudo cat /etc/rancher/k3s/k3s.yaml > ~/.kube/config && chmod 600 ~/.kube/config
kubectl get nodes
```

## 2. Install Argo CD

```bash
kubectl create namespace argocd
kubectl apply -n argocd --server-side -f https://raw.githubusercontent.com/argoproj/argo-cd/stable/manifests/install.yaml
kubectl -n argocd rollout status deploy/argocd-server
kubectl -n argocd get secret argocd-initial-admin-secret -o jsonpath='{.data.password}' | base64 -d; echo
kubectl -n argocd port-forward svc/argocd-server 8443:443   # https://localhost:8443, user "admin"
```

## 3. Create the secrets (once, out of band)

Secrets never go into Git. For a real setup, use Sealed Secrets or External Secrets backed by AWS Secrets Manager.

```bash
kubectl create namespace ledger
PG_PASSWORD=$(openssl rand -hex 24)
API_KEY=$(openssl rand -hex 32)
kubectl -n ledger create secret generic ledger-postgres --from-literal=password="$PG_PASSWORD"
kubectl -n ledger create secret generic ledger-api-secrets \
  --from-literal=DATABASE_URL="postgres://ledger:${PG_PASSWORD}@postgres.ledger.svc:5432/ledger" \
  --from-literal=API_KEYS="$API_KEY" \
  --from-literal=SENTRY_DSN=""          # optional: paste a Sentry DSN to enable error reporting
echo "API key: $API_KEY"
```

If the GHCR package is private, also create an image pull secret and add it to the Deployments. Alternatively, make the package public.

## 4. Bootstrap everything from Git

```bash
kubectl apply -n argocd -f deploy/argocd/root.yaml
```

The root app creates the others in sync-wave order:

| Wave | App | What |
|---|---|---|
| 0 | `ingress-nginx`, `monitoring`, `loki` | Ingress controller, Prometheus with Alertmanager and Grafana, Loki |
| 1 | `alloy` | Ships pod logs to Loki |
| 10 | `ledger-dev` | Namespace, Postgres, migration hook, API, worker, CronJob, Ingress, NetworkPolicies, ServiceMonitors, alerts, dashboard |

```bash
kubectl -n argocd get applications          # wait for Synced / Healthy
kubectl -n ledger get pods
```

## 5. Use it

```bash
echo "127.0.0.1 ledger.local" | sudo tee -a /etc/hosts
kubectl -n ingress-nginx port-forward svc/ingress-nginx-controller 8080:80 &
curl -H "authorization: Bearer $API_KEY" -H 'host: ledger.local' localhost:8080/health
```

Grafana: `kubectl -n monitoring port-forward svc/monitoring-grafana 3000:80`. Then open the **Ledger API** dashboard. The admin password is in the `monitoring-grafana` secret.

Run reconciliation now, without waiting for 02:00:

```bash
kubectl -n ledger create job --from=cronjob/ledger-reconcile reconcile-manual
kubectl -n ledger logs -f job/reconcile-manual
```

## Rollback

Revert the image-tag commit on `main` (`git revert <commit>`) and Argo CD rolls back. Migrations are forward-only, so a schema change must stay compatible with the previous release for one deploy (expand, then contract).

## Alerts

Defined in `deploy/k8s/base/monitoring.yaml`:

| Alert | Fires when |
|---|---|
| `LedgerReconciliationFailed` | The latest run found a mismatch (critical) |
| `LedgerReconcileJobFailed` | The nightly Job itself failed (critical) |
| `LedgerHigh5xxRate` | More than 2% 5xx over 5 minutes |
| `LedgerSlowPostings` | p99 of `POST /transactions` above 500 ms for 10 minutes |
| `LedgerOutboxBacklog` | More than 1000 events not fanned out for 10 minutes (worker down?) |
| `LedgerDeadWebhooks` | Any delivery is dead for 15 minutes |

## Not verified yet

The manifests pass `npm run check:manifests` locally, and `kustomize build | kubeconform` in CI. The full bootstrap above has not yet been run end to end on a live k3s node. Helm chart versions in `deploy/argocd/apps/platform.yaml` are pinned and may need bumping to current releases.
