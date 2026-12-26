# Botein 2.0 · 日化 OEM/ODM 多源情报与海外品牌开发工作台

> 产品定位：面向 **LANCCO 及北美家清/日化 OEM/ODM 工厂** 的多源异构情报引擎与单屏商机档案台，产品规格见 [agent_prd.md](agent_prd.md)。

## 核心架构亮点（v2.0 重构版）

1. **五层高信噪比异构数据源矩阵（Source Hub）**：
   - **零付费开箱底座**：
     - `SHOPIFY_STOREFRONT_PROBE`：直接解析独立站 `/products.json`、`/wp-json/wc/store/v1/products` 与 JSON-LD 评分，精准提取 4 类家清产品（洗衣凝珠、洗碗块、留香珠、洗衣片）包装粒数、单粒均价、断货（Out of Stock）信号，以及香氛/家居品牌跨界扩品机会（`A2_ADJACENT`）。
     - `EPA_USDA_REGISTRY`：直连美国 EPA Safer Choice 官方认证产品库，过滤工业清洁剂与跨国巨头，还原品牌法人抬头与合规资质。
     - `SPECIALTY_RETAIL_DIRECTORY`：直采 Grove Collaborative Sitemap 与主流精品环保渠道目录，捕获高支付力天然品牌与跨界品牌。
     - `USPTO_TRADEMARK_MONITOR`：直连 Class 003 商标公开检索，锁定上市前 3–6 个月正在注册洗涤/凝珠商标的新品牌找厂窗口。
     - `CUSTOMS_BOL_ENGINE`：支持 `.csv` / `.xlsx` 海关提单导入及同行发货人英文抬头逆向裂变，结合 PostgreSQL `pg_trgm` 自动模糊对齐至品牌实体并识别外贸中间商（`TRADING_CO`）。
   - **漏斗式按需商业增强层**（预算护栏可调，未配置 Key 时不影响免费底座运行）：
     - `DATAFORSEO_AMAZON`：Amazon US BSR 销量档位与近 90 天 1–3★ 差评痛点聚合（冷水不溶、爆珠漏液、受潮结块、童锁包装损坏）。
     - `APOLLO_PEOPLE_WATERFALL` + `MILLIONVERIFIER_VALIDATOR`：按公司人数动态锁定创始人/供应链负责人，拦截 `support@`/`help@` 客服邮箱，结合 MillionVerifier 与真实 DNS MX 核验可投递性。

2. **ICP 巨头门禁 + 四维可解释评分 + 痛点对治方案卡**：
   - 自动拦截跨国日化巨头及其子品牌（如 P&G `Tide` / `9 Elements`、Henkel `Persil`、Unilever `Seventh Generation`、SC Johnson、Clorox、Walmart/Costco/Amazon 自有品牌）。
   - 实时计算 0–100 四维得分（体量匹配 30 分 + 外包开放度 25 分 + 痛点/时机锐度 25 分 + 触达质量 20 分），自动配对 LANCCO 四大**痛点对治方案卡（Solution Cards）**与带事实引用胶囊的双通道（Email + LinkedIn）英文开发信草稿。

3. **单屏商机档案台 + 企业邮箱直发与退信/回复回流闭环**：
   - React + TypeScript 单屏四模块布局（**商机档案台**、**数据源**、**工厂方案 & 邮箱**、**转化与归因**），顶部常驻 **60 秒即时深挖栏**（输入域名 / Amazon 链接 / 品牌名即刻生成完整商机档案）。
   - 支持绑定成员个人企业邮箱（AES-256-GCM 加密保存 SMTP/IMAP 凭据）在商机档案上**人工拍板一键直发**，后台 IMAP 自动捕获硬退信（熔断进组织禁联黑名单）与客户回复，反哺统计每个数据源的真实转化 ROI。

## 增量获客与精准度验收

1. **增量采集（当前阶段）**：按工作区、来源和候选标识保存证据指纹。榜单按国家隔离，在选定排名范围内优先处理未见品牌；目录和事件根据上游本次返回的候选做差异比较。政府采购仅在本页处理完毕且任务成功后翻页。跳过相同证据不代表已穷尽上游。
2. **覆盖扩展（后续）**：根据新增达标率、失败率和实际成本评估市场与查询组合，再扩展多语言搜索。零新增不自动降低品类或归属门槛。
3. **存量监控**：重算时比较连续两个 90 天的到港样本，每段至少有两个不同到港日才展示。只有两段柜量都完整才比较 TEU；新见发货方需要在近期至少两个不同日期出现。变化只作核查线索，不证明已换厂，也不重复加分。
4. **官网寻源**：在现有官网扫描范围内优先检查供应商入口。英文第一人称寻源或询价须与目标品类同句并保留同域原文；仅计时机分，30 天后或重新核验未命中时失效。成交意向及报价期限仍需人工确认。

