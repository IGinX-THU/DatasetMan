package com.tsinghua.service;

import cn.edu.tsinghua.iginx.session.Session;
import cn.edu.tsinghua.iginx.session.SessionExecuteSqlResult;
import com.tsinghua.auth.util.AuthUtil;
import com.tsinghua.entity.KnowledgeGraphEntity;
import com.tsinghua.util.ConvertUtil;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.cache.annotation.Cacheable;
import org.springframework.context.annotation.Lazy;
import org.springframework.stereotype.Service;

import java.util.ArrayList;
import java.util.BitSet;
import java.util.Collection;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 基于 IGinX SQL 的图查询服务（仿 Neo4j 的「写查询 → 出图」体验，查询语言仍是 IGinX SQL）。
 *
 * 用户在查询框写一条针对当前图谱 nodes 或 edges 表的单表 SELECT，例如：
 *   SELECT * FROM knowledge_graphs.demo.nodes WHERE label = '部件' LIMIT 20000
 * 后端做三件事：
 *   1. 安全校验：只允许 SELECT，且唯一的表路径必须是该图谱的 nodes/edges，禁止 DDL/DML/多语句；
 *   2. 执行 SQL，按返回列名判定是「节点集」还是「边集」（与 KnowledgeGraphService 的列元信息一致）；
 *   3. 自动补齐：查到节点则按端点 ID 回查关系，查到边则补齐两端节点，组装成 G6/Sigma 可直接渲染的结构。
 *
 * 性能：过滤条件下推到 IGinX SQL（不是拉全表到 Java 再过滤），补齐查询只取命中点/边的关联数据；
 * 整体耗时随 SQL 命中规模线性增长，2 万+ 点边目标 &lt; 2.5 秒。
 */
@Slf4j
@Service
public class GraphQueryService {

    private static final String META_PREFIX = "relational_system.knowledge_graphs";
    private static final String DATA_NAMESPACE = "knowledge_graphs";

    /** 单次查询返回的最大节点/边行数（防止一次拖垮内存，用于辅助补边/补节点等内部步骤） */
    private static final int MAX_RESULT_ROWS = 100000;

    /** 流式阈值：与前端 FORCE_LAYOUT_MAX_NODES 对齐——≤2 万走非流式力导向，>2 万才逐行流式 */
    private static final int STREAM_SCALE_THRESHOLD = 20000;

    /**
     * 自动补齐关联边时，IN 列表的分块大小。
     * 越大往返次数越少（2 万点需 25 次 → 4 次），但单条 SQL 越长；
     * 5000 个 ID 的 SQL 约 120KB，在 IGinX Thrift 帧限制内，兼顾往返次数与语句长度。
     */
    private static final int IN_CHUNK_SIZE = 5000;

    /** 只允许单表 SELECT：SELECT ... FROM <path> ...，path 形如 a.b.c，可带反引号 */
    private static final Pattern SELECT_FROM = Pattern.compile(
            "^\\s*SELECT\\s+[\\s\\S]+?\\s+FROM\\s+([`\\w.\\-]+)", Pattern.CASE_INSENSITIVE);

    /** 补边/补节点 SQL 回退分块的并行查询池：会话池为多连接代理，并行提交可 3~4 倍提速 */
    private static final int CHUNK_PARALLELISM = 4;
    private static final java.util.concurrent.ExecutorService CHUNK_POOL =
            java.util.concurrent.Executors.newFixedThreadPool(CHUNK_PARALLELISM, r -> {
                Thread t = new Thread(r, "kg-chunk-query");
                t.setDaemon(true);
                return t;
            });

    /**
     * 装配结果 LRU（进程内有界缓存）：二级索引路径产出的 G6 节点/边按
     * graphId+id 确定性可复用，相邻查询免重复组装同一批对象。
     * 上限 10 万条（约几十 MB 内），超出按访问序淘汰。
     */
    private static final Map<String, Map<String, Object>> G6_NODE_CACHE = newG6LruCache();
    private static final Map<String, Map<String, Object>> G6_EDGE_CACHE = newG6LruCache();

    private static Map<String, Map<String, Object>> newG6LruCache() {
        return java.util.Collections.synchronizedMap(
                new LinkedHashMap<String, Map<String, Object>>(1024, 0.75f, true) {
                    @Override
                    protected boolean removeEldestEntry(Map.Entry<String, Map<String, Object>> eldest) {
                        return size() > 100_000;
                    }
                });
    }

    /** 二级索引路径的节点装配（带 LRU 复用；产物只读共享，enrich 以替换方式写回列表） */
    private static Map<String, Object> cachedG6Node(long graphId,
                                                    GraphSecondaryIndexService.GraphIndex idx, int row) {
        String key = graphId + "|N|" + idx.value(idx.nodeIdDict[row]);
        Map<String, Object> cached = G6_NODE_CACHE.get(key);
        if (cached == null) {
            cached = idx.g6Node(row);
            G6_NODE_CACHE.put(key, cached);
        }
        return cached;
    }

    /** 二级索引路径的边装配（带 LRU 复用） */
    private static Map<String, Object> cachedG6Edge(long graphId,
                                                    GraphSecondaryIndexService.GraphIndex idx, int row) {
        String key = graphId + "|E|" + idx.edgeSource(row) + "\u0000" + idx.edgeTarget(row)
                + "\u0000" + idx.value(idx.edgeTypeDict[row]);
        Map<String, Object> cached = G6_EDGE_CACHE.get(key);
        if (cached == null) {
            cached = idx.g6Edge(row);
            G6_EDGE_CACHE.put(key, cached);
        }
        return cached;
    }

    @Autowired
    private Session iginxSession;

    /** session_v2 客户端：提供 QueryClient 流式逐行消费查询结果的能力 */
    @Autowired
    private cn.edu.tsinghua.iginx.session_v2.IginXClient iginxClient;

    @Autowired
    private KnowledgeGraphService knowledgeGraphService;

    @Autowired
    private GraphSecondaryIndexService graphSecondaryIndexService;

    @Autowired
    private GraphQueryCacheService graphQueryCacheService;

    /** 自注入代理：让类内自动分流入口通过 Spring AOP 调用 @Cacheable 方法 */
    @Lazy
    @Autowired
    private GraphQueryService self;

    /**
     * 执行图查询（先查 Spring Cache，命中直接短路，不执行主 SQL）。
     *
     * @param name  图谱名
     * @param sql   用户写的单表 IGinX SELECT
     * 结果规模只由 SQL 决定：不截断、不抽样（辅助补边/补节点仍按 MAX_RESULT_ROWS 内部封顶）
     * @return 含 nodes / edges / elapsedMs / executedSql / totalNodes / totalEdges 的 Map
     */
    public Map<String, Object> query(String name, String sql) {
        long start = System.currentTimeMillis();
        KnowledgeGraphEntity graph = knowledgeGraphService.queryByName(name);
        if (graph == null) {
            throw new IllegalArgumentException("知识图谱不存在或无权访问: " + name);
        }
        String safeSql = validateAndScope(sql, graph);
        Object cached = graphQueryCacheService.get(graphQueryKey(name, graph.getId(), safeSql));
        if (cached instanceof Map) {
            Map<String, Object> hit = new LinkedHashMap<>((Map<String, Object>) cached);
            hit.put("cacheHit", true);
            hit.put("elapsedMs", System.currentTimeMillis() - start);
            return hit;
        }
        return self.queryCached(name, graph.getId(), safeSql, null);
    }

    /** 图查询缓存键：图谱名 + 图谱版本(graphId) + 查询类型 + 规范化后的 SQL */
    public static String graphQueryKey(String name, long graphId, String safeSql) {
        return name + "|" + graphId + "|query|full|" + safeSql;
    }

    /** 响应直写（fastjson2）：Map 保持插入序，字节流直出，消除 Jackson 树序列化开销 */
    private static void writeFastJson(javax.servlet.http.HttpServletResponse response,
                                      Object body) throws java.io.IOException {
        byte[] bytes = com.alibaba.fastjson2.JSON.toJSONString(body)
                .getBytes(java.nio.charset.StandardCharsets.UTF_8);
        response.setContentType("application/json;charset=UTF-8");
        response.setHeader("Cache-Control", "no-cache");
        response.setContentLength(bytes.length);
        java.io.OutputStream os = response.getOutputStream();
        os.write(bytes);
        os.flush();
    }

    private static void writeJson(javax.servlet.http.HttpServletResponse response,
                                  com.fasterxml.jackson.databind.ObjectMapper mapper,
                                  Object body) throws java.io.IOException {
        response.setContentType("application/json;charset=UTF-8");
        response.setHeader("Cache-Control", "no-cache");
        java.io.PrintWriter pw = new java.io.PrintWriter(new java.io.BufferedWriter(response.getWriter(), 64 * 1024));
        pw.println(mapper.writeValueAsString(body));
        pw.flush();
    }

    /** 声明式缓存入口：键不含 preloaded，命中后可复用已执行的主查询行 */
    @Cacheable(cacheNames = GraphQueryCacheService.CACHE_NAME,
            key = "#name + '|' + #graphId + '|query|full|' + #sql")
    public Map<String, Object> queryCached(String name, long graphId, String sql,
                                           List<Map<String, Object>> preloaded) {
        return queryInternal(name, sql, preloaded);
    }

