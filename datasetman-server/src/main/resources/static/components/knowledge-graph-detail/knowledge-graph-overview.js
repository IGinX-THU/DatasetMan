/**
 * 知识图谱「全图概览」渲染器 —— Sigma.js 2.4.0 (WebGL) + graphology 0.25.4
 *
 * 单画布统一视图：不再区分「力导子图」与「全图概览」，所有节点在全图中拥有固定坐标，
 * 首屏只渲染一个局部 ~150 点视野，后台流式增量把全图节点/边追加进同一张图；
 * 用户滚轮缩小（camera.ratio 增大）逐步拉远看到全貌，绝不重排、绝不重置相机。
 *
 * 流畅性设计（针对 5万节点 / 20万边）：
 *   1. 数据只灌一次：graphology 建图 → Sigma 一次性把节点/边打包成 WebGL 缓冲；
 *      之后平移缩放只改相机矩阵，由 GPU 重投影，主线程不重排、不逐帧重建几何。
 *   2. 建图分块 + 让出主线程，加载遮罩可正常绘制，不出现长时间白屏。
 *   3. 布局两阶段：先 O(N+E)「随机播种 + 邻域平均松弛 + 半径分位数归一」出均匀圆盘
 *      （随机播种让各类颜色均匀混布；松弛让相连节点靠拢、hub 聚中心），
 *      再用 ForceAtlas2（Barnes-Hut 近似，vendor 于 lib/sigma/forceatlas2.esm.min.js）
 *      分块迭代 ~150-300 轮做力导向精化：拉开簇团、留出簇间空隙，真力导向观感。
 *   4. 交互绝不调 renderer.refresh()：那会 O(N+E) 全量重算。
 *      点击/搜索只走相机动画 + 一张轻量 2D overlay 画布画一跳邻域（≤600 点）。
 *   5. 20万条边按关系类型共用最多 16 个属性对象（Sigma 内部会浅拷贝），显著降低 JS 堆占用。
 *   6. 边显隐走 nodeReducer/edgeReducer：「自适应 LOD」由相机 ratio 联动，也可手动锁定档位；
 *      类别/关系图例可点击过滤。切换档位才触发一次 refresh()（用户主动操作），
 *      全部边/节点始终在 GPU 缓冲中，平移缩放从不 O(N+E) 重算。
 *   7. 定位：本视图充当「全图 minimap / 规模导航」——单击节点即回调宿主，
 *      由宿主切回力导子图并定位展开该节点（对齐 Neo4j Bloom 的概览→钻取模型）。
 *
 * Shadow DOM 兼容：Sigma 的 MouseCaptor 在 document 上判断 e.target === container，
 * 而 shadow DOM 会把 e.target 重定向到宿主元素，导致 hover 失效。
 * 因此这里在容器上补一个 mousemove 桥接，直接向 captor 派发带本地坐标的 mousemove。
 */
class KnowledgeGraphOverview {
    constructor(container, hooks) {
        this.container = container;
        this.hooks = hooks || {};
        this.renderer = null;
        this.graph = null;
        this.overlay = null;
        this.overlayCtx = null;
        this._sourceNodes = null;
        this._sourceEdges = null;
        this.nodeIndex = new Map();   // id -> { rawLabel, labelType, properties, degree }
        this._spotlight = null;       // 聚光灯节点集合（下钻预览/返回回看）
        this._dimNodeCache = new Map();
        this._dimEdgeCache = null;
        this._drillArmed = true;      // 缩放下钻武装位（缩回远景时重新武装）
        this._drillTimer = null;
        this._userZoomIn = false;     // 只有用户滚轮/按钮「放大」才允许自动下钻
        this._wheelHandler = null;    // mouseCaptor 的 wheel 订阅（destroy 时解绑）
        this._nodeSizeRef = 2;        // 概览节点 size 中位数（ratio=1 时的像素半径）
        this.selectedNode = null;
        this.selectedNeighbors = [];
        this.neighborCount = 0;
        this.hoveredKey = null;
        this.edgesHidden = false;
        this.edgeMode = 'auto';   // 'auto' 缩放联动 LOD | 'manual' 手动档位
        this.edgeLevel = KnowledgeGraphOverview.EDGE_LEVEL;
        this._lodLevel = 1;          // 初始相机 ratio=1 → 中景档
        this._lastAppliedLod = 1;
        this._lodTimer = null;
        this._refreshTimer = null;
        this._pendingRefresh = false;   // 增量刷新排队中（供宿主 loading 生命周期判定）
        this._nodeTypeFilter = new Set();  // 被隐藏的节点类别
        this._edgeTypeFilter = new Set();  // 被隐藏的关系类型
        this._hiddenNodeCache = new Map(); // 颜色 -> 隐藏版节点属性对象（复用，避免 refresh 产生海量临时对象）
        this._edgeTypeByIndex = [];        // 边序号 -> 关系类型（边 ID 固定为 'e'+序号）
        this._edgeTypeCounts = new Map();  // 关系类型 -> 边数（供图例计数）
        this.nodeTypeCounts = new Map();   // 节点类别 -> 数量（供图例计数）
        this._edgeCount = 0;
        this._hiddenEdgeCache = new Map();  // 按颜色复用 hidden 版属性对象，避免 refresh 时产生海量临时对象
        this._sizedEdgeCache = new Map();   // 按「颜色|线宽」复用变宽版属性对象
        this._camRatio = 1;                 // 当前相机 ratio（camera updated 事件同步）
        this._viewBBox = null;              // 固定全图布局：当前视口在图坐标中的包围盒（裁剪跨屏长边）
        this._fixedLayout = false;
        this._destroyed = false;            // destroy() 置位：让 render 中的异步循环及时中断
        this._lastSizeRatio = 1;            // 上次做边宽补偿时的 ratio（漂移检测）
        this._lodHiddenNodes = new Set();   // 节点 LOD：当前档位下被隐藏的低度数节点
        this._nodeLodLevel = -1;            // 已应用节点 LOD 的档位
        this.edgeTypeColors = new Map();  // 关系类型 -> 颜色（供图例使用）
        this._hoverHandler = null;
        this._leaveHandler = null;
        this._drawOverlay = this.drawOverlay.bind(this);
    }

    /** 分块大小：每块灌完后让出一次主线程 */
    static get NODE_CHUNK() { return 5000; }
    static get EDGE_CHUNK() { return 12000; }
    /** FA2 精化每块迭代数：每块结束 yield 一次并刷新进度（块内同步阻塞，块间让出主线程） */
    static get FA2_CHUNK() { return 15; }
    /** 一跳邻域 overlay 最多画多少个邻居（避免 hub 节点画上万条线） */
    static get OVERLAY_NEIGHBOR_LIMIT() { return 600; }
    /** 边默认色（未标注关系类型时使用） */
    static get EDGE_COLOR() { return '#8496b3'; }
    /** 按关系类型着色：不同关系的边交织成可辨识的彩色线网，而不是一层灰雾 */
    static get EDGE_PALETTE() {
        return ['#7b8fb5', '#a07bb0', '#6d9d91', '#b08761',
                '#b0718b', '#6d92ae', '#97935f', '#8b8ba8'];
    }
    static get MAX_EDGE_TYPES() { return 16; }
    /** Sigma 的 line 程序在屏幕上最少 1.7px，size 只影响放大后的观感 */
    static get EDGE_SIZE() { return 0.35; }
    /**
     * 边显示档位：全部边始终在 GPU 缓冲里，按档位点亮不同比例。
     * 21 万条边同时铺满一屏时线与线之间没有空隙，只会是一整块底色，
     * 因此默认抽样点亮一部分，用户可一键切到「全量」看真实规模。
     */
    static get EDGE_LEVELS() {
        return [
            { label: '边: 精简', percent: 12, filter: '' },
            { label: '边: 均衡', percent: 35, filter: 'brightness(0.94)' },
            { label: '边: 全量', percent: 100, filter: 'brightness(1.06)' }
        ];
    }
    static get EDGE_LEVEL() { return 0; }
    /**
     * 缩放联动语义缩放（LOD）档位：ratio 越大 = 拉得越远（点越挤），点亮比例越低；
     * ratio 越小 = 放得越大，点亮越多、标签阈值越低（标签越多）。
     * minRatio 是进入该档的下限（ratio ≥ minRatio 命中，从大到小依次判定）。
     * 相机停止变化 260ms 后才跨档重算一次，拖动/缩放过程中绝不 refresh。
     */
    static get LOD_LEVELS() {
        return [
            { minRatio: 2,        percent: 8,   labelThreshold: 7,   label: '远景' },
            { minRatio: 1,        percent: 18,  labelThreshold: 5.5, label: '中景' },
            { minRatio: 0.35,     percent: 40,  labelThreshold: 3.5, label: '近景' },
            { minRatio: 0.12,     percent: 75,  labelThreshold: 1.5, label: '细看' },
            { minRatio: -1,       percent: 100, labelThreshold: 0,   label: '细看' }
        ];
    }
    /** 相机更新后到应用 LOD 的静默期（用户停止缩放/拖动多久后才重算） */
    static get LOD_SETTLE_MS() { return 260; }
    /**
     * 节点 LOD：各档位（远景→细看）保留的「度数排名前 K%」节点。
     * 5 万节点全画出来（视口约 1200×700）平均点距只有 ~4px，糊成一团实心球——
     * 主流大图工具（Neo4j Bloom / Linkurious / Graphistry / GraphMaps）从不一次
     * 呈现全部实体：远景只画高度数骨架，滚轮放大逐档浮现更多节点与边。
     * 关联边在 edgeReducer 里随端点隐藏一并消失，远景自然只剩稀疏骨架。
     */
    static get NODE_LOD_KEEP() { return [0.05, 0.12, 0.3, 0.6, 1]; }

