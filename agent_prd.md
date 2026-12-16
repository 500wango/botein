# Botein 2.0 — 产品需求与技术架构规格书（PRD v4.0）

**文档状态：** 已完成需求对齐（待确认后立即启动 v2 代码重构）  
**修订日期：** 2026-11-18  
**核心定位：** 面向 LANCCO 及日化/家清 OEM/ODM 工厂的**多源异构情报与高质量海外品牌开发引擎**  
**首发市场：** 北美市场（美国 `US` 为核心，顺带覆盖美加同站销售品牌 `CA`）  
**首发品类：** 家清核心四件套——洗衣凝珠（`LAUNDRY_PODS`）、洗碗凝珠/块（`DISHWASHER_TABLETS`）、留香珠（`SCENT_BOOSTERS`）、洗衣片（`LAUNDRY_SHEETS`）  
**技术底座：** Node.js 22 + TypeScript 服务端 · PostgreSQL 16（`JSONB` + `pg_trgm`）单一主存储 · React + TypeScript（Vite）单屏档案台前端

---

## 1. 重构背景与核心设计原则

### 1.1 为什么要推倒 v1（原 v3.1 PRD）重做？
对 v1 系统的真实运行数据复盘表明，旧设计陷入了**“重内部合规审批状态机、轻上游数据源质量”**的根本性误区：
1. **数据源枯竭且失真**：仅靠 4 条静态关键词查本地 SearXNG 并拉黑 Amazon/Walmart/Target/Reddit，每次只搜出十几个 SEO 头部老面孔（甚至将宝洁旗下 `$80B` 巨头 `Tide` 与 `$89` 微型网店混在一起推荐）。
2. **痛点信号自相矛盾**：定义了“漏液、结块、冷水不溶”事件类型，却只抓品牌自吹自擂的官网首页，导致真实产品缺陷信号为 `0`。
3. **关键人触达归零**：指望在面向消费者的 D2C 商城 HTML 里抠明文采购邮箱，实测有效决策人联系人为 `0`。
4. **反人性的自锁工作流**：机器采集结果一律判为 `UNVERIFIED` 并卡死在 `NEEDS_INFORMATION`，逼迫业务员跨 5 个页面点十几次核验弹窗才能发出一封信。

### 1.2 Botein 2.0 五大核心原则
1. **数据源决定上限（Source-First）**：商机质量来自交叉验证的**货架动销、近 90 天差评痛点、海关海运提单、官方配方合规名录与新申请商标**，而非通用网页摘要。
2. **漏斗式控费（Funnel Economics）**：月度外部 API 预算控制在 **$50–$200** 区间——先用免费高纯度结构化数据源完成种子发现与巨头/微商初筛（过滤 80% 噪音），仅对前 20% 高潜品牌按需调用付费差评与关键人解锁接口；**无付费 API Key 时，免费公开源 + 提单导入同样可独立跑通全闭环**。
3. **结构化事实自动采信（Zero-Bureaucracy Grounding）**：凡来自权威结构化接口的客观数据（Amazon 在售与销量档位、Shopify `/products.json`、EPA/USPTO 官方库、海关提单、SMTP 实测绿标邮箱）直接记为 `STRUCTURED_FACT`，废除 7 天机械过期锁与手工逐条点核验。
4. **单屏一键拍板（Battlecard UX）**：保留“对外发信必须经业务员人工拍板 + 服务端严禁编造工厂参数与虚假事实”的防幻觉底线，但将审阅与发信压缩在**单屏商机档案**内一键完成。
5. **真实触达回流校准数据源（Closed-Loop Attribution）**：支持绑定业务员企业邮箱（SMTP/IMAP 或 OAuth）一键直发并自动捕获**硬退信**与**客户回复**，反哺计算每一个数据源和切入角度的真实转化 ROI。

---

## 2. 目标客户画像（ICP）与买方分层策略

系统围绕**双核买方画像 + 传统进口大买家补充**构建发现与评分逻辑，并执行严格的自动一票否决过滤：

