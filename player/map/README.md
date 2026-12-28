# 玩家地图

页面在具有可用宽度和高度的容器内调用 `createMap`，并加载同目录的 `map.css`。底图、透明路线画布和地点按钮分层绘制。首页打开时就能查询已载入的目录。查询或翻页会复用同一图层正在下载的底图。切换图层会取消先前的请求，解码中的旧图也会在显示前检查取消信号。页面负责将目录中的点投到当前图层的逻辑坐标上。地图接收的点一律为 `[x, y]`，原点在图层左上角。

```js
import {createMap} from './index.js';

const map = createMap(host, {onSelect, onGroup, onHover, onCamera});
const bytes = await edition.resource(resourceName, signal);
if (await map.setPlane({id, width, height, bytes})) {
  map.setPins(pins);
  map.setLines(lines);
  map.fit(points, {padding: 60, maxZoom: 3});
}
```

`width` 和 `height` 使用攻略索引中的逻辑宽高。运行底图会经过缩放，若直接用解码后的图像尺寸换算，标记就会错位。资源读取由版本模块负责。调用方应在收到字节后核对请求仍然有效，再交给 `setPlane`。如果两次解码同时进行，较早的调用会返回 `false`。解码失败时保留原底图。新图层生效时会清除旧标记和折线。

## 路线与标记

`setLines` 接收由 `{points, kind}` 组成的数组。每个对象表示一段连续的路。数据中若有断口，就要在断口两边分别提供独立的点列。绘制时每段都单独起笔。普通路线使用 `walk`，预览使用 `preview`。文字走法使用 `directions` 标出方向，地图会画出青色虚线。短虚线的圆点会居中，避免被步行线的描边遮住。玩家选择文字路标后可以继续看全程。接着按放大键，地图就会对准转角。如果玩家先拖动地图、滚动滚轮或用双指缩放，地图就会跟随手势。只有主动引导中的当前路段才用 `active` 显示方向。独立回程使用 `return`。去程和回程沿同一路段反向通行时，地图会将重合部分标为 `both` 并绘制双向箭头。

`setPins` 接收由 `{id, point, label, kind, count}` 组成的数组。编号在该层必须唯一。`count` 表示同地点的来源组数，默认值为 1。标记支持赐福 `grace`、起点 `start`、岔口 `fork`、换层 `level`、折返 `return`、终点 `end`、危险处 `danger`、地标 `landmark` 和物品 `item`。

文字走法的标记使用 `directions`，其中 `count` 对应手册中的走法编号。地图会优先给起点、终点和编号留出可点击的位置。如果多个编号都指向同一处狭窄的出口，地图会在可见区域内重新排列编号，并用引线标明每段走法的起点。地点名称如果会遮住编号，玩家可以点按标记查看。缩小时，相邻的普通标记会合并。放大后，标记会摊开并用引线指回真实位置。仍然重叠的地点会通过 `onGroup(ids)` 交给地点列表。没有传入此回调时，地图会显示内置列表。玩家选择地点时会触发 `onSelect(id)`。悬停和键盘聚焦会触发 `onHover(id)`，移开时传入 `null`。列表可用 `highlight(id)` 同步高亮。

逐步导航时，地图会优先给当前步骤留出标记位置。调用方传入从 1 开始的 `stepNumber`，并用 `highlight(id)` 选中当前步骤。相邻落脚点太密时，完整文字会挡住路线，这时图标右上角就会显示步骤编号。打开分享链接或回到上一步时，编号会跟随手册中的当前步骤。

## 跨图路线

路线的每个连续路段可以带有图层和底图原点。绘制器只显示当前图层的线段和标记。例如，前往蒙格温王朝采集夜露赫帕草时，玩家在第 21 步看到地表传送入口，翻到第 22 步就能看到地下落点。检查器会核对上一步和下一步的图层，保证地表标记不会留在地下地图上。

地图上的聚合标记可以展开为列表。列表里的方位以这组标记的中心为参照。领取地点列表的方向以当地赐福为参照。

