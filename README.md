# 廊道信报

廊道值守台向沿线信息屏发布改道、入口关闭和清屏通知。值守台按片区授权签发人，为每台屏生成独立签名包。屏端验证后更新公告并签发收据。两端各有独立的 SQLite 数据库，可通过文件交换信息。随附演练使用临时密钥和合成站点。

## 运行

使用 Node.js 22.23.4。程序使用内置 SQLite、Ed25519 和 Node 测试运行器。执行 `npm test` 运行测试，`npm run build` 检查源码语法，`npm run acceptance` 进行双屏演练，`npm run acceptance:handover` 进行跨片区公告交接演练。运行 `node src/cli.js --help` 可查看完整参数。命令成功时向标准输出写 JSON。业务错误向标准错误写 JSON，并返回非零退出码。批次存在独立失败时，成功项仍可办理，结果中列出失败项和稳定错误码。

## 值守台与信息屏

1. 为每个签发方和屏端身份用 `key-create` 创建密钥目录。将其公钥登记到路网名册。名册的 `segments` 包含片区及所属站点，每个站点包含 `id`、`publicKey`。名册的 `issuers` 包含签发人的 `id`、`publicKey` 及有权签发的片区标识列表 `segments`。一个站点只归属一个片区，不同身份使用不同密钥。
2. 用 `control-init` 安装名册。为每台屏用 `panel-profile` 导出配置，通过可信的线下交接渠道送达，再用 `panel-init` 安装。两端允许重复安装内容相同的配置，拒绝覆盖不一致的配置。公钥文件及配置可交接。私钥由身份所属机器保管，SQLite 不存储私钥。
3. 用 `notice-publish` 签发公告或清屏通知。单站或整个片区均可为受众。首次发布固定主题、签发人和受众。每次都携带一个新的 `requestId`。同一请求标识与相同内容重试会返回原版次，内容变化则报告冲突。每版公告、各站签名包和请求记录共同提交。
4. 用 `station-pending` 领取指定站点仍在有效期内且尚未收到收据的包。返回中的 `next` 可继续翻页。重连或重取时可从起点重新领取，确保游标以前仍未确认的包有机会再次交付。使用 `panel-page` 接收整页，或用 `panel-receive` 接收单包。
5. 把屏端生成的收据传回值守台，用 `receipt-import` 或 `receipts-import` 归账。整页回传时使用屏端输出的 `receipts` 对象。中途丢失回执时，可重复投递同一有效签名包，或用 `panel-export-receipts` 从本机观察记录按时间及游标导出已有收据。该导出顺序是设备观察顺序。 `panel-history` 则按公告版本查询。可通过 `panel-observation` 查看本机留存的单份原签名包和收据。
6. 通过 `notice-status` 查某版每站的确认状态，用 `station-status` 查看每个主题的目标版本和最后一份实际应用确认。 `control-backlog` 汇总各站的最新未确认主题，仍可领取的清屏优先。 `panel-display` 查询屏当前主题和可展示内容。 `evidence-export` 和 `evidence-verify` 用于离线核对单份证据。 `control-audit` 对照名册与版本检查投递数量、签名凭证及当前投影。

## 公告交接（跨片区承接）

工程推进到邻片区后，同一绕行主题的屏分成三类：`continue` 仍负责这条线、需要换到新改道；`exit` 要撤下原指示、只收清屏；`join` 是新加入的路口、开始接收改道。主题标识、首次发布固定的签发人和受众始终不变——交接在同一 `topic` 的版本序列上办理，继续负责的屏只会替换同一个前沿，不会出现两套路标。

交接依赖一份由原签发人签署的**交接授权书**（签名用途前缀 `handover`），它是登记时可核验的范围授权：

```json
{
  "handoverId": "ridge-valley-handover",
  "requestId": "handover-mandate-001",
  "topic": "ridge-detour",
  "successor": "valley-desk",
  "grantedAt": "2026-12-08T10:08:00.000Z",
  "expiresAt": "2026-12-08T11:08:00.000Z",
  "powers": ["show", "clear"],
  "scope": {
    "continue": ["village-square"],
    "exit": ["north-gate"],
    "join": ["visitor-centre"]
  }
}
```