| 买方层级 | 画像定义 | 典型特征与规模区间 | 核心破冰切入点（对应 LANCCO 能力） |
|---|---|---|---|
| **A1 核心猎物：成长型原生日化品牌** | 在北美线上（Amazon / D2C）或精品渠道已售家清四件套的独立品牌（如 Clean People、Laundry Sauce、Dirty Labs 类） | 团队 10–200 人；Amazon 月销 `1,000–50,000` 袋或独立站月访客 `20k–1M`；轻资产无自建化工厂 | ① **质量痛点对治**（冷水残留胶膜、漏液、受潮结块、童锁拉链坏）；<br>② **源头直供降本**（提单显示现从外贸公司拿货）；<br>③ **单腔升级多腔 / 断货快反二供**；<br>④ **交叉扩品**（已卖凝珠推洗碗块/留香珠，或卖洗衣片推凝珠） |
| **A2 高毛利猎物：跨界扩品品牌** | 香氛蜡烛/扩香（如 Hotel Collection）、母婴洗护、宠物清洁、环保家居、精品酒店用品品牌 | 已有高溢价品牌认知与现成渠道，尚未上凝珠或刚试水单款家居洗护周边 | **20,000 粒低门槛 ODM 现成成熟配方快反包**：无需自建日化研发团队，25–30 天快速推出品牌定制香氛凝珠/留香珠 |
| **B 类补充猎物：进口分销商与商超自有品牌** | 海关提单高频进口日化洗涤品的北美分销商、区域连锁超市、无塑补充装（Refill）连锁渠道 | 海运提单年进口 ≥ 2 TEU，或拥有多门店/B2B 分销网络 | **20M+ 粒/月规模化产能 + 美规认证齐备（EPA/ISO/SDS）+ 阶梯大宗报价** |
| **自动排除：跨国巨头 (`EXCLUDED_GIANT`)** | P&G（Tide/Gain/Cascade）、Henkel（Persil/All）、Unilever（Seventh Generation）、Church & Dwight、SC Johnson、Reckitt、Clorox 等及其控股子品牌 | 全球员工 > 1,000 人或隶属已知 FMCG 跨国集团图谱，拥有庞大自建工厂体系 | **系统在入库阶段自动拦截，绝不推入商机池** |
| **自动挂起：微商/僵尸店 (`BELOW_MOQ`)** | 一件代发微店、停更僵尸独立站、纯内容导购博客 | Amazon 月销 < 200 且独立站月访客 < 3,000、无海运记录、无新商标、非成熟跨界品牌 | **不消耗付费联系人额度，归入低优观察池，不干扰日常档案台** |

---

## 3. 五层异构数据源架构（核心规格）

彻底重做数据源层，将原系统名存实亡的 `sources` 表升级为**可插拔、可调度、可统计转化率的真实数据源连接器引擎（Source Connector Engine）**。

### 3.1 首发数据源与商业 API 矩阵

#### 第一层：免费高纯度结构化公开数据源（零 API Key 开箱即用底座）
1. **Shopify 独立站结构化商品与评论探针（`SHOPIFY_STOREFRONT_PROBE`）**
   - **采集机制**：直接读取公开 `/products.json`、`/collections/all/products.json` 与 `/sitemap_products_1.xml`；自动识别并读取站内公开评论组件接口（Judge.me、Okendo、Yotpo、Stamped 公开 Widget JSON）。
   - **提取字段**：精确 SKU 列表、袋装粒数（`32ct / 42ct / 64ct`）、精确美元售价与**单粒均价（Price per Pod）**、腔体/香型/环保宣称、实时库存状态（`available: false` 断货信号）、站内近期 1–3 星差评原文。
2. **精品零售渠道品牌名录采集器（`SPECIALTY_RETAIL_DIRECTORY`）**
   - **覆盖渠道**：**Grove Collaborative**、**Thrive Market**（北美最大线上天然日化与环保家居垂直平台）及公开清洁与香氛品牌索引页。
   - **核心价值**：一次性同时捕获 **A1 天然家清独立品牌**与 **A2 高端香氛/母婴跨界品牌**，能进驻上述渠道的品牌 100% 具备真实履约体量。
3. **美国官方合规与生物基认证名录同步器（`EPA_USDA_REGISTRY`）**
   - **覆盖数据源**：**EPA Safer Choice** 官方已获证清洁产品与企业公开数据表、**USDA BioPreferred** 家居清洁注册名录。
   - **提取字段**：品牌名称、母公司法定名称、获证品类（洗衣/洗碗/织物护理）、合作生产类型（自有 vs 贴牌登记）、认证年份。
4. **USPTO 美国商标局第 003 类新申请监控器（`USPTO_TRADEMARK_MONITOR`）**
   - **覆盖数据源**：USPTO 公开商标检索与周度公告数据（Nice Class 003，筛选商品服务描述含 `laundry detergent pods / pacs / sheets / dishwasher tablets / scent boosters` 且申请基础含 `1B Intent-to-Use` 或新近 `1A`）。
   - **核心价值**：在产品正式上架前 **3–6 个月**锁定正在筹备新品、急需寻找 OEM/ODM 打样定配方的品牌方。
