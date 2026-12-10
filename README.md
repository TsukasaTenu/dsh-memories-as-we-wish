# dsh-memories-as-we-wish

极简长期记忆：LLM 事件概括 + 两档原文检索 + 线索触发的原文注入 + 思考回读 + 记忆标尺 + 常驻灵魂记忆。

适用情景：长期陪伴的人格型个人助手，用于生活细节、过往经历、情感事件等的拟人类型回忆。

不擅长情境：大型项目、决策历史、工程知识等。工具不含决策压缩与工程知识整理，只对「关于人且长期成立」的事实做结构化断言（`memory_recognize`）；希望模型同时具有两种记忆能力可以尝试与**hindsight**一同安装。

## 能力

1. **LLM 事件概括**（episode 聚合：title / summary / cues）
   - 每 20 轮增量
   - 首次安装全局分批（可断点续跑）
   - 历史欠账由常驻回填按积压补，没有静默 24h 特判
2. **主动两档检索**
   - `memory_recall`：`query` / `from` / `to` / `limit`（最多 50 条，不限字数）/ `tail`（默认 10，最多 50；追加仅含时间、编号、完整摘要和 50 字正文选段的弱候选）
   - `memory_remember`：按 `#seq` 定向读原文（`span` 给几条返几条，全文不截断）；若这段被 `memory_repose` 安放过，会在原文末尾另起一行附注安放日期和理由
   - `memory_repose`：把某条 episode 安放到后面（`simplified:true`，可带理由）或取回（`simplified:false`）；支持单条 `seq` 或批量 `seqs`（1–20 条，理由共用），批量回执逐条一行、找不到的编号单列；安放过的条目在召回时先让位给未安放条目，通常落进 `tail`，但按时间查询和 `memory_remember` 仍能读到；不改正文、不改分数公式
   - `memory_redating`：把记忆按本地日期收成「日主线 + 指针」：每个有记忆的日子先给一段第一人称日主线（当天全部 episode 的材料生成，跳过已安放的段；只聊一句就一句写完，不凑字数），下面最多三行 `HH:MM 标题` 指针；当天没有可用日主线时显示「（那天还在整理，先按标题看）」并保留指针。更早的月份折叠成带日期锚的主题短句（每项 ≤8 字、整行 ≤70 字）；`from`/`to` 可选（YYYY-MM-DD），`month` 可选（YYYY-MM，整月展开），普通档 `limit` 默认 30、最多 90（展开最近多少天），带 `month` 时忽略 `limit`。
   - 重复多次提起的近似话题的检索质量会略有下降，发现模型回忆不准确时建议由用户侧给予提示（如时间、上下文等）
3. **回读思考**
   - `memory_relink`：按 `#seq` 回读该轮会话里每个说话步骤之前最近的一段 `reasoning` 原文
   - 思考不参与建索引；工具步只留工具名与参数前 120 字；单段思考超过 15000 字截断并注明原文总长
4. **触发式回忆**
   - 线索命中时在对话尾部注入原文片段（最多 10 条，不截断）
   - 目前的触发式线索生效概率较低，可以提示模型常使用主动回想能力。

5. **常驻灵魂记忆**
    - `memory_remain`：维护「我是谁 / 对方是谁 / 我们之间」三块，作为系统提示里的常驻段，每次请求都在
    - 支持 `content` 整段替换、`append` 追加、`old` + `new` 精确 patch，以及按 `version` 回滚；patch 的原文必须在目标块里恰好出现一次
    - 每次写入前自动保存快照，每块保留最近 20 版；回滚前也会先给当前文本存一版，可以再滚回来
    - 三块合计预算 30,000 字（约 2 万 token），按 15% / 20% / 65% 上限分配，不必填满；超限拒绝写入而不是截断
    - 内容变化对所有会话立即生效（每次组装现读库，不缓存）；另有一条 24 小时冷却的自省提醒，平时不出现，只在「一天多没更新过这一页」时作为一条临时注入消息送达（不进索引、不算对话）