    /**
     * 非流式图查询内部实现：preloaded 非空时复用已执行的主查询行（供按规模自动分流使用，避免重复查询）。
     */
    private Map<String, Object> queryInternal(String name, String sql, List<Map<String, Object>> preloaded) {
        long start = System.currentTimeMillis();
        KnowledgeGraphEntity graph = knowledgeGraphService.queryByName(name);
        if (graph == null) {
            throw new IllegalArgumentException("知识图谱不存在或无权访问: " + name);
        }

        String safeSql = validateAndScope(sql, graph);

        // 执行主查询：全量返回，不做任何抽样或截断（对齐 Neo4j：结果规模只由 SQL 决定）
        List<Map<String, Object>> records = preloaded;
        if (records == null) {
            try {
                SessionExecuteSqlResult raw = iginxSession.executeSql(ensureSemicolon(safeSql));
                records = ConvertUtil.getRecords(raw);
            } catch (Exception e) {
                log.error("图查询执行失败, graph={}, sql={}", name, safeSql, e);
                throw new RuntimeException("图查询执行失败: " + e.getMessage(), e);
            }
        }

        KnowledgeGraphService.NodeTableMeta nodeMeta =
                KnowledgeGraphService.NodeTableMeta.fromJson(graph.getNodeColumns());
        KnowledgeGraphService.EdgeTableMeta edgeMeta =
                KnowledgeGraphService.EdgeTableMeta.fromJson(graph.getEdgeColumns());

        String nodePath = graph.getNodePath();
        String edgePath = graph.getEdgePath();

        // 按返回列名判定命中节点还是边（兼容单表与 CTE/多表投影别名）
        ResultShape shape = records.isEmpty() ? null : resolveShape(records.get(0), nodeMeta, edgeMeta);
        if (shape == null && !records.isEmpty()) {
            throw new IllegalArgumentException("无法识别查询结果：结果列既不含节点 id/label，"
                    + "也不含边 source/target 端点列；如需查看原始行列请切换表格模式");
        }
        boolean isNodeResult = shape == null || shape.node;

        List<Map<String, Object>> nodes = new ArrayList<>();
        List<Map<String, Object>> edges = new ArrayList<>();

        if (isNodeResult) {
            // 命中的节点 → 组装节点，再按端点回查关联边（辅助步骤，内部上限）
            boolean standardNode = shape == null || sameColumn(shape.idColumn, nodeMeta.idColumn);
            Set<String> nodeIds = new LinkedHashSet<>();
            for (Map<String, Object> record : records) {
                String id = standardNode ? cellValue(record, nodePath, nodeMeta.idColumn)
                        : shapeValue(record, shape.idColumn);
                if (id == null || !nodeIds.add(id)) {
                    continue;
                }
                nodes.add(standardNode ? toG6Node(record, nodePath, nodeMeta)
                        : toG6NodeGeneric(record, shape));
            }
            edges = queryEdgesByEndpoints(graph, edgePath, edgeMeta, nodeIds, MAX_RESULT_ROWS);
            Set<String> known = new HashSet<>(nodeIds);
            List<Map<String, Object>> extraNodes = queryNodesByIds(graph, nodePath, nodeMeta,
                    missingEndpoints(edges, known, edgePath, edgeMeta), MAX_RESULT_ROWS);
            nodes.addAll(extraNodes);
        } else {
            // 命中的边 → 组装边，再补齐两端节点
            boolean standardEdge = sameColumn(shape.sourceColumn, edgeMeta.sourceColumn)
                    && sameColumn(shape.targetColumn, edgeMeta.targetColumn);
            Set<String> endpointIds = new LinkedHashSet<>();
            for (Map<String, Object> record : records) {
                String source = standardEdge ? cellValue(record, edgePath, edgeMeta.sourceColumn)
                        : shapeValue(record, shape.sourceColumn);
                String target = standardEdge ? cellValue(record, edgePath, edgeMeta.targetColumn)
                        : shapeValue(record, shape.targetColumn);
                if (source == null || target == null) {
                    continue;
                }
                edges.add(standardEdge ? toG6Edge(record, edgePath, edgeMeta)
                        : toG6EdgeGeneric(record, shape));
                endpointIds.add(source);
                endpointIds.add(target);
            }
            nodes = queryNodesByIds(graph, nodePath, nodeMeta, endpointIds, MAX_RESULT_ROWS);
        }

        Map<String, Object> result = new LinkedHashMap<>();
        result.put("graph", graphSummary(graph));
        result.put("nodes", nodes);
        result.put("edges", edges);
        result.put("totalNodes", nodes.size());
        result.put("totalEdges", edges.size());
        result.put("scannedRows", records.size());
        result.put("elapsedMs", System.currentTimeMillis() - start);
        result.put("executedSql", safeSql);
        result.put("resultType", isNodeResult ? "node" : "edge");
        result.put("cacheHit", false);
        return result;
    }


    /**
     * 流式图查询（对齐 Neo4j Bolt 的逐行推送体验）：NDJSON 逐行写出到 Writer，
     * 服务端边流式消费边写出，不物化全量结果，内存与 SQL 命中规模基本无关；
     * 真实总数在 done 行给出，行间由前端逐行消费。
     *
     * <p>行格式：
     * <pre>
     * {"type":"meta","resultType":"node|edge"}
     * {"type":"node","data":{...G6节点}}   /   {"type":"edge","data":{...G6边}}
     * {"type":"done","totalNodes":N,"totalEdges":M,"scannedRows":K,"elapsedMs":ms}
     * {"type":"error","message":"..."}（异常时终止流）
     * </pre></p>
     */
    /**
     * 按真实结果规模自动分流（与前端 FORCE_LAYOUT_MAX_NODES=20000 严格一致）：
     * 主查询只执行一次，≤2 万行返回非流式 JSON（含缓存与关联补齐，力导向渲染），
     * >2 万行才切到 NDJSON 逐行流式（固定圆盘 + 视口懒加载）。不看 SQL 有无 LIMIT。
     */
    public void queryAuto(String name, String sql, javax.servlet.http.HttpServletResponse response) throws java.io.IOException {
        long start = System.currentTimeMillis();
        KnowledgeGraphEntity graph = knowledgeGraphService.queryByName(name);
        if (graph == null) {
            throw new IllegalArgumentException("知识图谱不存在或无权访问: " + name);
        }
        String safeSql = validateAndScope(sql, graph);
        // 缓存命中检查前置于主查询：命中连 IGinX 主 SQL 都不执行
        Object cached = graphQueryCacheService.get(graphQueryKey(name, graph.getId(), safeSql));
        if (cached instanceof Map) {
            Map<String, Object> hit = new LinkedHashMap<>((Map<String, Object>) cached);
            hit.put("cacheHit", true);
            hit.put("elapsedMs", System.currentTimeMillis() - start);
            writeFastJson(response, com.tsinghua.model.Result.success(hit));
            return;
        }
        List<Map<String, Object>> records;
        try {
            records = ConvertUtil.getRecords(iginxSession.executeSql(ensureSemicolon(safeSql)));
        } catch (cn.edu.tsinghua.iginx.exception.SessionException e) {
            log.error("图查询执行失败, graph={}, sql={}", name, safeSql, e);
            throw new RuntimeException("图查询执行失败: " + e.getMessage(), e);
        }
        boolean small = records == null || records.size() <= STREAM_SCALE_THRESHOLD;
        if (small) {
            Map<String, Object> data = self.queryCached(name, graph.getId(), safeSql, records);
            writeFastJson(response, com.tsinghua.model.Result.success(data));
        } else {
            response.setContentType("application/x-ndjson;charset=UTF-8");
            response.setHeader("Cache-Control", "no-cache");
            response.setHeader("X-Accel-Buffering", "no");
            java.io.PrintWriter pw = response.getWriter();
            pw.write("\n"); // 立即提交响应头
            pw.flush();
            response.flushBuffer();
            queryStreamInternal(name, sql, records, response.getWriter());
        }
    }

    public void queryStream(String name, String sql, java.io.Writer out) {
        queryStreamInternal(name, sql, null, out);
    }