5. **本地 SearXNG 辅助解析器（`SEARXNG_ENTITY_RESOLVER`）**
   - **角色降级与重定位**：不再作为盲目搜品牌的唯一入口，专门负责免费的**实体补全**——给定 EPA 企业名、USPTO 申请人或海关提单收货人 LLC，自动检索定位其官方独立站域名与 LinkedIn 公司主页。

#### 第二层：海关海运提单与同行供应链底牌数据源（双轨制）
6. **北美海运提单对齐与同行裂变引擎（`CUSTOMS_BOL_ENGINE`）**
   - **轨道 A（标准海关表一键导入与逆向裂变）**：支持直接上传从腾道、外贸邦、ImportYeti、Panjiva 等导出的 `.csv` / `.xlsx` 提单文件（支持按 HS 编码 `3402.50 / 3402.20 / 3402.90` 导出的美国收货人表，或**按国内同行工厂/外贸公司英文抬头导出的买家清单**）。字段映射模板自动记忆。
   - **轨道 B（公开海运提单索引补充）**：对已入池的高潜品牌，通过 SERP / 公开提单摘要索引自动探查其是否存在美国海运进口记录、最近到港时间与发货人性质（源头工厂 vs `Trading / Import & Export Co.` 外贸中间商）。
   - **预留接口**：保留标准商业提单 API Adapter 接口，后续可无缝挂载付费贸易流 API。

#### 第三层：DataForSEO 商业一账通增强数据源（按需漏斗调用）
7. **Amazon US 货架榜单与差评痛点连接器（`DATAFORSEO_AMAZON`）**
   - **榜单与体量发现**：拉取 Amazon US `Laundry Detergent Pacs & Tablets`、`Dishwasher Detergent`、`In-Wash Scent Boosters`、`Laundry Detergent Sheets` 类目的 BSR `#15–#500` 商品与店铺，提取 `bought_past_month`（月销量档位）、售价、评分、评论总数、发货方（FBA / AMZ / 3P）。
   - **近 90 天差评痛点聚类**：仅对通过 ICP 门禁的候选品牌主力 ASIN，按需拉取最新 50–100 条 `1★–3★` 评论，量化统计六大代工痛点占比：
     - `DISSOLUTION_FAILURE`（冷水不溶、残留胶膜/白斑）
     - `LEAKAGE`（运输爆珠、袋内漏液）
     - `CLUMPING`（高温高湿粘连结块）
     - `PACKAGING_DAMAGE`（儿童安全锁难开/拉链脱落/袋体破损）
     - `PERFORMANCE_ODOR`（去污力弱、留香淡或异味）
     - `STOCKOUT_DELAY`（断货、发货慢）
8. **域名体量与高管索引补充（`DATAFORSEO_SERP_TRAFFIC`）**
   - 估算独立站自然搜索流量规模（辅助剔除僵尸微店），并通过精准 `site:linkedin.com/in` SERP 语法预提取品牌核心团队名单与职位。

#### 第四层：关键决策人瀑布流与邮箱硬核验数据源（仅对达标商机扣费）
9. **B2B 角色动态寻址连接器（`APOLLO_PEOPLE_WATERFALL`）**
   - **仅对综合初评 ≥ 55 分的合格 ICP 品牌触发**，按企业人数动态锁定角色优先级：
     - 小型及新锐品牌（`< 30 人`）：`Founder` / `Co-Founder` / `CEO` / `COO` / `Owner`
     - 成长期中型品牌（`30–300 人`）：`VP of Operations` / `Head of Supply Chain` / `Director of Sourcing` / `Procurement Manager` / `Director of Product Development` / `Packaging Manager`
     - B 类进口分销商：`Purchasing Director` / `Import Manager` / `Category Buyer`
10. **SMTP/MX 邮箱投递硬核验器（`MILLIONVERIFIER_VALIDATOR`）**
    - 对所有解锁邮箱执行实时投递核验，输出严格状态：`DELIVERABLE`（绿标直发）、`CATCH_ALL`（黄标受控发送）、`INVALID / DISPOSABLE`（硬拦截废弃）。
    - 自动识别并降级 `support@`、`help@`、`customerservice@`、`returns@` 等 C 端客服信箱为 `CS_BLOCKED`，严禁用于代工开发信首触达；若品牌仅有高管 LinkedIn 而无有效邮箱，标记为 `LINKEDIN_ONLY` 并生成社媒破冰话术。

