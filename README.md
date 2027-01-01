# 交界地行路图

**[打开在线地图](https://frankeyling.github.io/elden-ring-path/) · [试走幽影城][walk] · [使用手册](player/README.md)**

交界地行路图是《艾尔登法环》与《黄金树幽影》的中文步行导航地图。输入物品名、赐福名或地名，就能从熟悉的地点出发，沿途查看岔路、楼层和落脚点。

[![幽影城步行路线，金线从教区入口穿过屋顶和室内通道，通往保藏库阁楼](docs/shadow-keep.jpg)][walk]

[从教区入口到保藏库阁楼][walk]，最容易走错的是从屋顶下到环廊的那一段。点「步行到这里」，再拖动「沿途高差」，就能在地图上找到每次起跳和落地的位置。途经多层建筑时，地图会跟随选中的步骤显示当前楼层。

## 用地图找路

- **认地标。** 地图沿用游戏里的地标图标。搜索「威达姆废墟」，点「地图定位」就能对照周围的洞窟、坑道和破屋。
- **找装备。** 搜索物品并选定取物点，点「设为起点」就能接着找下一件。也可以先设终点，再搜索物品或赐福作为起点。
- **规划往返。** 选好起终点后，点「交换」就能重新规划返程。去程跳下的岩台可能挡住回路，手册会列出沿途的通行条件。
- **记录周目。** 在「本周目」登记已点亮的赐福和拿到的物品。进度保存在当前浏览器里，换设备时可以导出再导入。

**金色实线**标出已有的步行轨迹。遇到**青色虚线**时，请点编号查看走法，因为虚线只指示方向。部分地点尚无完整路线。地图不会读取游戏存档，开门、启用升降机等进度需要手动确认。

## 本地开发

本仓库包含网页、路线规划器和 Windows 本机版启动器。在线版与本机版共用同一套规划逻辑。游戏底图和路线数据单独分发，直接打开源码里的 `index.html` 无法加载完整地图。

在仓库根目录使用 Node.js 22.18 或更高版本运行以下命令，即可编译核心模块。[独立检查仓](https://github.com/FrankeyLing/elden-ring-path-checks/tree/main/程序测试)提供测试用例和运行说明。

```sh
cd core
npm ci --ignore-scripts
npm run build
```

| 开发任务 | 代码与文档 |
| --- | --- |
| 查询物品和获取地点 | [物品目录](core/catalog/README.md) |
| 规划路线、检查通行方向 | [行程规划](core/journey/README.md) · [求解入口](core/journey/solve.ts) |
| 绘制路线和多层地形 | [页面入口](player/main.js) · [地图与坐标](player/map/README.md) |
| 保存和合并周目进度 | [周目记录](core/progress/README.md) · [浏览器存储](player/platform/README.md) |
| 制作和验证可运行的地图 | [网页装配](player/README.md#在线版) · [本机版](launcher/README.md) · [开发工具](https://github.com/FrankeyLing/elden-ring-path-tools) · [验收用例](https://github.com/FrankeyLing/elden-ring-path-checks) |

## 许可

[代码许可证](LICENSE)适用于本仓库的程序和启动器。地图底图与[地标图集](player/map/places.webp)的权利归原权利人所有。

[walk]: https://frankeyling.github.io/elden-ring-path/?page=explore&from=grace_shadow_keep_church_district_entrance&destination=grace_shadow_keep_storehouse_loft