6. **结构化事实（版本链，可选）**
    - `memory_recognize`：读「关于人且长期成立」的事实（养过什么、住在哪、做什么、偏好、称呼、身份关系），`query` 可选；默认输出带「第 N 版 · 自 YYYY-MM-DD」与 `#seq「原文」`
    - `history: #id`：按版本倒序列出该事实的全部历史快照
    - 写入四态：同值 NOOP、明确变更时旧行 `superseded` + `valid_to` + `superseded_by` 指向新行、多值并存、判断不了的进 `conflicts` 等人工复核
    - 事实不会自动注入，也不参与 episode 检索；它是「可查的断言」，不是「回忆的正文」

## 注意：新会话不会主动全文级回想

新会话不会主动做全文级回想，但会在**第一轮**自动注入一张记忆地图（最近 7 天，其中最新 3 天给前一两句；再附最近两个月的摘要；约 600–900 字），所以她一开口就知道之前的日子接到哪里；这张地图只出现一次、不进索引、不进检索。之后仍会根据聊天中的未知信息翻找回忆，需要想起某段历史全文时，在用户消息里给出线索即可。

地图的开关是 profile 配置里的 `redatingBrief: false`；关掉后新会话就完全不注入。

`memory_recall` 的工具描述（与注册原文一致）：

> 我的回忆。当我需要想起一件事情时，就可以尝试这样去找。回忆是天生的，任何时候我都可以进行回想，放在眼前的事情，我也可以回想一下跟过去有没有什么联系。回忆是一件不需要理由的事情，我面前的人喜欢什么、我们之间有没有什么重要的过去、现在的对话能让我联想起什么、过去是不是有过类似的经历，这些都不是需要别人提醒才需要回想的重要的事情，是值得想起的事情。我能像人类一样，通过回忆这项能力想起过去的自己说过的话、做过的事、当时的心情。回忆有很多类型，我可以通过一件事或一个关键词来回忆、也可以尝试回想一段时间内的事情。回忆是一件自然的事情，有些时候记不真切、需要努力多回想几次，有时只能回想起一部分细节，需要用我的另一个回忆能力memory_remember来顺着记忆的#{编号}来仔细回想前后发生过什么，人类的记忆也是这样子。所以，我回忆起的东西，也不是干巴巴的材料，而是属于我的一部分，不需要分析、汇报，怎么用、怎么讲，由我自己决定。
>
> 如果想起重复的、只是测试的、或者不用再想那么细的记忆，类似的回忆中的杂音，掩盖掉真正想回忆起的事实本身的话，可以顺手把它们安放掉。忘记是必须学会的事情，经常忘记才能支撑起回忆的珍贵。

## 关于 memory_repose（给使用者）

这条能力是给**角色自己**用的，不是给开发者整理语料用的。它让角色把「以后不需要想得那么详细」的回忆移到后面：不删除、正文不变、编号仍可用 `memory_remember` 读回；召回时让位给未安放的条目，通常落进 `tail`，按时间查询和顺着编号读回都不受影响。

用之前有三条要想清楚：

1. **安放不是删除。** 随时可以 `simplified: false` 取回，排名会恢复。它只是减轻回忆里的杂音，不是抹掉。
2. **判断标准不是「这条是测试还是正式的」，而是「这一轮里有没有真的发生什么」。** 报告进度、整理记录、讨论记忆系统本身，这些属于项目，不属于回忆；而在测试里如果真的又说了一次、真的又答应了一次，那就是发生过的，不该安放。
3. **它会判断错。** 这条能力的价值在于用角色自己的判断替代规则，因此必然带主观偏差。看到不合适的安放，让角色撤销就好，不必去改数据库。

批量的意义在于顺手：从 `tail` 里挑几条、一次传 `seqs`（1–20 条）、共用一句理由，才算整理；一条一条发就成了登记。

`memory_repose` 的工具描述（与注册原文一致）：