### 3.2 跨数据源实体归一（Entity Resolution）规则
系统以统一的 `brands` 实体为中心，通过以下多级指纹自动合并多源异构记录（不阻塞流水线）：
1. **一级强等价键（自动合并）**：规范化主域名（`normalized_domain`，剔除 `www.` / `shop.` 等常见商城前缀）完全一致，或 Amazon Brand Store 绑定的官网一致。
2. **二级法人抬头对齐（自动高置信关联）**：对海关提单 `consignee_name`、EPA/USPTO `company_name` 剥离公司后缀（`LLC, Inc., Corp, Co., Ltd, Brands, Holdings`）后，结合地址州份与 PostgreSQL `pg_trgm` 三元组相似度（阈值 `≥ 0.88`）或辅助域名解析命中同一官网时自动合并，并保留全部别名（`brand_aliases`）。
3. **疑似同名软提示（非阻塞）**：相似度介于 `0.70–0.88` 且域名不同时，保留独立记录并在商机档案顶部提示“疑似关联抬头，可一键合并”，绝不锁死商机流转。

---

## 4. 四维商机质量评分（0–100）与工厂方案卡匹配

### 4.1 工厂能力数字化：从“静态表单”升级为“痛点对治方案卡（Factory Solution Cards）”
除保存工厂基础资质（名称、网站、目标市场、禁入市场、有效期内认证如 ISO22716 /GMPC / EPA / SDS）外，系统引入结构化 **Solution Cards**，将 LANCCO 产线优势直接映射给上游市场信号：

| 方案卡编码 | 方案卡名称（LANCCO 默认预置模板，可编辑新增） | 适用起订量与交期 | 自动触发配对的上游商机信号 |
|---|---|---|---|
| `SOL_COLD_MULTICHAMBER` | 多腔冷水速溶凝珠方案（如 LunaSquare 四腔 `<15°C` 速溶水溶膜） | 现成配方 20k 粒 / 定制 50k 粒 · 25–30 天 | 命中 `DISSOLUTION_FAILURE` 差评簇，或在售产品仍为传统单腔凝珠/洗衣片需升级差异化卖点 |
| `SOL_BARRIER_POUCH` | 高阻隔防潮抗压 + 儿童安全锁软袋/盒装方案 | 50k 粒起 · 28–35 天 | 命中 `LEAKAGE`、`CLUMPING` 或 `PACKAGING_DAMAGE` 差评簇 |
| `SOL_ODM_TURNKEY` | 20,000 粒现成配方极速扩品包（香氛/天然温和 ODM） | 20k 粒试单 · 20–30 天 | 命中 **A2 跨界扩品品牌**、**USPTO 新申请第 003 类商标**，或已售凝珠需快速扩充洗碗块/留香珠 |
| `SOL_DIRECT_CAPACITY` | 20M+ 粒/月源头大厂直供与旺季备份产能 | 常规 200k / 大宗 500k+ · 28–45 天 | 海关提单显示现从**外贸中间商（Trading Co.）**采购、进口柜量近期激增，或主力 SKU 出现 `STOCKOUT_DELAY` 断货 |

### 4.2 四维可解释评分模型（满分 100 分）
每条商机实时计算总分 `total_score` 及四个子维度得分明细，业务员在界面上可查看每一分的加减依据：

1. **维度一：体量与起订量匹配度 `icp_fit_score`（0–30 分）**
   - 命中日化跨国集团图谱或员工 > 1,000 人 → **一票否决（标记 `EXCLUDED_GIANT`，总分归零）**
   - Amazon 月销估算 `1,000–50,000` 袋，或海关年进口 `2–30 TEU`，或独立站月自然流量 `≥ 15,000` 且 SKU 矩阵完整 → **24–30 分**
   - 入驻 Grove / Thrive 等精品渠道，或属于成熟 A2 香氛/家居跨界品牌（客单价高、匹配 2 万粒 ODM 试单） → **20–26 分**
   - USPTO 新注册第 003 类商标的真实企业主体 → **18–22 分**
   - 全渠道体量低于 MOQ 下限 → **0–5 分（标记 `BELOW_MOQ`）**
2. **维度二：供应链外包开放度 `supply_openness_score`（0–25 分）**
   - 海关提单证实正从亚洲外贸公司（Trading Co.）进口洗涤成品 → **25 分（极高切入价值）**
   - 海关提单证实正从海外同行工厂进口洗涤成品 → **22 分（二供/升级切入）**
   - A2 非日化制造背景品牌（香氛/家居/母婴，100% 需找代工） → **20 分**
   - 轻资产 D2C 独立品牌（无自建工厂迹象） → **15 分**
   - 披露拥有北美大型自有生产基地 → **0–3 分**