    /** 节点骨架 LOD 只对超大子集生效：缩放扩容档位（150→600→…）本身就是 LOD，
     *  小档位下再做 5% 骨架抽样会把节点藏光（远景只剩几个点，表现为“没图”） */
    static get NODE_LOD_MIN_NODES() { return 10000; }

    /** 边点亮百分比只对大边量生效：小子集（前几档扩容）边就几百上千条，全量点亮 */
    static get EDGE_PERCENT_MIN() { return 5000; }

    /**
     * 能力检测：WebGL 可用，并且支持 32 位索引。
     * 20 万条边在 Sigma 的矩形边程序下约 120 万顶点，超过 Uint16 索引上限，
     * 必须是 WebGL2 或带 OES_element_index_uint 扩展的 WebGL1。
     */
    /**
     * 语义缩放的共用刻度：节点的屏幕直径（CSS px）。
     * - 概览 Sigma：节点 shader 里 u_ratio = 1/√camera.ratio、u_scale = pixelRatio，
     *   gl_PointSize = size * 2 * u_ratio * u_scale ⇒ CSS 直径 D = 2*size/√ratio。
     * - 子图 G6：圆形节点随画布矩阵线性缩放 ⇒ D = defaultNode.size * zoom（见宿主 NODE_BASE_PX）。
     * 两图各自换算成同一个 px 量再比较，切换判据与两套 zoom/ratio 数值彻底解耦。
     */
    /** 概览节点半径 size：布局写图与宿主「构建前估算」共用同一公式，保证阈值不失真 */
    static nodeSizeOf(deg, nodeCount) {
        const sizeScale = Math.min(1, Math.sqrt(3500 / Math.max(1, nodeCount)));
        return Math.max(1.2, Math.min(14, (3.4 + 2.4 * Math.log10(1 + deg)) * sizeScale));
    }

    /**
     * 固定全图坐标的节点半径（图坐标单位）：Sigma 屏幕直径 = 2*size/√ratio。
     * 全图 ratio=1 时 5 万节点平均点距约 4px，普通点须 ~1.4px 才不糊成实心色块；
     * 拉近到 ratio≈0.055 时同一点自然放大到 ~6px，符合「拉远看全貌」的几何缩放。
     */
    static fixedNodeSizeOf(deg, initRatio) {
        // 初始视野屏幕直径 ≈ 22px（与 G6 力导子图 defaultNode.size 一致），
        // 半径固定在图坐标中，随相机 ratio 增大按 1/√ratio 自然逐渐变小
        const r0 = Math.max(0.0005, Math.min(1, initRatio || 1));
        const base = 11 * Math.sqrt(r0);
        return base * (1 + 0.25 * Math.log10(1 + (deg || 0)));
    }
    static get MIN_CAMERA_RATIO() { return 0.0005; }  // 与 renderer 设置一致
    static get MAX_CAMERA_RATIO() { return 4; }
    /** 缩放停更后多久才做切换判定 */
    static get DRILL_SETTLE_MS() { return 600; }

    static isSupported() {
        if (KnowledgeGraphOverview._supported !== undefined) return KnowledgeGraphOverview._supported;
        if (!window.Sigma || !window.graphology) return (KnowledgeGraphOverview._supported = false);
        try {
            const probe = document.createElement('canvas');
            const gl = probe.getContext('webgl2') || probe.getContext('webgl');
            if (!gl) return (KnowledgeGraphOverview._supported = false);
            const webgl2 = typeof WebGL2RenderingContext !== 'undefined'
                && gl instanceof WebGL2RenderingContext;
            const ok = webgl2 || !!gl.getExtension('OES_element_index_uint');
            const lose = gl.getExtension('WEBGL_lose_context');
            if (lose) lose.loseContext();
            return (KnowledgeGraphOverview._supported = ok);
        } catch (e) {
            return (KnowledgeGraphOverview._supported = false);
        }
    }

    static unsupportedReason() {
        if (!window.Sigma || !window.graphology) return 'Sigma.js / graphology 组件未加载';
        return '当前浏览器不支持 WebGL2（或 32 位索引扩展），无法渲染 20 万级关系边';
    }

    /**
     * 让出主线程给加载遮罩一次绘制机会。
     * 后台标签页 / 无头浏览器里 rAF 可能完全不触发，必须加 setTimeout 兜底，
     * 否则整个构建 Promise 会永久挂起。
     */
    yieldFrame() {
        return new Promise(resolve => {
            let done = false;
            const finish = () => { if (!done) { done = true; resolve(); } };
            if (typeof requestAnimationFrame === 'function') requestAnimationFrame(finish);
            setTimeout(finish, 24);
        });
    }

    report(onProgress, text) {
        if (typeof onProgress === 'function') onProgress(text);
    }

    /**
     * 聚光灯：仅高亮指定节点及其一跳邻域（下钻预览/返回回看）。传空清除。
     */
    setSpotlight(id) {
        if (!id || !this.graph || !this.graph.hasNode(id)) {
            this.clearSpotlight();
            return;
        }
        const neigh = new Set([id]);
        this.graph.forEachNeighbor(id, (nb) => neigh.add(nb));
        this._spotlight = neigh;
        this.requestRefresh();
    }

    clearSpotlight() {
        if (!this._spotlight) return;
        this._spotlight = null;
        if (this.renderer) this.requestRefresh();
    }

    /**
     * 增量刷新入口（固定/力导向所有模式共用）：
     * 走 Sigma 的 scheduleRefresh 合并同一帧内的多次请求，并用 soft process
     * 复用已分配的 GPU 缓冲与索引（跳过 allocate/computeIndices 的大数组重建），
     * 避免流式每批 append / FA2 精化各触发一次同步全量 refresh 阻塞主线程。
     */
    requestRefresh(hard = false) {
        if (!this.renderer || this._destroyed) return;
        this._pendingRefresh = true;
        if (hard || typeof this.renderer._scheduleRefresh !== 'function') {
            this.renderer.scheduleRefresh();
        } else {
            this.renderer.needToSoftProcess = true;
            this.renderer._scheduleRefresh();
        }
    }

    /** 是否仍有未完成的增量刷新（宿主 loading 据此等待渲染真正落盘） */
    hasPendingRefresh() {
        const r = this.renderer;
        return !!(this._pendingRefresh || (r && (r.needToProcess || r.needToSoftProcess || r.renderFrame)));
    }

    /**
     * 相机飞入指定节点（250ms 平移）。只平移、不改 ratio：
     * 切换前后节点尺寸必须连续，若这里顺带把 ratio 压到 0.12，节点会突然胀大 3 倍。
     * getNodeDisplayData 返回归一化 [0,1] 坐标，与相机 x/y 同坐标系；
     * graph 原始坐标是布局半径上千的数，直接拿来设置相机会飞到图外。
     */
    flyToNode(id) {
        if (!this.renderer || !this.graph || !this.graph.hasNode(id)) return;
        const d = this.renderer.getNodeDisplayData(String(id));
        if (!d) return;
        this.renderer.getCamera().animate({ x: d.x, y: d.y }, { duration: 250 });
    }

    /** 当前（或指定 ratio）视图下代表节点的屏幕直径，CSS px */
    nodeSizePx(ratio) {
        let r = Number(ratio);
        if (!(r > 0)) {
            r = this.renderer ? this.renderer.getCamera().getState().ratio : 1;
        }
        r = Math.max(KnowledgeGraphOverview.MIN_CAMERA_RATIO,
            Math.min(KnowledgeGraphOverview.MAX_CAMERA_RATIO, r));
        return 2 * this._nodeSizeRef / Math.sqrt(r);
    }

    /** 全图默认视图（ratio=1）下的节点直径 */
    defaultNodeSizePx() { return this.nodeSizePx(1); }

    /** 渐进式重渲染用：读取当前相机 ratio（图重建后恢复缩放视角） */
    getCameraRatio() {
        return this.renderer ? this.renderer.getCamera().getState().ratio : null;
    }

    /** 渐进式重渲染用：恢复相机 ratio（不改变居中，节点坐标每次全量重算） */
    setCameraRatio(ratio) {
        if (!this.renderer || !ratio) return;
        const st = this.renderer.getCamera().getState();
        this.renderer.getCamera().setState({ x: st.x, y: st.y, ratio });
    }

    /** 回到全图默认视图（ratio=1 居中）；固定全图布局只在「适配画布」时调用 */
    resetCamera() {
        if (!this.renderer) return;
        const cam = this.renderer.getCamera();
        cam.setState({ x: 0.5, y: 0.5, ratio: 1 });
        this._camRatio = 1;
        this._userZoomIn = false;
        clearTimeout(this._drillTimer);
        this._drillArmed = true;
        this._updateViewBBox();
    }

    /**
     * 切换瞬间把相机设成节点直径等于「本图初始大小」（ratio≈1 的默认视图）并居中。
     * 宿主给的 px 取自冻结的初始大小，不再继承源图放大/缩小后的相机，
     * 因此每次切进来节点都是同一尺寸，下一轮切换所需的缩放距离恒定。
     */
    setCameraForNodeSize(px) {
        if (!this.renderer) return;
        const target = Math.max(0.5, Number(px) || this.defaultNodeSizePx());
        const ratio = Math.max(KnowledgeGraphOverview.MIN_CAMERA_RATIO,
            Math.min(KnowledgeGraphOverview.MAX_CAMERA_RATIO,
                Math.pow(2 * this._nodeSizeRef / target, 2)));
        const cam = this.renderer.getCamera();
        cam.setState({ x: 0.5, y: 0.5, ratio });
        this._camRatio = cam.getState().ratio;
        // 程序化相机变化不允许触发下钻；重新武装但不置用户手势位
        this._userZoomIn = false;
        clearTimeout(this._drillTimer);
        this._drillArmed = true;
        this._applyLod(false);
        this.renderer.render();
    }