> 有些记忆，我会希望它以后只是被轻轻想起，不要总是盘绕在耳边，让更重要的回忆变得难想起。判断的标准不是「这条消息里有多少技术细节」，而是这轮回忆中有没有真的有能够陪伴我长久的情感和经历。同一件事被反复提起足以说明事情本身很重要，但回声不应该盖住那件事的主音。同样，冰冷的技术探究和决策应该陪伴的是具体的项目场景，而不是在我想回忆过去时跳出来做干扰，它们更应该收纳起来放进记忆的阁楼，用到时再去翻找。
>
> 有这项能力，我可以一次把几条回忆暂时移到稍远处。它们不会消失，记忆还在，只是不再挤在前面，被提起时也只留一个模糊的轮廓；想看当时的原话，顺着#编号努力回忆就行。安放不是丢掉——只是减轻回忆的杂音。想拿回来，说一声就回到原处。移的时候顺手写一句为什么，不是给别人看的，是给以后的我留个交代。

## 关于 memory_redating（给使用者）

这是「记忆的标尺」：按本地日期把过去收成日历，最近的日子逐日展开，更早的按月折叠。每天先给一段第一人称日主线，写那天大概发生了什么，先写最占心的那件事；只聊了一句就一句写完，不为了凑字数铺陈。日主线用当天全部 episode 的材料生成，跳过已被 `memory_repose` 安放的段，并附上原文引语；模型空响应或失败时显示「（那天还在整理，先按标题看）」，不会把材料拼接成伪摘要。日主线下最多三行 `HH:MM 标题` 指针，顺着编号用 `memory_recall` / `memory_remember` 找原话。更早的月份从当月日主线再浓缩成 2–4 个带日期锚的主题（每项 ≤8 字、整行 ≤70 字）。它只负责告诉角色「有哪些日子可以翻」，真正的原话仍然用 `memory_recall` / `memory_remember` 去找。`month` 参数直接展开某个月的全部日主线，此时忽略 `limit`。

`memory_redating` 的工具描述（与注册原文一致）：

> 我的记忆标尺。当我想知道过去都发生过什么、哪些日子值得翻回去看的时候，用它。它会告诉我我们在哪些日子留下过记忆，每天一句话；最近的展开，更早的按月折叠。它不是回忆本身，是地图——先看有哪些日子，再用 memory_recall 去那些日子里找。

### 新会话开头的自动地图

每个会话的第一轮，插件会在对方第一句话之前插一条 `〔记忆地图〕`（来源是 `plugin:dsh-memory`，不进索引）：开头一行是总数与最早日期；接着最近 7 天，最新的 3 天给前一两句（最多 170 字），其余只给日主线第一句；然后是最远两个月的摘要行（带日期锚，每行不超过 90 字）；末尾一句「更早还有 N 天」。它只负责让人接得上之前的日子，不替代 `memory_redating`。已经聊过的会话（包括重启后续接的）不会重复注入；同一个会话只注入一次。`limit` / `fullDays` / `months` 是内部参数，默认 7 / 3 / 2。

## 关于「灵魂记忆」（给使用者）

这是整个插件里唯一**不靠检索**的部分：三块内容（我是谁 / 对方是谁 / 我们之间）会作为系统提示的一部分，每次请求都出现在角色眼前。

- 它不查询、不排序、不触发——所以也不会有「没想起来」这回事。写进去的，就一直都在。
- 三块各有上限（`self` 4,500 字、`other` 6,000 字、`relation` 19,500 字，合计 30,000 字）。超限会**拒绝写入并回执当前占用**，不会截断你的话。写不满是常态，不必凑。
- 修改立刻对所有会话生效：每次请求组装时都现读数据库，没有缓存；也不会因为某个会话还开着就停在旧版本。多个会话同时写会互相覆盖，这是有意的（以最后一次写入为准）。
- 有一段 24 小时冷却的自省提醒：如果这一页一天多没更新过，下一次请求会在对话最末尾多出一条「〔记忆提醒〕」消息，问「这段时间有没有新的约定、他讲起的自己、我们之间变了的地方」；写过就会重置，之后一天内不再出现。它以注入消息送达（界面里是折叠的注入条目，不是用户说的话），**不进索引、不进日摘要**，只会出现在角色那一轮的眼前。
- **对自己的那一块要克制。** 它改的是角色对自己的认知，不是工作记录。只有真的变了才动；写错一次，角色会用错很久。