    private void queryStreamInternal(String name, String sql,
                                     List<Map<String, Object>> preloaded, java.io.Writer out) {
        long start = System.currentTimeMillis();
        com.fasterxml.jackson.databind.ObjectMapper mapper = new com.fasterxml.jackson.databind.ObjectMapper();
        try {
            KnowledgeGraphEntity graph = knowledgeGraphService.queryByName(name);
            if (graph == null) {
                throw new IllegalArgumentException("知识图谱不存在或无权访问: " + name);
            }
            String safeSql = validateAndScope(sql, graph);
            KnowledgeGraphService.NodeTableMeta nodeMeta =
                    KnowledgeGraphService.NodeTableMeta.fromJson(graph.getNodeColumns());
            KnowledgeGraphService.EdgeTableMeta edgeMeta =
                    KnowledgeGraphService.EdgeTableMeta.fromJson(graph.getEdgeColumns());
            String nodePath = graph.getNodePath();
            String edgePath = graph.getEdgePath();

            java.io.PrintWriter pw = new java.io.PrintWriter(new java.io.BufferedWriter(out, 64 * 1024));
            // 流式主查询：首行判型（节点集/边集），逐行组装 G6 结构并立即写出
            final boolean[] typeResolved = {false};
            final boolean[] isNodeResult = {false};
            // 端点全集（去重）：仅用于主流结束后的辅助补齐，不物化行数据
            Set<String> endpointIds = new HashSet<>();
            long[] nodeRowCount = {0};
            long[] edgeRowCount = {0};

            // 说明：手册中的 queryClient.query(sql, Consumer) 在 0.9.0-SNAPSHOT 的实现是
            // 「先物化 IginXTable，再后台线程遍历」且不 join（发射后不管），NPE 且时序不可控；
            // 因此这里用同步的 executeSql 拿到全量行，再逐行写出并定期 flush ——
            // HTTP chunked 让前端尽早开始消费，效果等同逐行推送
            List<Map<String, Object>> records = preloaded;
            if (records == null) {
                SessionExecuteSqlResult raw = iginxSession.executeSql(ensureSemicolon(safeSql));
                records = ConvertUtil.getRecords(raw);
            }
            // 与前端两种渲染模式对齐：小数据规模（≤2 万行）不做逐行流式，
            // 单次原子 bootstrap 返回全部节点/边 + 关联补齐，交给前端力导向渲染；
            // 只有大数据规模才逐行 flush 推送，配合固定圆盘 + 视口懒加载。
            if (records != null && records.size() <= STREAM_SCALE_THRESHOLD) {
                ResultShape shape = records.isEmpty() ? null : resolveShape(records.get(0), nodeMeta, edgeMeta);
                boolean isNode = shape == null || shape.node;
                boolean standardNode = shape == null || sameColumn(shape.idColumn, nodeMeta.idColumn);
                boolean standardEdge = shape != null && !shape.node
                        && sameColumn(shape.sourceColumn, edgeMeta.sourceColumn)
                        && sameColumn(shape.targetColumn, edgeMeta.targetColumn);
                List<Map<String, Object>> nodes = new ArrayList<>();
                List<Map<String, Object>> edges = new ArrayList<>();
                if (isNode) {
                    Set<String> ids = new LinkedHashSet<>();
                    for (Map<String, Object> row : records) {
                        String id = standardNode ? cellValue(row, nodePath, nodeMeta.idColumn)
                                : shapeValue(row, shape.idColumn);
                        if (id == null || !ids.add(id)) {
                            continue;
                        }
                        nodes.add(standardNode ? toG6Node(row, nodePath, nodeMeta)
                                : toG6NodeGeneric(row, shape));
                    }
                    edges = queryEdgesByEndpoints(graph, edgePath, edgeMeta, ids, MAX_RESULT_ROWS);
                    Set<String> known = new HashSet<>(ids);
                    nodes.addAll(queryNodesByIds(graph, nodePath, nodeMeta,
                            missingEndpoints(edges, known, edgePath, edgeMeta), MAX_RESULT_ROWS));
                } else if (shape != null) {
                    Set<String> endpoints = new LinkedHashSet<>();
                    for (Map<String, Object> row : records) {
                        String src = standardEdge ? cellValue(row, edgePath, edgeMeta.sourceColumn)
                                : shapeValue(row, shape.sourceColumn);
                        String tgt = standardEdge ? cellValue(row, edgePath, edgeMeta.targetColumn)
                                : shapeValue(row, shape.targetColumn);
                        if (src == null || tgt == null) {
                            continue;
                        }
                        edges.add(standardEdge ? toG6Edge(row, edgePath, edgeMeta)
                                : toG6EdgeGeneric(row, shape));
                        endpoints.add(src);
                        endpoints.add(tgt);
                    }
                    nodes = queryNodesByIds(graph, nodePath, nodeMeta, endpoints, MAX_RESULT_ROWS);
                }
                Map<String, Object> meta = new LinkedHashMap<>();
                meta.put("type", "meta");
                meta.put("resultType", isNode ? "node" : "edge");
                pw.println(mapper.writeValueAsString(meta));
                Map<String, Object> boot = new LinkedHashMap<>();
                boot.put("type", "bootstrap");
                boot.put("nodes", nodes);
                boot.put("edges", edges);
                pw.println(mapper.writeValueAsString(boot));
                Map<String, Object> done = new LinkedHashMap<>();
                done.put("type", "done");
                done.put("totalNodes", nodes.size());
                done.put("totalEdges", edges.size());
                done.put("scannedRows", records.size());
                done.put("elapsedMs", System.currentTimeMillis() - start);
                pw.println(mapper.writeValueAsString(done));
                pw.flush();
                return;
            }
            final ResultShape[] shapeRef = {null};
            final boolean[] standardNode = {false};
            final boolean[] standardEdge = {false};
            for (Map<String, Object> row : records) {
                if (row.isEmpty()) {
                    continue;
                }
                if (!typeResolved[0]) {
                    shapeRef[0] = resolveShape(row, nodeMeta, edgeMeta);
                    typeResolved[0] = shapeRef[0] != null;
                    if (!typeResolved[0]) {
                        continue;
                    }
                    isNodeResult[0] = shapeRef[0].node;
                    standardNode[0] = isNodeResult[0]
                            && sameColumn(shapeRef[0].idColumn, nodeMeta.idColumn);
                    standardEdge[0] = !isNodeResult[0]
                            && sameColumn(shapeRef[0].sourceColumn, edgeMeta.sourceColumn)
                            && sameColumn(shapeRef[0].targetColumn, edgeMeta.targetColumn);
                    Map<String, Object> meta = new LinkedHashMap<>();
                    meta.put("type", "meta");
                    meta.put("resultType", isNodeResult[0] ? "node" : "edge");
                    pw.println(mapper.writeValueAsString(meta));
                }
                if (isNodeResult[0]) {
                    String id = standardNode[0] ? cellValue(row, nodePath, nodeMeta.idColumn)
                            : shapeValue(row, shapeRef[0].idColumn);
                    if (id == null) {
                        continue;
                    }
                    nodeRowCount[0]++;
                    endpointIds.add(id);
                    Map<String, Object> line = new LinkedHashMap<>();
                    line.put("type", "node");
                    line.put("data", standardNode[0] ? toG6Node(row, nodePath, nodeMeta)
                            : toG6NodeGeneric(row, shapeRef[0]));
                    pw.println(mapper.writeValueAsString(line));
                } else {
                    String source = standardEdge[0] ? cellValue(row, edgePath, edgeMeta.sourceColumn)
                            : shapeValue(row, shapeRef[0].sourceColumn);
                    String target = standardEdge[0] ? cellValue(row, edgePath, edgeMeta.targetColumn)
                            : shapeValue(row, shapeRef[0].targetColumn);
                    if (source == null || target == null) {
                        continue;
                    }
                    edgeRowCount[0]++;
                    endpointIds.add(source);
                    endpointIds.add(target);
                    Map<String, Object> line = new LinkedHashMap<>();
                    line.put("type", "edge");
                    line.put("data", standardEdge[0] ? toG6Edge(row, edgePath, edgeMeta)
                            : toG6EdgeGeneric(row, shapeRef[0]));
                    pw.println(mapper.writeValueAsString(line));
                }
                // 定期 flush，让前端尽早开始消费（chunked 传输）
                if ((nodeRowCount[0] + edgeRowCount[0]) % 1000 == 0) {
                    pw.flush();
                }
            }
            pw.flush();

            // 辅助补齐阶段（非抽样）：节点流 → 回查关联边；边流 → 补齐两端节点
            long totalEdges;
            long totalNodes;
            if (typeResolved[0]) {
                if (isNodeResult[0]) {
                    List<Map<String, Object>> auxEdges =
                            queryEdgesByEndpoints(graph, edgePath, edgeMeta, endpointIds, MAX_RESULT_ROWS);
                    for (Map<String, Object> e : auxEdges) {
                        Map<String, Object> line = new LinkedHashMap<>();
                        line.put("type", "edge");
                        line.put("data", e);
                        pw.println(mapper.writeValueAsString(line));
                    }
                    totalEdges = auxEdges.size();
                    totalNodes = endpointIds.size();
                } else {
                    List<Map<String, Object>> auxNodes =
                            queryNodesByIds(graph, nodePath, nodeMeta, endpointIds, MAX_RESULT_ROWS);
                    for (Map<String, Object> n : auxNodes) {
                        Map<String, Object> line = new LinkedHashMap<>();
                        line.put("type", "node");
                        line.put("data", n);
                        pw.println(mapper.writeValueAsString(line));
                    }
                    totalNodes = endpointIds.size();
                    totalEdges = edgeRowCount[0];
                }
            } else {
                totalNodes = 0;
                totalEdges = 0;
            }

            Map<String, Object> done = new LinkedHashMap<>();
            done.put("type", "done");
            done.put("totalNodes", totalNodes);
            done.put("totalEdges", totalEdges);
            done.put("scannedRows", nodeRowCount[0] + edgeRowCount[0]);
            done.put("elapsedMs", System.currentTimeMillis() - start);
            pw.println(mapper.writeValueAsString(done));
            pw.flush();
            if (pw.checkError()) {
                throw new java.io.IOException("客户端中断了流式响应");
            }
        } catch (Exception e) {
            log.error("流式图查询失败, graph={}, sql={}", name, sql, e);
            // 尽力把错误以结构化行写回（响应可能已部分写出，HTTP 状态无法再改）
            try {
                Map<String, Object> err = new LinkedHashMap<>();
                err.put("type", "error");
                err.put("message", e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage());
                new java.io.PrintWriter(out).println(new com.fasterxml.jackson.databind.ObjectMapper().writeValueAsString(err));
                out.flush();
            } catch (Exception ignore) {
                // 客户端已断开
            }
        }
    }

