# 直播内容复核台

为人工复核节目转录提供队列、时间线、证据和处置历史。应用自带虚构节目及审核员，可从本机录入合成转录。处置结果是工作台内的记录。

## 运行

使用 Node.js 22.23.4、锁定的 Rollup 3.29.5 和 Playwright Core 1.56.0。已安装依赖的环境中可执行：

- `npm start` 打开本地工作台 `http://127.0.0.1:4173`。
- `npm test` 检查收录、案卷、正式凭证、重启、HTTP 与屏蔽范围行为。
- `npm run build` 构建按需与整包。使用 `/?delivery=full` 查看整包。
- `npm run acceptance` 用 Chromium 录制同一复核办理的脚本传输、布局偏移和业务结果，并校验按需冷页时间线首批脚本累计不高于 20 KiB。默认使用镜像 Chromium 1194，也可用 `CHROMIUM_EXECUTABLE` 设置路径。
- `npm run acceptance:redaction` 用本地合成转录与 ming/lin 角色录制隐去、修订移位、跨入口拦截、移出恢复、角色交接解除的完整浏览器验证。

`REVIEW_ARCHIVE` 选择本地档案路径，默认 `.local/review.json`。每份档案由一个本地进程负责。切换审核员是合成演示的一部分。

## 办理

在队列中打开案卷并在时间线选中已有版本。处置前若当前证据片段已修订，须查看新版、再次保存证据。时间线可按秒定位，查看已收到的不同版本或所选版本附近的当前上下文。当前案卷由一人办理，另一人可从相同票面接手；已结案可由当前负责人重新复核。每次正式处置的证据快照可单独下载。收录可处理具有相同标识的新版本，重复的完全相同版本会保留首份，旧版晚到会被忽略。重复提交同一操作编号可得到原回执。

### 范围隐去与解除

复核可把某条已收片段的版本时间范围建立为**屏蔽范围**（记录为 `S1`、`S2`……，含节目、实际起止毫秒、建立时的完整版本锚点、审核员与时间）。屏蔽只作用于来访者转录入口：时间线列表、片段版本、上下文与版本对照在返回前统一投影，凡版本区间与任一**进行中**屏蔽范围相交（端点相接不算相交），该版本只返回 `redacted: true` 的占位标记（保留编号、版本与时刻用于定位），不返回正文；同屏的前后片段仍正常显示，界面会注明“该片段暂不可看”。

被处理片段之后收到时间范围改变的修订时，仍按几何交集判定：新版与实际屏蔽范围还有交集，所有普通入口都看不到对应正文（即使换 `from` 播放位置、分页光标、版本列表、`context?rev=` 或 `compare`）；新版完全移出该范围后，其公开材料立即恢复正常核对。解除屏蔽（可由另一名合法审核员办理）后，当前内容恢复公开。

内部办理不受投影影响：案卷当前证据、处置凭证下载与处置历史始终使用签发时的精确快照；屏蔽记录本身留存原始锚点，档案重启后经完整性校验。隐去与解除都走带 `actor`、`request` 的幂等写操作，重复操作编号返回原回执，重复解除返回 409。时间线每行提供“隐去片段 / 解除屏蔽”快捷操作，时间线头部的“屏蔽范围管理”打开按需加载的管理面板（`#shield/R1`）。

## 接口

`GET /api/cases` 支持 `phase`、`program`、`owner` 筛选。打开案卷后，`GET /api/cases/R1` 返回票面和当前证据。`GET /api/cases/R1/export?rev=3` 针对指定正式处置版本下载，未给版本时为最近的一次处置。

新建案卷使用 `POST /api/cases`，提交 `actor`、`request`、`program`、`topic`、`priority`、`note`。在案卷路径下使用 `annotate`、`claim`、`decide`、`reopen` 办理。这些请求均带 `actor`、`request` 和 `base`，其中 `annotate` 带 `choice` 片段编号和版本的数组，其他带 `note`，处置带 `outcome`。

`/api/programs/garden/captions` 可读取当前片段，支持 `from`（毫秒）、`limit` 和前页给出的 `after`；响应额外带 `shields` 摘要，被屏蔽的条目为占位标记。向同入口提交 `request` 和 `items` 接收片段，条目包含 `id`、`rev`、`start`、`end` 和 `text`。在入口后加片段编号可读取旧版（同样经过屏蔽投影），继续附加 `compare?left=1&right=2` 或 `context?rev=1` 可核对修订或相邻当前片段。

屏蔽范围使用节目级入口：`GET /api/programs/garden/shields` 列出全部范围（含内部锚点）；`POST /api/programs/garden/shields` 提交 `actor`、`request`、`id`、`rev`（按已收版本区间建立范围并快照锚点），也可直接给 `start`、`end` 建立纯时间范围；`POST /api/programs/garden/shields/S1/lift` 提交 `actor`、`request`、`note` 解除。`GET /api/shields?program=garden` 可跨案卷查看某节目的全部屏蔽范围。
