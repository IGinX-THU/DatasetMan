package com.tsinghua.service;

import cn.edu.tsinghua.iginx.session.Session;
import cn.edu.tsinghua.iginx.session.SessionExecuteSqlResult;
import com.tsinghua.entity.KnowledgeGraphEntity;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Lazy;
import org.springframework.context.event.EventListener;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.stereotype.Service;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * 知识图谱应用层二级索引（对照 Neo4j 对比结论的 P0 优化）。
 *
 * <p>IGinX filesystem 引擎属性列无索引，{@code WHERE source='x'}、{@code WHERE id IN (...)}、
 * {@code WHERE label='x'} 都是全表扫描后内存过滤（100 万/1000 万档邻接点查实测 39.3s）。
 * 本服务用一次列裁剪扫描（只取 key 列 + id/label 或 source/target/type）构建字典编码的
 * 列式索引，并持久化到磁盘；之后端点/标签/ID 查询全部在进程内完成，且一次扫描即可支撑
 * 抽样、邻居展开、查询补边多条链路。</p>
 *
 * <p>key 推断：本系统导入的图谱表 key 从 0 连续自增，列裁剪结果按 key 升序返回且
 * SessionExecuteSqlResult 不回传 key 列，因此行号即为 key。</p>
 */
@Slf4j
@Service
public class GraphSecondaryIndexService {

    private static final String MAGIC = "KGSI1";
    private static final String INDEX_ROOT = System.getProperty("user.home") + File.separator + ".datasetman" + File.separator + "kg-index";
    /** 超过该边数不自动建索引（避免超大盘首次构建占用过多内存） */
    private static final long MAX_AUTO_INDEX_EDGES = 12_000_000L;

    @Value("${iginx.ip}")
    private String ip;
    @Value("${iginx.port}")
    private int port;
    @Value("${iginx.username}")
    private String username;
    @Value("${iginx.password}")
    private String password;