    /**
     * 全图流式（NDJSON）：打开详情/全图概览的引导数据，替代旧的 /sample 分层抽样。
     * 先流出节点表（id,label 列裁剪），再流出边表（source,target,type），全部行无上限、
     * 不抽样——结果规模只由图谱本身决定。前端逐行接收并渐进渲染。
     *
     * <p>行格式：
     * <pre>
     * {"type":"meta","totalNodes":N,"totalEdges":M}     // 实体记录的规模，供前端进度条
     * {"type":"node","data":{...}} ... {"type":"edge","data":{...}} ...
     * {"type":"done","totalNodes":实际,"totalEdges":实际,"elapsedMs":ms}
     * </pre></p>
     */
    /**
     * 打开图谱详情的自动分流入口：按图谱总节点规模决定传输方式（与前端 FORCE_LAYOUT_MAX_NODES=20000 一致）——
     * ≤2 万节点返回非流式 JSON（一次返回全量点边，前端力导向一次建图）；
     * >2 万节点返回 NDJSON 流式（首屏 150 点引导 + 按 key 分块逐行推送，固定圆盘视口懒加载）。
     */
    public void streamFullGraphAuto(String name, javax.servlet.http.HttpServletResponse response) throws java.io.IOException {
        long start = System.currentTimeMillis();
        com.fasterxml.jackson.databind.ObjectMapper mapper = new com.fasterxml.jackson.databind.ObjectMapper();
        KnowledgeGraphEntity graph = knowledgeGraphService.queryByName(name);
        if (graph == null) {
            response.setContentType("application/json;charset=UTF-8");
            response.getWriter().write(mapper.writeValueAsString(
                    com.tsinghua.model.Result.error("知识图谱不存在或无权访问: " + name)));
            response.getWriter().flush();
            return;
        }
        long nodeCount = graph.getNodeCount() == null ? 0L : graph.getNodeCount();
        if (nodeCount > STREAM_SCALE_THRESHOLD) {
            response.setContentType("application/x-ndjson;charset=UTF-8");
            response.setHeader("Cache-Control", "no-cache");
            response.setHeader("X-Accel-Buffering", "no");
            java.io.PrintWriter pw = response.getWriter();
            pw.write("\n"); // 立即提交响应头，首屏引导尽快到达
            pw.flush();
            response.flushBuffer();
            streamFullGraph(name, response.getWriter());
            return;
        }
        String cacheKey = fullGraphCacheKey(name, graph.getId());
        Object cached = graphQueryCacheService.get(cacheKey);
        if (cached instanceof Map) {
            Map<String, Object> hit = new LinkedHashMap<>((Map<String, Object>) cached);
            hit.put("cacheHit", true);
            hit.put("elapsedMs", System.currentTimeMillis() - start);
            writeJson(response, mapper, com.tsinghua.model.Result.success(hit));
            return;
        }
        try {
            Map<String, Object> data = self.loadFullGraphSmallCached(name, graph.getId());
            writeJson(response, mapper, com.tsinghua.model.Result.success(data));
        } catch (Exception e) {
            log.error("非流式全图加载失败, graph={}", name, e);
            response.setContentType("application/json;charset=UTF-8");
            response.getWriter().write(mapper.writeValueAsString(
                    com.tsinghua.model.Result.error("全图加载失败: " + (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage()))));
            response.getWriter().flush();
        }
    }

    /** 非流式全图缓存键：图谱名 + 图谱版本(graphId) + 查询类型 */
    public static String fullGraphCacheKey(String name, long graphId) {
        return name + "|" + graphId + "|full|json";
    }

    /** 小图全量构建（Spring Cache 声明式缓存；Ehcache 超限自动落盘） */
    @Cacheable(cacheNames = GraphQueryCacheService.CACHE_NAME,
            key = "#name + '|' + #graphId + '|full|json'")
    public Map<String, Object> loadFullGraphSmallCached(String name, long graphId) {
        long start = System.currentTimeMillis();
        KnowledgeGraphEntity graph = knowledgeGraphService.queryByName(name);
        if (graph == null) {
            throw new IllegalArgumentException("知识图谱不存在或无权访问: " + name);
        }
        KnowledgeGraphService.NodeTableMeta nodeMeta =
                KnowledgeGraphService.NodeTableMeta.fromJson(graph.getNodeColumns());
        KnowledgeGraphService.EdgeTableMeta edgeMeta =
                KnowledgeGraphService.EdgeTableMeta.fromJson(graph.getEdgeColumns());
        String nodePath = graph.getNodePath();
        String edgePath = graph.getEdgePath();
        String labelCol = quoteCol(nodeMeta.labelColumn == null ? nodeMeta.idColumn : nodeMeta.labelColumn);
        String srcCol = quoteCol(edgeMeta.sourceColumn);
        String tgtCol = quoteCol(edgeMeta.targetColumn);
        String typeCol = quoteCol(edgeMeta.typeColumn == null ? edgeMeta.sourceColumn : edgeMeta.typeColumn);

        List<Map<String, Object>> nodes = new ArrayList<>();
        List<Map<String, Object>> edges = new ArrayList<>();
        java.util.List<Map<String, Object>> nodeRows;
        java.util.List<Map<String, Object>> edgeRows;
        try {
            nodeRows = ConvertUtil.getRecords(iginxSession.executeSql(
                    "SELECT " + quoteCol(nodeMeta.idColumn) + "," + labelCol + " FROM " + nodePath + ";"));
            edgeRows = ConvertUtil.getRecords(iginxSession.executeSql(
                    "SELECT " + srcCol + "," + tgtCol + "," + typeCol + " FROM " + edgePath + ";"));
        } catch (cn.edu.tsinghua.iginx.exception.SessionException e) {
            log.error("非流式全图查询失败, graph={}", name, e);
            throw new RuntimeException("非流式全图查询失败: " + e.getMessage(), e);
        }
        if (nodeRows != null) {
            for (Map<String, Object> row : nodeRows) {
                String id = cellValue(row, nodePath, nodeMeta.idColumn);
                if (id == null) {
                    continue;
                }
                String labelRaw = cellValue(row, nodePath, nodeMeta.labelColumn);
                Map<String, Object> node = new LinkedHashMap<>();
                node.put("id", id);
                node.put("label", labelRaw == null || labelRaw.isEmpty() ? id : labelRaw);
                node.put("labelType", labelRaw == null || labelRaw.isEmpty() ? "未分类" : labelRaw);
                node.put("properties", new LinkedHashMap<String, Object>());
                nodes.add(node);
            }
        }
        if (edgeRows != null) {
            for (Map<String, Object> row : edgeRows) {
                String src = cellValue(row, edgePath, edgeMeta.sourceColumn);
                String tgt = cellValue(row, edgePath, edgeMeta.targetColumn);
                if (src == null || tgt == null) {
                    continue;
                }
                edges.add(toG6Edge(row, edgePath, edgeMeta));
            }
        }
        Map<String, Object> data = new LinkedHashMap<>();
        data.put("graph", graphSummary(graph));
        data.put("nodes", nodes);
        data.put("edges", edges);
        data.put("totalNodes", nodes.size());
        data.put("totalEdges", edges.size());
        data.put("elapsedMs", System.currentTimeMillis() - start);
        return data;
    }

