# Jasna-LTX 资源库 (1:1 独立复刻与自动同步版)

本工程是 `https://ltxlib.dpdns.org/` 的 1:1 复刻：沿用原版前端资源、SSR 访问路由与加密接口协议，同时使用自己的完整目录数据自动同步更新。

---

## 访问方式（与原版一致）

| 路径 | 说明 |
| --- | --- |
| `/` | SSR 首页（作品列表、热门女优侧栏） |
| `/?actor=<女优名>` | SSR 女优作品合集页 |
| `/movie/<番号>` | SSR 作品详情页（如 `/movie/ADN-041`），不存在时返回 404 |
| `/playlist` | SSR 片单广场；`/playlist?id=<id>` 为客户端片单页 |
| `/?q=...&genre=...&sort=...` 等 | SPA 外壳，前端通过加密接口 `/api/items/query` 检索 |
| `/index.html` | 纯 SPA 外壳（与原版相同） |
| `/sitemap.xml`、`/robots.txt` | 动态站点地图与抓取规则 |
| `/api/*` | 与原版一致的 ECDH + HKDF + AES-GCM 加密响应协议，以及评论、投稿、状态等接口 |

页面路由与组件来自原版站点资源（`assets/`、`ssr/`）；站点仅去掉了 Cloudflare 统计脚本与人机验证，其余行为一致。

---

## 目录结构

```
my-ltx-hub/
├── index.html                  # 原版 SPA 外壳（/index.html 静态兜底）
├── 404.html                    # 原版风格 404 页
├── assets/                     # 原版前端 JS/CSS 资源
├── ssr/
│   ├── shell.html              # 原版 SPA 外壳模板
│   └── ssr.css                 # 原版首屏 SSR 样式
├── functions/
│   ├── [[path]].js             # SSR 路由（/、/movie/*、/playlist、/sitemap.xml 等）
│   ├── _lib/
│   │   ├── catalog.js          # 目录加载、筛选、排序、内存索引
│   │   └── ssr.js              # 首页/女优/详情/片单/404 的 SSR 模板
│   └── api/
│       ├── [[path]].js         # 加密协议与评论/投稿/状态等 API
│       └── img.js              # 图片代理（allowlist）
├── data/
│   ├── movies.json             # 同步得到的完整原始库
│   └── catalog.json            # 构建脚本生成的站点运行时精简目录
├── scripts/
│   ├── sync_daily.py           # 上游完整库同步
│   └── build_catalog.py        # movies.json -> catalog.json
├── _routes.json / _headers     # Cloudflare Pages 路由与缓存头
├── wrangler.toml               # Cloudflare Pages 配置
└── .github/workflows/auto-sync.yml
```

---

## 上线步骤（Cloudflare Pages）

1. 把本仓库推送到 GitHub。
2. 在 Cloudflare 控制台创建 Pages 项目并连接该仓库。
3. 框架预设选 `None`，构建输出目录填 `.`，保存并部署。
4. 如使用 KV（评论 / 投稿 / 反馈），在 Pages 项目设置中绑定名为 `LTX_KV` 的 KV 命名空间。
5. 如需开启人机验证，配置环境变量 `TURNSTILE_SITE_KEY` 与 `TURNSTILE_SECRET`；不配置时与当前克隆一样直接放行。

## 自动同步

- `.github/workflows/auto-sync.yml` 每 6 小时运行一次：`sync_daily.py` 更新 `data/movies.json`，随后 `build_catalog.py` 生成 `data/catalog.json` 并提交，Cloudflare Pages 自动部署。
- 本地手动更新数据后执行：

```bash
python scripts/sync_daily.py
python scripts/build_catalog.py
```