3. **维度三：破冰痛点与时机锐度 `timing_signal_score`（0–25 分）**
   - 近 90 天主力 SKU 出现显著质量/包装差评簇（同类缺陷 ≥ 3 条且占比突出，附买家原话） → **+18~25 分**
   - 核心在售 SKU 当前断货（Out of Stock）或近期海关柜量异动 → **+18~22 分**
   - 近 90 天新申请第 003 类相关商标，或存量品牌存在明确四件套交叉扩品缺口 → **+15~20 分**
   - 仅静态在售、无近期痛点或动态事件 → **5 分**
4. **维度四：关键决策人可达性 `reachability_score`（0–20 分）**
   - 锁定匹配职能决策人（创始人 / 供应链 / 运营 / 产品开发）且邮箱 `DELIVERABLE` → **20 分**
   - 锁定匹配职能决策人且邮箱为 `CATCH_ALL` + 附带明确 LinkedIn 主页 → **14 分**
   - 锁定匹配职能决策人 LinkedIn 主页（`LINKEDIN_ONLY`）或真实 `wholesale@/partnerships@` 商务邮箱 → **10 分**
   - 无任何有效决策人渠道 → **0 分**

**队列流转门槛：**
- `total_score ≥ 65` 且 `reachability_score ≥ 10` → 自动进入**【今日精选商机队列 `READY_FOR_BATTLE`】**并预生成破冰信草稿；
- `total_score ≥ 55` 但暂缺关键人 → 自动触发联系人瀑布流补全，若仍无渠道则归入**【高潜待补联队列 `HIGH_FIT_NEEDS_CONTACT`】**；
- 一票否决或低分记录 → 静默留存底库备查，不打扰业务员工作台。

---

## 5. 双引擎工作流与外发回流闭环

### 5.1 后台持续增量雷达 + 60 秒即时深挖
1. **引擎 A：后台持续增量雷达（Scheduled Source Radar）**
   - 独立后台进程按各数据源最优频率自动增量拉取（如：每日检测高潜池库存断货与新提单导入；每周同步 USPTO 新商标、EPA 更新、精品渠道目录与 Amazon 类目异动），自动完成实体归一、ICP 过滤、差评聚类、评分更新与高分草稿预生成。
   - 严格遵守工作区月度与单日 API 预算上限（`budget_guard`），达到阈值优雅暂停付费增强步，绝不超支。
2. **引擎 B：单品牌 / 名录 60 秒即时深挖（Instant Deep-Dive）**
   - 业务员在展会上看到某品牌、收到名片或拿到同行客户表时，只需在顶部快捷栏输入**一个官网域名 / 一个 Amazon ASIN 链接**（或拖入一份海关提单 Excel/CSV），系统立即并发探查该目标的 Shopify 商品结构、Amazon 销量与差评、提单匹配、关键人邮箱及对治方案卡，**60 秒内直接弹出一张完整商机档案**。

### 5.2 防幻觉草稿生成与多通道触达执行
1. **双角度、严引用破冰信生成**
   - 每张达标商机档案由模型生成简洁买手风英文邮件（严格控制在 **75–115 词**，拒绝群发腔 `Dear Sir/Madam` 和长篇大论工厂简介），同步若存在 LinkedIn 链接则附带一条 **300 字符以内的 LinkedIn Connect 破冰短语**。
   - **硬性防幻觉校验**：正文中引用的品牌商品名、包装规格、价格、差评痛点现象必须来自该品牌 `STRUCTURED_FACT` 或 `AGGREGATED_SIGNAL`；引用的起订量、腔体工艺、交期与认证必须严格匹配绑定的 **Factory Solution Card** 与未过期认证记录。校验不通过自动重写或标黄提示。
2. **单屏一键“批准并发送”与回流归因**
   - 业务员支持在设置页配置个人外贸企业邮箱（标准 SMTP + IMAP 加密托管，同时保留“仅复制文本到剪贴板”兜底按钮）。
   - 在商机档案上，业务员可直接微调正文并点击 **【批准并立即发送】**：
     - 系统直接通过业务员绑定邮箱投递，自动写入 `EMAIL_SENT` 活动并创建跟进提醒（如 4 天未回提醒第 2 触点跟进）；
     - 后台 IMAP 轻量轮询器根据 `Message-ID` / `In-Reply-To` 自动识别两类关键回流事件：
       1. **硬退信（Hard Bounce / DSN）**：自动将该邮箱标为 `BOUNCED` 加入组织级禁联表（`suppression_list`），并扣减对应联系人数据源的准确率统计；
       2. **客户真实回复（Reply Detected）**：自动推进商机阶段至 `REPLIED`，高亮提醒业务员接手跟进（辅助分类正向询盘 / 索样 / 婉拒 / 退订，命中退订词自动加入禁联表），并将正向转化归因回该商机的**首发发现数据源 + 核心痛点信号类型**。

