package com.tsinghua.service;

import cn.edu.tsinghua.iginx.session.Session;
import cn.edu.tsinghua.iginx.session.SessionExecuteSqlResult;
import com.tsinghua.auth.util.AuthUtil;
import com.tsinghua.entity.KnowledgeGraphEntity;
import com.tsinghua.util.ConvertUtil;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Autowired;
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

    /**
     * 接口层渲染抽样上限：SQL 结果全量组装后，若超出该规模，按等距抽样返回，
     * 响应体里同时带真实总数（totalNodes/totalEdges）与抽样标记，前端据此提示。
     * SQL 本身不再截断——真实结果规模只由 SQL 决定。
     */
    public static final int RENDER_NODE_CAP = 20000;
    public static final int RENDER_EDGE_CAP = 100000;
    /**
     * 自动补齐关联边时，IN 列表的分块大小。
     * 越大往返次数越少（2 万点需 25 次 → 4 次），但单条 SQL 越长；
     * 5000 个 ID 的 SQL 约 120KB，在 IGinX Thrift 帧限制内，兼顾往返次数与语句长度。
     */
    private static final int IN_CHUNK_SIZE = 5000;

    /** 只允许单表 SELECT：SELECT ... FROM <path> ...，path 形如 a.b.c，可带反引号 */
    private static final Pattern SELECT_FROM = Pattern.compile(
            "^\\s*SELECT\\s+[\\s\\S]+?\\s+FROM\\s+([`\\w.\\-]+)", Pattern.CASE_INSENSITIVE);

    @Autowired
    private Session iginxSession;

    @Autowired
    private KnowledgeGraphService knowledgeGraphService;

    @Autowired
    private GraphSecondaryIndexService graphSecondaryIndexService;

    @Autowired
    private GraphQueryCacheService graphQueryCacheService;

    /**
     * 执行图查询。
     *
     * @param name  图谱名
     * @param sql   用户写的单表 IGinX SELECT
     * @param limit 已废弃：主结果不再截断，SQL 真实结果是多少就返回多少；
     *              SQL 未写 LIMIT 时也不追加（辅助补边/补节点仍按 MAX_RESULT_ROWS 内部封顶）
     * @return 含 nodes / edges / elapsedMs / executedSql / totalNodes / totalEdges 的 Map
     */
    public Map<String, Object> query(String name, String sql, int limit) {
        long start = System.currentTimeMillis();
        KnowledgeGraphEntity graph = knowledgeGraphService.queryByName(name);
        if (graph == null) {
            throw new IllegalArgumentException("知识图谱不存在或无权访问: " + name);
        }

        String safeSql = validateAndScope(sql, graph);
        String cacheKey = graph.getName() + "|" + graph.getId() + "|query|full|" + safeSql;
        Object cached = graphQueryCacheService.get(cacheKey);
        if (cached instanceof Map) {
            Map<String, Object> hit = new LinkedHashMap<>((Map<String, Object>) cached);
            hit.put("cacheHit", true);
            hit.put("elapsedMs", System.currentTimeMillis() - start);
            return hit;
        }

        // 执行主查询
        SessionExecuteSqlResult raw;
        try {
            raw = iginxSession.executeSql(ensureSemicolon(safeSql));
        } catch (Exception e) {
            log.error("图查询执行失败, graph={}, sql={}", name, safeSql, e);
            throw new RuntimeException("图查询执行失败: " + e.getMessage(), e);
        }
        List<Map<String, Object>> records = ConvertUtil.getRecords(raw);

        KnowledgeGraphService.NodeTableMeta nodeMeta =
                KnowledgeGraphService.NodeTableMeta.fromJson(graph.getNodeColumns());
        KnowledgeGraphService.EdgeTableMeta edgeMeta =
                KnowledgeGraphService.EdgeTableMeta.fromJson(graph.getEdgeColumns());

        String nodePath = graph.getNodePath();
        String edgePath = graph.getEdgePath();

        // 按返回列名判定命中节点还是边
        boolean isNodeResult = looksLikeNodeResult(records, nodePath, nodeMeta);
        boolean isEdgeResult = !isNodeResult && looksLikeEdgeResult(records, edgePath, edgeMeta);
        if (!isNodeResult && !isEdgeResult) {
            throw new IllegalArgumentException("无法识别查询结果：列名既不匹配节点表也不匹配关系表，"
                    + "请 SELECT * FROM " + nodePath + " 或 " + edgePath);
        }

        List<Map<String, Object>> nodes = new ArrayList<>();
        List<Map<String, Object>> edges = new ArrayList<>();

        if (isNodeResult) {
            // 命中的节点 → 组装节点，再按端点回查关联边
            Set<String> nodeIds = new LinkedHashSet<>();
            for (Map<String, Object> record : records) {
                String id = cellValue(record, nodePath, nodeMeta.idColumn);
                if (id == null || !nodeIds.add(id)) {
                    continue;
                }
                nodes.add(toG6Node(record, nodePath, nodeMeta));
            }
            // 辅助补边/补节点不是 SQL 结果本身，按内部工作上限控制规模
            edges = queryEdgesByEndpoints(graph, edgePath, edgeMeta, nodeIds, MAX_RESULT_ROWS);
            // 补齐边另一端可能出现的节点（让边可直接渲染）
            Set<String> known = new HashSet<>(nodeIds);
            List<Map<String, Object>> extraNodes = queryNodesByIds(graph, nodePath, nodeMeta,
                    missingEndpoints(edges, known, edgePath, edgeMeta), MAX_RESULT_ROWS);
            nodes.addAll(extraNodes);
        } else {
            // 命中的边 → 组装边，再补齐两端节点
            Set<String> endpointIds = new LinkedHashSet<>();
            for (Map<String, Object> record : records) {
                String source = cellValue(record, edgePath, edgeMeta.sourceColumn);
                String target = cellValue(record, edgePath, edgeMeta.targetColumn);
                if (source == null || target == null) {
                    continue;
                }
                edges.add(toG6Edge(record, edgePath, edgeMeta));
                endpointIds.add(source);
                endpointIds.add(target);
            }
            nodes = queryNodesByIds(graph, nodePath, nodeMeta, endpointIds, MAX_RESULT_ROWS);
        }

        // 接口层抽样：SQL 结果全量组装完毕后，超出渲染规模时等距抽样控制响应体
        Map<String, Object> renderData = sampleForRender(nodes, edges);

        Map<String, Object> result = new LinkedHashMap<>();
        result.put("graph", graphSummary(graph));
        result.put("nodes", renderData.get("nodes"));
        result.put("edges", renderData.get("edges"));
        result.put("totalNodes", nodes.size());
        result.put("totalEdges", edges.size());
        result.put("sampled", renderData.get("sampled"));
        result.put("sampledNodes", renderData.get("sampledNodes"));
        result.put("sampledEdges", renderData.get("sampledEdges"));
        result.put("elapsedMs", System.currentTimeMillis() - start);
        result.put("executedSql", safeSql);
        result.put("resultType", isNodeResult ? "node" : "edge");
        result.put("cacheHit", false);
        graphQueryCacheService.put(cacheKey, result);
        return result;
    }

    /**
     * 接口层渲染抽样：节点数超过 {@link #RENDER_NODE_CAP} 时按等距步长保留节点，
     * 边只保留两端点均被保留的；边数再超过 {@link #RENDER_EDGE_CAP} 时对边等距抽样。
     * 抽样是确定性的（同样的 SQL 结果得到同样的子图），配合缓存语义稳定。
     */
    static Map<String, Object> sampleForRender(List<Map<String, Object>> nodes,
                                               List<Map<String, Object>> edges) {
        List<Map<String, Object>> sNodes = nodes;
        List<Map<String, Object>> sEdges = edges;
        boolean sampled = false;
        if (nodes.size() > RENDER_NODE_CAP) {
            int step = (int) Math.ceil((double) nodes.size() / RENDER_NODE_CAP);
            List<Map<String, Object>> kept = new ArrayList<>();
            Set<String> keepIds = new HashSet<>();
            for (int i = 0; i < nodes.size(); i += step) {
                Map<String, Object> n = nodes.get(i);
                kept.add(n);
                Object id = n.get("id");
                if (id != null) {
                    keepIds.add(String.valueOf(id));
                }
            }
            sNodes = kept;
            sampled = true;
            List<Map<String, Object>> keptEdges = new ArrayList<>();
            for (Map<String, Object> e : edges) {
                Object s = e.get("source");
                Object t = e.get("target");
                if (s == null || t == null) {
                    continue;
                }
                if (keepIds.contains(String.valueOf(s)) && keepIds.contains(String.valueOf(t))) {
                    keptEdges.add(e);
                }
            }
            sEdges = keptEdges;
        }
        if (sEdges.size() > RENDER_EDGE_CAP) {
            int step = (int) Math.ceil((double) sEdges.size() / RENDER_EDGE_CAP);
            List<Map<String, Object>> kept = new ArrayList<>();
            for (int i = 0; i < sEdges.size(); i += step) {
                kept.add(sEdges.get(i));
            }
            sEdges = kept;
            sampled = true;
        }
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("nodes", sNodes);
        out.put("edges", sEdges);
        out.put("sampled", sampled);
        out.put("sampledNodes", sNodes.size());
        out.put("sampledEdges", sEdges.size());
        return out;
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
    public Map<String, Object> queryMulti(String name, String sql, int limit) {
        long start = System.currentTimeMillis();
        KnowledgeGraphEntity graph = knowledgeGraphService.queryByName(name);
        if (graph == null) {
            throw new IllegalArgumentException("知识图谱不存在或无权访问: " + name);
        }
        String safeSql = validateMultiSql(sql, graph);
        String cacheKey = graph.getName() + "|" + graph.getId() + "|multi|full|" + safeSql;
        Object cached = graphQueryCacheService.get(cacheKey);
        if (cached instanceof Map) {
            Map<String, Object> hit = new LinkedHashMap<>((Map<String, Object>) cached);
            hit.put("cacheHit", true);
            hit.put("elapsedMs", System.currentTimeMillis() - start);
            return hit;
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
        graphQueryCacheService.put(cacheKey, result);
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
     * 安全校验：只允许单条 SELECT，且唯一 FROM 路径必须是本图谱的 nodes 或 edges。
     * 拒绝注释、多语句、DDL/DML、子查询里的第二个 FROM。
     */
    static String validateAndScope(String sql, KnowledgeGraphEntity graph) {
        if (sql == null || sql.trim().isEmpty()) {
            throw new IllegalArgumentException("查询语句不能为空");
        }
        String q = stripSqlComments(sql).trim();
        // 去尾分号；多个分号（多语句）直接拒绝
        while (q.endsWith(";")) {
            q = q.substring(0, q.length() - 1).trim();
        }
        if (q.contains(";")) {
            throw new IllegalArgumentException("只允许执行单条查询语句");
        }
        String upper = q.toUpperCase(Locale.ROOT);
        if (!upper.startsWith("SELECT")) {
            throw new IllegalArgumentException("只允许 SELECT 查询，禁止修改数据的语句");
        }
        for (String banned : new String[]{" INSERT ", " UPDATE ", " DELETE ", " DROP ", " CREATE ",
                " ALTER ", " TRUNCATE ", " GRANT ", " REVOKE ", " JOIN ", " UNION ", " GROUP ",
                " HAVING ", " INTO "}) {
            if ((" " + upper + " ").contains(banned)) {
                throw new IllegalArgumentException("查询中包含禁止的操作: " + banned.trim());
            }
        }
        // 只允许一个 FROM（子查询/多表 JOIN 暂不支持）
        int fromCount = countWord(upper, "FROM");
        if (fromCount != 1) {
            throw new IllegalArgumentException("当前只支持单表查询（语句中只能有一个 FROM）");
        }
        Matcher m = SELECT_FROM.matcher(q);
        if (!m.find()) {
            throw new IllegalArgumentException("无法解析 SELECT ... FROM <表路径>");
        }
        String path = unquote(m.group(1)).toLowerCase(Locale.ROOT);
        String allowedNodes = (DATA_NAMESPACE + "." + graph.getName() + ".nodes").toLowerCase(Locale.ROOT);
        String allowedEdges = (DATA_NAMESPACE + "." + graph.getName() + ".edges").toLowerCase(Locale.ROOT);
        if (!path.equals(allowedNodes) && !path.equals(allowedEdges)
                && !path.equals(unquote(graph.getNodePath()).toLowerCase(Locale.ROOT))
                && !path.equals(unquote(graph.getEdgePath()).toLowerCase(Locale.ROOT))) {
            throw new IllegalArgumentException("只能查询本图谱的表: " + allowedNodes + " 或 " + allowedEdges);
        }
        // 不强制加 LIMIT：SQL 真实结果是多少就返回多少（结果体由调用方/前端自行控制）
        return q;
    }

    /** 判定结果列是否来自节点表：id/label 两列至少命中一个 */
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
                edges.add(idx.g6Edge(row));
                keys.add(idx.edgeKeys[row]);
            }
            if (edges.size() <= PROPERTY_ENRICH_LIMIT) {
                enrichProperties(edgePath, meta, null, keys, edges, true);
            }
            return edges;
        }
        for (List<String> chunk : chunks(nodeIds, IN_CHUNK_SIZE)) {
            if (edges.size() >= cap) {
                break;
            }
            String inList = buildInList(chunk);
            String sql = "SELECT * FROM " + edgePath + " WHERE " + meta.sourceColumn + " IN (" + inList + ")"
                    + " OR " + meta.targetColumn + " IN (" + inList + ") LIMIT " + cap + ";";
            for (Map<String, Object> record : executeRecords(sql)) {
                edges.add(toG6Edge(record, edgePath, meta));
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
                nodes.add(idx.g6Node(row));
                keys.add(idx.nodeKeys[row]);
            }
            if (nodes.size() <= PROPERTY_ENRICH_LIMIT) {
                enrichProperties(nodePath, null, meta, keys, nodes, false);
            }
            return nodes;
        }
        Set<String> added = new HashSet<>();
        for (List<String> chunk : chunks(nodeIds, IN_CHUNK_SIZE)) {
            if (nodes.size() >= cap) {
                break;
            }
            String sql = "SELECT * FROM " + nodePath + " WHERE " + meta.idColumn + " IN ("
                    + buildInList(chunk) + ") LIMIT " + cap + ";";
            for (Map<String, Object> record : executeRecords(sql)) {
                String id = cellValue(record, nodePath, meta.idColumn);
                if (id != null && added.add(id) && nodes.size() < cap) {
                    nodes.add(toG6Node(record, nodePath, meta));
                }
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
