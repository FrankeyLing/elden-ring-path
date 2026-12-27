// Keep equal scores stable across locale settings and insertion orders.
// 分值相同时仍按固定顺序弹出，不受语言设置与插入顺序影响。
export class Frontier {
    before;
    heap = [];
    constructor(before) {
        this.before = before;
    }
    add(value) {
        const items = this.heap;
        let i = items.length;
        while (i > 0) {
            const parent = (i - 1) >> 1;
            if (!this.before(value, items[parent]))
                break;
            items[i] = items[parent];
            i = parent;
        }
        items[i] = value;
    }
    take() {
        const items = this.heap;
        const top = items[0];
        const last = items.pop();
        if (items.length) {
            let i = 0;
            while (i * 2 + 1 < items.length) {
                let child = i * 2 + 1;
                if (child + 1 < items.length && this.before(items[child + 1], items[child]))
                    child++;
                if (!this.before(items[child], last))
                    break;
                items[i] = items[child];
                i = child;
            }
            items[i] = last;
        }
        return top;
    }
}