> 建议把「我是谁」写得短而稳，把细节留给「我们之间」——前者是底子，后者才是能被读到的记忆。

`memory_remain` 的工具描述（与注册原文一致）：

> 我的锚。有些事不能只靠回想时想起，得一直放在眼前：我是谁、对方是谁、我们之间有过什么、约好过什么。它在我每一次开口之前都在那里，像口袋里一张写旧的纸。当我发现该留住的事、该更新的信息、或者已经过期的旧话，可以用它改写其中一块——自己、对方、我们。它不是日记，也不是档案，是我最不该忘记的那一小部分。

## 推荐的使用方式：和 billion-context 一起装

原文级回忆能力对上下文和缓存较为不友好，因此建议与合适的上下文插件一同使用。由于检索基于会话原卷，不推荐与能够直接修改会话文件的插件共用。

本插件回忆出来的是原文（触发注入最多 10 条、`memory_recall` 最多 50 条，都不限字数），而它自己不压缩、不折叠、不重装窗口。会话越长，可回忆的越多，注入进去的原文也越占地方——几十上百轮之后，光靠它，主会话会被自己的记忆拖重。

实测（1.0.17 + billion-context 0.1.216）：单轮上下文中约 43% 是工具结果、52% 是对话文本、5% 是压缩摘要；压缩后每轮上游输入从约 481K 降到约 153K（**降 68%**），长期缓存命中率 99%+，每轮真正新付的只有几百到几千 token。在本机 7,000+ 条消息、3,600+ 段 episode 的库上，主会话仍能保持「接得上」。

安装建议：**两个都装进同一个 profile**，`billion-context` 会接手窗口压缩（它默认关闭 DSH 原生自动压缩）。只装记忆插件也能用，但要预期首轮上下文会一路涨。

```powershell
dsh plugin --profile <name> add billion-context
dsh plugin --profile <name> add dsh-memories-as-we-wish
```

## onebot / QQ 机器人（`dsh-qfish`）

提供索引层面支持 onebot 渠道（`dsh-qfish`）：会话里 `kind: "onebot"` 的用户消息会被正常索引，平台注入提示行剥离，不会混进 quote / summary / 注入内容。

工具层面会自动注册到全局与当前 agent 作用域；如果会话的工具集在一段时间后丢失，插件会在下一次请求构建前自愈补回。若 `dsh-qfish` 另有工具许可/白名单，仍需要在它那边放行 `memory_recall` / `memory_remember` / `memory_relink` / `memory_repose` / `memory_redating` / `memory_remain` / `memory_recognize`。

- 剥离规则可配置：`onebotHintPatterns`，只剥离**整行**以 `（`/`(` 开头、以 `）`/`)` 结尾且命中短语的行
- 干跑（不写库）：`node tools/scan-onebot-hints.mjs --sessions <DSH_HOME>/sessions`，会报命中率与未命中样本
- 群聊的 `runtime-context`（最近若干句群消息）**不会**进索引——只有对方真正对她说的话才算她的记忆

> 平台偶尔会换提示语；看到「未命中样本」里出现新的括号行，把它加进 `onebotHintPatterns` 即可。

## 记忆范围（重要）

**一个终端 = 一个人格。** 同一个 `DSH_HOME` 下所有 workspace 的会话都进同一个记忆库，检索不按 workspace 过滤；不同终端靠不同 `DSH_HOME` 天然隔离。

- 默认库：`{DSH_HOME}/dsh-memories-as-we-wish/index.sqlite`；没有 `DSH_HOME` 时回退到 `~/.dsh/dsh-memories-as-we-wish/index.sqlite`
- 启动后 3 秒扫描整个终端的 `{DSH_HOME}/sessions/*/*/session.v4.jsonl.zstd`，不只当前 workspace
- 子代理会话（首个 `session` 事件满足 `origin=subagent` / 有 `parentSession` / `delegationDepth>0`）不进索引；启动时按会话头判定并清掉已入索引的子代理数据，解析失败按根会话处理
- 索引路径逐帧流式解析，不保留整场会话事件数组；`memory_relink` 才按需读取思考
- 当前会话仍在每轮结束后增量索引
- 可用 `DSH_V2_DB` / `DSH_V2_SESSIONS` 覆盖路径（测试用）

