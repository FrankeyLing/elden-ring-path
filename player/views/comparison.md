# Approaches to one pickup / 同一领取点的走法

If a pickup confirms a switch on the route, the guide shows the switch once and recalculates the itinerary when its state changes. A manual record survives correction of the pickup.

如果领取物品可以确认沿途的机关状态，手册就会在路线上显示一次机关提示。机关状态变化时，手册会重新查询路线。撤销领取记录时，手册会保留玩家单独登记的机关状态。

The planner supplies both options for the same pickup. `panel.js` passes the selected steps, the gate state and the remaining key count to `comparison.js`. Choosing a card switches the instructions below it. An unavailable card shows the planner’s reason and stays disabled.

规划器会为同一个领取点返回两种走法。`panel.js` 把当前步骤、机关状态和剩余的钥匙需求交给 `comparison.js`。玩家选中走法后，下方的详细步骤就会切换。暂时无法选用的走法会显示规划器给出的原因。

In the itinerary overview, solid lines follow recorded walking distances. A gold band reserves a fixed width for a written leg with unknown length. When both ends share a verified height reference, a dashed line shows the net change across that band. The angle does not represent slope. Each crossing uses the closest calibrated grace on either side. Drawing extra footholds does not add to the recorded length. Without a shared reference, the chart separates the measured stretches.

行程概览按已知步行距离绘制实线。文字指引段没有里程记录，所以图中会为它留出固定宽度的金色区域。如果两端的高度能换算到同一基准，虚线就会连接两端，标出净高差。图中这段宽度固定，所以虚线的倾角不代表实际坡度。每段高差都以两侧最近的已校准赐福为准。连续跳跃时，图中会给各个落脚点留出间距，避免几次起落重叠成一条竖线。这些间距不计入步行里程。火山官邸的东侧山洞和正门各有一套高度换算值，所以图表会按出口相邻的地块校准高差。如果缺少共同的高度基准，图中就会分开绘制各段实线。

The elevation chart follows the selected walk. Drag to preview a step, then release to center the map on it. Arrow keys move one step at a time. Selecting a map marker moves the chart cursor without confirming arrival.

从大道旁露台前往地底大道旁时，地图会核对井沿和木门内侧的轨迹标识、三维坐标及地图投影。核对通过后，地图与高差图共用井底通道的实测轨迹，整段行程从大道旁露台开始连续编号。两架梯子的上下端分别标高，共用同一里程。玩家可以点「从井沿下井」跳到第一架梯子。若任一侧轨迹缺失或不匹配，地图就保留文字走法和方向提示。

玩家点选沿途高差图时，手册会列出所选路段的两端、步骤编号和动作。地图会定位到当前楼层，突出该步的轨迹和落脚点。文字指引段会标出起点和终点。玩家可以用方向键逐步查看，点「回到全程」恢复原来的视野。点击地图上的步骤标记也会移动光标，玩家确认到达后才会更新进度。

`geometry.js` uses the same ground points and footholds as the map. Each leg ends at the distance shown in the guide. Across map frames the chart uses the measured rise, as the two frames can use different height origins. `elevation.js` leaves a gap at transfers and missing heights.

`geometry.js` 与地图共用地面轨迹和落脚点，每段终点的里程都与攻略一致。因为相邻地图的高度基准可能不同，跨图时会按连接记录中的实测高差换算。`elevation.js` 会在转场和缺少高度记录的地方断开曲线。

The origin picker runs the same planner in reverse, including the departure and landing restrictions on transfers. Each distance includes the final pickup leg. The list distinguishes measured walks, directions without a continuous trace, and routes through lit graces.

玩家更换起点时，规划器会从当地赐福反向查找可用的出发地，同时核对传送方向和点亮记录。列表会分别标出完整步行、分段走法和经已点亮赐福中转的行程。显示的距离包含领取末段。

When only the local guide is open, the itinerary keeps the selected origin. The guide names the local grace where the directions begin. Choosing another origin preserves the item and the exact pickup site.

玩家打开当地攻略后，行程栏会保留原起点，并注明当地指引从哪处赐福开始。换起点时，手册会保留物品和选定的领取地点。

Both grace and pickup pages use `confirmTravel` to show the intended landing. Confirmation records the missing graces for this journey cycle. Permission to travel expires on reload. Canceling it leaves the recorded graces intact. A walking leg in a trip between graces opens the existing step guide for that leg.