## 回程与折返点

The map compares a walk with its recorded return in world space. A return may contain extra samples between two shared anchors. Every sample must stay within ten centimetres of the outbound segment and advance in reverse order. A gap ends the comparison.

调用方可以从 `marks.js` 导入 `returnPlan`，每次传入同一条路线的去程和独立回程。每段的 `points` 保存地图坐标，`world` 保存一一对应的三维世界坐标。楼上和楼下的路投影后可能重叠，所以匹配前必须保留高度。

去程的世界坐标记录到小数点后四位。程序按相同精度核对回程两端是否依次对应去程的终点和起点。如果回程在两端之间多记了几个点，这些点就必须沿原路反向推进，且与去程线段的距离都不超过十厘米。只要回程中间出现绕行、掉头或断口，地图就会保留独立的回程线。

| 返回字段 | 用法 |
| --- | --- |
| `lines` | 可直接传给 `setLines`。去程拆分后仍按原顺序保留坐标。`routeId`、`part` 和 `first` 分别记录路线、原段编号和首点在原段中的序号。若要突出当前步骤，应保留 `normalized` 标记，避免再次匹配。 |
| `turn` | 去程末点与回程起点吻合时返回折返点的地图坐标，否则返回 `null`。 |
| `forks` | 数组按回程顺序记录共用路段与独立路段之间的连接点。断口两侧的坐标不会相连。 |

## 视野与操作

The map recalculates the automatic route overview when the usable area changes. A manual view retains its center and scale. On an eligible candidate row, press Right Arrow to focus its map pin. Escape closes an open group first, then returns to the row.

可用区域改变时，地图会重新调整路线总览的比例。如果玩家已手动调整视野，转屏后会保留原来的中心和比例。在当前图层上已有对应标记的候选行中，按右方向键可将焦点移到地图标记。退出键会先收起已展开的地点列表，再按一次就会回到原来的候选行。

- `setInsets({left, right, top, bottom})` 接收遮挡地图的面板边距，单位为屏幕像素。页面应先设置边距，再调用 `fit(points, options)`。省略点列可显示全图。
- `camera()` 返回图层 `plane`、逻辑中心 `center`、缩放倍率 `zoom` 和手动操作标记 `manual`。转屏和面板变动会保留逻辑中心。关闭临时查询后可以用 `restore(camera)` 恢复同一图层的视野。
- 从长途行程打开一段受封印阻挡的步行路线时，地图会暂时保留行程总览。玩家确认通行后，地图会缩放到这段路线。返回总览时，浏览器会恢复原来的视野。
- `bookmark()` 会记录当前视野、标记、折线、高亮地点和自动缩放范围。玩家预览途经地点后，调用方应先切回书签的 `view.plane` 图层，再调用书签的 `restore()` 恢复行程地图。
- `focus(point, zoom)` 定位到指定点，省略倍率就沿用当前倍率。`zoom(factor)` 可按比例缩放。更新标记或折线时，地图会保留玩家手动调整过的视野。
- 玩家可以拖动、滚轮缩放或双指缩放。键盘聚焦地图后，方向键可平移，加减键可缩放，Home 键可查看全图。若页面自带工具栏，可在创建地图时传入 `controls: false`。
- `onCamera(camera)` 提供最新视野。页面离开时应调用 `destroy()`，释放底图地址和尺寸观察器。

## 独立复验

浏览器测试通过发行包中的读取器载入底图，并在六种视口中核对标记中心、触控区域和点击位置。测试也会检查滚轮锚点、双指缩放、键盘选择、列表焦点、控件避让、断口透明像素以及换层时迟到的解码结果。

在史东薇尔城的流刑士兵套装路线中，去程和回程各分三段。浏览器测试会从试装包独立读取这条路线，核对两处重合路段、折返点和四个连接点。人工构造的反例覆盖同向通行、投影重叠的楼层、局部折返和断口。