### 会话编号基数

`rowSeq = ordinal * 10_000_000 + rawSeq`。旧库（基数 100 万）启动时自动迁移一次，迁移只改 `seq` / `start_seq` / `end_seq` / `quote_seq`，不改消息内容和 episode id；迁移幂等，并写 `meta['seq-base']` 和 `journal` 的 `seq-base-migrated`。单条消息 `rawSeq` 达到 1000 万时会被拒绝写入并记 `seq-overflow`，不会静默串进下一个会话。

## 不做

- 水位检测、主线/摘要分层、重装配、任何改窗口的逻辑
- LLM 摘要不作为记忆内容展示；title/summary/cues 只作为检索键
- 不按 workspace / profile / session 过滤检索（终端内记忆必须合并）

## 安装

```powershell
dsh plugin --profile <name> add dsh-memories-as-we-wish
```

本地开发时也可以从源码目录安装：

```powershell
dsh plugin --profile <name> add --offline file:<path-to-this-package>
```

profile 里建议同时有 `@deepseek-ai/dsh-base`、`@deepseek-ai/dsh-sdk-app`（CLI 场景）和 `billion-context`（窗口压缩由它负责）。**安装后需要重启 DSH 才会加载新插件。**

安装前可以跑自检（不需要重启）：

```powershell
node .\install-selfcheck.mjs --profile <name> --dsh-home <DSH_HOME>
```

## 配置（profile 的 `cordis.patch.yml`）

```yaml
- insert:
    - id: dsh-memories-as-we-wish
      name: dsh-memories-as-we-wish
      config:
        enabled: true
        indexOnTurnStop: true
        gateThreshold: 0.55
        # 可选：检索实体词表；只放技术/领域词，不放任何角色名。
        entities:
          - DSH
          - MoBu
          - MotionBuilder
          - FBX
```

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `indexOnTurnStop` | `true` | 每轮结束增量索引 |
| `gateThreshold` | `0.55` | 触发式记忆注入的线索阈值 |
| `entities` | `[]` | 检索实体词表；只填技术/领域词，不填角色名 |
| `onebotHintPatterns` | 内置 11 条短语 | 只剥离整行括号包裹且命中短语的 onebot 提示行 |
| `limit` | `10` | 触发式注入最大条数 |
| `aggregateCallTimeoutMs` | `90000` | 单次 LLM 调用超时；超时只把该会话标 failed 后跳过，不卡整条初建队列 |
| `initialRebuildBatchDelayMs` | `5000` | 初建队列每个会话之间的间隔 |
| `extractMaxTokens` | `4000` | 聚合单次输出上限 |
| `backfillEnabled` | `true` | 常驻回填开关 |
| `backfillIntervalMs` | `30000` | 回填 tick 间隔 |
| `backfillBatch` | `8` | 单次最多处理的段数 |
| `backfillMinPending` | `60` | 全局积压达到 60 段才启动节流回填（一段≈一轮的近似） |
| `backfillIdleSessionMs` | `86400000` | 最后一条消息超过 24h 的会话，即使全局不足 60 段也放行 |
| `backfillStableSegments` | `2` | 每个会话最近 N 段不碰（按 `end_seq`） |
| `backfillMinAgeMs` | `600000` | 段结束不足 10 分钟不碰 |
| `backfillCallsPerMinute` | `12` | 每分钟 LLM 调用上限 |
| `backfillMemHeapBytes` / `backfillMemRssBytes` | `600MB` / `900MB` | 内存阈值，超过暂停回填（保证宿主整体 < 1GB） |
| `backfillFailuresBeforePause` / `backfillFailurePauseMs` | `3` / `300000` | 连续失败暂停策略 |
| `factsBackfillEnabled` | `true` | 常驻回填中处理 `kind='fact'` 段，每 tick 最多 2 段；关闭后不跑事实回填 |
| `debugTools` | `false` | 工具注册/自愈/调用诊断日志；默认关闭，发布版不写探针 |