---

## 6. PostgreSQL 16 (v2) 核心数据模型规格

全面抛弃旧版 35 张繁琐锁表与手写 PG 协议转译层，使用标准 `pg` 连接池与 PostgreSQL 16 原生 `JSONB`、`UUID`、`pg_trgm` 扩展，收敛为 **14 张高内聚核心表**：

```sql
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
```

| 序号 | 表名 | 核心职责与关键字段设计 |
|---|---|---|
| 1 | `workspaces` | 工作区与预算护栏：`id`, `name`, `slug`, `supported_markets` (`['US','CA']`), `supported_categories`, `monthly_api_budget_usd`, `spent_this_month_usd` |
| 2 | `users` | 团队成员与权限：`id`, `workspace_id`, `email`, `username`, `password_hash`, `role` (`OWNER` / `MEMBER`), `status` |
| 3 | `factory_profiles` | 工厂基础家底与合规资质：`workspace_id`, `factory_name`, `website`, `monthly_capacity_pods`, `prohibited_markets`, `certifications` (`JSONB` 含证书号与到期日) |
| 4 | `factory_solution_cards` | **痛点对治方案卡**：`id`, `workspace_id`, `code`, `title`, `target_categories`, `target_signal_types`, `moq_quantity`, `moq_unit`, `lead_time_days`, `key_specs` (`JSONB` 卖点参数), `active` |
| 5 | `source_connectors` | **真实数据源连接器配置与健康度**：`id`, `workspace_id`, `connector_type` (`SHOPIFY_PROBE`, `SPECIALTY_RETAIL`, `EPA_USDA`, `USPTO_TM`, `CUSTOMS_BOL`, `DATAFORSEO_AMAZON`, `APOLLO_PEOPLE`, `MILLIONVERIFIER`), `enabled`, `credentials_enc`, `schedule_cron`, `config` (`JSONB`), `stats` (`JSONB` 累计发现/合格/回复统计) |
| 6 | `source_sync_runs` | 数据源采集与即时深挖运行记录：`id`, `workspace_id`, `connector_id`, `trigger_mode` (`RADAR` / `DEEP_DIVE` / `IMPORT`), `status`, `metrics` (`JSONB` 新增品牌/更新信号/API花费), `error_log`, `started_at`, `finished_at` |
| 7 | `brands` | **核心品牌主实体**：`id`, `workspace_id`, `canonical_name`, `normalized_domain` (可空，如纯未建站新商标), `aliases` (`TEXT[]` + GIN `pg_trgm` 索引，存 LLC 抬头/Amazon 店名), `parent_company`, `icp_segment` (`A1_NATIVE` / `A2_ADJACENT` / `B_DISTRIBUTOR` / `EXCLUDED_GIANT` / `BELOW_MOQ`), `hq_country`, `estimated_monthly_units`, `estimated_monthly_traffic`, `amazon_store_url`, `linkedin_url`, `discovery_sources` (`TEXT[]` 归因列表) |
| 8 | `brand_skus` | 结构化货架商品矩阵：`id`, `workspace_id`, `brand_id`, `channel` (`SHOPIFY` / `AMAZON` / `RETAIL`), `external_sku_id` (如 ASIN 或 Variant ID), `category`, `title`, `pack_count`, `price_usd`, `price_per_unit`, `chamber_type`, `packaging_format`, `monthly_bought_badge`, `bsr_rank`, `in_stock`, `product_url`, `raw_attributes` (`JSONB`), `observed_at` |
| 9 | `customs_shipments` | 海关海运提单明细：`id`, `workspace_id`, `brand_id` (对齐后关联), `consignee_raw`, `shipper_raw`, `shipper_type` (`FACTORY` / `TRADING_CO` / `UNKNOWN`), `shipper_country`, `hs_code`, `product_desc`, `teu_count`, `weight_kg`, `arrival_date`, `source_ref` |
| 10 | `commercial_signals` | **结构化商机证据与量化信号**：`id`, `workspace_id`, `brand_id`, `sku_id`, `signal_type` (`DISSOLUTION_FAILURE`, `LEAKAGE`, `CLUMPING`, `PACKAGING_DAMAGE`, `STOCKOUT_DELAY`, `TRADEMARK_FILING`, `TRADING_CO_IMPORTER`, `CATEGORY_GAP`, `EPA_CERTIFIED` 等), `trust_tier` (`STRUCTURED_FACT` / `AGGREGATED_SIGNAL` / `INFERRED_HYPOTHESIS`), `severity_score`, `sample_size`, `summary`, `verbatim_quotes` (`JSONB` 附原帖链接与时间), `source_connector_type`, `observed_at` |
| 11 | `contacts` | 关键决策人目录：`id`, `workspace_id`, `brand_id`, `full_name`, `job_title`, `seniority_role` (`FOUNDER`, `OPS_SUPPLY_CHAIN`, `SOURCING`, `PRODUCT_DEV`, `BUYER`, `GENERIC_FALLBACK`), `email`, `deliverability` (`DELIVERABLE`, `CATCH_ALL`, `INVALID`, `CS_BLOCKED`, `UNCHECKED`), `linkedin_url`, `source_provider`, `verified_at` |
| 12 | `opportunities` | **商机档案主对象**：`id`, `workspace_id`, `brand_id`, `primary_category`, `matched_solution_card_id`, `total_score` (0–100), `score_breakdown` (`JSONB` 四维得分与解释), `status` (`READY_FOR_BATTLE`, `HIGH_FIT_NEEDS_CONTACT`, `APPROVED_SENT`, `REPLIED`, `MEETING`, `SAMPLE`, `QUOTATION`, `WON`, `LOST`, `DISQUALIFIED`), `disqualify_reason`, `assigned_to`, `primary_source_attribution` |
| 13 | `outreach_messages` | 破冰草稿与真实收发记录：`id`, `workspace_id`, `opportunity_id`, `contact_id`, `step_number` (1/2/3), `channel` (`EMAIL` / `LINKEDIN`), `subject`, `body`, `fact_citations` (`JSONB` 绑定 `signal_id` 与 `solution_card` 字段), `status` (`DRAFT`, `SENT`, `BOUNCED`, `REPLIED`), `smtp_message_id`, `reply_sentiment`, `reply_snippet`, `approved_by`, `sent_at`, `replied_at` |
| 14 | `mail_accounts` & `suppression_list` | 成员发信邮箱绑定（加密保存 SMTP/IMAP 凭据）与组织级禁联黑名单（硬退信、退订、手工拉黑邮箱/域名永久拦截） |