查看「数据源 → 最近采集日志」：新增品牌按实际新建并通过排除检查的品牌 ID 去重；其中达标仅统计评分后进入 `READY_FOR_BATTLE` 或 `HIGH_FIT_NEEDS_CONTACT` 的新品牌。更新按存量品牌计，重复、过滤、待处理及失败按记录计。首次升级需建立指纹，已有档案不算新增。相同输入在待处理清空后再次运行，应为零新增，变化记录可重新处理。上游搜索或拉榜本身仍可能收费。手动深挖不受候选去重限制。

## Docker 生产部署（内部团队推荐）

前置条件：Linux 服务器安装 Docker 与 Docker Compose 插件（无需宿主机安装 Node.js）。

```bash
# 1. 复制环境变量模板并生成生产密钥
cp -n .env.example .env
# 编辑 .env，务必修改以下两项：
#   POSTGRES_PASSWORD=<强密码>
#   BOTEIN_SECRET_KEY=$(openssl rand -hex 32)   # 生产环境强制校验，不可使用默认值
#   （如需局域网直连而非反代，可将 BOTEIN_BIND_ADDR 改为 0.0.0.0）

# 2. 一键构建并启动 PostgreSQL 16 + SearXNG + Botein 应用
docker compose up -d --build

# 3. 检查容器健康状态
docker compose ps
curl -s http://127.0.0.1:3187/api/v2/health
```

- **首次初始化与团队协作**：访问页面创建首位负责人（`OWNER`）账号后，可在「工厂 → 内部团队成员管理」新增成员（`MEMBER`/`OWNER`）、重置密码或停用离职成员；所有成员均可在「工厂 → 账号安全」自助修改登录密码。
- **HTTPS 反向代理**：如通过 Nginx/Caddy 对外提供 HTTPS，请透传 `X-Forwarded-Proto`、`X-Forwarded-For`，并将上传大小设为 `10m` 以上、读取超时设为 `180s`。
- **数据备份与恢复**（默认保留 14 天，可配 `crontab` 每日定时跑）：
  ```bash
  ./scripts/backup-db.sh                                   # 导出至 backups/botein-*.sql.gz
  ./scripts/restore-db.sh backups/botein-YYYYMMDDTHHMMSSZ.sql.gz
  ```
- **忘记负责人账号/密码（服务器应急找回）**：
  ```bash
  docker compose exec botein npm run auth:reset-owner -- --list                 # 查看已有账号与角色
  docker compose exec botein npm run auth:reset-owner -- <账号名> <新密码8位+>   # 重置密码并恢复 OWNER/启用态
  ```
- **滚动升级**：
  ```bash
  git pull && docker compose up -d --build
  ```

## CI/CD 推送自动部署（GitHub Actions）

仓库已内置完整的 CI/CD 流水线（[.github/workflows/deploy.yml](.github/workflows/deploy.yml) + [scripts/deploy-remote.sh](scripts/deploy-remote.sh)）：

1. **自动流程**：
   - 提交 PR 到 `main`：自动运行 TypeScript 检查、Vite 生产打包与 PostgreSQL 16 全量集成测试。
   - 推送代码到 `main`：先通过完整 CI 门禁，再自动 SSH 登录生产服务器完成 **部署前自动备份数据库 → 拉取精准 Commit（兼容私有仓库）→ BuildKit 增量构建 → 平滑重启 → 健康与前端页双检**；若构建或健康检查失败，自动回滚至上一健康镜像 `botein:rollback`。
2. **GitHub 仓库 Secrets 配置**（`Settings → Secrets and variables → Actions`）：
   - `SSH_HOST`：服务器公网 IP 或域名
   - `SSH_USER`：SSH 登录用户名（如 `root`）
   - `SSH_PRIVATE_KEY`（推荐）或 `SSH_PASSWORD`：二选一，流水线自动识别
   - `SSH_PORT`（可选，默认 `22`）
   - Variables（可选）：`DEPLOY_DIR`（默认 `/opt/botein`）、`DEPLOY_BRANCH`（默认 `main`）