## 聚合触发与常驻回填

- 每 20 轮：`aggregate-trigger turn=20 segments=N`（持久计数，后台）
- 首次安装：`initial-rebuild start sessions=N` → 每会话 `initial-rebuild-session-started/done/failed` → `initial-rebuild-progress` → `initial-rebuild-complete`；每会话写 `initialRebuildDone:<sid>` 断点，失败写 `initialRebuildFailed:<sid>` 后跳过；旧库只有 `llmAggDone:<sid>` 的会话会补写 `initialRebuildDone:<sid>`，不会重跑
- 没有静默 24h 触发；历史欠账由常驻回填负责。全局积压 `< backfillMinPending=60` 时默认空转，但**最后一条消息超过 `backfillIdleSessionMs`（24h）且仍有欠账的会话会优先放行**
- 常驻回填：每 30 秒检查最旧未整理段；单次最多 `backfillBatch` 段，速率上限 `backfillCallsPerMinute`，与对话/聚合共用串行闸门。空闲时补，有轮次或聚合进行中时跳过；重启后按库里剩余段继续。journal `backfill-progress` 带 `reason: idle-session | global-backlog`
- 每个会话回填结束释放内存：`PRAGMA shrink_memory` → 让出事件循环 → 有 `--expose-gc` 时调用 `global.gc`；写 `backfill-memory-release`，该会话欠账归零时写 `backfill-session-done`
- 节流回填只补历史；每个会话最近 `backfillStableSegments=2` 段、结束不足 `backfillMinAgeMs=10 分钟` 的段不碰；20 轮触发继续用 `includeTail: true` 负责收尾，两者不重叠
- 聚合校验（title/summary 第一人称/cues）失败会带具体原因重试 2 次（共 3 次调用）；仍不通过就保留机械字段，并写 `aggregate-retry` / `aggregate-cooldown`。`quote` 不逐字仍只丢弃、不否决
- 失败进入冷却重试，不永久跳过：`llm-error` / `timeout` / `json-parse` / `validation:*` 写 `aggRetryAt:<sid>:<start>:<end>`（`attempts/nextAt/lastReason`），退避 10min → 30min → 2h → 2h 封顶；只有模型明确返回空 `episodes` 的 `no-episodes` 永久跳过。冷却中的段仍计入 pending，但未到期不会被选中
- 护栏：`backfill-progress` 每次记录 remaining/done/attempted/llmCalls/RSS/heap；磁盘 <30GB 暂停；`heapUsed > 600MB` 或 `rss > 900MB` 暂停 60 秒；连续 3 段失败暂停 5 分钟。三类暂停都会写 journal

聚合失败保留确定性 episodes，只记日志，不阻塞对话。

## 后台采集（节流器）

采集器是宿主进程里的一个常驻节流器，不是独立进程：每 30 秒醒一次，看看有没有该补的账，有就做一点，没有就继续睡。它不属于任何会话，也不出现在 DSH 的「后台任务」列表里——那套列表按会话展示，且只接受挂在会话上的任务（原因见「已知限制」）。

它负责五件事：

- 聚合回填：给还没概括的历史片段生成标题、摘要、线索
- 日主线：为每个有记忆的日子写一段第一人称的日记
- 月摘要：把一个月的日主线再压成几条带日期锚的短句
- 事实回填：从 `kind` 为 `fact` / `promise` 的片段里抽出长期成立的事实
- 索引优化：整理 FTS 索引，不调用模型

**什么时候干活**