    public void streamFullGraph(String name, java.io.Writer out) {
        long start = System.currentTimeMillis();
        com.fasterxml.jackson.databind.ObjectMapper mapper = new com.fasterxml.jackson.databind.ObjectMapper();
        try {
            KnowledgeGraphEntity graph = knowledgeGraphService.queryByName(name);
            if (graph == null) {
                throw new IllegalArgumentException("知识图谱不存在或无权访问: " + name);
            }
            KnowledgeGraphService.NodeTableMeta nodeMeta =
                    KnowledgeGraphService.NodeTableMeta.fromJson(graph.getNodeColumns());
            KnowledgeGraphService.EdgeTableMeta edgeMeta =
                    KnowledgeGraphService.EdgeTableMeta.fromJson(graph.getEdgeColumns());
            String nodePath = graph.getNodePath();
            String edgePath = graph.getEdgePath();
            String labelCol = quoteCol(nodeMeta.labelColumn == null ? nodeMeta.idColumn : nodeMeta.labelColumn);
            String srcCol = quoteCol(edgeMeta.sourceColumn);
            String tgtCol = quoteCol(edgeMeta.targetColumn);
            String typeCol = quoteCol(edgeMeta.typeColumn == null ? edgeMeta.sourceColumn : edgeMeta.typeColumn);

            java.io.PrintWriter pw = new java.io.PrintWriter(new java.io.BufferedWriter(out, 64 * 1024));
            Map<String, Object> meta = new LinkedHashMap<>();
            meta.put("type", "meta");
            meta.put("totalNodes", graph.getNodeCount());
            meta.put("totalEdges", graph.getEdgeCount());
            meta.put("graph", graphSummary(graph));
            pw.println(mapper.writeValueAsString(meta));
            pw.flush();

            // ⓪ 首屏局部引导（秒开小图视野）：先于全表扫描，从二级索引倒排表直接取出
            // 前 150 个节点以及「两端都在首屏节点集合内」的真实边，合并成单条原子 bootstrap 行，
            // 避免 TCP 拆包让浏览器首帧只收到半张关系图；随后全量节点/边流照常推送，
            // 前端按 id 去重，不做任何抽样或截断。
            // 冷启动时索引可能仍在磁盘加载/构建：先直查前 150 个节点让首屏立刻可见，
            // 再短暂等待索引就绪后单独补发 bootstrap 局部边，绝不因索引未就绪而让首屏只有孤立点。
            final int BOOTSTRAP_NODES = 150;
            GraphSecondaryIndexService.GraphIndex idx = graphSecondaryIndexService.ensureReady(graph, false);
            boolean idxReadyAtStart = idx != null;
            if (idx == null) {
                SessionExecuteSqlResult firstRes = iginxSession.executeSql(
                        "SELECT " + quoteCol(nodeMeta.idColumn) + "," + labelCol + " FROM " + nodePath
                                + " WHERE key >= 0 AND key < " + BOOTSTRAP_NODES + ";");
                java.util.List<Map<String, Object>> firstRows = ConvertUtil.getRecords(firstRes);
                java.util.List<Map<String, Object>> firstNodes = new java.util.ArrayList<>();
                if (firstRows != null) {
                    for (Map<String, Object> row : firstRows) {
                        String id = cellValue(row, nodePath, nodeMeta.idColumn);
                        if (id == null) {
                            continue;
                        }
                        String labelRaw = cellValue(row, nodePath, nodeMeta.labelColumn);
                        Map<String, Object> node = new LinkedHashMap<>();
                        node.put("id", id);
                        node.put("label", labelRaw == null || labelRaw.isEmpty() ? id : labelRaw);
                        node.put("labelType", labelRaw == null || labelRaw.isEmpty() ? "未分类" : labelRaw);
                        node.put("properties", new LinkedHashMap<String, Object>());
                        firstNodes.add(node);
                    }
                }
                Map<String, Object> boot = new LinkedHashMap<>();
                boot.put("type", "bootstrap");
                boot.put("nodes", firstNodes);
                boot.put("edges", new java.util.ArrayList<>());
                pw.println(mapper.writeValueAsString(boot));
                pw.flush();
                log.info("全图流式首屏节点已先行推送: name={}, nodes={}, ms={}",
                        graph.getName(), firstNodes.size(), System.currentTimeMillis() - start);
                long waitUntil = System.currentTimeMillis() + 12000;
                while (idx == null && System.currentTimeMillis() < waitUntil) {
                    Thread.sleep(100);
                    idx = graphSecondaryIndexService.ensureReady(graph, false);
                }
            }
            if (idx != null) {
                int n = Math.min(BOOTSTRAP_NODES, idx.nodeCount());
                java.util.List<Map<String, Object>> bootNodes = idxReadyAtStart ? new java.util.ArrayList<>(n) : null;
                java.util.Set<String> firstIds = new java.util.HashSet<>(n * 2);
                for (int i = 0; i < n; i++) {
                    Map<String, Object> node = idx.g6Node(i);
                    if (bootNodes != null) {
                        bootNodes.add(node);
                    }
                    firstIds.add(String.valueOf(node.get("id")));
                }
                java.util.List<Map<String, Object>> bootEdges = new java.util.ArrayList<>();
                java.util.Set<String> emitted = new java.util.HashSet<>();
                for (String id : firstIds) {
                    for (boolean sourceSide : new boolean[]{true, false}) {
                        for (int row : idx.edgeRowsByEndpoint(id, sourceSide)) {
                            String src = idx.edgeSource(row);
                            String tgt = idx.edgeTarget(row);
                            if (!firstIds.contains(src) || !firstIds.contains(tgt)) {
                                continue;
                            }
                            Map<String, Object> edge = idx.g6Edge(row);
                            String k = src + "\u0000" + tgt + "\u0000" + String.valueOf(edge.get("label"));
                            if (!emitted.add(k)) {
                                continue;
                            }
                            bootEdges.add(edge);
                        }
                    }
                }
                Map<String, Object> boot = new LinkedHashMap<>();
                boot.put("type", "bootstrap");
                if (bootNodes != null) {
                    boot.put("nodes", bootNodes);
                }
                boot.put("edges", bootEdges);
                pw.println(mapper.writeValueAsString(boot));
                pw.flush();
                log.info("全图流式首屏局部引导已推送: name={}, nodes={}, edges={}, ms={}",
                        graph.getName(), n, bootEdges.size(), System.currentTimeMillis() - start);
            }

            // 按 key 范围分批查询：IGinX filesystem 引擎的 key 范围走 RangeSet 索引，
            // 每批只物化 STREAM_CHUNK 行并立即 flush，避免单次 executeSql 把 25 万条边
            // 全量物化在服务端导致浏览器首屏长时间只有孤立点、收不到任何边。
            // 节点块与边块交替推送：边不再等节点表全部扫完才出现，缩放补充视野时
            // 节点与关系能一起渐进到达。
            final int STREAM_CHUNK = 10000;

            long nodeCount = 0;
            long edgeCount = 0;
            boolean nodeExhausted = false;
            boolean edgeExhausted = false;
            for (long keyStart = 0; !(nodeExhausted && edgeExhausted); keyStart += STREAM_CHUNK) {
                boolean progressed = false;

                if (!nodeExhausted) {
                    SessionExecuteSqlResult nodeRes = iginxSession.executeSql(
                            "SELECT " + quoteCol(nodeMeta.idColumn) + "," + labelCol + " FROM " + nodePath
                                    + " WHERE key >= " + keyStart + " AND key < " + (keyStart + STREAM_CHUNK) + ";");
                    java.util.List<Map<String, Object>> rows = ConvertUtil.getRecords(nodeRes);
                    if (rows == null || rows.isEmpty()) {
                        nodeExhausted = true;
                    } else {
                        progressed = true;
                        for (Map<String, Object> row : rows) {
                            String id = cellValue(row, nodePath, nodeMeta.idColumn);
                            if (id == null) {
                                continue;
                            }
                            nodeCount++;
                            String labelRaw = cellValue(row, nodePath, nodeMeta.labelColumn);
                            Map<String, Object> node = new LinkedHashMap<>();
                            node.put("id", id);
                            node.put("label", labelRaw == null || labelRaw.isEmpty() ? id : labelRaw);
                            node.put("labelType", labelRaw == null || labelRaw.isEmpty() ? "未分类" : labelRaw);
                            node.put("properties", new LinkedHashMap<String, Object>());
                            Map<String, Object> line = new LinkedHashMap<>();
                            line.put("type", "node");
                            line.put("data", node);
                            pw.println(mapper.writeValueAsString(line));
                        }
                    }
                }

                if (!edgeExhausted) {
                    SessionExecuteSqlResult edgeRes = iginxSession.executeSql(
                            "SELECT " + srcCol + "," + tgtCol + "," + typeCol + " FROM " + edgePath
                                    + " WHERE key >= " + keyStart + " AND key < " + (keyStart + STREAM_CHUNK) + ";");
                    java.util.List<Map<String, Object>> rows = ConvertUtil.getRecords(edgeRes);
                    if (rows == null || rows.isEmpty()) {
                        edgeExhausted = true;
                    } else {
                        progressed = true;
                        for (Map<String, Object> row : rows) {
                            String source = cellValue(row, edgePath, edgeMeta.sourceColumn);
                            String target = cellValue(row, edgePath, edgeMeta.targetColumn);
                            if (source == null || target == null) {
                                continue;
                            }
                            edgeCount++;
                            Map<String, Object> line = new LinkedHashMap<>();
                            line.put("type", "edge");
                            line.put("data", toG6Edge(row, edgePath, edgeMeta));
                            pw.println(mapper.writeValueAsString(line));
                        }
                    }
                }

                pw.flush();
                if (!progressed) {
                    break;
                }
            }
            pw.flush();

            Map<String, Object> done = new LinkedHashMap<>();
            done.put("type", "done");
            done.put("totalNodes", nodeCount);
            done.put("totalEdges", edgeCount);
            done.put("elapsedMs", System.currentTimeMillis() - start);
            pw.println(mapper.writeValueAsString(done));
            pw.flush();
            if (pw.checkError()) {
                throw new java.io.IOException("客户端中断了全图流式响应");
            }
        } catch (Exception e) {
            log.error("全图流式查询失败, graph={}", name, e);
            try {
                Map<String, Object> err = new LinkedHashMap<>();
                err.put("type", "error");
                err.put("message", e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage());
                new java.io.PrintWriter(out).println(new com.fasterxml.jackson.databind.ObjectMapper().writeValueAsString(err));
                out.flush();
            } catch (Exception ignore) {
                // 客户端已断开
            }
        }
    }

    /** 列名反引号包裹（与 CypherQueryService.quote 同规则，独立实现避免跨服务耦合） */
    private static String quoteCol(String column) {
        if (column == null) {
            return "``";
        }
        return column.matches("[0-9A-Za-z_\\-]+") ? column : "`" + column.replace("`", "``") + "`";
    }

