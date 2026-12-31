import { reverseStep } from './connect.js';
import { check } from './contract.js';
import { stoneReturn } from './stones.js';
import { returnLeg, wallWarning } from './sections.js';
const boundary = { title: '沿路跨过交界处', label: '地块交界',
    detail: '核对两段亮线相接的位置，确认脚下有路再跨过交界处。', lost: '请退回交界处。' };
const step = { title: '跨到对面的落脚点', label: '短跨步',
    detail: '沿亮线走到边缘，确认对面有落脚处后再跨过去。', lost: '请核对亮线两端的落脚点。' };
const lift = (link) => link.kind === 'event_lift' || link.kind === 'paired_lift';
function returnCue(origin, link, [x, , z], [u, , v]) {
    const span = Math.hypot(u - x, v - z);
    if (link.kind === 'stone_steps' && link.rise > 3 && span > 11) {
        return { title: '沿洞底向南上坡', label: '洞底缓坡',
            detail: '沿洞底向东南走约 2 米，右转后向南上坡约 10 米。',
            lost: '如果已经走到山崖上，请回到下方的洞口。' };
    }
    if (link.kind === 'switch_door') {
        if (origin === 'grace_scadu_altus_main_cathedral_of_manus_metyr')
            return {
                title: '从大教堂正门出去', label: '大教堂正门',
                detail: '从门内朝北穿过已经打开的正门，出门后沿亮线走向下一处标记。',
                lost: '请回到教堂中间的通道，面朝北面的正门。'
            };
        if (origin === 'grace_stormveil_secluded_cell')
            return {
                title: '穿过圣堂双扇门', label: '圣堂双扇门',
                detail: '从圣堂穿过已经打开的双扇门，回到葛瑞克的战场。',
                lost: '请先回到圣堂朝向战场的双扇门前。'
            };
        if (origin === 'grace_limgrave_main_waypoint_ruins_cellar')
            return {
                title: '离开宝物室', label: '宝物室门',
                detail: '穿过已经打开的宝物室门，沿亮线回到地下室的赐福。',
                lost: '请回到宝物室通往战场的门前。'
            };
        return { title: '从毒沼穿过井底铁门', label: '井底铁门',
            detail: '确认铁门已经打开，穿过门洞，沿水道回到井梯下方。',
            lost: '请先回到毒沼一侧的铁门前。' };
    }
    if (link.kind === 'encounter_gate') {
        if (origin === 'grace_stormveil_secluded_cell')
            return {
                title: '从战场返回深处小房间', label: '战场出口',
                detail: '确认本周目已击败葛瑞克。等联机雾墙消失后，穿过门洞走回深处小房间。',
                lost: '请回到战场内侧的亮线尽头。'
            };
        return { title: '穿过战场入口', label: '战场入口',
            detail: '确认本周目已击败这处战场的首领。等联机雾墙消失后，从门洞中央走回战场。',
            lost: '请回到战场外的亮线尽头。' };
    }
    if (link.kind === 'stone_steps' || (link.kind === 'native_transfer' && span > 2.5 && link.rise < 0)) {
        const bearing = Math.round(Math.atan2(v - z, u - x) * 8 / Math.PI);
        const compass = ['东', '东偏北', '东北', '北偏东', '北', '北偏西', '西北', '西偏北',
            '西', '西偏南', '西南', '南偏西', '南', '南偏东', '东南', '东偏南'];
        const heading = compass[(bearing + 16) % 16];
        if (span <= 2.1) {
            const flame = origin === 'grace_limgrave_weeping_peninsula_tombsward_catacombs';
            const hint = flame ? '等火焰熄灭后再穿过走廊。' : '';
            return { title: '向' + heading + '穿过门洞', label: '门洞',
                detail: hint + '对准门洞中央，沿地面向' + heading + '走到另一侧的亮线起点。',
                lost: '请回到这一层的门洞前，核对亮线两端的位置。' };
        }
        const drop = Math.round(-link.rise * 10) / 10;
        return { title: '向' + heading + '跳到下方岩台', label: '岩沿跳跃',
            detail: '面向' + heading + '，对准前方约 ' + (Math.round(span * 10) / 10) + ' 米、低约 ' + drop +
                ' 米的岩台。走到亮线尽头，再向前跳到标记处。',
            lost: '请回到起跳点，核对对面岩台的位置。' };
    }
    if (link.kind === 'ladder') {
        const up = link.rise > 0;
        const start = up ? '梯底' : '梯顶';
        return { title: up ? '沿梯子向上爬' : '沿梯子向下爬', label: '梯子',
            detail: '在' + start + '正对梯子站好。出现攀爬提示后，' + (up ? '向上爬到梯顶。' : '向下爬到梯底。'),
            lost: '请回到' + start + '，核对攀爬提示。' };
    }
    if (lift(link)) {
        const level = link.rise > 0 ? '上层' : '下层';
        return { title: '乘升降机到' + level, label: '升降机',
            detail: '如果平台不在本层，请先用井口旁的拉杆召回平台。等平台停稳后再乘到' + level + '。',
            lost: '请回到井口，核对楼层和升降机的位置。' };
    }
    return link.kind === 'native_transfer' ? step : boundary;
}
// Follow the surveyed cave floor back uphill. No single jump covers this distance.
// 沿实测洞底逐步上坡，这段距离不能一次跳过。
function caveSlope(gap, from, to) {
    const { footholds } = gap;
    if (!footholds || footholds.length !== 30 || !to.every((n, i) => footholds.at(-1)?.[i] === n))
        return false;
    return footholds.every((p, i) => {
        const prev = i ? footholds[i - 1] : from;
        const run = Math.hypot(p[0] - prev[0], p[2] - prev[2]);
        const drop = prev[1] - p[1];
        return p.length === 3 && p.every(Number.isFinite) && run > .38 && run < .42 && drop > .06 && drop < .19;
    });
}
// A reverse transfer starts at the opposite landing, in the opposite height frame.
// 反向过界时从另一侧落脚点出发，实际高差和地图高度基准差都要反号。
function returnTransfer(track, index, gap) {
    const { trace, evidence } = track;
    const link = evidence.links[index];
    // A reviewed climb and a short step have different height limits in the same local frame.
    // 同一坐标系内，攀爬与短跨步的高度范围不同。
    const vertical = lift(link) || link.kind === 'ladder';
    const from = trace.parts[index].points.at(-1);
    const to = trace.parts[index + 1].points[0];
    const span = Math.hypot(from[0] - to[0], from[2] - to[2]);
    // The second rock has a separate measured jump. The first transfer grants no permission here.
    // 第二处岩沿要单独核对跳跃方向和距离，不能沿用第一处的返程许可。
    const single = link.kind === 'stone_steps' && (gap.footholds?.length ?? 0) <= 1 &&
        Math.abs(to[1] - from[1] - link.rise) < .0001;
    const ledge = single && link.rise > 0 && link.rise <= 1.2 && span > 2.5 && span <= 3;
    const doorway = single && Math.abs(link.rise) <= .31 && span > 0 && span <= 2.1;
    const slope = link.kind === 'stone_steps' && link.rise < -3 && link.rise >= -3.5 &&
        span > 11 && span < 12 && caveSlope(gap, from, to);
    const arena = link.kind === 'encounter_gate' && Math.abs(link.rise) <= .2 && span > 0 && span <= 2.25;
    // Each verified entrance has a distinct pair of landing anchors, even on identical cellar floors.
    // 地下室的两份地形外观相同，门槛两侧的锚点仍要分开核对。
    const anchored = (before, after) => evidence.parts[index].anchors.at(-1) === before && evidence.parts[index + 1].anchors[0] === after;
    const floor = evidence.parts[index].floor;
    const stone = link.kind === 'stone_steps' && stoneReturn(track, index, gap.footholds);
    const church = trace.origin === 'grace_stormveil_secluded_cell' && floor === 'm10_00_00_00' &&
        link.rise === 0 && Math.abs(span - .519) < .001 && anchored('415cf8a83aa3c75ec8fc2daa', 'b8cade924ba26194ad38fd99');
    const cellar = trace.origin === 'grace_limgrave_main_waypoint_ruins_cellar' && floor === 'm60' &&
        link.rise === .1103 && Math.abs(span - 1.692) < .001 &&
        (anchored('096de9c73cdeab8c37212012', '07f76a30734a6b29b107d7b0') ||
            anchored('7347a96c61225cb3debe2ccc', '4344cfec59e7033e87607220'));
    const door = link.kind === 'switch_door' && gap.mechanism?.kind === 'door' && (church || cellar);
    const well = link.kind === 'switch_door' && gap.mechanism?.kind === 'wellDoor' &&
        floor === 'm20_00_00_00' && link.rise === 0 && Math.abs(span - 2) < .001 &&
        anchored('9a71dce9e0f437666c4f2156', '213b666e8d140425b1c0da0a');
    const cathedral = link.kind === 'switch_door' && gap.mechanism?.kind === 'opening_side' &&
        'flag' in gap.mechanism && gap.mechanism.flag === 2051458560 &&
        trace.origin === 'grace_scadu_altus_main_cathedral_of_manus_metyr' && floor === 'm61' &&
        link.rise === .007 && Math.abs(span - 2.16013) < .0001 &&
        anchored('1df6ae8d059393da09c23764', 'b563c10d27cda3d4223a10b4');
    const action = vertical ? Math.abs(link.rise) > 2 :
        stone || ledge || doorway || slope || arena || door || well || cathedral || (link.kind === 'native_transfer' && Math.abs(link.rise) <= 1);
    const local = action && link.offsetY === undefined && link.meters === 0 &&
        !trace.receipt?.crossMap && !trace.parts[index].frame &&
        !trace.parts[index + 1].frame && evidence.parts[index].floor === evidence.parts[index + 1].floor;
    check(link.forward && link.reverse && (link.kind === 'map_edge' || local), 'pickup return crossing');
    const back = { ...link, forward: link.reverse, reverse: link.forward, rise: -link.rise,
        ...(link.offsetY === undefined ? {} : { offsetY: -link.offsetY }) };
    // At the middle landing, the lower cabin can occupy exactly the same doorway as the upper cabin.
    // 两部轿厢共用中层井口。上行前要核对哪部轿厢停在中层。
    if (trace.origin === 'grace_mountaintops_main_giants_mountaintop_catacombs' && lift(link)) {
        check(floor === 'm30_18_00_00', 'cabin floor');
        if (link.kind === 'paired_lift' && back.rise === 25.2808) {
            check(anchored('a175eafb5fd4b9922bd8f5b6', 'aff2d02d7a7bc9989f63ca4f'), 'side lift landing');
            return { link: back, turn: returnCue(trace.origin, back, to, from) };
        }
        if (link.kind === 'event_lift' && back.rise === 79.9331) {
            check(anchored('30d47ffef121f6834423b320', '1c34093c6614cba7ffcbf303'), 'lower cabin landing');
            return { link: back, turn: { title: '从井底乘到中层', label: '双轿厢升降机',
                    detail: '若井底没有轿厢，先拉井旁的拉杆。等轿厢停稳，踩踏板上升约 80 米。抵达中层后走出轿厢，回到井边石台。',
                    lost: '请沿亮线回到井底的拉杆旁。' } };
        }
        const upper = link.kind === 'paired_lift' && back.rise === 79.9814 &&
            anchored('45093225dde45936c7ce20fb', 'd5841592ec8d9f174855f87d');
        check(upper || (link.kind === 'event_lift' && back.rise === 79.9534 &&
            anchored('9c351f43e1404e435c811e77', '47094996d576dd0cd72d70ea')), 'upper cabin landing');
        return { link: back, turn: { title: '乘上层轿厢返回赐福所在层', label: '双轿厢升降机',
                detail: '在中层井口抬头看。若上方另有一部轿厢，踩一下眼前的踏板，立刻退回石台，让空厢下行。等上层轿厢停在面前后，登上去踩踏板，上升约 80 米。',
                lost: '请回到中层井口。上方没有另一部轿厢时，直接乘面前的轿厢上行。' } };
    }
    return { link: back, turn: stone || returnCue(trace.origin, back, to, from) };
}
function instructions(stops, point, next) {
    const start = stops[point], end = stops[next];
    const [x, , z] = start.position, [u, , v] = stops[point + 1].position;
    const bearing = Math.round(Math.atan2(v - z, u - x) * 4 / Math.PI);
    const heading = ['东', '东北', '北', '西北', '西', '西南', '南', '东南'][(bearing + 8) % 8];
    const title = x === u && z === v ? '沿亮线前进' : '向' + heading + '出发';
    const meters = Math.round(Math.abs(end.distance - start.distance));
    const rise = Math.round(end.position[1] - start.position[1]);
    const slope = rise ? '，' + (rise > 0 ? '升高' : '下降') + '约 ' + Math.abs(rise) + ' 米' : '';
    const hint = (meters ? '沿亮线走约 ' + meters + ' 米' : '走到下一处标记') + slope + '。';
    return [title, hint, '抵达标记后核对下一段亮线。', '请退回上一处标记，核对高度和箭头。'];
}
// Both guides must mark the same complete interval. Never inherit a landmark after turning away early.
// 去返两份指引都须标出同一段路。玩家提前转弯时不沿用原路线的地标提示。
function landmark(track, trace, cue, stops, reverse) {
    const back = trace.retrace?.steps;
    if (!back || trace.parts.length !== 1 || !track.evidence.canDepart || !track.evidence.parts[0]?.reverse)
        return;
    const next = trace.guide.steps[trace.guide.steps.indexOf(cue) + 1];
    if (!next || next[0] !== 0 || next[1] <= cue[1])
        return;
    const last = track.stops.length - 1;
    const peer = back.findIndex(step => step[0] === 0 && step[1] === last - next[1] && step[7] === '沿途地标');
    if (peer < 0 || back[peer + 1]?.[0] !== 0 || back[peer + 1]?.[1] !== last - cue[1])
        return;
    const at = reverse ? stops[0].point - next[1] : cue[1] - stops[0].point;
    const end = at + next[1] - cue[1];
    if (!stops[at]?.key || !stops[end]?.key || stops.slice(at + 1, end).some(s => s.key))
        return;
    return { at, words: reverse ? back[peer] : cue };
}
// A fork changes the meaning of the old destination, turn numbers and pickup text.
// Retain measured waypoints and actions only on edges that are actually traversed.
// 从岔口转向后，原终点、步骤编号和领取提示都可能失效。仅保留沿途标记及本次经过的动作。
function clippedGuide(track, trace, rows, links, turns) {
    const reverse = !!turns;
    const steps = [], labels = [], levels = [];
    let low = Infinity, high = -Infinity, offset = 0;
    for (const [part, stops] of rows.entries()) {
        const start = stops[0], last = stops.length - 1;
        if (part)
            offset += rows[part - 1].at(-1).position[1] + links[part - 1].rise - start.position[1];
        for (const stop of stops) {
            low = Math.min(low, stop.position[1] + offset);
            high = Math.max(high, stop.position[1] + offset);
        }
        const crossing = part < links.length;
        const marks = new Set([0, last]);
        const actions = new Map();
        const terrain = new Map();
        for (const cue of trace.guide.steps) {
            if (cue[0] !== start.part)
                continue;
            const marker = cue[7];
            // Warn on the approach, before crossing the wall or the door from either side.
            // 穿墙或过门前先提示，反向走时提示也要移到门的另一侧。
            const action = marker === '隐藏墙' || marker === '用钥匙开门';
            const point = reverse ? start.point - cue[1] - Number(action) : cue[1] - start.point;
            if (point < 0 || point > last || (action && point === last))
                continue;
            if (marker === '沿途地标') {
                const segment = landmark(track, trace, cue, stops, reverse);
                if (segment)
                    actions.set(segment.at, segment.words);
            }
            marks.add(point);
            terrain.set(point, trace.guide.levels[cue[2]].replace(/^第 \d+ 段·/, ''));
            if (action || (!reverse && marker === '衔接' && crossing))
                actions.set(point, cue);
        }
        const points = [...marks].sort((a, b) => a - b);
        for (const [i, point] of points.entries()) {
            const cue = actions.get(point);
            const name = (rows.length === 1 ? '' : '第 ' + (part + 1) + ' 段·') + (terrain.get(point) ?? '沿途地形');
            if (!levels.includes(name))
                levels.push(name);
            const level = levels.indexOf(name);
            if (point === last && crossing && turns) {
                const turn = turns[part];
                steps.push([part, point, level, turn.title, turn.detail, '沿下一段亮线前进。', turn.lost, '衔接']);
                labels.push(turn.label);
            }
            else if (cue) {
                const [, , , title, hint, next, lost, marker] = cue;
                if (marker === '衔接' || marker === '沿途地标') {
                    steps.push([part, point, level, title, hint, next, lost, marker]);
                }
                else {
                    const wall = marker === '隐藏墙';
                    const back = wall ? wallWarning : '门锁着时，请先' + title + '。';
                    steps.push([part, point, level, reverse && wall ? '检查隐藏墙' : title, reverse ? back : hint,
                        '通过后沿亮线前进。', '请核对通道入口的位置。', marker]);
                }
                labels.push(marker === '衔接' || marker === '沿途地标' ? title : marker);
            }
            else if (point === last) {
                check(!crossing, 'missing pickup crossing');
                steps.push([part, point, level, '抵达本段终点', '请核对脚下高度和地图标记。', '', '请沿亮线退回上一处转弯。']);
                labels.push('本段终点');
            }
            else {
                const text = instructions(stops, point, points[i + 1]);
                steps.push([part, point, level, ...text]);
                labels.push(text[0]);
            }
        }
    }
    const length = Math.abs(rows.at(-1).at(-1).distance - rows[0][0].distance);
    return { steps, labels, levels, length, relief: Math.round(high - low) };
}
// The planner indexes all stops consecutively, including both sides of each transfer.
// 规划器按整条路线连续编号，换层前后的落脚点各占一个下标。
export function pickupSpan(track, first, last) {
    const { stops, evidence } = track;
    const trace = track.trace;
    const reverse = first > last;
    const lo = Math.min(first, last), hi = Math.max(first, last);
    check(Number.isInteger(first) && Number.isInteger(last) && lo >= 0 && hi < stops.length, 'pickup span');
    check(trace.guide?.steps?.length && !trace.receipt?.approachOnly &&
        trace.receipt?.gaps?.length === evidence.links.length, 'incomplete pickup');
    if (reverse) {
        check(evidence.canDepart, 'pickup departure');
        for (let i = first; i > last; i--)
            check(reverseStep(track, i).allowed, 'pickup return');
    }
    const a = stops[lo].part, b = stops[hi].part;
    const links = evidence.links.slice(a, b), gaps = trace.receipt.gaps.slice(a, b);
    check(links.every((link, i) => link.forward && link.kind === gaps[i]?.reason), 'pickup crossing');
    if (lo === 0 && hi === stops.length - 1) {
        if (!reverse)
            return { ...trace, links };
        if (!links.length)
            return { ...returnLeg(trace, trace.origin), links };
    }
    const rows = [];
    const selected = stops.slice(lo, hi + 1);
    for (const stop of reverse ? selected.reverse() : selected) {
        if (rows.at(-1)?.[0]?.part !== stop.part)
            rows.push([]);
        rows.at(-1).push(stop);
    }
    const parts = rows.map(row => ({ ...trace.parts[row[0].part], points: row.map(s => s.position) }));
    const transfers = reverse ? links.map((_, i) => returnTransfer(track, b - 1 - i, gaps.at(-1 - i))) : undefined;
    const travel = transfers?.map(t => t.link) ?? links;
    const turns = transfers?.map(t => t.turn);
    const receipt = { start: stops[first].position, end: stops[last].position,
        ...(trace.receipt.crossMap ? { crossMap: true } : {}),
        gaps: turns ? turns.map((turn, i) => {
            const gap = gaps.at(-1 - i);
            const { footholds } = gap;
            // The last foothold becomes the start. Restore the original departure at the other end.
            // 原来的最后一个落脚点变为起点，末端补上原来的出发点。
            const back = footholds && footholds.length > 1
                ? [...footholds.slice(0, -1).reverse(), parts[i + 1].points[0]] : undefined;
            return { reason: gap.reason, detail: turn.detail, ...(back && { footholds: back }) };
        }) : gaps };
    return { id: trace.id, origin: trace.origin, parts, receipt, links: travel,
        guide: clippedGuide(track, trace, rows, travel, turns) };
}