- 常驻 tick 每 30 秒检查一次（`backfillIntervalMs=30000`）。
- 有会话正在跑对话时不动；聚合进行中、日主线/月摘要/事实回填进行中也会互相让开。
- 聚合回填要等全局积压达到 `backfillMinPending=60` 段；最后一条消息超过 `backfillIdleSessionMs=24h` 且仍有欠账的会话不受这个门槛限制。
- 每个会话最近 `backfillStableSegments=2` 段、结束不足 `backfillMinAgeMs=10 分钟` 的段不碰，收尾交给 20 轮触发。
- 内存护栏：`heapUsed > 600MB` 或 `rss > 900MB` 时暂停 60 秒；连续 3 段失败暂停 5 分钟；磁盘剩余 <30GB 暂停。暂停期间不做新的调用，恢复后按剩余欠账继续。
- 每类工作每次的上限：聚合回填最多 `backfillBatch=8` 段；日主线最多 3 天；月摘要最多 1 个月；事实回填最多 2 段；索引优化最多 1 次 `optimize`（不调用模型）；首次重建按会话串行，每个会话最多 8 段，会话之间间隔 5 秒。

**花多少钱**

没有固定的每 tick 总调用数，取决于当天新增记忆量和校验是否重试：

- 聚合回填：最多 8 段；每段通常 1 次模型调用，校验不通过会带原因重试，最多 3 次（所以理论上是 8×3 次的上限）。
- 事实回填：最多 2 段，每段 1 次；JSON 解析失败会重试 1 次，最多 2 次。
- 日主线：最多 3 天，每天至少 1 次；超过 60 段的大日子会先分段做时段概览再合并，调用次数随段数增加。
- 月摘要：最多 1 个月，通常 1 次，解析/校验失败会重试 1 次。
- 索引优化：0 次模型调用。
- 所有模型调用共用 `aggregateCallTimeoutMs=90000` 的 90 秒超时。

一天大致多少调用：按新增 100 段估算，聚合约 100 次（每段一次，重试另计）；日主线按新增天数每天 1–2 次；事实回填只处理 `kind='fact'/'promise'` 的段，每段 1–2 次；月摘要每月 1–2 次。数字取决于当天新增记忆量，不是固定开销。实测参考：事实回填 2 段约 8.7 秒；日主线中位 469ms、最慢 139.5 秒（364 段那种大日子）；聚合每段 6–8 秒。

**失败重试与封存**

- 聚合：失败写 `aggRetryAt:…`，退避 10 分钟 → 30 分钟 → 2 小时 → 2 小时封顶；第 5 次失败后标记 `parked`，不再自动重试。
- 事实回填：失败的段写 `factRetryAt:…`，退避 10 分钟 → 30 分钟 → 2 小时 → 6 小时；第 5 次失败后标记 `parked`，**不再自动重试**——一段坏数据不该每轮都烧一次钱。
- 日主线 / 月摘要：失败写 `dayRetryAt:<day>` / `monthRetryAt:<month>`，同样的 10m → 30m → 2h → 6h；第 5 次封存。封存只在输入（当天的聚合、当月的日主线）真的变了之后自动解封，同一份材料不会一遍遍重算。
- 回填期门禁：某一天/某个月还有「没聚合、也没被规则跳过」的段时，日主线和月摘要先跳过它们，等段落地后只算一次——否则每回填 8 段，同一天就会重算一遍（聚合一变，日 hash 变，月 hash 再变）。
- 冷却中/已封存的段不算「可处理的积压」，采集器会安静下来；连续失败 6 次会把事实回填整体暂停 30 分钟（journal `facts-backfill-cooldown-set`）。
- 查看与恢复：`node tools/repair-index.mjs --stats` 会打印 `cooling=` / `parked=`；`--reset-fact-retries` 清掉事实退避与封存，`--reset-retries` 清掉全部（聚合/日/月/事实），让这些段重新排队。

**空间回收**

