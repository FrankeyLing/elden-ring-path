# Old map records / 旧版地图进度

## Upgrade / 接续旧进度

Open the current cycle and choose “接续本机旧记录” on the same browser and origin as the earlier map. To move a backup to a different browser or address, use “导入文件”. The original keys and the file stay intact. A successful upgrade creates a separate cycle. Select “打开接续周目” to switch after the stored copy has been read back. Importing the same backup again preserves changes made since the first upgrade.

在原来浏览地图的设备和网址上，打开“本周目”并选择“接续本机旧记录”。如果换了浏览器或网址，可以先在旧地图导出进度，再点“导入文件”。程序会保留原始记录，另存一份新周目并读回核对。核对成功后，玩家可以选择“打开接续周目”。再次导入同一份旧档时，程序会保留玩家后来做的修改。

The review download lists original keys, values and reasons. For example, when an old key could refer to several places, the player can inspect those places before marking one. If every row needs review the upgrade creates no empty cycle. Keep the original file to reproduce the review later.

“导出待核对清单”会列出原编号、原始内容和原因。例如，同一件奖励有多处拾取地点时，玩家可以先核实地点再登记。若所有记录都需要核对，程序就不会新建空周目。以后可以用原文件重新生成清单。

## Mapping / 对应关系

`legacy.js` reads matching `player-recovery@1` records. The worker uses the active edition’s verified catalog, historical guide entries and route bytes. The shared `migrateLegacy` function applies priority and conflict rules. For each instruction, the adapter checks the endpoint, map layer, direction, exact position and action. The `pending/` prefix preserves an open step until the player confirms arrival. The old step number is retained only in the review data.

`legacy.js` 读取与当前资料版本匹配的 `player-recovery@1` 记录。后台线程会从当前版本读取目录、旧版攻略登记和路线文件，再交给公共进度模块的 `migrateLegacy` 函数统一处理优先级和冲突。程序会核对终点、图层、行进方向、精确位置和动作。尚未确认的步骤带有 `pending/` 前缀，玩家确认到达后才会进入下一步。旧步数仅供查阅，路线插入转弯后也能按位置接续。

The original backup bytes identify both the separate profile and its initial operation. The store commits once, verifies the decoded records and exposes the new profile for selection. Failed writes remain pending until retry or cancellation.

程序按旧档原文生成独立周目和首次迁移操作的编号。存储模块会一次写完并读回核对，写入失败时会保留本批内容供重试或取消。

## Verification / 复验

Run the following command in the [checks repository](https://github.com/FrankeyLing/elden-ring-path-checks/tree/main/程序测试) with the path to the program checkout. The fixtures cover aliases, shared claims, moved steps, withdrawn locations and collisions.

在[检查仓](https://github.com/FrankeyLing/elden-ring-path-checks/tree/main/程序测试)中运行下列命令并指定程序仓路径，可复验旧编号、共同领取、步骤重排、地点撤回和重复记录。

```sh
npm run test:program -- ../elden-ring-path
```