    /**
     * 多表图查询：执行用户写的 IGinX SQL（允许 JOIN/CTE/UNION/DISTINCT/ORDER BY/LIMIT），
     * 例如把文档两条 Cypher 转成的 IGinX SQL。
     *
     * 安全边界（比单表 query 宽，但不失控）：
     *   - 只允许一条 SELECT / WITH 起始的只读语句；
     *   - 禁止 DDL/DML/INTO 等；
     *   - 语句里出现的每个 knowledge_graphs.* 表引用都必须指向本图谱，
     *     不允许查询别的图谱（防止越权读）。
     *
     * 返回：原始结果列 + 尽力组装的节点/边 + 执行耗时，便于真库验证 SQL 等价性。
     */
    public Map<String, Object> queryMulti(String name, String sql) {
        long start = System.currentTimeMillis();
        KnowledgeGraphEntity graph = knowledgeGraphService.queryByName(name);
        if (graph == null) {
            throw new IllegalArgumentException("知识图谱不存在或无权访问: " + name);
        }
        String safeSql = validateMultiSql(sql, graph);
        String cacheKey = name + "|" + graph.getId() + "|multi|full|" + safeSql;
        Object cached = graphQueryCacheService.get(cacheKey);
        if (cached instanceof Map) {
            Map<String, Object> hit = new LinkedHashMap<>((Map<String, Object>) cached);
            hit.put("cacheHit", true);
            hit.put("elapsedMs", System.currentTimeMillis() - start);
            return hit;
        }
        return self.queryMultiCached(name, graph.getId(), safeSql);
    }

    /** 多表查询的声明式缓存入口 */
    @Cacheable(cacheNames = GraphQueryCacheService.CACHE_NAME,
            key = "#name + '|' + #graphId + '|multi|full|' + #safeSql")
    public Map<String, Object> queryMultiCached(String name, long graphId, String safeSql) {
        long start = System.currentTimeMillis();
        KnowledgeGraphEntity graph = knowledgeGraphService.queryByName(name);
        if (graph == null) {
            throw new IllegalArgumentException("知识图谱不存在或无权访问: " + name);
        }

        SessionExecuteSqlResult raw;
        try {
            raw = iginxSession.executeSql(ensureSemicolon(safeSql));
        } catch (Exception e) {
            log.error("多表图查询执行失败, graph={}, sql={}", name, safeSql, e);
            throw new RuntimeException("图查询执行失败: " + e.getMessage(), e);
        }
        List<Map<String, Object>> records = ConvertUtil.getRecords(raw);
        List<String> columns = raw != null && raw.getPaths() != null
                ? new ArrayList<>(raw.getPaths()) : new ArrayList<>();

        Map<String, Object> result = new LinkedHashMap<>();
        result.put("graph", graphSummary(graph));
        result.put("columns", columns);
        result.put("rows", records);
        result.put("rowCount", records.size());
        result.put("elapsedMs", System.currentTimeMillis() - start);
        result.put("executedSql", safeSql);
        result.put("cacheHit", false);
        return result;
    }

    /**
     * 多表 SQL 安全校验：只读 + 单语句 + 所有 knowledge_graphs.* 表引用限定本图谱。
     */
    static String validateMultiSql(String sql, KnowledgeGraphEntity graph) {
        if (sql == null || sql.trim().isEmpty()) {
            throw new IllegalArgumentException("查询语句不能为空");
        }
        String q = stripSqlComments(sql).trim();
        while (q.endsWith(";")) {
            q = q.substring(0, q.length() - 1).trim();
        }
        if (q.contains(";")) {
            throw new IllegalArgumentException("只允许执行单条查询语句");
        }
        String upper = q.toUpperCase(Locale.ROOT);
        if (!upper.startsWith("SELECT") && !upper.startsWith("WITH")) {
            throw new IllegalArgumentException("只允许 SELECT / WITH 查询，禁止修改数据的语句");
        }
        for (String banned : new String[]{" INSERT ", " UPDATE ", " DELETE ", " DROP ", " CREATE ",
                " ALTER ", " TRUNCATE ", " GRANT ", " REVOKE ", " INTO "}) {
            if ((" " + upper + " ").contains(banned)) {
                throw new IllegalArgumentException("查询中包含禁止的操作: " + banned.trim());
            }
        }
        // 提取所有 knowledge_graphs.<x> 引用，必须都指向 <本图谱名>
        java.util.regex.Matcher m = Pattern.compile(
                "(?i)\\bknowledge_graphs\\.([0-9A-Za-z_\\-\\u4e00-\\u9fa5]+)")
                .matcher(q);
        String expect = graph.getName();
        while (m.find()) {
            String seg = m.group(1);
            // nodes/edges 是表名；其余为图谱名
            if (!"nodes".equalsIgnoreCase(seg) && !"edges".equalsIgnoreCase(seg)
                    && !expect.equals(seg)) {
                throw new IllegalArgumentException("只能查询本图谱的数据，检测到其他图谱引用: " + seg);
            }
        }
        return q;
    }

    /**
     * 图模式与表格模式使用同一套只读安全校验：允许 SELECT / WITH（CTE）、JOIN、UNION，
     * 拒绝多语句、DDL/DML 与跨图谱引用；单表路径不在此处限制，由结果判型与组装统一处理。
     */
    static String validateAndScope(String sql, KnowledgeGraphEntity graph) {
        return validateMultiSql(sql, graph);
    }

    /** 判定结果列是否来自节点表：id/label 两列至少命中一个 */
    /** 查询结果形态：单表与 CTE/多表投影统一映射成节点集或边集 */
    private static final class ResultShape {
        final boolean node;
        final String idColumn;
        final String labelColumn;
        final String sourceColumn;
        final String targetColumn;
        final String typeColumn;

        ResultShape(boolean node, String idColumn, String labelColumn,
                    String sourceColumn, String targetColumn, String typeColumn) {
            this.node = node;
            this.idColumn = idColumn;
            this.labelColumn = labelColumn;
            this.sourceColumn = sourceColumn;
            this.targetColumn = targetColumn;
            this.typeColumn = typeColumn;
        }
    }

    /**
     * 按结果列名判定形态：边端点对（source/target 或 *_source/*_target）优先，
     * 再判节点 ID/label 列。采用精确列名匹配，避免把 mst_id 等投影别名误当节点 ID。
     */
    private static ResultShape resolveShape(Map<String, Object> first,
                                            KnowledgeGraphService.NodeTableMeta nodeMeta,
                                            KnowledgeGraphService.EdgeTableMeta edgeMeta) {
        if (first == null || first.isEmpty()) {
            return null;
        }
        Set<String> keys = first.keySet();
        String src = findColumnExact(keys, "source", edgeMeta == null ? null : edgeMeta.sourceColumn);
        String tgt = findColumnExact(keys, "target", edgeMeta == null ? null : edgeMeta.targetColumn);
        if (src == null) src = findColumnSuffix(keys, "source");
        if (tgt == null) tgt = findColumnSuffix(keys, "target");
        if (src != null && tgt != null && !src.equals(tgt)) {
            String type = findColumnExact(keys, "type", edgeMeta == null ? null : edgeMeta.typeColumn);
            if (type == null) type = findColumnSuffix(keys, "type");
            return new ResultShape(false, null, null, src, tgt, type);
        }
        String id = findColumnExact(keys, "id", nodeMeta == null ? null : nodeMeta.idColumn);
        String label = findColumnExact(keys, "label", nodeMeta == null ? null : nodeMeta.labelColumn);
        if (id != null || label != null) {
            return new ResultShape(true, id != null ? id : "id", label, null, null, null);
        }
        // 多表 JOIN 投影的别名形态：结果含两个 *_id 列（如 m_id / b_id）表示一条关系的两端
        java.util.List<String> aliasIds = new ArrayList<>();
        for (String k : keys) {
            String clean = stripBom(k).toLowerCase(Locale.ROOT);
            if (clean.endsWith("_id") && clean.length() > 3) {
                aliasIds.add(k);
            }
        }
        if (aliasIds.size() >= 2) {
            String type = findColumnSuffix(keys, "type");
            return new ResultShape(false, null, null, aliasIds.get(0), aliasIds.get(1), type);
        }
        return null;
    }

    private static String stripBom(String s) {
        return s == null ? "" : s.replace("\uFEFF", "").trim();
    }

    /** 精确列名匹配（允许 _ 前缀与表路径前缀，不接受 mst_id 这类后缀别名） */
    private static String findColumnExact(Set<String> keys, String... names) {
        for (String name : names) {
            if (name == null) continue;
            String c = stripBom(name).toLowerCase(Locale.ROOT);
            for (String k : keys) {
                String clean = stripBom(k).toLowerCase(Locale.ROOT);
                if (clean.equals(c) || clean.equals("_" + c) || clean.endsWith("." + c)) {
                    return k;
                }
            }
        }
        return null;
    }

    /** 别名后缀匹配（如 p2p_source / rel_target / itr_type） */
    private static String findColumnSuffix(Set<String> keys, String suffix) {
        String s = suffix.toLowerCase(Locale.ROOT);
        for (String k : keys) {
            String clean = stripBom(k).toLowerCase(Locale.ROOT);
            if (clean.equals("_" + s) || clean.endsWith("_" + s) || clean.endsWith("." + s)) {
                return k;
            }
        }
        return null;
    }