3. **一键回滚**：
   - GitHub 页面：`Actions → CI/CD · Test & Auto-Deploy → Run workflow`，填入 `rollback_sha` 即可远程回滚。
   - 服务器本地：`./scripts/rollback.sh`（秒级切回上一版镜像）或 `./scripts/rollback.sh <commit_sha>`。

## 本地开发启动

环境要求：Node.js 22.13+、Docker（PostgreSQL 16）。

```bash
# 1. 仅启动数据库（可选加 searxng）
docker compose up -d postgres

# 2. 安装依赖并初始化本地环境
cp -n .env.example .env
npm install
npm run db:migrate

# 3. 分别启动后端热更新（3187）与 Vite 前端代理（5173）
npm run dev:server
npm run dev:web
```

## 存量商机评分复核

新版应用启动并完成数据库迁移后，先预览默认工作区的阶段变化和需重写的草稿数量：

```bash
npm run db:recalibrate -- --scores-only --dry-run
```

预览在事务内执行并回滚。确认结果并完成备份后，去掉 `--dry-run` 才会保存。保留 `--scores-only`：只更新待联系、待补联系人和观察中的商机，不清洗原始数据、不改已跟进或已排除的商机、不调用外部服务、不重写草稿。历史提单的柜量缺少可靠单位时不计入体量分；草稿引用失效时请在商机档案中重写并复核。

## 验证与测试

```bash
npm run build   # Vite 生产打包 + TypeScript 全仓严格类型检查
npm test        # 单元与 PostgreSQL 16 端到端集成测试
```

## 目录结构

```text
server/
  index.ts                   HTTP 服务与静态资源入口
  config.ts                  环境变量配置与 AES-256-GCM 凭据加密
  db/
    schema.sql               PostgreSQL 16 (pgcrypto + pg_trgm + JSONB) 14 张核心表
    pool.ts                  PostgreSQL 连接池与事务辅助
    migrate.ts               Schema 初始化与 LANCCO 默认工作区/方案卡/8 大连接器种子
  lib/
    ssrf.ts                  SSRF 防护网页抓取、HTML 元数据提取与限速排队 SearXNG 客户端
    entity-gate.ts           跨国巨头拦截、Shipper 分类、差评聚类与 pg_trgm 实体归一
    entity-resolver.ts       Clearbit + SearXNG 企业域名与 LinkedIn 解析
    scoring.ts               0–100 四维评分与工厂方案卡匹配引擎
    pitch.ts                 防幻觉双通道开发信与 LinkedIn 破冰短语生成校验
  connectors/
    shopify-probe.ts         Shopify/WooCommerce 结构化 SKU/价格/断货与独立站发现
    epa-usda.ts              EPA Safer Choice 官方家清合规名录采集
    specialty-retail.ts      Grove Collaborative Sitemap 与精品环保渠道发现
    uspto-trademark.ts       Trademarkia / Class 003 新商标监控
    customs-bol.ts           海关提单 CSV/XLSX 导入、同行逆向裂变与 ImportYeti 公开索引
    dataforseo.ts            DataForSEO Amazon 销量/90天差评聚合与月度预算护栏
    people-waterfall.ts      Apollo + LinkedIn 高管瀑布流与 MillionVerifier/MX 硬核验
  services/
    pipeline.ts              60秒即时深挖、连接器调度与数据源 ROI 归因聚合
    mail.ts                  SMTP 一键直发与 IMAP 硬退信/客户回复自动回流
    radar.ts                 后台增量雷达调度器
  routes/api.ts              REST API v2 路由
web/
  src/App.tsx                顶栏、60秒深挖入口与四视图路由
  src/components/
    AuthGate.tsx             首次负责人初始化与会话登录
    OpportunityDossier.tsx     商机队列、卷宗评分、证据链、SKU/提单/差评与开发信
    SourceHub.tsx            八大数据源配置、预算护栏、实时同步与提单上传裂变
    FactoryTwin.tsx          LANCCO 工厂家底、方案卡管理与企业邮箱 SMTP/IMAP 绑定
    PipelineAnalytics.tsx    销售漏斗、数据源 ROI 归因表与禁联黑名单
tests/
  botein-v2.test.ts          核心门禁、聚类、pg_trgm 实体合并、评分、禁联与 API 集成测试
```
