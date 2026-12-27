# Approaches to one pickup / 同一领取点的走法

The planner supplies both options for the same pickup. `panel.js` passes the selected steps, the gate state and the remaining key count to `comparison.js`. Choosing a card switches the instructions below it. An unavailable card shows the planner’s reason and stays disabled.

规划器会为同一个领取点返回两种走法。`panel.js` 把当前步骤、机关状态和剩余的钥匙需求交给 `comparison.js`。玩家选中走法后，下方的详细步骤就会切换。暂时无法选用的走法会显示规划器给出的原因。

The origin picker uses the planner’s reverse walking search from the local grace. Each distance includes the fixed pickup leg. If the approach is unavailable, the guide identifies both ends of the missing leg and labels the local distance separately.

玩家更换起点时，规划器会从当地赐福沿步行路段反向查找可用起点。列表显示的距离包含到领取点的末段。如果前段缺失，手册会标明缺失路段的两端，并单独列出当地距离。

When only the local guide is open, the itinerary keeps the selected origin. The guide names the local grace where the directions begin. Choosing another origin preserves the item and the exact pickup site.

玩家打开当地攻略后，行程栏会保留原起点，并注明当地指引从哪处赐福开始。换起点时，手册会保留物品和选定的领取地点。

Both grace and pickup pages use `confirmTravel` to show the intended landing. Confirmation records the missing graces for this journey cycle. Permission to travel expires on reload. Canceling it leaves the recorded graces intact. A walking leg in a trip between graces opens the existing step guide for that leg.

赐福页和取物攻略都通过 `confirmTravel` 展示传送落点。玩家确认后，手册会把缺少的赐福登记为本周目已点亮。本次传送许可会在刷新时失效。玩家取消许可后，已点亮的记录会保留。若赐福之间的快速旅行包含步行路段，玩家可以点开该段的逐步指引。

When the planner returns only a sequence of reference points for the walk, the panel lists them in order without drawing a path or displaying a distance. Each point with a position can temporarily replace the map with its own pin. Returning restores the bookmarked map and keeps the same destination.

如果规划器只查到了途经地点，手册就按顺序列出这些地点。由于路段缺少连续轨迹，地图不会画线，手册也不会显示这段路的距离。玩家可以在地图上单独查看有坐标的地点，点“返回”恢复原行程地图，终点保持不变。

Each approach lists the changes of map layer and fast travel instructions before the total walking distance and number of trips. A crossing can move into the common list only once for each match of route and direction. The comparison reads both plans from the index and uses the selected pickup trace for their common last section.

每张卡都会先列出换层位置和传送动作，再显示累计步行距离和传送次数。两条路经过同一条路段时，只有行进方向相同的两次经过才会合并显示。比较两条路时，页面会读取索引中的路段信息，再复用当前走法的末段轨迹，所以不用下载另一条路的全部坐标。

The panel asks for terrain or seal confirmation when the approach requires it. For the pickup, `walkView` associates each marked step with its receipt and calls `gateFor`. The shared list retains the step order, dims confirmed gates and counts each unopened seal once. Stonesword Keys and Imbued Sword Keys have separate totals. Layer names appear only when both endpoints have known layers.

如果赐福之间的步行路线受地形或封印限制，手册就会提示玩家确认通行条件。到了领取点所在的末段，`walkView` 会按衔接步骤查找对应凭据，并调用 `gateFor` 识别机关。两条路共同经过的地点会按顺序列出。玩家确认机关已打开后，页面会淡化该项。清单只统计尚未解封的雕像，每座只计一次，并且会分开列出石剑钥匙和魔石剑钥匙的数量。只有已知两端的图层时，页面才会标出换层方向。

When the pickup has more than four crossings, ordinary landings and steps move into an expandable list. Gates, portals and changes of map stay visible. The detailed guide retains every warning in walking order.

末段超过四处衔接时，玩家可以展开查看沿途的普通落脚点和台阶。机关、传送门和地图切换会一直显示。详细攻略会按行走顺序保留每处警告。

Search results use the matched category label for category hits. Names and aliases keep their regular item type.

按类别搜到的结果会标出命中的类别。按名称或别名搜到的结果会沿用物品类型。
