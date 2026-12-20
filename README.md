# steady-workers

两个 Cloudflare Worker 的部署仓库：x402 与 checkout。全部文件位于仓库根目录。

## 文件说明

### x402 Worker

- `package.json` — x402 的包配置
- `index.js` — x402 入口
- `wrangler.toml` — x402 的 Wrangler 配置

### checkout Worker

- `worker.js` — checkout 入口
- `files-embedded.js` — checkout 内嵌文件
- `wrangler-checkout.toml` — checkout 的 Wrangler 配置（原名 wrangler.toml，为避免与 x402 同名冲突而改名）

## 构建与部署

### x402

```bash
npm install && npx wrangler deploy
```

### checkout

```bash
npx wrangler deploy -c wrangler-checkout.toml
```
## Workers Builds两个 Worker 已通过 Cloudflare Workers Builds 连接本仓库，推送到 `main` 分支会自动构建部署。