授权书的签发人自动取该主题首次发布固定的签发人，`successor` 必须是路网名册中已登记的签发人，签名正文携带其名册公钥；授权有效期最长 30 天。范围规则在签署和登记时各校验一次：三组站点互不相交且都在名册中；`continue` 与 `exit` 必须恰好瓜分该主题原有投递站点全集（原受众的每台屏都有去向）；`join` 必须是原受众之外的新站。

办理顺序如下：

1. 原签发方在线时用 `handover-mandate --input 授权书规格 --key 原签发人私钥` 签署，标准输出返回完整签名授权书；随后值守台用 `handover-register --input 授权书` 登记。登记对照名册验证授权书签名、签发人与主题固定签发人一致、承接方密钥与名册一致并重跑范围校验。同一 `handoverId` 或 `requestId` 重复提交相同文档返回 `replayed`，内容不同报 `handover_conflict`。 `handover-list` 可按主题列出登记。
2. 授权材料通过 `handover-pending --station <屏>` 分页领取（返回 `{cursor, handover}`，可从起点重领），屏端用 `panel-handover --input 授权书 --key 本站私钥` 安装。屏端验证授权书由自己钉住的签发人签署且范围点名本站，并记住本站角色与承接方主题公钥；重复安装同一授权书返回 `replayed`。
3. 原签发方离线后，承接方用自己的私钥调用 `handover-publish` 办理后续版本。输入是在发布字段上增加 `handoverId` 与 `role`：`role:"route"` 只扇出到 `continue + join`，必须是携带新路段内容的 `show`；`role:"exit"` 只扇出到 `exit`，必须是 `notice:null` 的 `clear`，清屏包不含任何新路段文字。版本仍在同一主题序号上递增，`requestId` 幂等与内容冲突规则同 `notice-publish`，清屏领取窗口覆盖较早公告的规则同样生效。承接方密钥必须与授权书绑定的公钥一致，动作必须在 `powers` 内，发布时刻必须落在授权有效期内。
4. 新路口的路线发布与退出屏清屏互不等待：路线包立即入队，不要求任何退出屏先确认停显。屏端收到带 `handover` 引用的信封时，若本机尚未安装对应授权书，整包按 `handover_missing` 拒绝且不改动前沿；重新连线领取授权后重取页面即可补齐。授权书的角色闸门保证：标记为 `exit` 的同次交接清屏即使迟到或被误投到 `continue`/`join` 屏，也以 `handover_role_mismatch` 拒绝，不能把已换到新指示的前沿清掉；信封本身的 `station`/`segment` 绑定继续阻止跨站投递。
5. 值班人员用 `handover-status --handover <id> --now <时刻>` 查这次交接：`newInstruction.covered`/`pending`/`expired` 是最新路线版每台路线屏的确认状态，`removal.confirmed`/`unconfirmed` 是最新退出清屏的撤下确认状态，`releases` 保留本次交接全部版本与逐站状态。结合 `station-status` 可看每屏的目标版本与最后应用版本。
6. `evidence-export` 对交接版本额外带出 `handover` 授权书（超序收据引用的新前沿另带 `headHandover`）；`evidence-verify` 仅凭可信名册和证据包即可沿“原签发人签名授权书 → 承接方签名信封/收据”复核。第 001 题的历史发布不带授权书，仍按原来的受众与签发人直接核验，历史事实不被交接改写。 `control-audit` 增加交接签名、范围索引、角色扇出和信封绑定检查。

`scripts/handover-acceptance.js` 用公开 CLI 走完整演练：三屏初始化、旧版发布与签收、授权书签署登记、承接方发布路线与清屏、新路口缺材料后补领、继续屏越序应用新路线并抵御迟到清屏、退出屏清屏、二次更新、交接状态查询和证据复验，结尾审计为 `{ ok: true, releases: 5, deliveries: 9, issues: [] }`。