    private static boolean sameColumn(String actual, String expected) {
        if (actual == null || expected == null) return false;
        String a = stripBom(actual).toLowerCase(Locale.ROOT);
        String e = stripBom(expected).toLowerCase(Locale.ROOT);
        return a.equals(e) || a.equals("_" + e) || a.endsWith("." + e);
    }

    private static String shapeValue(Map<String, Object> row, String column) {
        if (column == null) return null;
        Object v = row.get(column);
        if (v == null) return null;
        if (v instanceof byte[]) return new String((byte[]) v, java.nio.charset.StandardCharsets.UTF_8);
        String s = String.valueOf(v);
        return s.isEmpty() ? null : s;
    }

    /** CTE/多表投影结果的通用边组装：按实际返回的端点与类型列取值，其余列放入属性 */
    private static Map<String, Object> toG6EdgeGeneric(Map<String, Object> row, ResultShape shape) {
        Map<String, Object> edge = new LinkedHashMap<>();
        edge.put("source", shapeValue(row, shape.sourceColumn));
        edge.put("target", shapeValue(row, shape.targetColumn));
        String label = shapeValue(row, shape.typeColumn);
        edge.put("label", label == null ? "" : label);
        Map<String, Object> properties = new LinkedHashMap<>();
        for (Map.Entry<String, Object> e : row.entrySet()) {
            String k = e.getKey();
            if (k.equals(shape.sourceColumn) || k.equals(shape.targetColumn)
                    || k.equals(shape.typeColumn)) {
                continue;
            }
            Object v = e.getValue();
            if (v != null && !String.valueOf(v).isEmpty()) properties.put(k, v);
        }
        edge.put("properties", properties);
        return edge;
    }

    /** CTE/多表投影结果的通用节点组装 */
    private static Map<String, Object> toG6NodeGeneric(Map<String, Object> row, ResultShape shape) {
        Map<String, Object> node = new LinkedHashMap<>();
        String id = shapeValue(row, shape.idColumn);
        String label = shapeValue(row, shape.labelColumn);
        node.put("id", id);
        node.put("label", label != null ? label : id);
        node.put("labelType", label != null ? label : "未分类");
        Map<String, Object> properties = new LinkedHashMap<>();
        for (Map.Entry<String, Object> e : row.entrySet()) {
            String k = e.getKey();
            if (k.equals(shape.idColumn) || k.equals(shape.labelColumn)) continue;
            Object v = e.getValue();
            if (v != null && !String.valueOf(v).isEmpty()) properties.put(k, v);
        }
        node.put("properties", properties);
        return node;
    }

    private static boolean looksLikeNodeResult(List<Map<String, Object>> records, String nodePath,
                                               KnowledgeGraphService.NodeTableMeta meta) {
        if (records.isEmpty() || meta == null || meta.idColumn == null) {
            return false;
        }
        Set<String> keys = new HashSet<>(records.get(0).keySet());
        return hasColumn(keys, nodePath, meta.idColumn) || hasColumn(keys, nodePath, meta.labelColumn);
    }

    /** 判定结果列是否来自关系表：source/target 两列至少命中一个 */
    private static boolean looksLikeEdgeResult(List<Map<String, Object>> records, String edgePath,
                                               KnowledgeGraphService.EdgeTableMeta meta) {
        if (records.isEmpty() || meta == null || meta.sourceColumn == null) {
            return false;
        }
        Set<String> keys = new HashSet<>(records.get(0).keySet());
        return hasColumn(keys, edgePath, meta.sourceColumn) || hasColumn(keys, edgePath, meta.targetColumn);
    }

    /** IGinX 返回列名可能带全路径前缀 / 下划线前缀 / BOM，做宽松匹配 */
    private static boolean hasColumn(Set<String> keys, String path, String column) {
        if (column == null) {
            return false;
        }
        for (String k : keys) {
            String clean = k.replace("\uFEFF", "").toLowerCase(Locale.ROOT);
            String c = column.replace("\uFEFF", "").toLowerCase(Locale.ROOT);
            if (clean.equals(c) || clean.equals("_" + c) || clean.equals(c.replace(":", "_"))
                    || clean.equals(path.toLowerCase(Locale.ROOT) + "." + c)) {
                return true;
            }
            if (clean.endsWith("." + c) || clean.endsWith("_" + c)) {
                return true;
            }
        }
        return false;
    }

    /** 单次结果补齐非关键属性时的最大行数及 key 区间数 */
    private static final int PROPERTY_ENRICH_LIMIT = 200;
    private static final int PROPERTY_ENRICH_RANGES = 16;

    /** 按端点 ID 回查关系：二级索引就绪时走进程内端点索引，否则回退 SQL IN 扫描 */
    private List<Map<String, Object>> queryEdgesByEndpoints(KnowledgeGraphEntity graph, String edgePath,
                                                             KnowledgeGraphService.EdgeTableMeta meta,
                                                             Collection<String> nodeIds, int cap) {
        List<Map<String, Object>> edges = new ArrayList<>();
        if (meta == null || meta.sourceColumn == null || meta.targetColumn == null || nodeIds.isEmpty()) {
            return edges;
        }
        GraphSecondaryIndexService.GraphIndex idx = graphSecondaryIndexService.ensureReady(graph, false);
        if (idx != null) {
            BitSet hit = new BitSet(idx.edgeKeys.length);
            for (String id : nodeIds) {
                setRows(hit, idx.edgeRowsByEndpoint(id, true));
                setRows(hit, idx.edgeRowsByEndpoint(id, false));
            }
            List<Long> keys = new ArrayList<>();
            for (int row = hit.nextSetBit(0); row >= 0 && edges.size() < cap; row = hit.nextSetBit(row + 1)) {
                edges.add(cachedG6Edge(graph.getId(), idx, row));
                keys.add(idx.edgeKeys[row]);
            }
            if (edges.size() <= PROPERTY_ENRICH_LIMIT) {
                enrichProperties(edgePath, meta, null, keys, edges, true);
            }
            return edges;
        }
        // 回退路径：IN 分块并行查询（会话池多连接并行，替代原先串行逐块全表扫描）
        List<List<String>> chunkList = chunks(nodeIds, IN_CHUNK_SIZE);
        List<java.util.concurrent.Future<List<Map<String, Object>>>> futures = new ArrayList<>();
        for (List<String> chunk : chunkList) {
            futures.add(CHUNK_POOL.submit(() -> {
                String inList = buildInList(chunk);
                String sql = "SELECT * FROM " + edgePath + " WHERE " + meta.sourceColumn + " IN (" + inList + ")"
                        + " OR " + meta.targetColumn + " IN (" + inList + ") LIMIT " + cap + ";";
                List<Map<String, Object>> out = new ArrayList<>();
                for (Map<String, Object> record : executeRecords(sql)) {
                    out.add(toG6Edge(record, edgePath, meta));
                }
                return out;
            }));
        }
        for (java.util.concurrent.Future<List<Map<String, Object>>> f : futures) {
            try {
                edges.addAll(f.get());
            } catch (Exception e) {
                log.warn("补边分块查询失败（跳过该分块）: {}", e.getMessage());
            }
            if (edges.size() >= cap) {
                break;
            }
        }
        // 去重（同一条边可能在多个分块里出现）
        Map<String, Map<String, Object>> unique = new LinkedHashMap<>();
        for (Map<String, Object> record : edges) {
            unique.putIfAbsent(edgeKey(record, edgePath, meta), record);
        }
        return new ArrayList<>(unique.values());
    }

    /** 按节点 ID 列表回查节点详情：二级索引就绪时走进程内 id→key 索引 */
    private List<Map<String, Object>> queryNodesByIds(KnowledgeGraphEntity graph, String nodePath,
                                                      KnowledgeGraphService.NodeTableMeta meta,
                                                      Collection<String> nodeIds, int cap) {
        List<Map<String, Object>> nodes = new ArrayList<>();
        if (meta == null || meta.idColumn == null || nodeIds.isEmpty() || cap <= 0) {
            return nodes;
        }
        GraphSecondaryIndexService.GraphIndex idx = graphSecondaryIndexService.ensureReady(graph, false);
        if (idx != null) {
            BitSet hit = new BitSet(idx.nodeKeys.length);
            for (String id : nodeIds) {
                Integer row = idx.nodeRow(id);
                if (row != null) hit.set(row);
            }
            List<Long> keys = new ArrayList<>();
            for (int row = hit.nextSetBit(0); row >= 0 && nodes.size() < cap; row = hit.nextSetBit(row + 1)) {
                nodes.add(cachedG6Node(graph.getId(), idx, row));
                keys.add(idx.nodeKeys[row]);
            }
            if (nodes.size() <= PROPERTY_ENRICH_LIMIT) {
                enrichProperties(nodePath, null, meta, keys, nodes, false);
            }
            return nodes;
        }
        // 回退路径：IN 分块并行查询（替代原先串行逐块全表扫描）
        Set<String> added = new HashSet<>();
        List<List<String>> chunkList = chunks(nodeIds, IN_CHUNK_SIZE);
        List<java.util.concurrent.Future<List<Map<String, Object>>>> futures = new ArrayList<>();
        for (List<String> chunk : chunkList) {
            futures.add(CHUNK_POOL.submit(() -> {
                String sql = "SELECT * FROM " + nodePath + " WHERE " + meta.idColumn + " IN ("
                        + buildInList(chunk) + ") LIMIT " + cap + ";";
                List<Map<String, Object>> out = new ArrayList<>();
                for (Map<String, Object> record : executeRecords(sql)) {
                    out.add(toG6Node(record, nodePath, meta));
                }
                return out;
            }));
        }
        for (java.util.concurrent.Future<List<Map<String, Object>>> f : futures) {
            try {
                for (Map<String, Object> record : f.get()) {
                    String id = cellValue(record, nodePath, meta.idColumn);
                    if (id != null && added.add(id) && nodes.size() < cap) {
                        nodes.add(record);
                    }
                }
            } catch (Exception e) {
                log.warn("补节点分块查询失败（跳过该分块）: {}", e.getMessage());
            }
        }
        return nodes;
    }

