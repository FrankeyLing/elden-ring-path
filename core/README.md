# 交界地行路图 · 公共程序

玩家网页、离线验收和制作命令通过发布的程序包读取同一份数据。当前程序包的版本为 `1.0.0-alpha.94`。使用 Node.js 22.18 或更新版本，在本目录运行以下命令。

```sh
npm ci --ignore-scripts
npm run build
npm pack --ignore-scripts
```

编译器会把运行模块和类型定义写入 `dist`。调用方可安装上一步生成的本地压缩包。浏览器可以直接加载同一目录下的模块。

## 路线与地形证据

行程中的文字指引可以引用取物路线的一段实测地面。程序会用 `readTrack` 读取原路，再用 `trailStop` 核对岔口的地形锚点、过点编号和逐段通行方向。取物点之后的道路和未测段都不会进入这段轨迹。全程步行可达率只统计已经接通的路线。

取物后若无法原路返回，规划器会从 `returnVia` 查找同一赐福、同一图层的绕行路线。两条轨迹须在同一地面步点相接，且沿途每段都允许按返程方向通行。遇到战场出口时，程序会按穿门位置核对本周目的战斗进度。

返程经过短跨步时，`pickupSpan` 会先核对双向通行凭据。两端须位于同一地图、同一楼层并共用高度基准，高差不得超过一米。程序按返程顺序交换起落点并重算高差，地图与步骤说明会同时标出这次跨步。

取物后若要沿梯子或升降机折返，`pickupSpan` 会逐段核对双向通行凭据和两侧的坐标系。程序会按返程顺序重算高差，再根据玩家所在的一层生成指引。例如，从上层乘梯返回时，手册会提示玩家在井口召回平台，等平台停稳后再乘到下层。

从迎宾厅前往艾格雷教堂时，行程会检查本周目是否已击败神皮贵族。玩家打开火山官邸正门的记录不会解除教堂雾门。

当文字指引的端点标有 `join: true` 时，玩家可以在这个地标接上取物路线。程序先按原有条件求出行程，再从同一赐福逐点核对地面锚点和三维坐标。只有从起点连续重合的路段才能省去折返。单向路段、门槛、地形变化和需要额外动作的路段都保留原走法。总览、逐步指引和高差图都用 `pickupSpan` 截出的同一组路段。

读取器通过 `route` 取得整条路线。要查找接续位置，可以用 `connection` 读取同一编号的地形证据。两个入口会先核对同一份路线索引。地形证据中的摘要必须与原始路线完全对应，否则程序会拒绝拼接。读取器按解压后文件的字节数为索引和连接证据共用的缓存设置 6,291,456 字节上限。路线包使用单独的 8,388,608 字节缓存，能同时保留一次跨区取剑行程的接入段和当地指引。批量读取时，程序会先根据索引和接续表解压后的大小分批。同一批里，属于同一分包的路线会连续读取。两处缓存都按解压后的字节数计量，达到上限时先移除最久没有查阅的文件。返回的证据使用独立副本，修改副本不会影响其他行程。

## 目录与地点

[目录模块](catalog/README.md)负责中英文查询、等级匹配和领取点选择。地图、旧书签和详情页通过同一组编号恢复领取点。

## 行程与分享

`@elden-ring-path/program/journey` 会核对本次查询的目标、起点、版本和进度修订号。页面可以按[行程契约](journey/README.md)读取任意一段，也可以用原有顺序还原分享的路线。地窖封印、单向落点和黄金种子的样例见 [行程测试](https://github.com/FrankeyLing/elden-ring-path-checks/blob/main/程序测试/core/journey.cases.mjs)。

## 历史路网复验

制作命令可从已安装的 `@elden-ring-path/program/history` 调用 `replay`。输入包含原始节点、边以及一批从起点到指定地点的请求。每个请求给出已满足的通行条件、钥匙数量和搜索预算。旧资料只记载是否有钥匙时，按一把计算。要验证传送必须明确给出规则、点亮记录和两端禁用列表。

[赐福间步行](journey/README.md#赐福间步行)共用行程规划器。玩家查找起点、比较路线和打开原路分享时，程序都会核对步行方向、地形与封印记录。

[旧格式转换](history/index.ts)把记录交给同一套 `createPlanner`。结果中的 `blockedEdges` 列出搜索实际遇到的受阻路段。若步行受阻，程序可在剩余预算内用同一规划器查询一条忽略已知条件的路径。该路径只用于列出沿线缺少的条件，不会出现在可走的行程中。旧格式转换模块只随开发包分发。

## 周目进度

`@elden-ring-path/program/progress` 提供批量登记、导入、合并、撤销及旧档迁移。调用方应按[进度模块说明](progress/README.md)核对角色、周目和预期修订号，再提交到设备存储。测试用例在 [周目测试](https://github.com/FrankeyLing/elden-ring-path-checks/blob/main/程序测试/core/progress.cases.mjs)。

## 资源读取

程序通过 `@elden-ring-path/program/release` 打开指定版本。入口配置包含可信清单的字节数、内容摘要、程序版本和分发范围。存放静态文件的目录地址须以斜线结尾。下面的函数在用户选定路线后才读取对应的定位表和路线包。

```js
import { openEdition, webSource } from '@elden-ring-path/program/release';

export async function openWalk(directory, edition, routeId, origin, signal) {
  const data = await openEdition(webSource(directory), edition, signal);
  return data.route(routeId, origin, signal);
}
```

例如，`routeId` 为 `twinblade` 时，调用方应从本版的 `player-guide` 目录取出发赐福编号。选错赐福会在下载路线包前报错。`resource` 负责按名称读取已登记的资源，`registry` 会额外核对资料和规则版本。如果资源采用 `gzip` 压缩，读取器会先核对下载文件的大小与摘要，再按 `unpacked` 字段限定解压后的字节数。更换版本时要重新打开清单，已打开的版本会保留自己的缓存。

| 错误 | 复核位置 |
| --- | --- |
| `missing` | 版本清单的资源名、路线编号及数据站点的响应 |
| `damaged` | 下载长度、内容摘要、解压后大小、路线在包内的位置与起点 |
| `incompatible` | 程序版本和最低读取器版本 |
| `restricted` | 本次运行环境与清单是否具有相同分发范围 |

[发行包测试](https://github.com/FrankeyLing/elden-ring-path-checks/blob/main/程序测试/core/release.cases.mjs) 保留了缺件、串版、截断和中止操作的复现输入。

## 代码许可

玩家程序包采用 [MIT(麻省理工学院许可证, Massachusetts Institute of Technology License, 保留版权及许可声明即可修改和分发代码)](LICENSE)。TypeScript 编译器沿用自身的 Apache 2.0 许可证。地图底图、游戏素材和在线提供的资料另有使用范围。
