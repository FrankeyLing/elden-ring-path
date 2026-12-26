# 行程与原路分享

玩家选中一颗黄金种子后，可以比较到那一处的步行和传送方案。如果后台返回了另一颗种子的路线，`acceptJourney` 会拒绝整组结果。页面应保留原地点和可读的路线，让玩家重试。

## 同一地点的两种走法

`createPlanner` 在一张有向路网上同时比较步行和传送。到达同一处分岔时，程序会保留是否传送过、剩余钥匙和已经打开的机关。例如，抄近路会用掉唯一的钥匙，第二扇门也须用钥匙时，程序就会保留能绕过第一扇门的走法。路线按代价与风险加权排序，分数相同时优先选择动作较少的走法，再按经过的地点和路线编号排序。

`travelBlock` 会核对规则版本、禁用地点、点亮状态和当前通行条件。玩家必须在本周目点亮起点与落点。原地传送或绕回原地点的传送不能充当备选方案。搜索用尽预算时，尚未找到的方案会显示为未算完。

`graceNetwork` 将登记过的赐福间步行路线接入规划器。制作清单中的高差只用于地形描述。陨石坑改变路径时，直接查询会列出两种地形的距离。尚未选择地形时，规划器只使用两种地形下都确定的路段。

## 输入与目录

页面调用 `createJourneyQuery` 保存本次查询。起点为空时，页面可直接打开当地攻略。

| 字段 | 取值 |
| --- | --- |
| `version` | 通过 `openEdition` 打开的版本所提供的 `version` |
| `sequence` | 本次请求的序号。每次重查都要递增，切换角色或周目后也要递增 |
| `revision` | 周目进度的修订号。空白周目传入 `null` |
| `preference` | 规划器采用的偏好编号 |
| `target` | 目录中已选定的物品、地点、来源和领取组，字段依次为 `itemId`、`siteId`、`sourceId`、`claimId` |
| `origin` | 起点节点编号，未选择时传入 `null` |

`JourneyCatalog` 由当前打开的目录提供，包含同版的 `version` 和分发范围 `audience`。后台线程应在本地持有目录，跨线程只传查询、结果和路段引用等普通数据。

- `destination(target)` 核对四个编号的归属，返回当地攻略的起点 `localOrigin` 和实际终点 `endpoint`。
- `section(ref, target)` 接收路线编号 `routeId`、段落编号 `sectionId` 和方向 `direction`。目录必须核对该目标是否允许引用这一段。只有存在反向依据时才可以提供 `reverse`。查不到已核实记录时返回 `undefined`。

每段提供两端的节点编号和层、步行距离、地标、动作、警告以及所需条件。层间接合必须有换层动作或传送记录。行程模块只沿指定的引用次序核对接合，候选取舍和通行结论由正式规划器提供。

## 结果与分段阅读

规划器返回 `{query, journeyId, answers}`。当地攻略使用 `answers.local`。选定起点后，`answers.walk` 和 `answers.travel` 都必须给出结果，且每项都要带上原目标 `target`。

| `state` | 页面可用的结果 |
| --- | --- |
| `available` | `refs` 为有序段落。通行判断 `assessment` 分开给出可达性、能否领取以及依据。核对通过后，`path` 包含各段内容、累计步行距离和传送次数 |
| `blocked` | 正式规划器查完可选路径后给出的受阻原因。可以附阻断位置 `at` 和可改用的起点 `alternativeOrigin` |
| `budget` | 本次计算尚未结束，无法判定可达性 |
| `incomplete` | 指引缺段，无法判定可达性 |
| `retry` | 资源读取失败，页面应提供重试 |

页面收到结果时调用 `acceptJourney(current, result, catalog)`。若版本、序号、修订号、偏好或起点已变化，就丢弃过时结果。用户切换目标时，页面也应立即取消旧任务。

`readSection(journey, mode, index)` 可以按从零开始的序号直接打开任意段。它返回路段和本次读取的 `ticket`。异步加载完成后，页面调用 `acceptSection(currentTicket, returnedTicket)` 核对行程、走法、阅读位置和全部段落的顺序。核对失败时保留当前画面。只有玩家在主动引导中确认到达后，页面才向进度模块提交地标。

## 朋友打开分享

`encodeShare(journey, mode, catalog)` 按 `journey-share@1` 格式生成公开路线文本。内容包括公开清单的摘要、原目标、起点、走法和有序引用。页面可将文本编码到链接中。若链接过长，页面可从 `path.sections` 取出准备项、地标、动作和危险提示，提供可复制的文字走法。

`restoreShare(text, catalog, assess)` 先核对公开版本和完整原路，再让 `assess(path, target)` 调用接收者的通行规则。核对结果与原路线分开返回。

- `ready` 和 `preview` 都保留 `original`。可达性未知或条件不满足时，页面须标明仅供预览并显示 `assessment.reasons`。
- `unavailable` 表示目录里能找到原目标，但当前打开的版本与链接不符。接收者主动要求重算后，页面以同一目标发起新查询。
- `choose-target` 表示目录无法核实原目标。页面要通过地点选择器重新确认。此时 `requested` 只保存链接中的原始编号。

## 复验

在 `core` 目录运行 `npm run build` 和 `node --test test/journey.test.mjs`。三个最小样例分别覆盖托莉娜剑地窖封印、单向落点和黄金种子的两种走法。测试使用人工构造的有向段验证调用行为，实物路线的方向、距离与动作要另用发布包核验。