## 公告与时效

发布文件的必要字段如下。标识使用小写字母、数字和连字符，必须以字母开头。格式中的时间为 UTC 毫秒。 `show` 携带标题、正文与 `information`、`caution` 或 `closure`。 `clear` 使用 `null` 正文。

```json
{
  "requestId": "ridge-december-opening",
  "issuer": "road-desk",
  "audience": {"kind": "segment", "id": "ridge"},
  "topic": "ridge-detour",
  "issuedAt": "2026-12-08T09:00:00.000Z",
  "expiresAt": "2026-12-08T09:55:00.000Z",
  "action": "show",
  "notice": {"heading": "北门施工", "message": "请经村口步道绕行。", "severity": "caution"}
}
```

有效期左闭右开，最长七天。屏端可跳过缺失版本接收较新公告。旧包之后到达且仍在有效期内时，屏会签发 `superseded` 收据，并引用所保留的新包。较旧内容不会取代当前前沿。清屏通知的可领取时间至少覆盖该主题此前仍有效的公告，避免清屏已无法排队时旧包仍可首次应用。更新公告到期后停止展示。屏端保留当前序号及历史收据，时间回跳时拒绝使用倒退时间办理新观察或生成当前视图。
第一份已保存的观察决定对应包的收据。重收原包可以恢复这份收据，即使公告已经过期。控制端按签名的观察时刻校验是否在有效窗口内，按归账时刻决定值守台何时能展示这条确认。 `applied` 表示该包曾成为屏端前沿，持续展示情况还需查询屏端或核对最后确认的前沿。 `superseded` 说明该包未成为前沿。仅有它不能把所引用的新包算作已确认应用。未取得确认且超过领取窗口的站点状态为 `expired`。

## 协议与数据归属

- `src/wire` 定义签名公告、站点回执、交接授权书和批量交换的格式。签名输入包括用途前缀和递归排序对象键的 UTF-8 JSON；公告、回执、交接授权书分别使用 `notice`、`receipt`、`handover` 用途，跨用途验签失败。Ed25519 公钥使用规范 Base64 SPKI，包指纹为带签名的完整规范 JSON 的 SHA-256。值守台收到收据时按原站点、主题、序号和包指纹匹配投递记录。接收和确认使用独立的签名用途。交接信封在签名正文内携带 `handover:{id,role}` 引用，授权范围本身由 `handover` 签名约束。
- `src/control` 负责站点与签发人的片区规则、发布版次、逐站投递、收据归账与审计。查询状态保留签收的历史事实，并暴露当前目标版本与最后确认版本之间的差异。
- `src/panel` 负责本地信任和主题前沿。签名回执与主题状态在同一次设备事务中提交。设备重启后继续按持久化前沿和时钟办理。
- 交换页的游标和回执批次的外层字段只承担搬运用途。签名通过包内字段约束每份凭证，独立核验也需要可信名册。归账时刻来自值守台本机，证据核验返回的是签发和设备观察的凭证结果。
- 目录使用受信的磁盘，密钥目录、数据库和时钟由操作系统保护。通信搬运方能看到公告内容和收件信息，应用层签名提供完整性和来源验证。报道中的地点、实际信息屏或公路网络均无需联网。

`tests/control.test.js` 覆盖授权、生命周期、扇出回滚和队列。 `tests/panel.test.js` 覆盖篡改、乱序、重放、恢复与时钟。 `tests/exchange.test.js` 从发布到实际屏端、签收、审计核对同一状态变化。 `tests/operations.test.js` 运行多进程发布及断线补传。 `tests/handover.test.js` 覆盖授权书签署与范围核验、离线承接、角色扇出、缺材料补领、迟到清屏闸门、交接状态、同主题后续更新、授权证据链和公开 CLI 全流程。验收演练使用公开 CLI，包含临时密钥初始化、站点分页领取、篡改隔离、清屏与收据复验；`npm run acceptance:handover` 另演跨片区交接。