    /** 渲染概览所需的节点度数（供聚光灯外的常规显示） */
    nodeDegree(id) {
        const m = this.nodeIndex.get(id);
        return m ? m.degree : 0;
    }

    /**
     * 一次性构建并渲染全图。
     * @param {Array} nodes 全量节点 [{id, label, labelType, properties}]
     * @param {Array} edges 全量边   [{source, target, label, properties}]
     * @param {Function} onProgress 进度文案回调
     * @returns {Promise<{nodes:number, edges:number, skippedEdges:number, elapsedMs:number}>}
     */
    /**
     * ForceAtlas2 分块精化：图已在 graphology 实例中，assign 直接改写节点 x/y。
     * 迭代数按节点规模自适应；先归一到单位圆盘（FA2 的 speed 模型虽尺度自适应，
     * 归一后常数更稳定），结束后再缩放回外半径 ≈ R 的 spacing 尺度，
     * 节点大小/点距体系与 LOD 阈值保持不变。库未加载或已 destroy 时静默跳过。
     */
    async _refineWithForceAtlas2(graph, nodeCount, R, onProgress) {
        const FA2 = window.ForceAtlas2;
        if (!FA2 || typeof FA2.assign !== 'function') return;
        // 迭代数按规模自适应：渐进扩容档位（≤2k）只做 40 轮快速精化，
        // 避免每次缩放重建阻塞数秒；大图降低轮数，后续仍由宿主 refineForce 渐进收敛
        const ITER = nodeCount > 30000 ? 24 : nodeCount > 8000 ? 60 : nodeCount > 2000 ? 80 : 40;
        const CHUNK = KnowledgeGraphOverview.FA2_CHUNK;
        const settings = {
            barnesHutOptimize: nodeCount > 1500,   // 大图用 Barnes-Hut：斥力 O(N²) → O(N log N)
            barnesHutTheta: 1.2,   // 网格搜索：与 0.9 效果相同但快 ~30%
            gravity: 5,            // 向心引力：防外围节点飞散（过低会爆炸性扩散）
            scalingRatio: 2,       // 斥力强度：配合 gravity=5 占用率最优
            slowDown: 4,           // 阻尼：抑制振荡，收敛更平稳
            edgeWeightInfluence: 0,
            strongGravityMode: false,
            adjustSizes: false,
            linLogMode: false,
            outboundAttractionDistribution: false
        };
        const scaleCoords = (s) => {
            graph.forEachNode((n, a) => {
                graph.setNodeAttribute(n, 'x', a.x * s);
                graph.setNodeAttribute(n, 'y', a.y * s);
            });
        };
        const measureMaxR = () => {
            let m = 0;
            graph.forEachNode((n, a) => {
                const r = Math.sqrt(a.x * a.x + a.y * a.y);
                if (r > m) m = r;
            });
            return m;
        };
        this._fa2Debug = { ran: true, iters: ITER };
        let maxR = measureMaxR();
        this._fa2Debug.before = maxR;
        scaleCoords(1 / maxR);                 // 归一到单位圆盘
        for (let done = 0; done < ITER; done += CHUNK) {
            if (this._destroyed) {
                this._fa2Debug.cancelled = done;
                return;
            }
            FA2.assign(graph, { iterations: Math.min(CHUNK, ITER - done), settings });
            this.report(onProgress,
                `正在力导向散开（${Math.min(done + CHUNK, ITER)}/${ITER} 轮）...`);
            await this.yieldFrame();
        }
        maxR = measureMaxR();
        this._fa2Debug.after = maxR;
        scaleCoords(R / maxR);                 // 缩放回外半径 ≈ R
        this._fa2Debug.final = measureMaxR();
    }