---

## 7. 前端信息架构与单屏“商机档案”设计

废弃旧版零散的 8 大导航与十余个嵌套弹窗，React + TypeScript 前端精简为 **4 个主视图 + 1 个全局即时深挖栏**：

### 顶部常驻：全局 60 秒深挖栏（Quick Deep-Dive Bar）
- 任意页面顶部可直接粘贴 `品牌官网 URL` / `Amazon 产品链接`，或点击 `导入海关提单/同行买家表 (.csv/.xlsx)`，实时显示采集进度条并在完成后直接打开该品牌的商机档案。

### 视图 1：商机档案台（Battlecard Inbox —— 默认首页）
采用高效率**左列表（32% 宽度）+ 右单屏商机档案（68% 宽度）**分栏布局，支持键盘快捷键（`J/K` 上下切换商机、`E` 编辑草稿、`Cmd+Enter` 批准发送、`X` 排除）：
- **左侧筛选列表**：按 `总分排序` | `买方类型 (A1在售 / A2跨界 / B类进口商)` | `核心信号 (差评痛点 / 提单中间商 / 新商标 / 断货)` | `品类四件套` 极速过滤；每张小卡片直观展示总分徽章、品牌名、月销估算与主痛点标签。
- **右侧单屏商机档案（零弹窗全闭环）**：
  1. **客户底牌横幅**：品牌名、官网/Amazon 链接、ICP 标签（如 `A1 成长型日化 · 估算 ~6,000 袋/月`）、四维得分胶囊（悬停看加分明细）。
  2. **双栏核心证据区**：
     - **货架与痛点卡**：主力 SKU 单粒均价、包装腔体规格 + 高亮信号（如 `近90天 54 条差评中 18 条投诉冷水洗衣胶膜残留`，内嵌 2–3 条可展开买家原话与原链接）；
     - **供应链与合规卡**：海关海运提单透视（发货人抬头、是否贸易商、柜量、最近到港日）、EPA/USDA 认证状态、USPTO 新商标动态。
  3. **决策人选择条**：列出已解锁的高管（姓名、职位、LinkedIn 图标、`DELIVERABLE` 绿标邮箱），一键切换收件人。
  4. **对治方案与外发编辑器**：显示自动命中的【工厂方案卡】（可下拉切换），下方直接是可编辑的英文邮件主题/正文（带高亮事实引用胶囊）与 LinkedIn 破冰短语切换页签。
  5. **底部一步执行栏**：
     - 主按钮：**`批准并通过企业邮箱发送`**（未绑邮箱时显示 `批准并复制全文`）
     - 次按钮：**`加入跟进序列`** | **`排除此品牌`**（下拉选择：`跨国巨头/自建厂`、`体量低于MOQ`、`品类不相关`——点击后自动写入排除库并校准规则）。

