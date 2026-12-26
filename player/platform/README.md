# 浏览器周目存储

`openProgressStore({program, scope, accepts})` 打开一个角色的一个周目。调用方传入安装包的进度模块、当前角色和周目编号、数据版本以及目录校验函数。浏览器将角色与周目组成存储键。遇到不兼容的数据版本，读取器会保留原记录并返回错误。

```js
import * as program from '@elden-ring-path/program/progress';
import {openProgressStore} from './progress.js';

const store = await openProgressStore({program, scope, accepts});
const current = store.state.view;
const operation = program.editProgress(current, {
  operationId: crypto.randomUUID(),
  expectedRevision: current.revision,
  changes: [{kind: 'claim', id: claimId, value: true}],
}, accepts);
const result = await store.save(operation);
```

## 当前周目

页面会先核对浏览器保存的角色与周目标识。若浏览器拒绝写入新标识，玩家可以继续查看攻略。此时存储模块会在提交进度之前调用 `beforeWrite` 再次核对标识。如果另一页已切换角色，写入就会停止，当前修改可以导出备份。

## 页面状态

`store.state.saved` 是最后读到的持久记录。设备拒绝首次读取时，该字段为 `null`，页面可读取 `state.error` 向玩家说明原因。页面使用 `state.view` 展示当前记录。存在未保存操作时，这个视图包含玩家刚才的修改。

- `save` 在同一笔浏览器数据库事务中核对修订号并写入整份快照。事务完成后才返回 `saved`。如果刷新与登记同时发生，存储模块会按提交顺序处理。排队期间原记录已变化时，页面会提示玩家核对后再试。切换角色前应等待 `state.busy` 恢复为假。
- 遇到 `unsaved` 时，页面应保留原位置，持续显示“尚未保存”，并提供重试与导出。后续编辑以 `state.view` 为基础。调用 `retry()` 会把所有暂存操作一起重试。调用 `exportText()` 可以取得包含这些操作的完整进度文件。
- 其他页面先写入同一周目时，调用方会收到 `stale`、`duplicate` 或 `occupied`。灵庙冲突的返回值包含实际使用地点和追忆。若重试时出现冲突，暂存内容会继续保留。页面可调用公共模块的 `previewImport` 和 `mergeProgress`，把暂存内容合入最新的 `state.saved`。确定后调用 `save(transaction, {resolvePending: true})`。
- `store.events` 在读写结束后发出 `change`。其他标签页提交相同角色和周目的修改后，浏览器会发出 `invalidate`。页面可在空闲时调用 `refresh()` 读回最新记录。浏览器禁用跨页通知时，页面重新获得焦点也会触发失效检查。

玩家切换周目前，页面应先确认暂存操作已经写入或导出。关闭旧实例时调用 `close()`。浏览器禁止存储时，未导出的暂存操作会随页面关闭而丢失。

## 文件接续

玩家在“本周目”导入同一周目的进度时，可以展开“查看导入差异”。页面按 `previewImport` 返回的冲突标记列出本机原值和文件记录。所有冲突共用一次选择。两台设备独立记下相同结果时，程序会自动合并操作历史。

玩家离开导入页以后，可以回到“本周目”查看上次的分组数量与冲突选择，再展开“预览撤销”。`previewUndo` 会把导入后重新编辑过的记录单独列出。撤销只恢复其余项目。如果每项都改过，页面会保留预览并隐藏撤销按钮。地点、物品与机关名称沿用玩家目录和通行规则。

页面在玩家展开明细时才向目录查询名称。每组先列出 20 项，玩家点“继续查看”就能读下一批。键盘焦点会移到新显示的首项。导入其他周目时，冲突提示会写明合并目标。玩家可以在下方切换到该周目，核对这次导入的撤销记录。

`library.js` 按角色和周目编号查找存档。读取文件时先核对文件大小和版本，再逐条核对已确认地标的路线编号、地标序号与三维坐标。导入使用同一存储适配器的独立实例，因此导入失败时当前进度仍可读取。玩家选择保留本机或采用文件后，程序会重新检查当前修订号。如果其他页面已经改过记录，就重新计算冲突。

## 浏览器复验

先按[网页试装说明](../README.md#试装)准备同版程序包。验收仓安装该版本后，将 `PROGRESS_JS` 设为本目录下 `progress.js` 的绝对路径，再从验收仓根目录运行 `npm run audit:progress -- "$PROGRESS_JS"`。测试使用独立的浏览器环境和临时回环端口。

测试在写入时注入配额异常，并在读回、提交及撤销时分别制造中断。另一浏览器环境从实际下载的文件恢复记录。两个标签页同时领取同一奖励、选择同一座灵庙时，测试会核对最终记录和失效通知。隔离用例还覆盖禁止存储、不同角色和周目以及不兼容的数据版本。
