# Approaches to one pickup / 同一领取点的走法

The planner supplies both options for the same pickup. `panel.js` passes the selected steps, the gate state and the remaining key count to `comparison.js`. Choosing a card switches the instructions below it. An unavailable card shows the planner’s reason and stays disabled.

规划器会为同一个领取点返回两种走法。`panel.js` 把当前步骤、机关状态和剩余的钥匙需求交给 `comparison.js`。玩家选中走法后，下方的详细步骤就会切换。暂时无法选用的走法会显示规划器给出的原因。

The origin picker uses the planner’s reverse walking search from the local grace. Each distance includes the fixed pickup leg. If the approach is unavailable, the guide identifies both ends of the missing leg and labels the local distance separately.

玩家更换起点时，规划器会从当地赐福沿步行路段反向查找可用起点。列表显示的距离包含到领取点的末段。如果前段缺失，手册会标明缺失路段的两端，并单独列出当地距离。

Each approach lists the changes of map layer and fast travel instructions before the total walking distance and number of trips. A crossing can move into the common list only once for each match of route and direction. The comparison reads both plans from the index and uses the selected pickup trace for their common last section.

每张卡都会先列出换层位置和传送动作，再显示累计步行距离和传送次数。两条路经过同一条路段时，只有行进方向相同的两次经过才会合并显示。比较两条路时，页面会读取索引中的路段信息，再复用当前走法的末段轨迹，所以不用下载另一条路的全部坐标。

The approach index contains no gate crossings. For the pickup, `walkView` already associates each marked step with its receipt and calls `gateFor`. The shared list retains the step order, dims confirmed gates and counts each unopened seal once. Stonesword Keys and Imbued Sword Keys have separate totals. Layer names appear only when both endpoints have known layers.

赐福之间的路段索引中没有机关衔接。到了领取点所在的末段，`walkView` 会按衔接步骤查找对应凭据，并调用 `gateFor` 识别机关。两条路共同经过的地点会按顺序列出。玩家确认机关已打开后，页面会淡化该项。清单只统计尚未解封的雕像，每座只计一次，并且会分开列出石剑钥匙和魔石剑钥匙的数量。只有已知两端的图层时，页面才会标出换层方向。

When the pickup has more than four crossings, ordinary landings and steps move into an expandable list. Gates, portals and changes of map stay visible. The detailed guide retains every warning in walking order.

末段超过四处衔接时，玩家可以展开查看沿途的普通落脚点和台阶。机关、传送门和地图切换会一直显示。详细攻略会按行走顺序保留每处警告。

Search results use the matched category label for category hits. Names and aliases keep their regular item type.

按类别搜到的结果会标出命中的类别。按名称或别名搜到的结果会沿用物品类型。