    private final ConcurrentHashMap<String, GraphIndex> indexes = new ConcurrentHashMap<>();
    private final ExecutorService buildPool = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "kg-secondary-index-builder");
        t.setDaemon(true);
        return t;
    });

    public GraphSecondaryIndexService() {
        // 清理上次构建中断残留的临时索引文件
        try {
            Path root = Paths.get(INDEX_ROOT);
            if (Files.isDirectory(root)) {
                Files.list(root).filter(p -> p.getFileName().toString().endsWith(".tmp"))
                        .forEach(p -> {
                            try { Files.deleteIfExists(p); } catch (IOException ignore) { }
                        });
            }
        } catch (IOException ignore) {
            // 忽略清理失败
        }
    }

    /**
     * 获取就绪索引；若尚未建立/正在建立则立即返回 null，调用方回退到原 SQL 扫描路径。
     * 磁盘加载与全量构建均在后台线程完成，绝不阻塞请求线程（1000 万边索引磁盘加载
     * 曾实测占用请求线程约 9 秒，是图查询首查慢的主要原因之一）。
     *
     * @param force true 时强制重建（忽略磁盘缓存）
     */
    public GraphIndex ensureReady(KnowledgeGraphEntity graph, boolean force) {
        if (graph == null || graph.getName() == null || graph.getId() == null) {
            return null;
        }
        long edges = graph.getEdgeCount() == null ? 0L : graph.getEdgeCount();
        if (edges > MAX_AUTO_INDEX_EDGES) {
            return null;
        }
        String key = cacheKey(graph);
        if (force) {
            indexes.remove(key);
            deleteDiskIndex(key);
        }
        GraphIndex idx = indexes.get(key);
        if (idx != null) {
            return idx.status == GraphIndex.READY ? idx : null;
        }
        GraphIndex created = new GraphIndex(graph.getName(), graph.getId(), key);
        GraphIndex prev = indexes.putIfAbsent(key, created);
        if (prev != null) {
            return prev.status == GraphIndex.READY ? prev : null;
        }
        created.status = GraphIndex.BUILDING;
        buildPool.execute(() -> loadOrBuildAsync(key, graph, created));
        return null;
    }

    /** 后台任务：优先从磁盘加载；无磁盘缓存时执行全量构建（两者都不占用请求线程） */
    private void loadOrBuildAsync(String key, KnowledgeGraphEntity graph, GraphIndex created) {
        try {
            GraphIndex disk = loadFromDisk(key, graph.getId());
            if (disk != null) {
                indexes.put(key, disk);
                return;
            }
            buildIndex(graph, created);
        } catch (Exception e) {
            created.status = GraphIndex.FAILED;
            created.error = e.getMessage();
            log.warn("图谱二级索引后台加载/构建失败: key={}, err={}", key, e.getMessage());
        }
    }

    /**
     * 启动期预加载：应用就绪后，对已落盘的图谱二级索引逐个后台加载（磁盘缓存优先，
     * 未落盘的图谱不预构建，首次查询时再按需异步构建），消除首查的磁盘加载等待。
     */
    @EventListener(ApplicationReadyEvent.class)
    public void preloadIndexesOnStartup() {
        try {
            KnowledgeGraphService kgService = lazyKgService();
            if (kgService == null) {
                return;
            }
            com.tsinghua.dto.KnowledgeGraphQueryRequest request = new com.tsinghua.dto.KnowledgeGraphQueryRequest();
            request.setPageNum(1);
            request.setPageSize(1000);
            List<KnowledgeGraphEntity> graphs = kgService.queryGraphs(request);
            if (graphs == null || graphs.isEmpty()) {
                return;
            }
            int scheduled = 0;
            for (KnowledgeGraphEntity graph : graphs) {
                if (preloadFromDiskAsync(graph)) {
                    scheduled++;
                }
            }
            if (scheduled > 0) {
                log.info("启动期二级索引预加载已排队: {} 个图谱（仅磁盘缓存，后台线程执行）", scheduled);
            }
        } catch (Exception e) {
            log.warn("启动期二级索引预加载失败（不影响功能，首次查询仍可按需加载）: {}", e.getMessage());
        }
    }

    /** 尝试后台预加载单个图谱的磁盘索引；返回 true 表示已排队 */
    public boolean preloadFromDiskAsync(KnowledgeGraphEntity graph) {
        if (graph == null || graph.getName() == null || graph.getId() == null) {
            return false;
        }
        long edges = graph.getEdgeCount() == null ? 0L : graph.getEdgeCount();
        if (edges > MAX_AUTO_INDEX_EDGES) {
            return false;
        }
        String key = cacheKey(graph);
        if (indexes.containsKey(key)) {
            return false;
        }
        if (!Files.exists(indexFile(key))) {
            return false;
        }
        GraphIndex created = new GraphIndex(graph.getName(), graph.getId(), key);
        GraphIndex prev = indexes.putIfAbsent(key, created);
        if (prev != null) {
            return false;
        }
        created.status = GraphIndex.BUILDING;
        buildPool.execute(() -> {
            try {
                GraphIndex disk = loadFromDisk(key, graph.getId());
                if (disk != null) {
                    indexes.put(key, disk);
                } else {
                    // 无磁盘缓存：不预构建，占位释放，首次查询再按需触发
                    indexes.remove(key);
                }
            } catch (Exception e) {
                indexes.remove(key);
                log.warn("启动期二级索引预加载失败: key={}, err={}", key, e.getMessage());
            }
        });
        return true;
    }

    /** 懒加载 KnowledgeGraphService（避免与该服务的循环依赖） */
    private KnowledgeGraphService lazyKgService() {
        return lazyKnowledgeGraphService;
    }

    @Lazy
    @Autowired
    private KnowledgeGraphService lazyKnowledgeGraphService;

    /** 仅查询状态，不触发构建 */
    public GraphIndex getIfReady(KnowledgeGraphEntity graph) {
        if (graph == null || graph.getName() == null || graph.getId() == null) {
            return null;
        }
        GraphIndex idx = indexes.get(cacheKey(graph));
        return idx != null && idx.status == GraphIndex.READY ? idx : null;
    }

    /** 图谱导入/删除时失效，同时清理磁盘缓存 */
    public void invalidate(String name) {
        if (name == null || name.isEmpty()) {
            return;
        }
        String prefix = name + "@";
        List<String> keys = new ArrayList<>();
        for (String key : indexes.keySet()) {
            if (key.startsWith(prefix)) {
                keys.add(key);
            }
        }
        for (String key : keys) {
            indexes.remove(key);
            deleteDiskIndex(key);
        }
        if (!keys.isEmpty()) {
            log.info("图谱二级索引已失效: name={}, keys={}", name, keys.size());
        }
    }

    public Map<String, Object> status(KnowledgeGraphEntity graph) {
        GraphIndex idx = graph == null ? null : indexes.get(cacheKey(graph));
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("graph", graph == null ? null : graph.getName());
        m.put("status", idx == null ? "NONE" : idx.status);
        m.put("nodeCount", idx == null ? 0 : idx.nodeKeys.length);
        m.put("edgeCount", idx == null ? 0 : idx.edgeKeys.length);
        m.put("buildMs", idx == null ? 0 : idx.buildMs);
        m.put("diskPath", graph == null ? null : indexFile(cacheKey(graph)).toString());
        return m;
    }

    private static String cacheKey(KnowledgeGraphEntity graph) {
        return graph.getName() + "@" + graph.getId();
    }

    private static String indexFileName(String key) {
        return key.replaceAll("[^0-9A-Za-z_\\-@]", "_") + ".kgsi";
    }

    private static Path indexFile(String key) {
        return Paths.get(INDEX_ROOT, indexFileName(key));
    }

    private static void deleteDiskIndex(String key) {
        try {
            Files.deleteIfExists(indexFile(key));
        } catch (IOException ignore) {
            // 忽略磁盘清理失败
        }
    }

    // ---------------------------------------------------------------- 构建

    private void buildIndex(KnowledgeGraphEntity graph, GraphIndex idx) {
        long start = System.currentTimeMillis();
        Session session = null;
        try {
            session = new Session(ip, port, username, password);
            session.openSession();

            KnowledgeGraphService.NodeTableMeta nodeMeta =
                    KnowledgeGraphService.NodeTableMeta.fromJson(graph.getNodeColumns());
            KnowledgeGraphService.EdgeTableMeta edgeMeta =
                    KnowledgeGraphService.EdgeTableMeta.fromJson(graph.getEdgeColumns());
            if (nodeMeta.idColumn == null || edgeMeta.sourceColumn == null || edgeMeta.targetColumn == null) {
                throw new IllegalStateException("图谱列元信息不完整，无法构建二级索引");
            }

            Dictionary dict = new Dictionary();
            String nodeSql = "SELECT " + quoteColumn(nodeMeta.idColumn) + ", "
                    + quoteColumn(nodeMeta.labelColumn == null ? nodeMeta.idColumn : nodeMeta.labelColumn)
                    + " FROM " + graph.getNodePath() + ";";
            long tNodes = System.currentTimeMillis();
            SessionExecuteSqlResult nodeRes = session.executeSql(nodeSql);
            log.info("二级索引节点列扫描完成: name={}, rows={}, ms={}", graph.getName(),
                    nodeRes.getValues().size(), System.currentTimeMillis() - tNodes);
            int idPos = findColumn(nodeRes.getPaths(), nodeMeta.idColumn);
            int labelPos = findColumn(nodeRes.getPaths(), nodeMeta.labelColumn);
            List<List<Object>> nodeRows = nodeRes.getValues();
            LongBuf nodeKeys = new LongBuf(nodeRows.size());
            IntBuf nodeIdDict = new IntBuf(nodeRows.size());
            IntBuf nodeLabelDict = new IntBuf(nodeRows.size());
            for (int i = 0; i < nodeRows.size(); i++) {
                List<Object> row = nodeRows.get(i);
                nodeKeys.add(i);
                nodeIdDict.add(dict.id(asString(row, idPos)));
                nodeLabelDict.add(dict.id(labelPos >= 0 ? asString(row, labelPos) : "未分类"));
            }

            String edgeSql = "SELECT " + quoteColumn(edgeMeta.sourceColumn) + ", "
                    + quoteColumn(edgeMeta.targetColumn) + ", "
                    + quoteColumn(edgeMeta.typeColumn == null ? edgeMeta.sourceColumn : edgeMeta.typeColumn)
                    + " FROM " + graph.getEdgePath() + ";";
            long tEdges = System.currentTimeMillis();
            SessionExecuteSqlResult edgeRes = session.executeSql(edgeSql);
            log.info("二级索引边列扫描完成: name={}, rows={}, ms={}", graph.getName(),
                    edgeRes.getValues().size(), System.currentTimeMillis() - tEdges);
            int srcPos = findColumn(edgeRes.getPaths(), edgeMeta.sourceColumn);
            int tgtPos = findColumn(edgeRes.getPaths(), edgeMeta.targetColumn);
            int typePos = findColumn(edgeRes.getPaths(), edgeMeta.typeColumn);
            List<List<Object>> edgeRows = edgeRes.getValues();
            LongBuf edgeKeys = new LongBuf(edgeRows.size());
            IntBuf edgeSrcDict = new IntBuf(edgeRows.size());
            IntBuf edgeTgtDict = new IntBuf(edgeRows.size());
            IntBuf edgeTypeDict = new IntBuf(edgeRows.size());
            for (int i = 0; i < edgeRows.size(); i++) {
                List<Object> row = edgeRows.get(i);
                edgeKeys.add(i);
                edgeSrcDict.add(dict.id(asString(row, srcPos)));
                edgeTgtDict.add(dict.id(asString(row, tgtPos)));
                edgeTypeDict.add(dict.id(typePos >= 0 ? asString(row, typePos) : ""));
            }

            long tInstall = System.currentTimeMillis();
            idx.install(dict.toArray(), nodeKeys.toArray(), nodeIdDict.toArray(), nodeLabelDict.toArray(),
                    edgeKeys.toArray(), edgeSrcDict.toArray(), edgeTgtDict.toArray(), edgeTypeDict.toArray());
            log.info("二级索引内存构建完成: name={}, ms={}", graph.getName(), System.currentTimeMillis() - tInstall);
            long tSave = System.currentTimeMillis();
            saveToDisk(idx, graph.getId());
            log.info("二级索引落盘完成: name={}, ms={}", graph.getName(), System.currentTimeMillis() - tSave);
            idx.buildMs = System.currentTimeMillis() - start;
            idx.status = GraphIndex.READY;
            log.info("图谱二级索引构建完成: name={}, nodes={}, edges={}, dict={}, ms={}",
                    graph.getName(), idx.nodeKeys.length, idx.edgeKeys.length, idx.dict.length, idx.buildMs);
        } catch (Exception e) {
            idx.status = GraphIndex.FAILED;
            idx.error = e.getMessage();
            log.warn("图谱二级索引构建失败（回退到 SQL 扫描）: name={}, err={}", graph.getName(), e.getMessage());
        } finally {
            if (session != null) {
                try {
                    session.closeSession();
                } catch (Exception ignore) {
                    // 忽略关闭异常
                }
            }
        }
    }

    private void saveToDisk(GraphIndex idx, long version) throws IOException {
        Path file = indexFile(idx.key);
        Files.createDirectories(file.getParent());
        Path tmp = Files.createTempFile(file.getParent(), "kgsi-", ".tmp");
        try (DataOutputStream out = new DataOutputStream(
                new BufferedOutputStream(new FileOutputStream(tmp.toFile()), 256 * 1024))) {
            out.writeUTF(MAGIC);
            out.writeLong(version);
            out.writeInt(idx.dict.length);
            out.writeInt(idx.nodeKeys.length);
            out.writeInt(idx.edgeKeys.length);
            for (String s : idx.dict) {
                writeString(out, s);
            }
            writeLongs(out, idx.nodeKeys);
            writeInts(out, idx.nodeIdDict);
            writeInts(out, idx.nodeLabelDict);
            writeLongs(out, idx.edgeKeys);
            writeInts(out, idx.edgeSourceDict);
            writeInts(out, idx.edgeTargetDict);
            writeInts(out, idx.edgeTypeDict);
        }
        Files.move(tmp, file, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
    }

    private GraphIndex loadFromDisk(String key, long version) {
        Path file = indexFile(key);
        if (!Files.exists(file)) {
            return null;
        }
        try (DataInputStream in = new DataInputStream(
                new BufferedInputStream(new FileInputStream(file.toFile()), 256 * 1024))) {
            if (!MAGIC.equals(in.readUTF()) || in.readLong() != version) {
                return null;
            }
            int dictSize = in.readInt();
            int nodeCount = in.readInt();
            int edgeCount = in.readInt();
            if (dictSize < 0 || nodeCount < 0 || edgeCount < 0) {
                return null;
            }
            String[] dict = new String[dictSize];
            for (int i = 0; i < dictSize; i++) {
                dict[i] = readString(in);
            }
            long[] nodeKeys = readLongs(in, nodeCount);
            int[] nodeIdDict = readInts(in, nodeCount);
            int[] nodeLabelDict = readInts(in, nodeCount);
            long[] edgeKeys = readLongs(in, edgeCount);
            int[] edgeSrcDict = readInts(in, edgeCount);
            int[] edgeTgtDict = readInts(in, edgeCount);
            int[] edgeTypeDict = readInts(in, edgeCount);
            GraphIndex idx = new GraphIndex(key.split("@", 2)[0], version, key);
            idx.install(dict, nodeKeys, nodeIdDict, nodeLabelDict, edgeKeys, edgeSrcDict,
                    edgeTgtDict, edgeTypeDict);
            idx.status = GraphIndex.READY;
            log.info("图谱二级索引已从磁盘加载: key={}, nodes={}, edges={}", key, nodeCount, edgeCount);
            return idx;
        } catch (Exception e) {
            log.warn("图谱二级索引磁盘读取失败，将重新构建: key={}, err={}", key, e.getMessage());
            deleteDiskIndex(key);
            return null;
        }
    }

    private static void writeString(DataOutputStream out, String s) throws IOException {
        byte[] bytes = (s == null ? "" : s).getBytes(StandardCharsets.UTF_8);
        out.writeInt(bytes.length);
        out.write(bytes);
    }

    private static String readString(DataInputStream in) throws IOException {
        int len = in.readInt();
        byte[] bytes = new byte[len];
        in.readFully(bytes);
        return new String(bytes, StandardCharsets.UTF_8);
    }

    private static void writeLongs(DataOutputStream out, long[] a) throws IOException {
        for (long v : a) out.writeLong(v);
    }

    private static void writeInts(DataOutputStream out, int[] a) throws IOException {
        for (int v : a) out.writeInt(v);
    }

    private static long[] readLongs(DataInputStream in, int n) throws IOException {
        long[] a = new long[n];
        for (int i = 0; i < n; i++) a[i] = in.readLong();
        return a;
    }

    private static int[] readInts(DataInputStream in, int n) throws IOException {
        int[] a = new int[n];
        for (int i = 0; i < n; i++) a[i] = in.readInt();
        return a;
    }

    private static String quoteColumn(String column) {
        if (column == null) {
            return "";
        }
        return column.matches("[0-9A-Za-z_\\-]+") ? column : "`" + column.replace("`", "``") + "`";
    }

    private static int findColumn(List<String> paths, String column) {
        if (paths == null || column == null) {
            return -1;
        }
        String shortName = column.replace("\uFEFF", "");
        for (int i = 0; i < paths.size(); i++) {
            String p = paths.get(i).replace("\uFEFF", "");
            if (p.equals(shortName) || p.equals("_" + shortName) || p.endsWith("." + shortName)
                    || p.equalsIgnoreCase(shortName) || p.equalsIgnoreCase("_" + shortName)) {
                return i;
            }
        }
        return -1;
    }

    private static String asString(List<Object> row, int pos) {
        if (pos < 0 || pos >= row.size()) {
            return "";
        }
        Object v = row.get(pos);
        if (v == null) {
            return "";
        }
        if (v instanceof byte[]) {
            return new String((byte[]) v, StandardCharsets.UTF_8);
        }
        return String.valueOf(v);
    }

    // ---------------------------------------------------------------- 索引结构

    public static class GraphIndex {
        static final String READY = "READY";
        static final String BUILDING = "BUILDING";
        static final String FAILED = "FAILED";

        final String name;
        final long version;
        final String key;
        volatile String status = BUILDING;
        volatile String error;
        volatile long buildMs;

        String[] dict;
        Map<String, Integer> dictIndex;
        long[] nodeKeys;
        int[] nodeIdDict;
        int[] nodeLabelDict;
        long[] edgeKeys;
        int[] edgeSourceDict;
        int[] edgeTargetDict;
        int[] edgeTypeDict;

        /** id -> 节点行号（重复 id 保留第一条） */
        Map<String, Integer> nodeRowById;
        /** label dictId -> 升序节点行号区间 [starts[d], starts[d+1]) */
        SortedGroups nodeByLabel;
        /** label -> 升序节点行号（供分层抽样） */
        Map<String, int[]> labelNodeRows;
        /** source dictId -> 升序边行号区间 */
        SortedGroups edgeBySource;
        /** target dictId -> 升序边行号区间 */
        SortedGroups edgeByTarget;

        GraphIndex(String name, long version, String key) {
            this.name = name;
            this.version = version;
            this.key = key;
        }

        private void install(String[] dict, long[] nodeKeys, int[] nodeIdDict, int[] nodeLabelDict,
                             long[] edgeKeys, int[] edgeSrcDict, int[] edgeTgtDict, int[] edgeTypeDict) {
            this.dict = dict;
            this.dictIndex = new HashMap<>(dict.length * 2 + 1);
            for (int i = 0; i < dict.length; i++) {
                this.dictIndex.put(dict[i], i);
            }
            this.nodeKeys = nodeKeys;
            this.nodeIdDict = nodeIdDict;
            this.nodeLabelDict = nodeLabelDict;
            this.edgeKeys = edgeKeys;
            this.edgeSourceDict = edgeSrcDict;
            this.edgeTargetDict = edgeTgtDict;
            this.edgeTypeDict = edgeTypeDict;

            Map<String, Integer> idToRow = new HashMap<>(nodeKeys.length * 2 + 1);
            for (int i = 0; i < nodeKeys.length; i++) {
                idToRow.putIfAbsent(dict[nodeIdDict[i]], i);
            }
            this.nodeRowById = idToRow;
            this.nodeByLabel = SortedGroups.build(nodeLabelDict, nodeKeys.length, dict.length);
            this.edgeBySource = SortedGroups.build(edgeSrcDict, edgeKeys.length, dict.length);
            this.edgeByTarget = SortedGroups.build(edgeTgtDict, edgeKeys.length, dict.length);
            Map<String, int[]> labels = new LinkedHashMap<>();
            for (int d = 0; d < dict.length; d++) {
                int[] rows = nodeByLabel.rows(d);
                if (rows.length > 0) {
                    labels.put(dict[d], rows);
                }
            }
            this.labelNodeRows = labels;
        }

        public String value(int dictId) {
            return dictId >= 0 && dictId < dict.length ? dict[dictId] : "";
        }

        public String edgeSource(int row) {
            return value(edgeSourceDict[row]);
        }

        public String edgeTarget(int row) {
            return value(edgeTargetDict[row]);
        }

        public Map<String, int[]> labelNodeRows() {
            return labelNodeRows;
        }

        public int nodeCount() {
            return nodeKeys.length;
        }

        public int edgeCount() {
            return edgeKeys.length;
        }

        public int dictSize() {
            return dict.length;
        }

        public long buildMs() {
            return buildMs;
        }

        public Integer nodeRow(String id) {
            return nodeRowById.get(id);
        }

        /** 返回 label 命中的节点行号（升序） */
        public int[] nodeRowsByLabel(String label) {
            Integer d = dictIndex.get(label);
            return d == null ? new int[0] : nodeByLabel.rows(d);
        }

        /** 返回 source/target 命中的边行号（升序） */
        public int[] edgeRowsByEndpoint(String id, boolean sourceSide) {
            Integer d = dictIndex.get(id);
            if (d == null) {
                return new int[0];
            }
            return (sourceSide ? edgeBySource : edgeByTarget).rows(d);
        }

        /** 按行号构造 G6 节点（非关键属性留空，交互场景仅需 id/label） */
        public Map<String, Object> g6Node(int row) {
            Map<String, Object> node = new LinkedHashMap<>();
            String id = value(nodeIdDict[row]);
            String labelType = value(nodeLabelDict[row]);
            if (labelType.isEmpty()) {
                labelType = "未分类";
            }
            node.put("id", id);
            node.put("label", labelType);
            node.put("labelType", labelType);
            node.put("properties", new LinkedHashMap<String, Object>());
            return node;
        }

        /** 按行号构造 G6 边 */
        public Map<String, Object> g6Edge(int row) {
            Map<String, Object> edge = new LinkedHashMap<>();
            edge.put("source", value(edgeSourceDict[row]));
            edge.put("target", value(edgeTargetDict[row]));
            edge.put("label", value(edgeTypeDict[row]));
            edge.put("properties", new LinkedHashMap<String, Object>());
            return edge;
        }
    }

    /** dictId -> 有序行号数组的紧凑分组（排序后 dicId 相同的行号连续） */
    private static class SortedGroups {
        final int[] order;
        final int[] starts;

        private SortedGroups(int[] order, int[] starts) {
            this.order = order;
            this.starts = starts;
        }

        static SortedGroups build(int[] dictCol, int rowCount, int dictSize) {
            int[] order = new int[rowCount];
            for (int i = 0; i < rowCount; i++) order[i] = i;
            sortByDict(order, dictCol);
            int[] starts = new int[dictSize + 1];
            Arrays.fill(starts, -1);
            for (int p = 0; p < order.length; p++) {
                int d = dictCol[order[p]];
                if (starts[d] == -1) starts[d] = p;
            }
            starts[dictSize] = order.length;
            for (int d = dictSize - 1; d >= 0; d--) {
                if (starts[d] == -1) starts[d] = starts[d + 1];
            }
            return new SortedGroups(order, starts);
        }

        int[] rows(int dictId) {
            if (dictId < 0 || dictId >= starts.length - 1) {
                return new int[0];
            }
            int from = starts[dictId], to = starts[dictId + 1];
            int[] rows = new int[to - from];
            for (int i = from; i < to; i++) {
                rows[i - from] = order[i];
            }
            return rows;
        }

        /** 按 (dictId, row) 升序排序，用 long 打包避免装箱 */
        private static void sortByDict(int[] a, int[] dictCol) {
            if (a.length < 2) return;
            quickSort(a, dictCol, 0, a.length - 1);
        }

        private static long keyOf(int row, int[] dictCol) {
            return ((long) dictCol[row] << 32) | (row & 0xffffffffL);
        }

        private static void quickSort(int[] a, int[] dictCol, int lo, int hi) {
            while (lo < hi) {
                int i = lo, j = hi;
                long pivot = keyOf(a[(lo + hi) >>> 1], dictCol);
                while (i <= j) {
                    while (keyOf(a[i], dictCol) < pivot) i++;
                    while (keyOf(a[j], dictCol) > pivot) j--;
                    if (i <= j) {
                        int tmp = a[i]; a[i] = a[j]; a[j] = tmp;
                        i++; j--;
                    }
                }
                if (j - lo < hi - i) {
                    if (lo < j) quickSort(a, dictCol, lo, j);
                    lo = i;
                } else {
                    if (i < hi) quickSort(a, dictCol, i, hi);
                    hi = j;
                }
            }
        }
    }

    /** 字符串字典：同一 ID/标签/类型只存一份 */
    private static class Dictionary {
        private final Map<String, Integer> map = new HashMap<>();
        private final List<String> list = new ArrayList<>();

        int id(String s) {
            String v = s == null ? "" : s;
            Integer existing = map.get(v);
            if (existing != null) return existing;
            int idx = list.size();
            list.add(v);
            map.put(v, idx);
            return idx;
        }

        String[] toArray() {
            return list.toArray(new String[0]);
        }
    }

    private static class IntBuf {
        private int[] data;
        private int size;

        IntBuf(int capacity) {
            data = new int[Math.max(16, capacity)];
        }

        void add(int v) {
            if (size == data.length) data = Arrays.copyOf(data, data.length * 2);
            data[size++] = v;
        }

        int[] toArray() {
            return Arrays.copyOf(data, size);
        }
    }

    private static class LongBuf {
        private long[] data;
        private int size;

        LongBuf(int capacity) {
            data = new long[Math.max(16, capacity)];
        }

        void add(long v) {
            if (size == data.length) data = Arrays.copyOf(data, data.length * 2);
            data[size++] = v;
        }

        long[] toArray() {
            return Arrays.copyOf(data, size);
        }
    }
}
