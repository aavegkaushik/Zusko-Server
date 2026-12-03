# Zusko Rider Backend Deployment Guide (EC2 + PM2 + Nginx)

## 1. Pre-Deployment Migration

Run the safe compatibility & index migration script once against production MongoDB before reloading workers:

```bash
cd /var/www/zusko-server
node scripts/migrateRiderCompatibility.js --dry-run
node scripts/migrateRiderCompatibility.js
```

## 2. Install New Dependencies & Reload PM2

On **Zusko Server (`api.zusko.in`)**:
```bash
cd /var/www/zusko-server
npm install --production
pm2 reload ecosystem.config.cjs --update-env
```

On **Zusko Vendor Backend (`admin-api.zusko.in`)**:
```bash
cd /var/www/zusko-vendor-backend
npm install --production
pm2 reload ecosystem.config.cjs --update-env
```

> **Note on Socket.IO + PM2 Cluster**: `ecosystem.config.cjs` uses cluster mode on `Zusko Server`. While single-instance PM2 or sticky-session Nginx `ip_hash` works immediately without Redis, when scaling to multiple worker processes behind Socket.IO without sticky sessions, configure `@socket.io/redis-adapter` + Redis Pub/Sub or set Nginx upstream `ip_hash`!

## 3. Nginx Reverse Proxy Configuration (`api.zusko.in`)

Ensure WebSocket upgrade headers, real client IP forwarding, and cookie passthrough are enabled:

```nginx
upstream zusko_api {
    ip_hash; # Required for multi-worker Socket.IO sticky handshakes without Redis adapter
    server 127.0.0.1:5000;
    keepalive 64;
}

server {
    listen 443 ssl http2;
    server_name api.zusko.in;

    # Preserve raw body and WebSocket upgrades
    location /socket.io/ {
        proxy_pass http://zusko_api;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 86400s;
    }

    location / {
        proxy_pass http://zusko_api;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 60s;
    }
}
```

## 4. Verification Smoke Checks

1. `curl https://api.zusko.in/health` -> returns `status: "healthy"`, `services.socketIo.initialized: true`.
2. `curl https://admin-api.zusko.in/health` -> returns healthy.
3. Verify Razorpay webhook delivery in Razorpay Dashboard test trigger returns HTTP `200`.