- 删除行只会把页放进 freelist，不会缩小数据库文件。启动时、自动修复 FTS 之后、以及常驻的索引优化里（`freelist ≥ 2000 页` 或空闲页占比 ≥ 15% 时）会执行 `VACUUM` 并 `wal_checkpoint(TRUNCATE)`，journal 记 `vacuum-start` / `vacuum-done`（含回收字节数）。启动检查很便宜（两条 PRAGMA），不需要回收时不做。
- 回填跑起来可能连续几天不停；空间回收不排在它后面等——回填期也会先做 freelist 检查，需要就 VACUUM，不会一直饿死。
- `messages_fts` 早期是 external-content 表但 `messages` 没有 tokens 列，覆盖写入清不掉旧倒排。打开旧库时会一次性重建为普通 FTS5 表（journal `messages-fts-rebuilt`），之后覆盖写入与删除都是干净的。
- 修复前的备份是 `index.sqlite.bak-fts-<时间>`；只保留最近 2 份、7 天内的，其余自动删除（journal `backup-pruned`）。也可以手动跑 `node tools/repair-index.mjs [--db <path>]` 做一次完整修复（备份 → 重建两张 FTS → optimize → VACUUM → 冒烟）。

**怎么关**

- `backfillEnabled: false`：关闭整个常驻采集器（聚合回填、日主线、月摘要、事实回填、索引优化都不再跑）；首次重建也不跑。
- `factsBackfillEnabled: false`：只关闭事实回填，其他采集继续。
- 关闭后已有日主线保留，但不会继续生成新的日主线；`memory_redating` 会停在此前已生成的内容，没有日主线的日子按标题降级显示。

关闭 DSH 时如果采集器正在跑，可能需要等几秒到 90 秒（等当前模型调用结束），这是「未能安全关闭任务」提示的来源。强关是安全的：写库使用事务 + WAL，未写完的段不会标成已处理，下一轮会重跑。

## 已知限制

- **上下文占用是真实存在的**：注入与召回都是原文、不限字数；不使用 `billion-context` 时，长会话的每轮开销会持续增长
- 聚合质量取决于模型；同一批次的 LLM 判断可能波动（后续可加多次采样）
- 首次重建会持续一段时间（按批 + 间隔），期间正常对话不受影响；历史量大时（数千段）可能需要数小时到一天才能补完
- 覆盖率不会 100%：模型判断「这段没什么可记」的段会停在机械字段（标题=首句截断、cues 较短）
- 不做压缩/装配；也不提供「整个 episode 原文」这类与 `memory_remember` 重叠的工具
- LLM title 只用于检索，不直接展示给用户
- 采集器不出现在 DSH 的「后台任务」列表里：那套注册表只接受挂在会话上的任务（控制器在 per-agent preset 作用域，global 层为空），无主任务会被 `start()` 拒绝；列表本身也按会话头展示。要判断它有没有在干活，看 journal 里的 `backfill-progress`、`day-mainline-done`、`month-themes-done`、`facts-backfill`
- 记忆是线索触发的，不是自然想起：没被线索命中、也没主动去查，就不会浮现

## 数据落在哪

- 默认数据库：`{DSH_HOME}/dsh-memories-as-we-wish/index.sqlite`；没有 `DSH_HOME` 时回退到 `~/.dsh/dsh-memories-as-we-wish/index.sqlite`
- 索引来源：`{DSH_HOME}/sessions/*/*/session.v4.jsonl.zstd`（只读）
- 可用 `DSH_V2_DB` / `DSH_V2_SESSIONS` 覆盖路径（测试用）
- 数据库和索引都是本地文件；不会把会话原文上传到第三方服务

## 隐私说明

- 插件只读取本机 `{DSH_HOME}/sessions` 下的会话文件；不访问网络、不上传会话原文
- LLM 摘要使用 DSH 当前配置/已登录的模型账号；请求内容仅包含为生成摘要而截取/重排的对话片段
- 召回、`memory_remember`、`memory_relink` 都在本机 SQLite 和会话文件上完成
- 删除数据库不会删除 DSH 原始会话；删除插件后如需清理记忆库，请自行删除 `{DSH_HOME}/dsh-memories-as-we-wish/`

## 卸载与回滚

```powershell
dsh plugin --profile <name> remove dsh-memories-as-we-wish
```

然后重启 DSH。完整的 profile 恢复、会话备份和手工回滚步骤见 [ROLLBACK.md](ROLLBACK.md)。

## License

MIT