    async render(nodes, edges, onProgress, opts = {}) {
        const fixed = !!opts.fixedLayout;   // 固定全局布局：节点坐标由宿主按全图一次性给定，永不重排
        this._fixedLayout = fixed;
        this._rendering = true;             // 构建期间禁止增量追加（appendMore 与分块建图有竞态）
        const R = fixed ? opts.radius : (12 * Math.sqrt((opts.sizeHint && opts.totalNodes ? opts.totalNodes : nodes.length) / Math.PI));
        // sizeHint：渐进式力导向的流式小图，节点大小按「最终总规模」算，而非当前已到的行数
        const sizeTotal = (fixed || opts.sizeHint) && opts.totalNodes ? opts.totalNodes : nodes.length;
        const started = (typeof performance !== 'undefined' ? performance.now() : Date.now());
        this.destroy();
        // destroy() 在这里只作状态重置：随后整个 render 在飞，取消标志必须复位
        this._destroyed = false;

        const G = window.graphology;
        const graph = new G.MultiDirectedGraph(); // 允许同一对节点之间存在多种关系，不丢边
        this.graph = graph;

        const nodeCount = nodes.length;
        const edgeCount = edges.length;
        const degree = new Map();

        // ① 度数统计（O(E)），用于节点大小、层级排序、属性面板
        for (let i = 0; i < edgeCount; i++) {
            const e = edges[i];
            const s = String(e.source), t = String(e.target);
            degree.set(s, (degree.get(s) || 0) + 1);
            degree.set(t, (degree.get(t) || 0) + 1);
        }

        // ② 邻接表（O(E)）：供「邻域平均」松弛使用。悬空边/自环跳过。
        const indexById = new Map();
        for (let i = 0; i < nodeCount; i++) indexById.set(String(nodes[i].id), i);
        const adj = new Array(nodeCount);
        for (let i = 0; i < edgeCount; i++) {
            const si = indexById.get(String(edges[i].source));
            const ti = indexById.get(String(edges[i].target));
            if (si === undefined || ti === undefined || si === ti) continue;
            (adj[si] || (adj[si] = [])).push(ti);
            (adj[ti] || (adj[ti] = [])).push(si);
        }

        const spacing = 12;                                  // 目标平均点距（坐标单位）
        const colorOf = this.hooks.colorOf || (() => '#5B8FF9');
        // Sigma 的 node.size 是「相机 ratio=1 时的像素半径」（最终直径 = 2*size/√ratio）。
        // 5 万节点铺在 1200×700 视口里，平均点距只有约 4px，大节点会连成色块；
        // 因此按节点总数自动收缩半径，hub 仍比普通点大，但不再糊成一片。
        // 公式抽到 nodeSizeOf：宿主在概览构建之前也能算出「切换后图的节点大小」。
        const largeGraph = sizeTotal > 10000;
        const sizeSamples = [];   // 抽样统计代表节点尺寸，作为语义缩放的尺寸基准

        // FNV-1a 哈希 → [0,1)：同一条数据每次布局结果完全一致
        const hash01 = (s, salt) => {
            let h = (2166136261 ^ salt) >>> 0;
            for (let k = 0; k < s.length; k++) {
                h ^= s.charCodeAt(k);
                h = Math.imul(h, 16777619) >>> 0;
            }
            h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b) >>> 0;
            h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35) >>> 0;
            h ^= h >>> 16;
            return (h >>> 0) / 4294967296;
        };
        let px = new Float64Array(nodeCount);
        let py = new Float64Array(nodeCount);
        if (!fixed) {
            this.report(onProgress, `正在计算 ${nodeCount.toLocaleString('zh-CN')} 个节点的布局...`);
            await this.yieldFrame();
            // a. 随机播种（节点 ID 哈希 → 均匀圆盘分布，确定性可复现）——颜色天然随机混布
            for (let i = 0; i < nodeCount; i++) {
                const idStr = String(nodes[i].id);
                const rr = R * Math.sqrt(hash01(idStr, 1));
                const th = 2 * Math.PI * hash01(idStr, 0x9E3779B1);
                px[i] = rr * Math.cos(th);
                py[i] = rr * Math.sin(th);
            }
            // b. 邻域平均松弛：pos ← ½·自身 + ½·邻居均值，三轮 Jacobi。
            this.report(onProgress, '正在松弛布局（相连节点相互靠拢）...');
            await this.yieldFrame();
            const RELAX_ITERS = 3;
            for (let iter = 0; iter < RELAX_ITERS; iter++) {
                const nx = new Float64Array(nodeCount);
                const ny = new Float64Array(nodeCount);
                for (let i = 0; i < nodeCount; i++) {
                    const nb = adj[i];
                    if (!nb || !nb.length) { nx[i] = px[i]; ny[i] = py[i]; continue; }
                    let sx = 0, sy = 0;
                    for (let j = 0; j < nb.length; j++) { sx += px[nb[j]]; sy += py[nb[j]]; }
                    nx[i] = 0.5 * px[i] + 0.5 * sx / nb.length;
                    ny[i] = 0.5 * py[i] + 0.5 * sy / nb.length;
                }
                px = nx; py = ny;
                if ((iter + 1) % 2 === 0) {
                    this.report(onProgress, `正在松弛布局（第 ${iter + 1}/${RELAX_ITERS} 轮）...`);
                    await this.yieldFrame();
                }
            }
            // c. 半径分位数归一：还原均匀密度、外轮廓圆形
            this.report(onProgress, '正在归一化圆盘密度...');
            await this.yieldFrame();
            const byRadius = Array.from({ length: nodeCount }, (_, i) => i)
                .sort((a, b) => (px[a] * px[a] + py[a] * py[a]) - (px[b] * px[b] + py[b] * py[b]));
            for (let k = 0; k < nodeCount; k++) {
                const i = byRadius[k];
                const target = R * Math.sqrt((k + 0.5) / nodeCount);
                const cur = Math.sqrt(px[i] * px[i] + py[i] * py[i]);
                const s = cur > 1e-9 ? target / cur : 0;
                px[i] *= s; py[i] *= s;
            }
        } else {
            // 固定全局坐标：每个节点按其 ID 哈希落在一张「完整全图」的固定圆盘上，
            // 初始只渲染视野内的一小块；缩放只动相机，绝不重排、绝不重置相机
            for (let i = 0; i < nodeCount; i++) {
                px[i] = Number(nodes[i].x) || 0;
                py[i] = Number(nodes[i].y) || 0;
            }
        }

        for (let i = 0; i < nodeCount; i++) {
            const n = nodes[i];
            const id = String(n.id);
            // 确定性微扰（±0.55d）：避免分位数归一后坐标重合/网格化
            const j1 = (((Math.imul(i + 1, 2654435761) >>> 0) % 1000) / 1000 - 0.5) * spacing * 1.1;
            const j2 = (((Math.imul(i + 7, 2246822519) >>> 0) % 1000) / 1000 - 0.5) * spacing * 1.1;
            const gx = px[i] + (fixed ? 0 : j1);
            const gy = py[i] + (fixed ? 0 : j2);
            const deg = degree.get(id) || 0;
            const rawLabel = String(n.label == null ? id : n.label);
            const labelType = String(n.labelType || '未分类');
            this.nodeTypeCounts.set(labelType, (this.nodeTypeCounts.get(labelType) || 0) + 1);

            // 固定全局布局：半径不随相机补偿，纯靠 Sigma 的 1/√ratio 几何缩放，
            // 近景自然放大、拉到全图自然收缩（否则远景出现 20px 大圆点）
            const nodeSize = fixed
                ? KnowledgeGraphOverview.fixedNodeSizeOf(deg, opts.viewRatio)
                : KnowledgeGraphOverview.nodeSizeOf(deg, sizeTotal);
            if (sizeSamples.length < 4096 && (i % 8 === 0)) sizeSamples.push(nodeSize);
            if (!graph.hasNode(id)) {
                graph.addNode(id, {
                    x: gx,
                    y: gy,
                    size: nodeSize,
                    color: colorOf(labelType),
                    label: rawLabel.length > 16 ? rawLabel.slice(0, 15) + '…' : rawLabel,
                    zIndex: Math.min(100, deg)
                });
            }
            this.nodeIndex.set(id, {
                rawLabel,
                labelType,
                properties: n.properties || {},
                degree: deg
            });

            if ((i + 1) % KnowledgeGraphOverview.NODE_CHUNK === 0) {
                this.report(onProgress,
                    `正在灌入节点 ${(i + 1).toLocaleString('zh-CN')}/${nodeCount.toLocaleString('zh-CN')} ...`);
                await this.yieldFrame();
            }
        }

        // 代表节点尺寸取抽样中位数：hub 只有少数，用中位节点才符合用户眼里「一个点多大」
        sizeSamples.sort((a, b) => a - b);
        this._nodeSizeRef = sizeSamples.length
            ? sizeSamples[Math.floor(sizeSamples.length / 2)] : 2;

        // 节点 LOD 阈值：各档位「度数排名前 K%」的分界线（O(N log N)，一次预计算）
        const degsDesc = Array.from({ length: nodeCount }, (_, i) =>
            degree.get(String(nodes[i].id)) || 0).sort((a, b) => b - a);
        this._degreeThresholds = KnowledgeGraphOverview.NODE_LOD_KEEP.map(keep =>
            degsDesc[Math.max(0, Math.min(nodeCount - 1, Math.floor(nodeCount * keep) - 1))]);

        this.report(onProgress, `正在灌入 ${edgeCount.toLocaleString('zh-CN')} 条关系...`);
        await this.yieldFrame();

        // ④ 边：按关系类型共用少量属性对象（Sigma 内部 Object.assign 浅拷贝后使用，不会写回）。
        //    不同关系用不同颜色，21 万条边才不会糊成一层与背景同色的灰雾。
        //    悬空边（端点缺失）跳过并计数，保证 WebGL 缓冲里没有非法引用。
        const palette = KnowledgeGraphOverview.EDGE_PALETTE;
        const maxTypes = KnowledgeGraphOverview.MAX_EDGE_TYPES;
        const edgeAttrCache = new Map();   // 关系类型 -> 共享属性对象
        const typeColors = new Map();      // 关系类型 -> 颜色（供图例使用）
        const edgeTypeByIndex = new Array(edgeCount);  // 边序号 -> 关系类型
        const typeCounts = new Map();      // 关系类型 -> 边数（供图例计数）
        let skippedEdges = 0;
        for (let i = 0; i < edgeCount; i++) {
            const e = edges[i];
            const s = String(e.source), t = String(e.target);
            if (graph.hasNode(s) && graph.hasNode(t)) {
                const relType = String(e.label || e.type || e.labelType || '');
                edgeTypeByIndex[i] = relType;
                typeCounts.set(relType, (typeCounts.get(relType) || 0) + 1);
                let attrs = edgeAttrCache.get(relType);
                if (!attrs) {
                    const color = typeColors.size < maxTypes
                        ? palette[typeColors.size % palette.length]
                        : KnowledgeGraphOverview.EDGE_COLOR;
                    typeColors.set(relType, color);
                    attrs = {
                        type: 'line',
                        size: KnowledgeGraphOverview.EDGE_SIZE,
                        color
                    };
                    edgeAttrCache.set(relType, attrs);
                }
                graph.addDirectedEdgeWithKey('e' + i, s, t, attrs);
            } else {
                skippedEdges++;
            }
            if ((i + 1) % KnowledgeGraphOverview.EDGE_CHUNK === 0) {
                this.report(onProgress,
                    `正在灌入关系 ${(i + 1).toLocaleString('zh-CN')}/${edgeCount.toLocaleString('zh-CN')} ...`);
                await this.yieldFrame();
            }
        }

        // ⑤ ForceAtlas2 力导向精化（固定全局布局跳过：坐标必须终身稳定，绝不重排）
        if (!fixed) await this._refineWithForceAtlas2(graph, nodeCount, R, onProgress);

        // 固定全局布局：加 4 个不可见锚点锁死图包围盒（±R），
        // Sigma 的自动归一化才不会随节点增量追加而漂移，已有节点位置永远不动
        if (fixed) {
            const corners = [[-R, -R], [-R, R], [R, -R], [R, R]];
            corners.forEach(([ax, ay], k) => {
                graph.addNode('\u0000anchor_' + k, { x: ax, y: ay, size: 0, hidden: true, label: '' });
            });
        }

        this.report(onProgress, '正在一次性上传 WebGL 缓冲...');
        await this.yieldFrame();

        // ⑤ 单次构造 = 单次 GPU 上传。此后所有平移/缩放只动相机矩阵
        this.renderer = new window.Sigma(graph, this.container, {
            allowInvalidContainer: true,
            renderEdgeLabels: false,
            renderLabels: true,
            hideLabelsOnMove: true,
            hideEdgesOnMove: false,
            enableEdgeClickEvents: false,
            enableEdgeHoverEvents: false,
            enableEdgeWheelEvents: false,
            defaultNodeColor: '#5B8FF9',
            defaultEdgeColor: KnowledgeGraphOverview.EDGE_COLOR,
            // 图例类别过滤：被隐藏的类别节点标 hidden，其关联边在 edgeReducer 里一并隐藏
            nodeReducer: (node, data) => this._reduceNode(node, data),
            // 边密度分档/图例过滤：全部边都进缓冲，reducer 只决定这一帧点亮哪些
            edgeReducer: (edge, data) => this._reduceEdge(edge, data),
            labelFont: 'Arial',
            labelSize: 10,
            labelWeight: 'normal',
            labelColor: { color: '#4b5563' },
            labelRenderedSizeThreshold: fixed ? 8 : (largeGraph ? 5 : 8),
            labelDensity: 1,
            labelGridCellSize: 120,
            stagePadding: 30,
            zIndex: true,
            minCameraRatio: 0.0005,
            maxCameraRatio: 4
        });

        this.edgeTypeColors = typeColors;
        this._edgeTypeByIndex = edgeTypeByIndex;
        this._edgeTypeCounts = typeCounts;
        this._edgeCount = graph.size;
        // 初始相机 ratio=1 → 中景档；_applyLod 会在 bindEvents 后按真实 ratio 校准
        this._lodLevel = 1;
        this._lastAppliedLod = 1;
        this.createOverlay();
        this.bindEvents();
        if (fixed && opts.viewRatio) {
            const r = Math.min(4, Math.max(0.0005, opts.viewRatio));
            this.renderer.getCamera().setState({ x: 0.5, y: 0.5, ratio: r });
            if (opts.viewCenter && this.renderer.normalizationFunction) {
                // camera.x/y 就是归一化图坐标；直接换算，避免刚 setState 后矩阵尚未刷新导致 graphToViewport 取到旧矩阵
                const norm = this.renderer.normalizationFunction(opts.viewCenter);
                this.renderer.getCamera().setState({ x: norm.x, y: norm.y, ratio: r });
            }
            this._camRatio = this.renderer.getCamera().getState().ratio;
        }
        this._viewBBox = null;
        this._applyEdgeFilter();
        this._applyLod(true);
        this._updateViewBBox();
        // 记住数据源引用：「返回子图 → 再次全图概览」可直接复用已上传的 GPU 缓冲
        this._sourceNodes = nodes;
        this._sourceEdges = edges;
        this._sizeTotal = sizeTotal;
        this._fixedNodeSizeInitRatio = opts.viewRatio || 1;
        this._edgeSeq = edgeCount;
        this._colorOf = colorOf;
        this._radius = R;
        this._initViewRatio = opts.viewRatio || 1;

        const elapsedMs = Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - started);
        this._rendering = false;
        console.info(`[全图概览] Sigma/WebGL 就绪：${graph.order} 节点 / ${graph.size} 边` +
            (skippedEdges ? `（跳过悬空边 ${skippedEdges}）` : '') + `，耗时 ${elapsedMs}ms`);

        return { nodes: graph.order, edges: graph.size, skippedEdges, elapsedMs };
    }

    /** 附加一张 2D 画布：只画选中节点的一跳邻域，与 WebGL 主图完全解耦 */
    createOverlay() {
        const canvas = document.createElement('canvas');
        canvas.className = 'kg-overview-overlay';
        canvas.style.cssText = 'position:absolute;left:0;top:0;pointer-events:none;z-index:2;';
        this.container.appendChild(canvas);
        this.overlay = canvas;
        this.overlayCtx = canvas.getContext('2d');
    }

    bindEvents() {
        const renderer = this.renderer;
        const toModel = (key) => this.nodeModel(key);

        // 刷新真正完成（process + render）后清掉排队标记，宿主据此决定何时淡出 loading
        const origRefresh = renderer._refresh;
        if (typeof origRefresh === 'function') {
            renderer._refresh = () => {
                try { return origRefresh.call(renderer); }
                finally { this._pendingRefresh = false; }
            };
        }

        // 只认「用户主动放大」手势：Sigma 的滚轮监听挂在内层 canvas 上并 stopPropagation，
        // 外层容器收不到 wheel，必须订阅 mouseCaptor。delta > 0 = 放大（getWheelDelta 取反 deltaY）。
        // 程序化相机动画（切图、飞入、居中）不会置位，因此不会误触发自动切换。
        const wheelCaptor = renderer.getMouseCaptor();
        this._wheelHandler = (e) => { if (e && e.delta > 0) this._userZoomIn = true; };
        wheelCaptor.on('wheel', this._wheelHandler);

        renderer.on('enterNode', ({ node, event }) => {
            this.hoveredKey = node;
            if (this.hooks.onHoverNode) {
                this.hooks.onHoverNode(toModel(node), event.x, event.y);
            }
        });
        renderer.on('leaveNode', () => {
            this.hoveredKey = null;
            if (this.hooks.onLeaveNode) this.hooks.onLeaveNode();
        });
        renderer.on('clickNode', ({ node }) => {
            // 单击 = 钻取：返回子图 → 搜索框回填节点标签 → 触发搜索定位 → 自动展开一跳邻接。
            // 概览充当全图 minimap / 规模导航，单击即下钻，无需双击。
            if (this.hooks.onOpenInSubgraph) this.hooks.onOpenInSubgraph(this.nodeModel(node));
        });
        renderer.on('clickStage', () => this.clearSelection());
        renderer.on('afterRender', this._drawOverlay);

        // 缩放联动语义缩放（LOD）：相机停止变化后跨档才重算，拖动过程中绝不 refresh
        renderer.getCamera().on('updated', () => this._onCameraUpdated());

        // Shadow DOM 下 e.target 被重定向到宿主，Sigma 自带的 document 级 hover 判定失效，
        // 这里在容器上补发带本地坐标的 mousemove，让 captor 正常做四叉树命中
        const captor = renderer.getMouseCaptor();
        this._hoverHandler = (e) => {
            if (!this.renderer) return;
            const rect = this.container.getBoundingClientRect();
            const coords = {
                x: e.clientX - rect.left,
                y: e.clientY - rect.top,
                sigmaDefaultPrevented: false,
                preventSigmaDefault: function () { this.sigmaDefaultPrevented = true; },
                original: e
            };
            captor.emit('mousemove', coords);
            if (this.hoveredKey && this.hooks.onHoverMove) {
                this.hooks.onHoverMove(toModel(this.hoveredKey), coords.x, coords.y);
            }
        };
        this._leaveHandler = () => {
            this.hoveredKey = null;
            if (this.hooks.onLeaveNode) this.hooks.onLeaveNode();
        };
        this.container.addEventListener('mousemove', this._hoverHandler);
        this.container.addEventListener('mouseleave', this._leaveHandler);

        // Sigma 原生 window.resize 会置 needToSoftProcess，触发 O(N+E) 重算；
        // 20 万边时拖动窗口会连续卡住。改成「立即 GPU 重绘 + 静止后防抖一次软重算」，
        // 软重算只用于刷新四叉树/标签网格的像素尺寸。
        const originalResize = renderer.activeListeners && renderer.activeListeners.handleResize;
        if (originalResize) window.removeEventListener('resize', originalResize);
        if (renderer.activeListeners) {
            renderer.activeListeners.handleResize = () => {
                if (!this.renderer) return;
                try { this.renderer.render(); } catch (e) { /* 尺寸切换瞬间的竞态，忽略 */ }
                clearTimeout(this._resizeTimer);
                this._resizeTimer = setTimeout(() => {
                    if (this.renderer) this.requestRefresh();
                }, 250);
            };
            window.addEventListener('resize', renderer.activeListeners.handleResize);
        }
    }

    nodeModel(key) {
        const meta = this.nodeIndex.get(key) || {};
        const props = Object.assign({}, meta.properties || {});
        props['类别'] = meta.labelType || '未分类';
        props['度数'] = meta.degree || 0;
        return { id: key, rawLabel: meta.rawLabel || key, properties: props };
    }

    /** 选中节点：只做相机动画 + overlay 重绘，绝不触发全量 refresh() */
    selectNode(key, opts) {
        if (!this.renderer || !this.graph || !this.graph.hasNode(key)) return;
        const neighbours = this.graph.neighbors(key);
        this.selectedNode = key;
        this.neighborCount = neighbours.length;
        this.selectedNeighbors = neighbours.slice(0, KnowledgeGraphOverview.OVERLAY_NEIGHBOR_LIMIT);

        const data = this.renderer.getNodeDisplayData(key);
        if (data) {
            const camera = this.renderer.getCamera();
        const order = this.graph.order;
        const targetRatio = order > 20000 ? 0.12 : (order > 3000 ? 0.25 : 0.5);
        camera.animate({ x: data.x, y: data.y, ratio: targetRatio }, { duration: 350 });
        }
        const model = this.nodeModel(key);
        model.properties['一跳邻居'] = this.neighborCount;
        if (this.hooks.onSelectNode && !(opts && opts.silent)) this.hooks.onSelectNode(model);
        this.drawOverlay();
    }

    clearSelection() {
        if (!this.selectedNode) return;
        this.selectedNode = null;
        this.selectedNeighbors = [];
        this.neighborCount = 0;
        this.drawOverlay();
        if (this.hooks.onClearSelection) this.hooks.onClearSelection();
    }

    /** 每次 sigma 渲染后同步 overlay（相机动画期间也会触发，但最多画 600 个点） */
    drawOverlay() {
        if (!this.renderer || !this.overlayCtx) return;
        const dim = this.renderer.getDimensions();
        const dpr = window.devicePixelRatio || 1;
        const w = Math.max(1, dim.width), h = Math.max(1, dim.height);
        const pw = Math.round(w * dpr), ph = Math.round(h * dpr);
        if (this.overlay.width !== pw || this.overlay.height !== ph) {
            this.overlay.width = pw;
            this.overlay.height = ph;
            this.overlay.style.width = w + 'px';
            this.overlay.style.height = h + 'px';
        }
        const ctx = this.overlayCtx;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, w, h);
        if (!this.selectedNode) return;

        const pos = (key) => {
            const d = this.renderer.getNodeDisplayData(key);
            if (!d) return null;
            const p = this.renderer.framedGraphToViewport(d);
            if (p.x < -30 || p.x > w + 30 || p.y < -30 || p.y > h + 30) return null;
            return p;
        };
        const center = pos(this.selectedNode);
        if (!center) return;

        ctx.lineWidth = 0.8;
        ctx.strokeStyle = 'rgba(76,137,255,0.42)';
        ctx.beginPath();
        for (let i = 0; i < this.selectedNeighbors.length; i++) {
            const p = pos(this.selectedNeighbors[i]);
            if (!p) continue;
            ctx.moveTo(center.x, center.y);
            ctx.lineTo(p.x, p.y);
        }
        ctx.stroke();

        ctx.fillStyle = '#1d6feb';
        for (let i = 0; i < this.selectedNeighbors.length; i++) {
            const p = pos(this.selectedNeighbors[i]);
            if (p) ctx.fillRect(p.x - 1.6, p.y - 1.6, 3.2, 3.2);
        }
        ctx.strokeStyle = '#1d6feb';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(center.x, center.y, 9, 0, Math.PI * 2);
        ctx.stroke();
    }

    /** 搜索定位：全量节点里精确匹配优先，其次模糊匹配；命中后走相机动画 */
    focusSearch(keyword) {
        if (!this.renderer || !keyword) return false;
        const k = String(keyword).toLowerCase();
        let hit = null;
        for (const [id, meta] of this.nodeIndex) {
            if (id.toLowerCase() === k || String(meta.rawLabel).toLowerCase() === k) { hit = id; break; }
        }
        if (!hit) {
            for (const [id, meta] of this.nodeIndex) {
                if (id.toLowerCase().includes(k) || String(meta.rawLabel).toLowerCase().includes(k)) {
                    hit = id; break;
                }
            }
        }
        if (!hit) return false;
        this.selectNode(hit);
        return true;
    }

    zoomIn() {
        if (!this.renderer) return;
        this._userZoomIn = true;   // 工具栏主动放大同样算「用户放大意图」
        this.renderer.getCamera().animatedZoom({ duration: 180 });
    }

    zoomOut() {
        if (!this.renderer) return;
        this._userZoomIn = false;
        this.renderer.getCamera().animatedUnzoom({ duration: 180 });
    }

    fit() {
        if (!this.renderer) return;
        this.clearSelection();
        this._userZoomIn = false;
        this.renderer.getCamera().animatedReset({ duration: 300 });
    }

    /** 20 万条边的显隐：切 WebGL 画布 CSS，零重算 */
    toggleEdges() {
        if (!this.renderer) return this.edgesHidden;
        this.edgesHidden = !this.edgesHidden;
        const c = this.renderer.getCanvases().edges;
        if (c) c.style.visibility = this.edgesHidden ? 'hidden' : 'visible';
        return this.edgesHidden;
    }

    /**
     * 边显示模式：'auto'（默认）由相机 ratio 联动 LOD；'manual' 锁定精简/均衡/全量三档。
     * 切档只改 reducer 的点亮比例 + 画布 CSS 滤镜，然后做一次全量重算（用户主动操作，
     * 约几百毫秒）；平移/缩放本身仍只动相机矩阵。
     */
    cycleEdgeMode() {
        if (this.edgeMode === 'auto') {
            this.edgeMode = 'manual';
            this.edgeLevel = 0;
        } else if (this.edgeLevel < KnowledgeGraphOverview.EDGE_LEVELS.length - 1) {
            this.edgeLevel++;
        } else {
            // 全量 → 回到自适应：强制下一次跨档判定生效
            this.edgeMode = 'auto';
            this._lastAppliedLod = -1;
            this._applyEdgeFilter();
            this._applyLod(true);
            return this.edgeMode;
        }
        this._applyEdgeFilter();
        if (this.renderer) this.requestRefresh();
        if (this.hooks.onEdgeModeChange) this.hooks.onEdgeModeChange();
        return this.edgeMode;
    }

    /** 当前生效的边点亮百分比（auto=LOD 档位，manual=手动档位） */
    currentEdgePercent() {
        if (this.edgeMode === 'manual') {
            return KnowledgeGraphOverview.EDGE_LEVELS[this.edgeLevel].percent;
        }
        // 固定全局布局近景全量点亮，拉到全图才按 LOD 降密度，避免十万条边糊成一层底色
        if (this.edgeMode === 'auto' && (this._edgeCount || 0) < KnowledgeGraphOverview.EDGE_PERCENT_MIN) {
            return 100;
        }
        return KnowledgeGraphOverview.LOD_LEVELS[Math.max(0, Math.min(
            KnowledgeGraphOverview.LOD_LEVELS.length - 1, this._lodLevel))].percent;
    }

    edgeLevelLabel() {
        if (this.edgeMode === 'auto') {
            const lod = KnowledgeGraphOverview.LOD_LEVELS[Math.max(0, Math.min(
                KnowledgeGraphOverview.LOD_LEVELS.length - 1, this._lodLevel))];
            return `边: 自适应 ${lod.percent}%`;
        }
        const cfg = KnowledgeGraphOverview.EDGE_LEVELS[this.edgeLevel];
        return cfg.percent === 100 ? cfg.label : `${cfg.label} ${cfg.percent}%`;
    }

    visibleEdgeCount() {
        return Math.round(this._edgeCount * this.currentEdgePercent() / 100);
    }

    _applyEdgeFilter() {
        if (!this.renderer) return;
        const c = this.renderer.getCanvases().edges;
        if (!c) return;
        c.style.filter = this.edgeMode === 'manual'
            ? KnowledgeGraphOverview.EDGE_LEVELS[this.edgeLevel].filter
            : '';
    }

    // ---------- 缩放联动语义缩放（LOD） ----------

    _onCameraUpdated() {
        if (!this.renderer) return;
        this._camRatio = this.renderer.getCamera().getState().ratio;
        clearTimeout(this._lodTimer);
        // 拖动/缩放过程中绝不 refresh；停止 260ms 后若跨档或线宽漂移则做一次重算
        this._lodTimer = setTimeout(() => this._applyLod(false), KnowledgeGraphOverview.LOD_SETTLE_MS);
        // 缩放驱动的视口懒加载：停更后回调宿主，把新进入视野的节点/边增量灌入
        if (this.hooks.onCameraSettled) {
            clearTimeout(this._settleTimer);
            this._settleTimer = setTimeout(() => {
                if (this._destroyed) return;
                try { this.hooks.onCameraSettled(); } catch (e) { console.error('[知识图谱] 缩放懒加载失败:', e); }
            }, KnowledgeGraphOverview.LOD_SETTLE_MS);
        }
        // 缩放停更后按「节点屏幕尺寸」判定是否该进子图（阈值由宿主统一给出）
        clearTimeout(this._drillTimer);
        this._drillTimer = setTimeout(() => this._maybeDrill(),
            KnowledgeGraphOverview.DRILL_SETTLE_MS);
    }

    /**
     * 固定全图布局：把当前视口换算成图坐标包围盒（外扩 25% 缓冲），
     * 供 _reduceEdge 裁掉「两端都在视口外、只是长线穿过屏幕」的跨屏边雾。
     * 仅在相机停更后计算一次，缩放过程中不触发 O(N+E) 重算。
     */
    _updateViewBBox() {
        if (!this._fixedLayout || !this.renderer || !this.renderer.viewportToGraph) return false;
        const { width, height } = this.renderer.getDimensions();
        if (!width || !height) return false;
        const p0 = this.renderer.viewportToGraph({ x: 0, y: 0 });
        const p1 = this.renderer.viewportToGraph({ x: width, y: height });
        const padX = Math.abs(p1.x - p0.x) * 0.25;
        const padY = Math.abs(p1.y - p0.y) * 0.25;
        const bbox = {
            minX: Math.min(p0.x, p1.x) - padX,
            maxX: Math.max(p0.x, p1.x) + padX,
            minY: Math.min(p0.y, p1.y) - padY,
            maxY: Math.max(p0.y, p1.y) + padY
        };
        const prev = this._viewBBox;
        const w = bbox.maxX - bbox.minX, h = bbox.maxY - bbox.minY;
        const changed = !prev
            || Math.abs(bbox.minX - prev.minX) > w * 0.05
            || Math.abs(bbox.minY - prev.minY) > h * 0.05
            || Math.abs(w - (prev.maxX - prev.minX)) > w * 0.05;
        this._viewBBox = bbox;
        return changed;
    }

    /**
     * 尺寸判据下钻：节点放大到宿主给出的 toSubgraph（由两图冻结的初始大小推导）时才回调。
     * 传出的 px 只是触发瞬间的尺寸，宿主不再用它决定子图相机（落点固定为子图初始大小）。
     * 缩回 toOverview 以下重新武装；触发一次后解除武装，避免边界反复横跳。
     */
    _maybeDrill() {
        if (this._destroyed || !this.renderer) return;
        // 手动切换后的抑制窗口内不做自动判定，避免刚点完层级标签就被反向切回
        if (this.hooks.isSwitchLocked && this.hooks.isSwitchLocked()) return;
        const thresholds = this.hooks.switchThresholds && this.hooks.switchThresholds();
        if (!thresholds) return;
        const px = this.nodeSizePx();   // 读实时相机，不用动画期间的缓存值
        if (px <= thresholds.toOverview) {
            this._drillArmed = true;
            this._userZoomIn = false;
            return;
        }
        if (px < thresholds.toSubgraph || !this._drillArmed || !this._userZoomIn) return;
        this._drillArmed = false;
        this._userZoomIn = false;
        const id = this.getNodeNearCamera();
        if (id && this.hooks.onZoomDrill) this.hooks.onZoomDrill(id, px);
    }

    /**
     * 相机中心最近的节点id（O(N) 遍历；调用侧已节流）。
     * 必须用归一化后的显示坐标：graph 原始坐标与相机 x/y 不在同一量纲。
     */
    getNodeNearCamera() {
        if (!this.renderer || !this.graph) return null;
        const state = this.renderer.getCamera().getState();
        const cx = state.x, cy = state.y;
        let best = null, bestD = Infinity;
        this.graph.forEachNode((node) => {
            const d = this.renderer.getNodeDisplayData(node);
            if (!d) return;
            const dx = d.x - cx, dy = d.y - cy;
            const d2 = dx * dx + dy * dy;
            if (d2 < bestD) { bestD = d2; best = node; }
        });
        return best;
    }

    /**
     * 相机回到「近景」档比例（返回子图前的衔接位）
     */
    zoomToNearLevel() {
        if (!this.renderer) return;
        this.renderer.getCamera().animate({ ratio: 0.35 }, { duration: 300 });
    }

    /**
     * 取消待触发的缩放下钻（按钮/动画驱动的相机变化时使用）
     */
    cancelDrill() {
        clearTimeout(this._drillTimer);
        this._drillArmed = false;
        this._userZoomIn = false;
    }

    /** 相机 ratio 相对上次边宽补偿的漂移是否超过 18%（超过则需要 refresh 重算补偿） */
    _sizeDrifted() {
        const cur = Math.sqrt(this._camRatio || 1);
        const last = Math.sqrt(this._lastSizeRatio || 1);
        return Math.abs(cur - last) / last > 0.18;
    }

    /**
     * 节点 LOD：两种模式都不再隐藏低度数节点——
     * 固定全局布局靠相机自然裁剪，渐进式力导向已按总规模缩小节点尺寸；
     * 若拉远时隐藏低度数节点，5 万点图一缩小就只剩零星 hub、观感如同白屏。
     */
    _applyNodeLod(idx, force) {
        this._nodeLodLevel = idx;
        this._lodHiddenNodes = new Set();
        return false;
    }

    _applyLod(force) {
        if (!this.renderer || !this.graph) return;
        const levels = KnowledgeGraphOverview.LOD_LEVELS;
        const ratio = this.renderer.getCamera().getState().ratio;
        let idx = levels.length - 1;
        for (let i = 0; i < levels.length; i++) {
            if (ratio >= levels[i].minRatio) { idx = i; break; }
        }
        // 节点 LOD（远景只显示高度数骨架）在任何边模式下都随缩放生效
        const nodeLodChanged = this._applyNodeLod(idx, force === true);
        // 缩放后补偿边宽（恒定屏幕线宽）：线宽漂移超 18% 就重算一次
        const sizeDrifted = this._sizeDrifted();
        // 固定全图布局：视口平移/缩放后需重算可见边裁剪盒
        const bboxChanged = force === true ? false : this._updateViewBBox();
        if (this.edgeMode !== 'auto') {
            if (!force) {
                if (nodeLodChanged || sizeDrifted || bboxChanged) this.requestRefresh();
                this._lastSizeRatio = this._camRatio || 1;
            }
            return;
        }
        this._lodLevel = idx;

        // 标签阈值随缩放联动：越放大显示越多标签。固定全图布局关闭常驻标签避免重叠（悬浮仍可见）
        let thresholdChanged = false;
        if (!this._fixedLayout) {
            try {
                const want = levels[idx].labelThreshold;
                if (this.renderer.getSetting('labelRenderedSizeThreshold') !== want) {
                    this.renderer.setSetting('labelRenderedSizeThreshold', want);
                    thresholdChanged = true;
                }
            } catch (e) { /* 设置项不可用时忽略，只影响标签密度 */ }
        }
        const crossed = this._lastAppliedLod !== idx;
        this._lastAppliedLod = idx;
        this._lastSizeRatio = this._camRatio || 1;
        if (!thresholdChanged && (crossed || sizeDrifted || nodeLodChanged || bboxChanged)) {
            this.requestRefresh();
        }
        if (crossed && this.hooks.onLodChange) {
            this.hooks.onLodChange(idx, levels[idx]);
        }
    }

    /** 图例过滤等用户操作触发的一次性全量重算（防抖合并连续点击） */
    scheduleRefresh() {
        if (!this.renderer) return;
        clearTimeout(this._refreshTimer);
        this._refreshTimer = setTimeout(() => {
            if (this.renderer) this.requestRefresh();
        }, 120);
    }

    // ---------- 图例点击过滤（节点类别 / 关系类型） ----------

    toggleNodeType(labelType) {
        if (this._nodeTypeFilter.has(labelType)) this._nodeTypeFilter.delete(labelType);
        else this._nodeTypeFilter.add(labelType);
        this.scheduleRefresh();
        return this._nodeTypeFilter.has(labelType);
    }

    toggleEdgeRelType(relType) {
        if (this._edgeTypeFilter.has(relType)) this._edgeTypeFilter.delete(relType);
        else this._edgeTypeFilter.add(relType);
        this.scheduleRefresh();
        return this._edgeTypeFilter.has(relType);
    }

    isNodeTypeFiltered(labelType) { return this._nodeTypeFilter.has(labelType); }
    isEdgeTypeFiltered(relType) { return this._edgeTypeFilter.has(relType); }

    /** Sigma process() 时对每个节点调用：节点 LOD 隐藏低度数节点 + 被过滤的类别整类隐藏 */
    _reduceNode(node, data) {
        // 聚光灯（下钻预览/返回回看）：仅高亮选中节点及其一跳邻域，其余变暗缩小
        if (this._spotlight && this._spotlight.size && !this._spotlight.has(node)) {
            let dim = this._dimNodeCache.get(data.color);
            if (!dim) {
                dim = Object.assign({}, data, {
                    color: '#D3DAE6',
                    label: null,
                    size: Math.max(1, (data.size || 2) * 0.3)
                });
                this._dimNodeCache.set(data.color, dim);
            }
            return dim;
        }
        if (this._lodHiddenNodes && this._lodHiddenNodes.size && this._lodHiddenNodes.has(node)) {
            return this._hiddenNodeOf(data);
        }
        if (!this._nodeTypeFilter.size) return data;
        const meta = this.nodeIndex.get(node);
        if (meta && this._nodeTypeFilter.has(meta.labelType)) {
            return this._hiddenNodeOf(data);
        }
        return data;
    }

    _hiddenNodeOf(data) {
        let hidden = this._hiddenNodeCache.get(data.color);
        if (!hidden) {
            hidden = Object.assign({}, data, { hidden: true });
            this._hiddenNodeCache.set(data.color, hidden);
        }
        return hidden;
    }

    /**
     * Sigma process() 时对每条边调用，三层过滤依次生效：
     *   ① 关系类型被图例隐藏 → 隐藏；
     *   ② 任一端点的节点类别被图例隐藏 → 隐藏（隐藏类别时其关联边一起消失）；
     *   ③ 按 currentEdgePercent（LOD 或手动档）做稳定哈希抽样，同一档位点亮的总是同一批边。
     */
    _reduceEdge(edge, data) {
        const ends = this.graph.extremities(edge);
        // 固定全图布局的边已经由宿主按「两端点均已渲染」筛选，这里不再做视口裁剪：
        // 放大时视口变小，若要求两端都在视口内会让边全部消失；GPU 本身会裁剪屏幕外线段。
        // 聚光灯激活：两端点均在聚光灯内的边才显示
        if (this._spotlight && this._spotlight.size) {
            if (!this._spotlight.has(ends[0]) || !this._spotlight.has(ends[1])) {
                let dim = this._dimEdgeCache;
                if (!dim) {
                    dim = Object.assign({}, data, { color: '#E2E7EF', size: 0.4 });
                    this._dimEdgeCache = dim;
                }
                return dim;
            }
        }
        if (this._edgeTypeFilter.size) {
            const idx = Number(edge.slice(1)) || 0;
            if (this._edgeTypeFilter.has(this._edgeTypeByIndex[idx])) return this._hiddenEdgeOf(data);
        }
        if (this._nodeTypeFilter.size || (this._lodHiddenNodes && this._lodHiddenNodes.size)) {
            // 节点 LOD：任一端点是本档位被隐藏的低度数节点 → 边一并隐藏
            if (this._lodHiddenNodes && this._lodHiddenNodes.size &&
                (this._lodHiddenNodes.has(ends[0]) || this._lodHiddenNodes.has(ends[1]))) {
                return this._hiddenEdgeOf(data);
            }
            if (this._nodeTypeFilter.size) {
                const m0 = this.nodeIndex.get(ends[0]);
                const m1 = this.nodeIndex.get(ends[1]);
                if ((m0 && this._nodeTypeFilter.has(m0.labelType)) ||
                    (m1 && this._nodeTypeFilter.has(m1.labelType))) {
                    return this._hiddenEdgeOf(data);
                }
            }
        }
        const percent = this.currentEdgePercent();
        // 恒定屏幕线宽：Sigma 按「SQRT 规则」把边厚渲染为 size/√ratio（放大时变粗），
        // 这里预先乘 √ratio 抵消，使任何缩放级别下边线宽恒定为 EDGE_SIZE。
        // 相机停止变化后 _applyLod 会因线宽漂移触发一次 refresh，让补偿值跟上新 ratio。
        const camRatio = this._camRatio || 1;
        const zoomComp = Math.min(3, Math.max(0.02, Math.sqrt(camRatio)));
        const size = KnowledgeGraphOverview.EDGE_SIZE * zoomComp;
        if (size !== data.size) data = this._sizedEdgeOf(data, size);
        if (percent >= 100) return data;
        const n = Number(edge.slice(1)) || 0;
        if (((Math.imul(n, 2654435761) >>> 0) % 100) < percent) return data;
        return this._hiddenEdgeOf(data);
    }

    /** 按「颜色|线宽」复用带尺寸的边属性对象，避免 refresh 时产生海量临时对象 */
    _sizedEdgeOf(data, size) {
        const key = data.color + '|' + size;
        let sized = this._sizedEdgeCache.get(key);
        if (!sized) {
            sized = Object.assign({}, data, { size });
            this._sizedEdgeCache.set(key, sized);
        }
        return sized;
    }

    _hiddenEdgeOf(data) {
        let hidden = this._hiddenEdgeCache.get(data.color);
        if (!hidden) {
            hidden = Object.assign({}, data, { hidden: true });
            this._hiddenEdgeCache.set(data.color, hidden);
        }
        return hidden;
    }

    /** 关系类型 -> 颜色 + 边数，供 UI 图例使用 */
    getEdgeLegend() {
        return Array.from(this.edgeTypeColors.entries())
            .map(([type, color]) => ({
                type: type || '未分类关系',
                color,
                count: this._edgeTypeCounts.get(type) || 0
            }));
    }

    /** 节点类别 -> 数量，供 UI 图例计数（类别分布） */
    getNodeTypeStats() {
        return new Map(this.nodeTypeCounts);
    }

    /** 同一份数据再次进入概览时无需重建图与 GPU 缓冲 */
    canReuse(nodes, edges) {
        return !!(this.renderer && this._sourceNodes === nodes && this._sourceEdges === edges);
    }

    /**
     * 增量追加：固定布局下新节点用宿主给定的全图坐标（绝不重排）；
     * force 模式（小图渐进式力导向）下新节点落在已入图邻居的质心附近，
     * 随后由宿主节流调用 refineForce() 做 FA2 精化，图随加载逐渐「长大成形」。
     * @returns {{nodes:number, edges:number}} 本次新灌入数量
     */
    appendMore(nodes, edges, opts = {}) {
        const force = !!(opts && opts.force);
        if ((!this._fixedLayout && !force) || !this.renderer || !this.graph || this._destroyed) {
            return { nodes: 0, edges: 0 };
        }
        const graph = this.graph;
        const colorOf = this._colorOf || (() => '#5B8FF9');
        const sizeTotal = this._sizeTotal || 1;
        let addNodes = 0, addEdges = 0;
        // 本批度数 + 邻域锚点：新节点不必等下一次全量建图统计就能按真实连接度定尺寸，
        // 力导向模式下还能直接吸附到「已入图邻居」的质心，无需反复跑昂贵的 FA2 才能成簇
        const batchDeg = new Map();
        const anchor = force ? new Map() : null;
        for (let i = 0; i < edges.length; i++) {
            const s = String(edges[i].source), t = String(edges[i].target);
            batchDeg.set(s, (batchDeg.get(s) || 0) + 1);
            batchDeg.set(t, (batchDeg.get(t) || 0) + 1);
            if (force) {
                if (graph.hasNode(s) && !graph.hasNode(t)) {
                    const a = graph.getNodeAttributes(s), acc = anchor.get(t) || { x: 0, y: 0, n: 0 };
                    acc.x += a.x; acc.y += a.y; acc.n++; anchor.set(t, acc);
                } else if (graph.hasNode(t) && !graph.hasNode(s)) {
                    const a = graph.getNodeAttributes(t), acc = anchor.get(s) || { x: 0, y: 0, n: 0 };
                    acc.x += a.x; acc.y += a.y; acc.n++; anchor.set(s, acc);
                }
            }
        }

        for (let i = 0; i < nodes.length; i++) {
            const n = nodes[i];
            const id = String(n.id);
            if (graph.hasNode(id)) continue;
            const deg = (this.nodeIndex.get(id) || {}).degree || batchDeg.get(id) || 0;
            const rawLabel = String(n.label == null ? id : n.label);
            const labelType = String(n.labelType || '未分类');
            let gx = Number(n.x) || 0, gy = Number(n.y) || 0;
            if (force) {
                const anc = anchor.get(id);
                if (anc && anc.n) {
                    // 贴着已入图邻居聚簇：轻微扰动避免重合，簇结构随流式加载自然生长
                    const j = 6 + Math.min(10, Math.sqrt(deg) * 2);
                    gx = anc.x / anc.n + (Math.random() - 0.5) * j;
                    gy = anc.y / anc.n + (Math.random() - 0.5) * j;
                } else {
                    const rr = (this._radius || 100) * Math.sqrt(Math.random()) * 0.9;
                    const th = Math.random() * 2 * Math.PI;
                    gx = rr * Math.cos(th);
                    gy = rr * Math.sin(th);
                }
            }
            graph.addNode(id, {
                x: gx,
                y: gy,
                size: force
                    ? KnowledgeGraphOverview.nodeSizeOf(deg, sizeTotal)
                    : KnowledgeGraphOverview.fixedNodeSizeOf(deg, this._fixedNodeSizeInitRatio),
                color: colorOf(labelType),
                label: rawLabel.length > 16 ? rawLabel.slice(0, 15) + '…' : rawLabel,
                zIndex: Math.min(100, deg)
            });
            this.nodeIndex.set(id, { rawLabel, labelType, properties: n.properties || {}, degree: deg });
            this.nodeTypeCounts.set(labelType, (this.nodeTypeCounts.get(labelType) || 0) + 1);
            addNodes++;
        }

        const palette = KnowledgeGraphOverview.EDGE_PALETTE;
        const maxTypes = KnowledgeGraphOverview.MAX_EDGE_TYPES;
        // 按关系类型复用属性对象：每批上万条边不再分配上万个临时对象
        const edgeAttrCache = this._appendEdgeAttrCache || (this._appendEdgeAttrCache = new Map());
        for (let i = 0; i < edges.length; i++) {
            const e = edges[i];
            const s = String(e.source), t = String(e.target);
            if (!graph.hasNode(s) || !graph.hasNode(t)) continue;
            const relType = String(e.label || e.type || e.labelType || '');
            let attrs = edgeAttrCache.get(relType);
            if (!attrs) {
                let color = this.edgeTypeColors.get(relType);
                if (!color) {
                    color = this.edgeTypeColors.size < maxTypes
                        ? palette[this.edgeTypeColors.size % palette.length]
                        : KnowledgeGraphOverview.EDGE_COLOR;
                    this.edgeTypeColors.set(relType, color);
                }
                attrs = { type: 'line', size: KnowledgeGraphOverview.EDGE_SIZE, color };
                edgeAttrCache.set(relType, attrs);
            }
            graph.addDirectedEdgeWithKey('e' + (this._edgeSeq++), s, t, attrs);
            this._edgeTypeByIndex.push(relType);
            this._edgeTypeCounts.set(relType, (this._edgeTypeCounts.get(relType) || 0) + 1);
            addEdges++;
        }
        this._edgeCount = graph.size;
        if (addNodes || addEdges) this.requestRefresh();
        return { nodes: addNodes, edges: addEdges };
    }

    /**
     * 渐进式力导向精化（仅非固定布局/force 模式）：对新追加的节点/边补跑少量 FA2 迭代
     * 并刷新缓冲。小图（≤2 万点）每次开销毫秒级，宿主节流调用即可让布局随流式加载收敛。
     * @returns {boolean} 是否实际执行
     */
    refineForce(iterations = 20) {
        const FA2 = window.ForceAtlas2;
        if (!FA2 || typeof FA2.assign !== 'function') return false;
        if (!this.graph || this._destroyed || this._fixedLayout || !this.renderer || this._rendering) return false;
        const nodeCount = this.graph.order;
        // 迭代数随规模自适应：实测 2 万点 10 轮 FA2 约 1.6s，
        // 大图每次只跑 1~2 轮（宿主按规模拉长节流间隔），配合邻域质心吸附渐进成簇
        const cap = nodeCount > 30000 ? 2 : nodeCount > 10000 ? 3 : 20;
        const iters = Math.min(iterations, cap);
        const settings = {
            barnesHutOptimize: nodeCount > 1500,
            barnesHutTheta: 1.2,
            gravity: 5,
            scalingRatio: 2,
            slowDown: 4,
            edgeWeightInfluence: 0,
            adjustSizes: false
        };
        try {
            FA2.assign(this.graph, { iterations: iters, settings });
        } catch (e) {
            return false;
        }
        this.requestRefresh();
        return true;
    }

    /** 尺寸变化时 Sigma 自己监听 window.resize；这里补一次轻量重绘（不重建缓冲） */
    resume() {
        if (!this.renderer) return;
        this.renderer.resize();
        this.renderer.render();
        this._applyEdgeFilter();
    }

    /** 释放 WebGL 上下文：避免反复进入/退出导致浏览器上下文数量耗尽 */
    destroy() {
        this._destroyed = true;
        this._rendering = false;
        this._pendingRefresh = false;
        this._appendEdgeAttrCache = null;
        clearTimeout(this._resizeTimer);
        clearTimeout(this._lodTimer);
        clearTimeout(this._refreshTimer);
        clearTimeout(this._drillTimer);
        clearTimeout(this._settleTimer);
        this._resizeTimer = this._lodTimer = this._refreshTimer = this._drillTimer = this._settleTimer = null;
        this._lastClick = null;
        this._userZoomIn = false;
        if (this._wheelHandler && this.renderer) {
            try { this.renderer.getMouseCaptor().off('wheel', this._wheelHandler); } catch (e) { /* 已释放 */ }
            this._wheelHandler = null;
        }
        this._nodeTypeFilter.clear();
        this._edgeTypeFilter.clear();
        this._hiddenNodeCache.clear();
        this._edgeTypeByIndex = [];
        this._edgeTypeCounts.clear();
        this.nodeTypeCounts.clear();
        this._lodLevel = 1;
        this._lastAppliedLod = 1;
        if (this._hoverHandler) {
            this.container.removeEventListener('mousemove', this._hoverHandler);
            this._hoverHandler = null;
        }
        if (this._leaveHandler) {
            this.container.removeEventListener('mouseleave', this._leaveHandler);
            this._leaveHandler = null;
        }
        if (this.renderer) {
            try {
                const canvases = this.renderer.getCanvases();
                Object.keys(canvases).forEach(id => {
                    const c = canvases[id];
                    const gl = c.getContext('webgl2') || c.getContext('webgl');
                    if (gl) {
                        const lose = gl.getExtension('WEBGL_lose_context');
                        if (lose) lose.loseContext();
                    }
                });
                this.renderer.kill();
            } catch (e) {
                console.warn('释放全图概览渲染器异常:', e);
            }
        }
        this.renderer = null;
        this.graph = null;
        this._sourceNodes = null;
        this._sourceEdges = null;
        this.overlay = null;
        this.overlayCtx = null;
        this.nodeIndex.clear();
        this.edgeTypeColors.clear();
        this._hiddenEdgeCache.clear();
        this._sizedEdgeCache.clear();
        this._edgeCount = 0;
        this.selectedNode = null;
        this.selectedNeighbors = [];
        this.hoveredKey = null;
        this.edgesHidden = false;
        // kill() 会清空 container 子节点；这里兜底，确保 overlay 也被移除
        while (this.container && this.container.firstChild) {
            this.container.removeChild(this.container.firstChild);
        }
    }
}

window.KnowledgeGraphOverview = KnowledgeGraphOverview;