    /** 找出边里出现、但已知集合里没有的对端节点 ID */
    private static Set<String> missingEndpoints(List<Map<String, Object>> edges, Set<String> known,
                                                String edgePath, KnowledgeGraphService.EdgeTableMeta meta) {
        Set<String> missing = new LinkedHashSet<>();
        for (Map<String, Object> record : edges) {
            for (String id : new String[]{cellValue(record, edgePath, meta.sourceColumn),
                    cellValue(record, edgePath, meta.targetColumn)}) {
                if (id != null && !known.contains(id)) {
                    missing.add(id);
                }
            }
        }
        return missing;
    }

    private static void setRows(BitSet bits, int[] rows) {
        for (int row : rows) bits.set(row);
    }

    /** 对索引构造的少量 G6 结果按 key 范围回查并补齐非关键属性 */
    private void enrichProperties(String path, KnowledgeGraphService.EdgeTableMeta edgeMeta,
                                  KnowledgeGraphService.NodeTableMeta nodeMeta,
                                  List<Long> sortedKeys, List<Map<String, Object>> g6Items, boolean isEdge) {
        if (sortedKeys.isEmpty() || sortedKeys.size() > PROPERTY_ENRICH_LIMIT) {
            return;
        }
        List<long[]> ranges = new ArrayList<>();
        long start = sortedKeys.get(0), prev = start;
        for (int i = 1; i < sortedKeys.size(); i++) {
            long k = sortedKeys.get(i);
            if (k - prev <= 4) {
                prev = k;
                continue;
            }
            ranges.add(new long[]{start, prev + 1});
            if (ranges.size() >= PROPERTY_ENRICH_RANGES) {
                break;
            }
            start = prev = k;
        }
        if (ranges.size() < PROPERTY_ENRICH_RANGES) {
            ranges.add(new long[]{start, prev + 1});
        }
        Map<Long, Map<String, Object>> full = new HashMap<>();
        for (long[] r : ranges) {
            String sql = "SELECT * FROM " + path + " WHERE key >= " + r[0] + " AND key < " + r[1] + ";";
            List<Map<String, Object>> recs = executeRecords(sql);
            for (int i = 0; i < recs.size(); i++) {
                full.put(r[0] + i, isEdge
                        ? toG6Edge(recs.get(i), path, edgeMeta)
                        : toG6Node(recs.get(i), path, nodeMeta));
            }
        }
        for (int i = 0; i < g6Items.size(); i++) {
            Map<String, Object> enriched = full.get(sortedKeys.get(i));
            if (enriched != null) {
                g6Items.set(i, enriched);
            }
        }
    }

    private List<Map<String, Object>> executeRecords(String sql) {
        try {
            SessionExecuteSqlResult res = iginxSession.executeSql(sql);
            return ConvertUtil.getRecords(res);
        } catch (Exception e) {
            log.error("图查询补齐数据失败, sql={}", sql, e);
            return new ArrayList<>();
        }
    }

    private Map<String, Object> toG6Node(Map<String, Object> record, String path,
                                         KnowledgeGraphService.NodeTableMeta meta) {
        Map<String, Object> node = new LinkedHashMap<>();
        String id = cellValue(record, path, meta.idColumn);
        node.put("id", id);
        String labelRaw = cellValue(record, path, meta.labelColumn);
        String label = labelRaw != null && !labelRaw.trim().isEmpty() ? labelRaw : id;
        node.put("label", label);
        node.put("labelType", labelRaw != null && !labelRaw.trim().isEmpty() ? labelRaw : "未分类");
        Map<String, Object> properties = new LinkedHashMap<>();
        for (String column : meta.columns) {
            if (column.equals(meta.idColumn) || column.equals(meta.labelColumn)) {
                continue;
            }
            String value = cellValue(record, path, column);
            if (value != null && !value.isEmpty()) {
                properties.put(column, value);
            }
        }
        node.put("properties", properties);
        return node;
    }

    private Map<String, Object> toG6Edge(Map<String, Object> record, String path,
                                         KnowledgeGraphService.EdgeTableMeta meta) {
        Map<String, Object> edge = new LinkedHashMap<>();
        edge.put("source", cellValue(record, path, meta.sourceColumn));
        edge.put("target", cellValue(record, path, meta.targetColumn));
        String label = cellValue(record, path, meta.typeColumn);
        edge.put("label", label != null ? label : "");
        Map<String, Object> properties = new LinkedHashMap<>();
        for (String column : meta.columns) {
            if (column.equals(meta.sourceColumn) || column.equals(meta.targetColumn)
                    || column.equals(meta.typeColumn)) {
                continue;
            }
            String value = cellValue(record, path, column);
            if (value != null && !value.isEmpty()) {
                properties.put(column, value);
            }
        }
        edge.put("properties", properties);
        return edge;
    }

    /** 与 KnowledgeGraphService.cellValue 同一套宽松列匹配 */
    private static String cellValue(Map<String, Object> record, String path, String column) {
        if (column == null) {
            return null;
        }
        String[] candidates = {column, "_" + column, column.replace(":", "_")};
        Object value = null;
        for (String candidate : candidates) {
            value = record.get(candidate);
            if (value == null && path != null) {
                value = record.get(path + "." + candidate);
            }
            if (value != null) {
                break;
            }
        }
        if (value == null && path != null) {
            value = record.get(path + ".\uFEFF" + column);
        }
        if (value == null) {
            String clean = column.replace("\uFEFF", "");
            for (Map.Entry<String, Object> e : record.entrySet()) {
                String key = e.getKey().replace("\uFEFF", "");
                if (key.endsWith("." + clean) || key.endsWith("_" + clean)) {
                    value = e.getValue();
                    break;
                }
            }
        }
        if (value == null) {
            return null;
        }
        if (value instanceof byte[]) {
            return new String((byte[]) value, java.nio.charset.StandardCharsets.UTF_8);
        }
        return String.valueOf(value);
    }

    private static String edgeKey(Map<String, Object> record, String path,
                                  KnowledgeGraphService.EdgeTableMeta meta) {
        if (record.containsKey("source") && record.containsKey("target")) {
            return String.valueOf(record.get("source")) + "\u0000"
                    + String.valueOf(record.get("target")) + "\u0000"
                    + String.valueOf(record.get("label"));
        }
        return String.valueOf(cellValue(record, path, meta.sourceColumn)) + "\u0000"
                + String.valueOf(cellValue(record, path, meta.targetColumn)) + "\u0000"
                + String.valueOf(cellValue(record, path, meta.typeColumn));
    }

    private static Map<String, Object> graphSummary(KnowledgeGraphEntity graph) {
        Map<String, Object> map = new LinkedHashMap<>();
        map.put("id", graph.getId());
        map.put("name", graph.getName());
        map.put("description", graph.getDescription());
        map.put("nodePath", graph.getNodePath());
        map.put("edgePath", graph.getEdgePath());
        map.put("createTime", graph.getCreateTime());
        map.put("nodeCount", graph.getNodeCount());
        map.put("edgeCount", graph.getEdgeCount());
        return map;
    }

    private static String stripSqlComments(String sql) {
        return sql.replaceAll("--[^\\n\\r]*", " ").replaceAll("/\\*[\\s\\S]*?\\*/", " ");
    }

    /**
     * IGinX executeSql 要求语句以分号结尾；校验阶段去除了尾分号，执行前补回，
     * 否则 parser 报 "missing ';' at '<EOF>'"（前端 Cypher→SQL 查询无法执行）。
     */
    private static String ensureSemicolon(String sql) {
        String s = sql.trim();
        return s.endsWith(";") ? s : s + ";";
    }

    private static int countWord(String text, String word) {
        int count = 0;
        java.util.regex.Matcher m = Pattern.compile("\\b" + word + "\\b").matcher(text);
        while (m.find()) {
            count++;
        }
        return count;
    }

    private static String unquote(String s) {
        return s == null ? "" : s.replace("`", "").replace("\"", "").trim();
    }

    private static String buildInList(Collection<String> values) {
        StringBuilder sb = new StringBuilder();
        boolean first = true;
        for (String v : values) {
            if (!first) {
                sb.append(',');
            }
            first = false;
            sb.append('\'').append(v.replace("'", "''")).append('\'');
        }
        return sb.toString();
    }

    private static <T> List<List<T>> chunks(Collection<T> source, int size) {
        List<List<T>> result = new ArrayList<>();
        List<T> current = new ArrayList<>(size);
        for (T item : source) {
            current.add(item);
            if (current.size() == size) {
                result.add(current);
                current = new ArrayList<>(size);
            }
        }
        if (!current.isEmpty()) {
            result.add(current);
        }
        return result;
    }
}
