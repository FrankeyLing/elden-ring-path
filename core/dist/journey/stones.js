// Each cue describes one measured approach, including the run-up or stepping stones.
// 每条提示都要与实测路径吻合，包括助跑区和中间的踏石。
const crossings = [
    {
        origin: 'grace_mountaintops_of_the_giants_ancient_snow_valley_ruins', floor: 'm60', rise: -.0117,
        anchors: [['54251971d63c62eadba9cf84', '1a4f6368094215486fe813ef']],
        points: [[13057.0879, 1602.0207, 14562.7485], [13054.9083, 1602.009, 14562.6507]],
        cue: { title: '沿谷底向东跳回', label: '谷底雪地',
            detail: '面向东方，沿谷底向前短跳约 2.2 米。落稳后再沿亮线走。走法按地形推算，尚未实走。',
            lost: '如果身旁是陡坎，请退回谷底的跳跃标记。' },
    },
    {
        origin: 'grace_nokron_eternal_city', floor: 'm12_07_00_00', rise: -.348,
        anchors: [['82a46003fbc2045eff5facac', '46a15103ea2f548d33bfb3e1']],
        points: [[832.0273, -583.234, 1216.6516], [830.9205, -583.582, 1214.1718]],
        cue: { title: '跳回碎石堆', label: '碎石堆',
            detail: '站在石沿外的平地上，朝北偏东跳约 2.7 米，落到高约 0.3 米的碎石堆上。',
            lost: '请退回亮线尽头，朝北偏东找石沿后方的碎石堆。' },
    },
    {
        origin: 'grace_liurnia_of_the_lakes_main_stillwater_cave', floor: 'm31_04_00_00', rise: -.098,
        anchors: [['19d4d496a2578b389b2ddf14', 'a3f918d7fa93f11364851349']],
        points: [[5.9134, 221.3671, -82.8551], [5.8934099, 221.4666711, -82.8850747],
            [6.99185, 221.4882323, -84.61595], [9.10385, 221.4325303, -87.94395],
            [10.2022901, 221.2789538, -89.6748253], [10.0323, 221.2691, -89.5048]],
        cue: { title: '助跑跳过裂缝', label: '裂缝',
            detail: '面朝西北，沿平岩助跑约 2 米，在边缘起跳。越过约 3.9 米的裂缝后，向前走约 2 米接回亮线。',
            lost: '请先避开腐败信徒的远程攻击，再回到裂缝东南侧的平岩上。' },
    },
    {
        origin: 'grace_altus_plateau_mt_gelmir_road_of_iniquity', floor: 'm60', rise: -1.2634,
        anchors: [['3d1148b83f5d7728f4c6e5f2', 'c2265f306c572a6dffee4f3a']],
        points: [[9262.7327, 962.7817, 13883.5978], [9264.5967, 962.7078104, 13884.1456], [9266.276, 961.5183, 13886.2499]],
        cue: { title: '经平岩跳回高处', label: '平岩',
            detail: '向西南跳约 2.7 米，落到高约 1.2 米的平岩上。站稳后向西偏南跳约 1.9 米，回到高处。',
            lost: '请回到岩坡上的亮线尽头，面朝西南找到上方的平岩。' },
    },
    {
        origin: 'grace_liurnia_of_the_lakes_main_stillwater_cave', floor: 'm31_04_00_00', rise: -1.6411,
        anchors: [['f83b8142bba078c936d46836', '7cc65f8b6e0712863ed135c0']],
        points: [[-8.0324, 217.4042, -83.742], [-9.5258, 216.8409168, -84.30645], [-9.1748, 215.7631, -85.613]],
        cue: { title: '经岩台跳回上层', label: '岩台',
            detail: '向北偏西跳约 1.4 米，落到高约 1.1 米的岩台上。站稳后向东偏北跳约 1.6 米，回到上层。',
            lost: '请回到亮线尽头，面朝北偏西，找到高约 1.1 米的岩台。' },
    },
    {
        origin: 'grace_ancestral_woods', floor: 'm12_02_00_00', rise: -1.5906,
        anchors: [['9df6834ba81cd006e2263e5d', 'dbf4424b80c75ba91e04f5f8']],
        points: [[1059.0246, -610.8723, 1463.786], [1060.0866, -611.2715774, 1462.70765], [1061.8681, -612.4629, 1462.5176]],
        cue: { title: '经石梁跳回高处', label: '石梁',
            detail: '向西跳约 1.8 米，落到高约 1.2 米的石梁上。站稳后向西北跳约 1.5 米，回到上方石梁。',
            lost: '请回到下方石梁的亮线尽头，面向西侧找到中间的石梁。' },
    },
    {
        origin: 'grace_scadu_altus_main_scadu_altus_west', floor: 'm61', rise: -1.3318,
        anchors: [['b3205af595be112dbe3b72c6', '83aed83557958bfa7859ee50'],
            ['28eebfb30538e0a8e1e76356', '377a8c58d1e4d6c9a0b955f5']],
        points: [[12279.776, 386.3956, 11620.806], [12281.1577, 386.2183687, 11619.95525], [12281.049, 385.0638, 11618.0108]],
        cue: { title: '经踏石跳回上方岩沿', label: '踏石',
            detail: '从岩坡向北跳约 1.9 米，登上高约 1.2 米的踏石。站稳后向西偏北跳约 1.6 米，回到上方岩沿。',
            lost: '请先回到岩坡北侧的亮线尽头，找到两段亮线之间的踏石。' },
    },
    {
        origin: 'grace_scadu_altus_moorth_ruins', floor: 'm61', rise: 1.9394,
        anchors: [['a498c5b9bf58a060f53a2950', '9e2c5773a15c35fdad7aca23']],
        points: [[12505.059, 385.7212, 11206.997], [12506.285, 386.61257664, 11206.18], [12507.516, 387.6606, 11206.074]],
        cue: { title: '经踏石跳回下方岩坡', label: '踏石',
            detail: '先向西跳约 1.2 米，落到中间的踏石上。站稳后向西北跳约 1.5 米，回到下方岩坡。',
            lost: '请回到岩台边缘，找两条亮线之间的踏石。' },
    },
    {
        origin: 'grace_altus_plateau_main_rampartside_path', floor: 'm60', rise: 1.4683,
        anchors: [['956f6827d721a644e7dc8832', '45217a00190c64f3954f2322']],
        points: [[10752.64, 887.3794, 13526.1012], [10751.2828123, 888.3554195, 13525.3862525], [10752.64, 888.8477, 13524.6259]],
        cue: { title: '经踏石跳回下层', label: '踏石',
            detail: '先向西偏北跳约 1.6 米回到踏石。站稳后向东偏北跳约 1.5 米回到对面岩台。',
            lost: '请回到亮线尽头，向西偏北找两段亮线之间的踏石。' },
    },
    {
        origin: 'grace_altus_plateau_main_rampartside_path', floor: 'm60', rise: -.7715,
        anchors: [['e86e4f2ff4ee2b23856f910b', '8ce6a5b5cfa04d8d60286777']],
        points: [[10750.701, 888.2795, 13524.858], [10749.1803385, 887.6106687, 13524.5030112], [10747.3208, 887.508, 13524.7221]],
        cue: { title: '经踏石跳回高处', label: '踏石',
            detail: '先向东跳约 1.9 米回到踏石。站稳后向东偏北跳约 1.6 米回到对面岩台。',
            lost: '请回到亮线尽头，向东找两段亮线之间的踏石。' },
    },
    {
        origin: 'grace_limgrave_stormhill_warmasters_shack', floor: 'm60', rise: -1.2278,
        anchors: [['15821cea7a176073ce0b490f', '73590e49de660e4d3e63c132']],
        points: [[11023.296, 196.3141, 9988.8348], [11022.6547112, 195.5927515, 9990.0668662], [11021.4245, 195.0863, 9991.0345]],
        cue: { title: '经踏石跳回高处', label: '踏石',
            detail: '先向东南跳约 1.6 米回到踏石。站稳后向南偏东跳约 1.4 米回到对面岩台。',
            lost: '请回到亮线尽头，向东南找两段亮线之间的踏石。' },
    },
    {
        origin: 'grace_limgrave_stormhill_warmasters_shack', floor: 'm60', rise: 1.212,
        anchors: [['efbf6ddd081cf3c6e8692372', '8bc33898ed6a865e5f5d9fd1']],
        points: [[11076.6786, 179.2298, 10094.8498], [11077.6302322, 179.3371992, 10093.5933137], [11078.348, 180.4418, 10095.27]],
        cue: { title: '经踏石跳回下层', label: '踏石',
            detail: '先向南偏西跳约 1.8 米回到踏石。站稳后向西北跳约 1.6 米回到对面岩台。',
            lost: '请回到亮线尽头，向南偏西找两段亮线之间的踏石。' },
    },
    {
        origin: 'grace_limgrave_stormhill_warmasters_shack', floor: 'm60', rise: 0.4132,
        anchors: [['7579a71897dd8514037db2f8', '5df935fb0525fccb9f03768d']],
        points: [[11085.7598, 179.8264, 10097.7455], [11086.5183787, 179.9137341, 10099.1259041], [11086.239, 180.2396, 10100.632]],
        cue: { title: '经踏石跳回下层', label: '踏石',
            detail: '先向南跳约 1.5 米回到踏石。站稳后向南偏西跳约 1.6 米回到对面岩台。',
            lost: '请回到亮线尽头，向南找两段亮线之间的踏石。' },
    },
];
// A stone may appear in two surveys. Never mix anchors from different surveys.
// 同一块石头可能有两份测量记录，起落点的锚点必须来自同一份记录。
export function stoneReturn({ trace, evidence }, index, footholds) {
    if (!footholds?.length)
        return;
    const before = evidence.parts[index], after = evidence.parts[index + 1];
    const from = trace.parts[index].points.at(-1), to = trace.parts[index + 1].points[0];
    const same = (a, b) => a.every((n, i) => n === b[i]);
    return crossings.find(({ origin, floor, rise, anchors, points }) => trace.origin === origin && before.floor === floor && after.floor === floor &&
        evidence.links[index].rise === rise &&
        anchors.some(([a, b]) => before.anchors.at(-1) === a && after.anchors[0] === b) &&
        points.length === footholds.length + 1 && same(points[0], from) && same(points.at(-1), to) &&
        footholds.every((point, i) => same(points[i + 1], point)))?.cue;
}