### 视图 2：数据源中心（Source Hub）
- 卡片化管理 10 个内置数据源连接器的开关、API Key 加密配置、预算用量进度条、立即同步按钮、最近采集日志，以及**数据源漏斗归因表**（对比每个数据源的：`发现品牌数 → 达标商机数 → 发送数 → 正向回复率 → 退信率`）。

### 视图 3：工厂方案与家底（Factory Twin & Solution Cards）
- 管理工厂基础能力、合规证书到期预警，以及可视化增删改查 **痛点对治方案卡（Solution Cards）** 和个人发信企业邮箱绑定测试。

### 视图 4：转化跟进看板（Pipeline & Replies）
- 集中处理已收到客户回复（`REPLIED`）、待发第 2/3 轮跟进（`FOLLOW_UP_DUE`）、寄样（`SAMPLE`）与报价（`QUOTATION`）的活跃商机，并展示团队周度开发漏斗。

---

## 8. 分阶段实施路线图与验收门禁

### Phase 1：干净底座重建 + 零成本四大公开数据源 + 提单引擎（立竿见影产出高质量种子）
- 搭建全新 TypeScript + PostgreSQL 16（`pg_trgm` + `JSONB`）工程骨架与 14 张 v2 核心表，清理旧版双库转译与冗余状态机包袱。
- 实现并跑通 **5 个零付费 Key 即可独立工作的真实数据源**：
  1. `SHOPIFY_STOREFRONT_PROBE`（`/products.json` + Judge.me/Okendo/Yotpo 评论解析）
  2. `SPECIALTY_RETAIL_DIRECTORY`（Grove / Thrive 等精品渠道品牌与跨界品牌发现）
  3. `EPA_USDA_REGISTRY`（官方合规日化品牌同步）
  4. `USPTO_TRADEMARK_MONITOR`（第 003 类新申请商标抓取）
  5. `CUSTOMS_BOL_ENGINE`（海关提单 `.csv/.xlsx` 导入、同行发货人逆向买家提取 + `pg_trgm` 品牌实体自动对齐）
- 上线 **FMCG 跨国巨头母公司黑名单与微商门禁过滤器** + **60 秒单品牌即时深挖接口**。
- **Phase 1 验收标准**：在未填付费 Key 情况下，真实拉出 ≥ 50 家北美有效家清/跨界独立品牌，`Tide / Persil / Seventh Generation` 等巨头自动拦截率 100%，成功提取真实 SKU 单粒定价与站内评论/合规/提单结构化信号。

### Phase 2：DataForSEO + Apollo/MillionVerifier 商业漏斗接入 + 四维评分与防幻觉草稿
- 接入 `DATAFORSEO_AMAZON`（BSR `#15–#500` 榜单、月销档位、近 90 天 1–3★ 差评痛点聚合）与流量/高管 SERP 补充。
- 接入 `APOLLO_PEOPLE_WATERFALL` + `MILLIONVERIFIER_VALIDATOR`（按公司规模锁定创始人/供应链负责人 + SMTP 硬核验 + 客服邮箱拦截）。
- 实现 **0–100 四维可解释评分引擎**、**Factory Solution Cards 自动配对**及**严格防幻觉双通道破冰草稿生成器**。
- **Phase 2 验收标准**：`READY_FOR_BATTLE` 队列商机 100% 具备量化切入理由与匹配的工厂方案卡，头部商机决策人可触达率（绿标邮箱或明确高管 LinkedIn）≥ 75%，草稿零虚构参数。

### Phase 3：React 单屏档案台 UI + 企业邮箱直发与退信/回复回流飞轮
- 构建 React + TypeScript（Vite）四大核心视图（单屏商机档案、顶部 60 秒深挖栏、数据源中心、工厂方案卡与转化看板）。
- 接入成员企业邮箱 SMTP 直发与 IMAP 退信/回复自动回流检测，跑通**“一键批准直发 → 自动捕获回复/退信 → 数据源 ROI 归因报表”**完整飞轮，并补齐端到端自动化集成测试。
- **Phase 3 验收标准**：业务员从点开一条高分商机到完成核对并真实发出开发信，全流程单屏操作耗时 **< 45 秒**。
