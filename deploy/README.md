# Cloud-Native Deployment Guide

The root [`Dockerfile`](../Dockerfile) packages both the built React SPA and the Express API into one non-root `node:24-alpine` container (`PORT=8080`, `tini`, structured JSON logs, `/api/health/live`, `/api/health/ready`). On every push to `main` (after copying [`deploy/github-docker-workflow.yml`](./github-docker-workflow.yml) to `.github/workflows/docker.yml` with `workflow` scope), GitHub Actions publishes:

```
ghcr.io/sarthakp129/fitforge:latest
```

## Required Environment Variables
| Variable | Purpose |
|---|---|
| `JWT_SECRET` | Strong random signing secret for `fitforge_session` cookies |
| `GROQ_API_KEY` | Primary low-latency AI (`qwen/qwen3.8-27b`, Whisper STT, Orpheus TTS) |
| `GEMINI_API_KEY` | Failover LLM, Live Voice ephemeral tokens, `gemini-embedding-001` |
| `GOOGLE_CLIENT_ID` | Google OAuth Web Client ID (add your deployed origin in Google Cloud Console) |
| `TRUST_PROXY_HOPS` | Set `1` behind any load balancer / ingress / AppSail / Cloud Run |
| `CORS_ORIGINS` | Comma-separated custom origins (optional for same-origin hosting) |
| `DEMO_ACCOUNT` | `true` only if you want `xyz@gmail.com / xyz` auto-seeded |
| `LOG_FORMAT` | `json` (default in production) for structured stdout logs |

## Run Anywhere

### Local Docker
```bash
docker build -t fitforge:local .
docker run --rm -p 8080:8080 --env-file .env -v fitforge-data:/app/data fitforge:local
```

### AWS (App Runner / ECS)
- Point App Runner or an ECS Fargate task at `ghcr.io/sarthakp129/fitforge:latest` (port `8080`), set env vars via Secrets Manager / SSM, and use `/api/health/ready` as the health check path.

### Azure (Container Apps)
```bash
az containerapp create --name fitforge --resource-group <rg> --environment <env> \
  --image ghcr.io/sarthakp129/fitforge:latest --target-port 8080 --ingress external
```

### GCP (Cloud Run)
```bash
gcloud run deploy fitforge --image ghcr.io/sarthakp129/fitforge:latest \
  --port 8080 --allow-unauthenticated
```

### Kubernetes
```bash
kubectl create secret generic fitforge-secrets --from-env-file=.env
kubectl apply -f deploy/k8s.yaml
```

### Zoho Catalyst AppSail
Continue using `npm run deploy:catalyst` (`scripts/deploy-catalyst.mjs`).

## Next Steps for Multi-Replica Scale
- Replace `node:sqlite` in `backend/src/db.js` with managed Postgres (`DATABASE_URL`, e.g., Neon/Supabase/RDS/Azure Postgres) so containers stay stateless and durable across redeploys.
- Back `rateLimit`, `aiCooldown`, `tokenBudget`, and AI/TTS caches with Redis (`REDIS_URL`) before running `replicas > 1`.