赐福页和取物攻略都通过 `confirmTravel` 展示传送落点。玩家确认后，手册会把缺少的赐福登记为本周目已点亮。本次传送许可会在刷新时失效。玩家取消许可后，已点亮的记录会保留。若赐福之间的快速旅行包含步行路段，玩家可以点开该段的逐步指引。

If a measured route needs a gate confirmation, an available detour appears before the gate controls. Opening a segment or withdrawing confirmation keeps the original endpoints. A trip that ends at a lift can open on the departure layer when the arrival layer has no route markers.

如果有可直接走的绕行路线，手册会把它列在原路线的开门条件之前。玩家查看单段走法或撤销开门确认时，手册会保留原起终点。行程以升降梯结束且终点层没有路线标记时，地图会先展开出发层。

The overview draws every measured leg using the same route reader as the step view. Each numbered marker uses the position of its leg in the itinerary. For directions longer than 140 characters, the guide starts new lines at sentence boundaries and keeps one marker for the entire leg. Redrawing the same route reuses the existing zoom buttons. A dotted bearing requires two known positions on the same layer and contributes no walking distance. The zoom control fits both ends of that same bearing and saves the previous map view until the player returns.

选定终点后，地图会用逐步指引的路线读取器画出各段轨迹。玩家点地图上的编号就能跳到对应的走法。一段走法超过 140 个字符时，手册会在句末分行，方便玩家在转弯或跳落后接着读。同一路段共用一个地图编号。即使中间有一段缺少地图标记，后面的编号也能找到对应的步骤。地图重绘时会复用行程里已有的放大按钮。文字段的两端都能在同一层地图上定位时，地图会用虚线标出方向。虚线不计入步行距离。点「放大这段虚线」就能在同一视野里看清虚线两端，点「返回」可以恢复原先的视野。

The trip and its shared preview use the same entrance instructions. Players confirm the Volcano Manor door and the Godskin Noble encounter separately. At a transfer, the player can locate a known departure grace and return to the same view without clearing the trip.

行程与分享预览共用一份通行提示。玩家可以分别确认火山官邸正门和神皮贵族的战斗进度。遇到须传送的地点时，玩家可以定位已知的出发赐福，随后点「返回」就能回到原来的行程视野。

The itinerary lists actions and conditions for passages such as a ride across a ravine or a lift between floors. Players can open a measured walking leg or locate an intermediate stop and return to the original trip. A pair of landmarks without directions stays a reference.

手册会在“沿途走法”中列出骑马、乘升降机和穿过城门等动作及通行条件。玩家可以点“查看这段步行”单独打开带轨迹的路段，或点“定位”在地图上预览途经地点。返回后会保留原起点和终点。只有地名的连接会显示为“途经地点参考”。

Each approach lists the changes of map layer and fast travel instructions before the total walking distance and number of trips. A crossing can move into the common list only once for each match of route and direction. The comparison reads both plans from the index and uses the selected pickup trace for their common last section.

每张卡都会先列出换层位置和传送动作，再显示累计步行距离和传送次数。两条路经过同一条路段时，只有行进方向相同的两次经过才会合并显示。比较两条路时，页面会读取索引中的路段信息，再复用当前走法的末段轨迹，所以不用下载另一条路的全部坐标。

The panel asks for terrain or seal confirmation when the approach requires it. For the pickup, `walkView` associates each marked step with its receipt and calls `gateFor`. The shared list retains the step order, dims confirmed gates and counts each unopened seal once. Stonesword Keys and Imbued Sword Keys have separate totals. Layer names appear only when both endpoints have known layers.

如果赐福之间的步行路线受地形或封印限制，手册就会提示玩家确认通行条件。到了领取点所在的末段，`walkView` 会按衔接步骤查找对应凭据，并调用 `gateFor` 识别机关。两条路共同经过的地点会按顺序列出。玩家确认机关已打开后，页面会淡化该项。清单只统计尚未解封的雕像，每座只计一次，并且会分开列出石剑钥匙和魔石剑钥匙的数量。只有已知两端的图层时，页面才会标出换层方向。

When the pickup has more than four crossings, ordinary landings and steps move into an expandable list. Gates, portals and changes of map stay visible. The detailed guide retains every warning in walking order.

末段超过四处衔接时，玩家可以展开查看沿途的普通落脚点和台阶。机关、传送门和地图切换会一直显示。详细攻略会按行走顺序保留每处警告。

Search results use the matched category label for category hits. Names and aliases keep their regular item type.

按类别搜到的结果会标出命中的类别。按名称或别名搜到的结果会沿用物品类型。
