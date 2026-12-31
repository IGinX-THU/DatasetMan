package com.tsinghua.service;

import cn.edu.tsinghua.iginx.session.Session;
import cn.edu.tsinghua.iginx.session.SessionExecuteSqlResult;
import cn.edu.tsinghua.iginx.session_v2.IginXClient;
import cn.edu.tsinghua.iginx.session_v2.WriteClient;
import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONObject;
import com.tsinghua.auth.aspect.OperationLogAspect;
import com.tsinghua.auth.util.AuthUtil;
import com.tsinghua.dto.GraphChunkImportRequest;
import com.tsinghua.dto.GraphImportPathRequest;
import com.tsinghua.dto.GraphImportTaskStatus;
import com.tsinghua.dto.KnowledgeGraphQueryRequest;
import com.tsinghua.dto.KnowledgeGraphUploadRequest;
import com.tsinghua.entity.KnowledgeGraphEntity;
import com.tsinghua.util.ConvertUtil;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.cache.annotation.Cacheable;
import org.springframework.context.annotation.Lazy;
import org.springframework.stereotype.Service;
import org.springframework.util.StringUtils;
import org.springframework.web.multipart.MultipartFile;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.nio.charset.Charset;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.*;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicLong;
import java.util.stream.Collectors;

/**
 * 知识图谱管理服务
 * 图谱元信息存储于 relational_system.knowledge_graphs；
 * 节点/关系CSV参考创建数据集的导入逻辑（DataTableService.importCsvFile，LOAD DATA FROM INFILE）
 * 入库到 knowledge_graphs.&lt;图谱名称&gt;.nodes / knowledge_graphs.&lt;图谱名称&gt;.edges，
 * 详情查询时解析为G6可视化所需的节点/边结构。
 */
@Slf4j
@Service
public class KnowledgeGraphService {

    private static final String META_PREFIX = "relational_system.knowledge_graphs";
    private static final String DATA_NAMESPACE = "knowledge_graphs";

    /** 详情查询单次最多加载的关系行数（大图保护） */
    private static final int MAX_EDGE_SCAN = 1_000_000;
    /**
     * mode=full 全量视图的行数上限。百万顶点/千万边图下全表查询约 60s/百万行、
     * JSON 序列化响应可达数百 MB，前端会拿到截断的空体报 "Unexpected end of JSON input"。
     * 需求口径为"2 万以上顶点与边"：节点 2 万 + 边 2 万。
     */
    private static final int MAX_FULL_NODE_SCAN = 20_000;
    private static final int MAX_FULL_EDGE_SCAN = 20_000;
    /** 单元格最大长度保护 */
    private static final int MAX_CELL_LENGTH = 2000;

    private static final List<String> ID_COLUMN_NAMES = Arrays.asList(
            ":id", "id", "nodeid", "node_id", "节点ID", "标识", "ID"
    );
    private static final List<String> LABEL_COLUMN_NAMES = Arrays.asList(
            ":label", ":labels", "label", "labels", "标签", "类型", "LABEL"
    );
    private static final List<String> SOURCE_COLUMN_NAMES =
            Arrays.asList(":start_id", "startid", "start_id", "source", "from", "src", "起点ID", "起始节点", "起点");
    private static final List<String> TARGET_COLUMN_NAMES =
            Arrays.asList(":end_id", "endid", "end_id", "target", "to", "dst", "终点ID", "目标节点", "终点");
    private static final List<String> TYPE_COLUMN_NAMES =
            Arrays.asList(":type", ":relationship", "type", "relationship", "关系类型", "关系", "TYPE");

    @Autowired
    private Session iginxSession;

    @Autowired
    private IginXClient iginxClient;

    @Autowired
    private DataTableService dataTableService;

    @Autowired
    private GraphQueryCacheService graphQueryCacheService;

    @Autowired
    private GraphSecondaryIndexService graphSecondaryIndexService;

    /** 自注入代理：让 getGraphSample 通过 Spring AOP 调用 @Cacheable 方法 */
    @Lazy
    @Autowired
    private KnowledgeGraphService self;

    /**
     * 上传图谱：节点/关系CSV参考创建数据集的导入逻辑（Base64解码→临时文件→LOAD DATA FROM INFILE）
     * 导入到 knowledge_graphs.<图谱名称>.nodes/.edges，并写入元信息
     *
     * @return 图谱元信息实体
     */
    public KnowledgeGraphEntity uploadGraph(KnowledgeGraphUploadRequest request) {
        String name = request.getName();
        if (!StringUtils.hasText(name)) {
            throw new IllegalArgumentException("图谱名称不能为空");
        }
        if (!name.matches("^[0-9A-Za-z_\\-\\u4e00-\\u9fa5]{1,50}$")) {
            throw new IllegalArgumentException("图谱名称仅支持中文、字母、数字、下划线和短横线，长度不超过50");
        }
        // 图谱名称存在检测（同名且未删除的图谱不允许重复创建）
        if (queryByName(name) != null) {
            throw new IllegalArgumentException("知识图谱名称已存在: " + name);
        }

        long timestamp = System.currentTimeMillis();
        String nodePath = nodePathOf(name);
        String edgePath = edgePathOf(name);
        String owner = AuthUtil.getCurrentUsername();

        // 全新上传前清理可能的历史残留数据（如上次上传中途失败），保证幂等
//        cleanGraphData(nodePath, edgePath);

        // 对齐创建数据集的CSV导入：Base64解码写入临时文件，复用DataTableService.importCsvFile
        Long nodeCount;
        Long edgeCount;
        List<String> nodeHeader;
        List<String> edgeHeader;
        CsvTemp nodesTemp = null;
        CsvTemp edgesTemp = null;
        try {
            nodesTemp = writeTempCsv(request.getNodesFileName(), request.getNodesFileBase64(), "kg_nodes_");
            edgesTemp = writeTempCsv(request.getEdgesFileName(), request.getEdgesFileBase64(), "kg_edges_");

            nodeHeader = readCsvHeader(nodesTemp.content, "节点数据");
            edgeHeader = readCsvHeader(edgesTemp.content, "关系数据");
            if (nodeHeader.size() < 2) {
                throw new IllegalArgumentException("节点数据表头至少需要一列节点id和一列属性");
            }
            if (edgeHeader.size() < 2) {
                throw new IllegalArgumentException("关系数据表头至少需要两列（起点、终点）");
            }

            nodeCount = dataTableService.importCsvFile(nodesTemp.path, nodePath, request.getNodesFileName(), owner);
            edgeCount = dataTableService.importCsvFile(edgesTemp.path, edgePath, request.getEdgesFileName(), owner);
        } catch (IOException e) {
            throw new RuntimeException("CSV文件解码失败: " + e.getMessage(), e);
        } catch (IllegalArgumentException e) {
            throw e;
        } catch (Exception e) {
            throw new RuntimeException("知识图谱导入失败: " + e.getMessage(), e);
        } finally {
            if (nodesTemp != null) {
                try {
                    Files.deleteIfExists(nodesTemp.path);
                } catch (IOException ignore) {
                }
            }
            if (edgesTemp != null) {
                try {
                    Files.deleteIfExists(edgesTemp.path);
                } catch (IOException ignore) {
                }
            }
        }

        // 解析表头与特殊列（id/label、source/target/type），兼容neo4j export格式与通用格式
        // LOAD导入会保留CSV原始表头作为列名，元数据直接记录原始表头
        NodeTableMeta nodeMeta = resolveNodeMeta(nodeHeader);
        EdgeTableMeta edgeMeta = resolveEdgeMeta(edgeHeader);

        // 校验关系端点是否都能在节点中找到（仅记录告警，不阻断入库）
        Set<String> nodeIds = scanNodeIds(nodePath, nodeMeta);
        Set<String> edgeEndpointIds = scanEdgeEndpointIds(edgePath, edgeMeta);
        long missing = edgeEndpointIds.stream().filter(id -> !nodeIds.contains(id)).count();
        if (missing > 0) {
            log.warn("知识图谱[{}]存在{}个关系端点在节点表中未找到", name, missing);
        }

        String operator = OperationLogAspect.getCurrentUser();
        String clientIp = OperationLogAspect.getClientIp();

        KnowledgeGraphEntity entity = new KnowledgeGraphEntity();
        entity.setId(timestamp);
        entity.setName(name);
        entity.setDescription(request.getDescription());
        entity.setNodePath(nodePath);
        entity.setEdgePath(edgePath);
        entity.setNodeCount(nodeCount != null ? nodeCount : 0L);
        entity.setEdgeCount(edgeCount != null ? edgeCount : 0L);
        entity.setNodeColumns(JSON.toJSONString(nodeMeta.toJsonObject()));
        entity.setEdgeColumns(JSON.toJSONString(edgeMeta.toJsonObject()));
        entity.setOwner(owner);
        entity.setCreateTime(timestamp);
        entity.setOperator(operator);
        entity.setClientIp(clientIp);
        entity.setDeleted(false);

        WriteClient writeClient = iginxClient.getWriteClient();
        writeClient.writeMeasurement(entity);

        graphQueryCacheService.invalidateGraph(name);
        graphSecondaryIndexService.invalidate(name);
        log.info("知识图谱已上传。名称: {}, 节点: {}, 关系: {}, id: {}", name, nodeCount, edgeCount, timestamp);
        return entity;
    }

    /**
     * 大图导入：从服务端本地 CSV 路径流式导入（百万顶点 / 千万边量级）。
     *
     * 与 {@link #uploadGraph} 的区别：
     *   1. 文件已在服务端，不经 Base64 随 JSON 上传，避免内存/请求体膨胀；
     *   2. 复用 DataTableService.importCsvFile 的 1MB 分块上传 + LOAD DATA；
     *   3. 默认跳过 scanNodeIds/scanEdgeEndpointIds 全表扫描（千万级会拖垮），
     *      仅用 CSV 行数作为 nodeCount/edgeCount。
     *
     * @param request 本地路径导入请求
     * @return 图谱元信息实体
     */
    public KnowledgeGraphEntity uploadGraphFromPath(GraphImportPathRequest request) {
        return uploadGraphFromPath(request, null);
    }

    /**
     * 大图导入（带进度回调）：节点/边两张表的分块上传字节数被映射为全局连续进度，
     * 使前端进度条不会在切换到边表时跳回 0。
     */
    public KnowledgeGraphEntity uploadGraphFromPath(GraphImportPathRequest request, CsvImportProgress progress) {
        String name = request.getName();
        if (!StringUtils.hasText(name)) {
            throw new IllegalArgumentException("图谱名称不能为空");
        }
        if (!name.matches("^[0-9A-Za-z_\\-\\u4e00-\\u9fa5]{1,50}$")) {
            throw new IllegalArgumentException("图谱名称仅支持中文、字母、数字、下划线和短横线，长度不超过50");
        }
        KnowledgeGraphEntity existing = queryByName(name);
        if (existing != null) {
            // 历史异步导入曾因 worker 线程缺少用户上下文把 owner 写成 "unknown"
            // （列表按 owner 过滤后不可见，也无法重导同名）。勾选"导入前清理旧数据"
            // 时允许接管重建：清图数据 + 删旧元数据记录，然后正常导入。
            boolean orphan = "unknown".equals(existing.getOwner());
            if (!orphan || !Boolean.TRUE.equals(request.getCleanBefore())) {
                throw new IllegalArgumentException("知识图谱名称已存在: " + name);
            }
            log.warn("检测到无主历史记录，接管重建: name={}, oldId={}", name, existing.getId());
            cleanGraphData(nodePathOf(name), edgePathOf(name));
            deleteMetaRecord(existing.getId());
            graphQueryCacheService.invalidateGraph(name);
            graphSecondaryIndexService.invalidate(name);
        }

        Path nodesPath = Paths.get(request.getNodesFilePath());
        Path edgesPath = Paths.get(request.getEdgesFilePath());
        if (!Files.isRegularFile(nodesPath) || !Files.isReadable(nodesPath)) {
            throw new IllegalArgumentException("节点CSV不存在或不可读: " + nodesPath);
        }
        if (!Files.isRegularFile(edgesPath) || !Files.isReadable(edgesPath)) {
            throw new IllegalArgumentException("关系CSV不存在或不可读: " + edgesPath);
        }

        long timestamp = System.currentTimeMillis();
        String nodePath = nodePathOf(name);
        String edgePath = edgePathOf(name);
        String owner = AuthUtil.getCurrentUsername();

        if (Boolean.TRUE.equals(request.getCleanBefore())) {
            cleanGraphData(nodePath, edgePath);
        }

        // 无回调时用一个空实现，避免下面到处判空
        final CsvImportProgress sink = progress != null ? progress : (stage, done, total) -> { };

        try {
            sink.update("解析CSV表头", 0, 0);
            List<String> nodeHeader = readCsvHeaderFromFile(nodesPath, "节点数据");
            List<String> edgeHeader = readCsvHeaderFromFile(edgesPath, "关系数据");
            if (nodeHeader.size() < 2) {
                throw new IllegalArgumentException("节点数据表头至少需要一列节点id和一列属性");
            }
            if (edgeHeader.size() < 2) {
                throw new IllegalArgumentException("关系数据表头至少需要两列（起点、终点）");
            }

            long nodeFileSize = Files.size(nodesPath);
            long edgeFileSize = Files.size(edgesPath);
            log.info("大图导入开始 name={}, nodes={} ({} bytes), edges={} ({} bytes)",
                    name, nodesPath, nodeFileSize, edgesPath, edgeFileSize);

            final long globalTotal = nodeFileSize + edgeFileSize;
            // 路径导入与分片上传走同一套空值归一化：IGinX 按首非空值推断列类型，
            // 数字列出现空单元格会触发 parseLong("") 使 LOAD DATA 失败。
            Path importNodesPath = normalizeCsvNulls(nodesPath);
            Path importEdgesPath = normalizeCsvNulls(edgesPath);
            Long nodeCount;
            Long edgeCount;
            try {
                nodeCount = dataTableService.importCsvFile(
                        importNodesPath, nodePath, nodesPath.getFileName().toString(), owner, null,
                        (stage, done, total) -> sink.update("节点表 " + stage, Math.min(done, nodeFileSize), globalTotal));
                edgeCount = dataTableService.importCsvFile(
                        importEdgesPath, edgePath, edgesPath.getFileName().toString(), owner, null,
                        (stage, done, total) -> sink.update("边表 " + stage,
                                nodeFileSize + Math.min(done, edgeFileSize), globalTotal));
            } finally {
                Files.deleteIfExists(importNodesPath);
                Files.deleteIfExists(importEdgesPath);
            }
            sink.update("写入图谱元信息", globalTotal, globalTotal);

            NodeTableMeta nodeMeta = resolveNodeMeta(nodeHeader);
            EdgeTableMeta edgeMeta = resolveEdgeMeta(edgeHeader);

            // 大图默认跳过端点全表校验；需要时用行数上限抽样校验，不加载百万 ID 到内存
            if (!Boolean.TRUE.equals(request.getSkipEndpointCheck())) {
                log.warn("大图导入已请求端点校验，但为避免全表扫描仍跳过校验（name={}）", name);
            }

            String operator = OperationLogAspect.getCurrentUser();
            String clientIp = OperationLogAspect.getClientIp();

            KnowledgeGraphEntity entity = new KnowledgeGraphEntity();
            entity.setId(timestamp);
            entity.setName(name);
            entity.setDescription(request.getDescription());
            entity.setNodePath(nodePath);
            entity.setEdgePath(edgePath);
            entity.setNodeCount(nodeCount != null ? nodeCount : 0L);
            entity.setEdgeCount(edgeCount != null ? edgeCount : 0L);
            entity.setNodeColumns(JSON.toJSONString(nodeMeta.toJsonObject()));
            entity.setEdgeColumns(JSON.toJSONString(edgeMeta.toJsonObject()));
            entity.setOwner(owner);
            entity.setCreateTime(timestamp);
            entity.setOperator(operator);
            entity.setClientIp(clientIp);
            entity.setDeleted(false);

            WriteClient writeClient = iginxClient.getWriteClient();
            writeClient.writeMeasurement(entity);

            graphQueryCacheService.invalidateGraph(name);
            graphSecondaryIndexService.invalidate(name);
            log.info("大图导入完成 name={}, nodes={}, edges={}, id={}", name, nodeCount, edgeCount, timestamp);
            return entity;
        } catch (IllegalArgumentException e) {
            throw e;
        } catch (Exception e) {
            throw new RuntimeException("大图导入失败: " + e.getMessage(), e);
        }
    }

    // ==================== 浏览器分片上传（大图，避免整文件读进浏览器内存） ====================

    private static final String CHUNK_UPLOAD_DIR = "kg-chunk-upload";
    /** 单个文件允许的更大分片数上限（千万边按16MB切片约几十片，远低于此值） */
    private static final int MAX_CHUNKS_PER_FILE = 100000;
    /** 单片上限 64MB */
    private static final long MAX_CHUNK_BYTES = 64L * 1024 * 1024;

    /**
     * 接收一个分片并流式落盘到服务端临时目录：{java.io.tmpdir}/kg-chunk-upload/{uploadId}/{fileType}/{index}.part
     * 每片独立文件，天然支持乱序到达；uploadId 做白名单校验防目录穿越。
     */
    public Map<String, Object> receiveChunk(String uploadId, String fileType, int chunkIndex, MultipartFile chunk) {
        validateUploadId(uploadId);
        if (!"nodes".equals(fileType) && !"edges".equals(fileType)) {
            throw new IllegalArgumentException("fileType仅支持nodes/edges");
        }
        if (chunkIndex < 0 || chunkIndex > MAX_CHUNKS_PER_FILE) {
            throw new IllegalArgumentException("分片序号非法: " + chunkIndex);
        }
        if (chunk == null || chunk.isEmpty()) {
            throw new IllegalArgumentException("分片内容为空");
        }
        if (chunk.getSize() > MAX_CHUNK_BYTES) {
            throw new IllegalArgumentException("单片大小超过上限64MB");
        }
        try {
            Path dir = chunkFileDir(uploadId, fileType);
            Files.createDirectories(dir);
            Path part = dir.resolve(chunkIndex + ".part");
            // 流式写入，单片以 16MB 计，堆占用恒定
            try (InputStream in = chunk.getInputStream();
                 OutputStream out = new BufferedOutputStream(Files.newOutputStream(part))) {
                byte[] buf = new byte[64 * 1024];
                int n;
                while ((n = in.read(buf)) != -1) {
                    out.write(buf, 0, n);
                }
            }
            long received = countParts(dir);
            Map<String, Object> info = new HashMap<>();
            info.put("uploadId", uploadId);
            info.put("fileType", fileType);
            info.put("chunkIndex", chunkIndex);
            info.put("received", received);
            return info;
        } catch (IOException e) {
            throw new RuntimeException("分片写入失败: " + e.getMessage(), e);
        }
    }

    /**
     * 分片全部上传完成后触发：按 index 顺序合并为临时 CSV，复用大图导入逻辑入库，
     * 完成后清理整个上传会话临时目录。
     */
    public KnowledgeGraphEntity importFromChunks(GraphChunkImportRequest request) {
        return importFromChunks(request, null);
    }

    /** 分片导入（带进度回调），供异步任务调用 */
    public KnowledgeGraphEntity importFromChunks(GraphChunkImportRequest request, CsvImportProgress progress) {
        String uploadId = request.getUploadId();
        validateUploadId(uploadId);
        Integer nodesTotal = request.getNodesTotal();
        Integer edgesTotal = request.getEdgesTotal();
        if (nodesTotal == null || nodesTotal <= 0 || edgesTotal == null || edgesTotal <= 0) {
            throw new IllegalArgumentException("节点/边分片总数必须为正数");
        }
        if (nodesTotal > MAX_CHUNKS_PER_FILE || edgesTotal > MAX_CHUNKS_PER_FILE) {
            throw new IllegalArgumentException("分片总数超过上限");
        }

        final CsvImportProgress sink = progress != null ? progress : (stage, done, total) -> { };
        try {
            sink.update("合并节点分片", 0, 0);
            Path nodesMerged = mergeChunks(uploadId, "nodes", nodesTotal);
            sink.update("合并边分片", 0, 0);
            Path edgesMerged = mergeChunks(uploadId, "edges", edgesTotal);
            // IGinX LOAD CSV 会把空单元格 "" 当成数字列解析而报 For input string: ""。
            // 流式把空字段归一化为 NULL（手册 3.2.1.2 合法空值），再交给导入逻辑。
            sink.update("类型扫描与空值填充（节点表）", 0, 0);
            Path nodesCsv = normalizeCsvNulls(nodesMerged);
            sink.update("类型扫描与空值填充（边表）", 0, 0);
            Path edgesCsv = normalizeCsvNulls(edgesMerged);

            GraphImportPathRequest pathRequest = new GraphImportPathRequest();
            pathRequest.setName(request.getName());
            pathRequest.setDescription(request.getDescription());
            pathRequest.setNodesFilePath(nodesCsv.toString());
            pathRequest.setEdgesFilePath(edgesCsv.toString());
            pathRequest.setSkipEndpointCheck(request.getSkipEndpointCheck());
            pathRequest.setCleanBefore(request.getCleanBefore());
            return uploadGraphFromPath(pathRequest, sink);
        } catch (IllegalArgumentException e) {
            throw e;
        } catch (Exception e) {
            throw new RuntimeException("分片导入失败: " + e.getMessage(), e);
        } finally {
            // 会话目录（含合并临时文件与全部分片）导入后清理，避免磁盘堆积
            deleteRecursivelyQuietly(chunkSessionDir(uploadId));
        }
    }

    // ==================== 异步分片导入任务（前端轮询真实进度） ====================

    /** 进程内任务注册表（重启后失效；仅保留近一小时已结束任务） */
    private final ConcurrentHashMap<String, GraphImportTaskStatus> importTasks = new ConcurrentHashMap<>();
    private final AtomicLong importTaskSeq = new AtomicLong();
    /** 串行执行，避免同时两个大图导入压垮 IGinX */
    private final ExecutorService importExecutor = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "kg-chunk-import-worker");
        t.setDaemon(true);
        return t;
    });

    /**
     * 立即返回任务ID，合并与 LOAD DATA 在后台线程执行；前端轮询 {@link #getImportTaskStatus}。
     * 这样 HTTP 请求不再是一个几十分钟的同步长连接，也不会被 XHR 超时误判为失败。
     */
    public GraphImportTaskStatus startImportChunks(GraphChunkImportRequest request) {
        long now = System.currentTimeMillis();
        for (Map.Entry<String, GraphImportTaskStatus> e : importTasks.entrySet()) {
            GraphImportTaskStatus old = e.getValue();
            if (!GraphImportTaskStatus.RUNNING.equals(old.getStatus())
                    && now - old.getEndTime() > 3600_000L) {
                importTasks.remove(e.getKey(), old);
            }
        }
        String taskId = "kgi_" + now + "_" + importTaskSeq.incrementAndGet();
        GraphImportTaskStatus st = new GraphImportTaskStatus();
        st.setTaskId(taskId);
        st.setStatus(GraphImportTaskStatus.RUNNING);
        st.setStage("任务已排队");
        st.setStartTime(now);
        st.setMessage("导入任务已在服务端启动，分片数据已落盘，关闭弹窗不影响导入");
        importTasks.put(taskId, st);

        // SecurityContext 是 ThreadLocal 的：worker 线程直接取用户会得到 "unknown"，
        // 导致图谱 owner/数据权限全部落成 unknown，列表按 owner 过滤后用户看不到图谱。
        // 在 HTTP 线程捕获上下文，到 worker 线程绑定，用完清理（线程池复用防串号）。
        final org.springframework.security.core.context.SecurityContext securityContext =
                org.springframework.security.core.context.SecurityContextHolder.getContext();

        importExecutor.submit(() -> {
            try {
                org.springframework.security.core.context.SecurityContextHolder.setContext(securityContext);
                log.info("异步分片导入开始 taskId={}, name={}, uploadId={}, owner={}",
                        taskId, request.getName(), request.getUploadId(), AuthUtil.getCurrentUsername());
                KnowledgeGraphEntity entity = importFromChunks(request, (stage, done, total) -> {
                    st.setStage(stage);
                    st.setDoneBytes(done);
                    st.setTotalBytes(total);
                    st.setPercent(total > 0 ? (int) Math.min(100, done * 100 / total) : 0);
                });
                st.setStatus(GraphImportTaskStatus.SUCCESS);
                st.setStage("导入完成");
                st.setPercent(100);
                st.setResult(entity);
                st.setMessage("知识图谱构建成功");
                log.info("异步分片导入完成 taskId={}, nodes={}, edges={}",
                        taskId, entity.getNodeCount(), entity.getEdgeCount());
            } catch (Exception e) {
                log.error("异步分片导入失败 taskId={}", taskId, e);
                st.setStatus(GraphImportTaskStatus.FAILED);
                st.setStage("导入失败");
                st.setMessage(e.getMessage() != null ? e.getMessage() : e.toString());
            } finally {
                org.springframework.security.core.context.SecurityContextHolder.clearContext();
                st.setEndTime(System.currentTimeMillis());
            }
        });
        return st;
    }

    /** 查询异步导入任务状态；taskId 不存在返回 null（Controller 转成明确错误） */
    public GraphImportTaskStatus getImportTaskStatus(String taskId) {
        return taskId == null ? null : importTasks.get(taskId);
    }

    /** 校验上传会话ID，防目录穿越 */
    private void validateUploadId(String uploadId) {
        if (uploadId == null || !uploadId.matches("^[A-Za-z0-9_-]{8,64}$")) {
            throw new IllegalArgumentException("上传会话ID非法");
        }
    }

    private Path chunkSessionDir(String uploadId) {
        return Paths.get(System.getProperty("java.io.tmpdir"), CHUNK_UPLOAD_DIR, uploadId);
    }

    private Path chunkFileDir(String uploadId, String fileType) {
        return chunkSessionDir(uploadId).resolve(fileType);
    }

    private long countParts(Path dir) throws IOException {
        try (java.util.stream.Stream<Path> s = Files.list(dir)) {
            return s.filter(p -> p.getFileName().toString().endsWith(".part")).count();
        }
    }

    /** 校验分片齐全并按 index 顺序流式合并为临时 CSV */
    private Path mergeChunks(String uploadId, String fileType, int total) throws IOException {
        Path dir = chunkFileDir(uploadId, fileType);
        if (!Files.isDirectory(dir)) {
            throw new IllegalArgumentException(fileType + "分片目录不存在，请先上传分片");
        }
        for (int i = 0; i < total; i++) {
            Path p = dir.resolve(i + ".part");
            if (!Files.isRegularFile(p) || Files.size(p) == 0) {
                throw new IllegalArgumentException(fileType + "分片缺失或为空: " + i);
            }
        }
        if (countParts(dir) != total) {
            throw new IllegalArgumentException(fileType + "分片数量不符（期望 " + total + "）");
        }
        Path merged = chunkSessionDir(uploadId).resolve("merged_" + fileType + ".csv");
        try (OutputStream out = new BufferedOutputStream(Files.newOutputStream(merged))) {
            byte[] buf = new byte[256 * 1024];
            for (int i = 0; i < total; i++) {
                try (InputStream in = new BufferedInputStream(Files.newInputStream(dir.resolve(i + ".part")))) {
                    int n;
                    while ((n = in.read(buf)) != -1) {
                        out.write(buf, 0, n);
                    }
                }
            }
        }
        return merged;
    }

    // ---- 列类型标记（用于 LOAD 前空值填充，取值见 classifyValue/mergeKind） ----
    private static final byte COL_UNKNOWN = 0;
    private static final byte COL_BOOL = 1;
    private static final byte COL_NUM = 2;
    private static final byte COL_STR = 3;
    private static final byte COL_MIXED = 4;

    /**
     * 为 IGinX LOAD CSV 预处理空单元格：按列类型填充默认值（布尔列 false、数字列 0、其余列空串）。
     *
     * <p>IGinX 0.9 的 StatementExecutor.loadValuesSpecFromCsv 对空值有两个坑（源码核实）：</p>
     * <ol>
     *   <li>空串 ""：数字列 parseXxx("") 抛 NumberFormatException("For input string: \"\"")；</li>
     *   <li>"NULL" 字面量：填充循环 for(index...) 在格子值 equalsIgnoreCase("null") 时不递增 index，
     *       造成死循环 —— DataTypeInferenceUtils 推断层认识 "null"，但填充路径未实现跳格。</li>
     * </ol>
     * <p>因此空单元格唯一安全的做法是填充列类型对应的默认值。先流式扫描一遍推断每列类型
     * （与 IGinX 按每列首个非空值推断的规则对齐），再流式写出归一化文件；两遍均 O(1) 内存。</p>
     */
    private Path normalizeCsvNulls(Path src) throws IOException {
        Path target = src.resolveSibling(src.getFileName().toString().replace(".csv", "_norm.csv"));
        ColumnKinds ck = scanColumnKinds(src);
        log.warn("LOAD 前空值填充列类型: {}", describeKinds(src, ck.kinds));
        try (BufferedReader reader = Files.newBufferedReader(src, StandardCharsets.UTF_8);
             BufferedWriter writer = Files.newBufferedWriter(target, StandardCharsets.UTF_8)) {
            String line;
            // 表头行原样保留：列名不能参与空值/类型归一化，否则会把 MIXED 列的表头
            // 误当成“非数字值”改写成默认值，导致 IGinX 导入后列名丢失（如 plm_id_ 变成 0）。
            if ((line = reader.readLine()) != null) {
                writer.write(line);
                writer.write('\n');
            }
            while ((line = reader.readLine()) != null) {
                writer.write(normalizeCsvLine(line, ck));
                writer.write('\n');
            }
        }
        return target;
    }

    /** 列类型扫描结果：kinds=整列类型（含 MIXED），firstKinds=列内首个非空值类型（IGinX 据此定列类型） */
    private static final class ColumnKinds {
        final List<Byte> kinds = new ArrayList<>();
        final List<Byte> firstKinds = new ArrayList<>();
    }

    /**
     * 第一遍流式扫描：按 IGinX 的推断规则标记每列。
     * kinds 取列内所有非空值类型的合并（BOOL/NUM/STR，冲突记 MIXED）；
     * firstKinds 记录列内首个非空值类型（IGinX 实际按它确定列类型）。
     */
    private ColumnKinds scanColumnKinds(Path src) throws IOException {
        ColumnKinds ck = new ColumnKinds();
        try (BufferedReader reader = Files.newBufferedReader(src, StandardCharsets.UTF_8)) {
            String line = reader.readLine(); // 表头不参与类型推断
            while ((line = reader.readLine()) != null) {
                StringBuilder cur = new StringBuilder(32);
                boolean inQuote = false;
                int col = 0;
                for (int i = 0; i < line.length(); i++) {
                    char c = line.charAt(i);
                    if (c == '"') {
                        inQuote = !inQuote;
                        cur.append(c);
                    } else if (c == ',' && !inQuote) {
                        mergeField(ck, col, cur.toString());
                        cur.setLength(0);
                        col++;
                    } else {
                        cur.append(c);
                    }
                }
                // 行尾最后一个字段（行以逗号结尾时 cur 为空，同样要登记该空列）
                mergeField(ck, col, cur.toString());
            }
        }
        return ck;
    }

    private void mergeField(ColumnKinds ck, int col, String rawValue) {
        String v = rawValue.trim();
        if (v.isEmpty() || "null".equalsIgnoreCase(v)) {
            return; // 空值与历史 NULL 字面量不参与类型推断
        }
        byte k = classifyValue(v);
        while (ck.kinds.size() <= col) {
            ck.kinds.add(COL_UNKNOWN);
            ck.firstKinds.add(COL_UNKNOWN);
        }
        ck.kinds.set(col, mergeKind(ck.kinds.get(col), k));
        if (ck.firstKinds.get(col) == COL_UNKNOWN) {
            ck.firstKinds.set(col, k);
        }
    }

    /** 与 IGinX DataTypeInferenceUtils 对齐的值分类：布尔 → 数字 → 其余为字符串 */
    private byte classifyValue(String v) {
        String lower = v.toLowerCase();
        if (lower.equals("true") || lower.equals("false")) {
            return COL_BOOL;
        }
        if (isNumeric(v)) {
            return COL_NUM;
        }
        return COL_STR;
    }

    private boolean isNumeric(String v) {
        int dots = 0;
        int digits = 0;
        for (int i = 0; i < v.length(); i++) {
            char c = v.charAt(i);
            if (c == '-' && i == 0) {
                continue;
            }
            if (c == '.') {
                if (++dots > 1) {
                    return false;
                }
                continue;
            }
            if (c < '0' || c > '9') {
                return false;
            }
            digits++;
        }
        return digits > 0;
    }

    private byte mergeKind(byte a, byte b) {
        if (a == COL_UNKNOWN) {
            return b;
        }
        if (b == COL_UNKNOWN) {
            return a;
        }
        return a == b ? a : COL_MIXED;
    }

    /** 输出列类型描述，MIXED 列需要人工确认（IGinX 按首值推断，混排列可能 LOAD 失败） */
    private String describeKinds(Path src, List<Byte> kinds) {
        String[] header;
        try {
            header = readCsvHeaderFromFile(src, "待导入CSV").toArray(new String[0]);
        } catch (Exception e) {
            header = new String[0];
        }
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < kinds.size(); i++) {
            String name = i < header.length ? header[i] : ("col" + i);
            if (sb.length() > 0) {
                sb.append(", ");
            }
            sb.append(name).append('=');
            switch (kinds.get(i)) {
                case COL_BOOL: sb.append("BOOL"); break;
                case COL_NUM: sb.append("NUM"); break;
                case COL_STR: sb.append("STR"); break;
                case COL_MIXED: sb.append("MIXED(!)"); break;
                default: sb.append("EMPTY"); break;
            }
        }
        return sb.toString();
    }

    /**
     * 第二遍流式填充：空单元格（含 "NULL" 字面量，防御历史数据）按列类型替换为默认值；
     * 另对「IGinX 会推断为数字类型的混合列」把非数字值替换为 0（否则 parseLong 炸）。
     * 布尔列 false、数字列 0、字符串/MIXED/未知列空串（空串对 BINARY 列安全）。
     */
    private String normalizeCsvLine(String line, ColumnKinds ck) {
        StringBuilder out = new StringBuilder(line.length() + 16);
        StringBuilder cur = new StringBuilder(32);
        boolean inQuote = false;
        int col = 0;
        for (int i = 0; i < line.length(); i++) {
            char c = line.charAt(i);
            if (c == '"') {
                inQuote = !inQuote;
                cur.append(c);
            } else if (c == ',' && !inQuote) {
                appendNormalizedField(out, ck, col, cur.toString());
                out.append(',');
                cur.setLength(0);
                col++;
            } else {
                cur.append(c);
            }
        }
        // 行尾最后一个字段
        appendNormalizedField(out, ck, col, cur.toString());
        return out.toString();
    }

    private void appendNormalizedField(StringBuilder out, ColumnKinds ck, int col, String value) {
        String v = value.trim();
        byte kind = col < ck.kinds.size() ? ck.kinds.get(col) : COL_UNKNOWN;
        if (v.isEmpty() || "null".equalsIgnoreCase(v)) {
            out.append(fillFor(kind));
        } else {
            // 混合列（如 plm_id_ 同时有数字与 PREV-00 文本）原样保留：
            // 非数字值替换为 0 会破坏真实数据；空值填充的空串已使 IGinX 将该列推断为 BINARY。
            out.append(value);
        }
    }

    private String fillFor(byte kind) {
        switch (kind) {
            case COL_BOOL:
                return "false";
            case COL_NUM:
                return "0";
            default:
                // STR/MIXED/UNKNOWN：空串对 IGinX 的 BINARY 列是合法值
                return "";
        }
    }

    private void deleteRecursivelyQuietly(Path root) {
        if (root == null || !Files.exists(root)) {
            return;
        }
        try (java.util.stream.Stream<Path> s = Files.walk(root)) {
            s.sorted(Comparator.reverseOrder()).forEach(p -> {
                try {
                    Files.deleteIfExists(p);
                } catch (IOException ignore) {
                }
            });
        } catch (IOException ignore) {
        }
    }

    /** 从本地文件读取第一行表头（BOM/CRLF/引号感知），不加载整个文件 */
    private List<String> readCsvHeaderFromFile(Path file, String displayName) throws IOException {
        try (java.io.BufferedReader reader = Files.newBufferedReader(file, StandardCharsets.UTF_8)) {
            String headerLine = reader.readLine();
            if (headerLine == null || headerLine.isEmpty()) {
                throw new IllegalArgumentException(displayName + "缺少表头行: " + file);
            }
            return parseHeaderLine(headerLine);
        }
    }

    /** 解析单行表头（引号包裹、转义引号、逗号分隔），与 readCsvHeader 的逻辑一致 */
    private List<String> parseHeaderLine(String headerLine) {
        String line = headerLine;
        if (!line.isEmpty() && line.charAt(0) == '\uFEFF') {
            line = line.substring(1);
        }
        List<String> header = new ArrayList<>();
        StringBuilder cell = new StringBuilder();
        boolean inQuotes = false;
        for (int i = 0; i < line.length(); i++) {
            char ch = line.charAt(i);
            if (inQuotes) {
                if (ch == '"') {
                    if (i + 1 < line.length() && line.charAt(i + 1) == '"') {
                        cell.append('"');
                        i++;
                    } else {
                        inQuotes = false;
                    }
                } else {
                    cell.append(ch);
                }
            } else if (ch == '"' && cell.length() == 0) {
                inQuotes = true;
            } else if (ch == ',') {
                header.add(cell.toString().trim());
                cell.setLength(0);
            } else {
                cell.append(ch);
            }
        }
        header.add(cell.toString().trim());
        return header;
    }

    /**
     * 按名称查询图谱元信息
     */
    public KnowledgeGraphEntity queryByName(String name) {
        try {
            String sql = "select * from %s where name = '%s' LIMIT 1;";
            String formatSQL = String.format(sql, META_PREFIX, escape(name));
            SessionExecuteSqlResult res = iginxSession.executeSql(formatSQL);
            List<Map<String, Object>> records = ConvertUtil.getRecords(res);
            if (records.isEmpty()) {
                return null;
            }
            return mapToEntity(records.get(0));
        } catch (Exception e) {
            log.error("按名称查询知识图谱失败, name={}", name, e);
            return null;
        }
    }

    /**
     * 分页查询图谱列表（支持名称模糊查询）
     */
    public List<KnowledgeGraphEntity> queryGraphs(KnowledgeGraphQueryRequest request) {
        int pageNum = request.getPageNum() != null && request.getPageNum() > 0 ? request.getPageNum() : 1;
        int pageSize = request.getPageSize() != null && request.getPageSize() > 0 ? request.getPageSize() : 100;
        try {
            StringBuilder sql = new StringBuilder("SELECT * FROM ")
                    .append(META_PREFIX)
                    .append(" WHERE deleted = false");

            if (!AuthUtil.isAdmin()) {
                String currentUser = AuthUtil.getCurrentUsername();
                if (!"unknown".equals(currentUser)) {
                    sql.append(" AND owner = '").append(currentUser).append("'");
                }
            }

            if (StringUtils.hasText(request.getName())) {
                // IGinX的LIKE为正则语义（'%x%'会按字面量匹配），模糊查询须用'^.*x.*'形式
                sql.append(" AND name LIKE '^.*").append(escapeRegex(request.getName().trim())).append(".*'");
            }

            // 与其他列表页一致：IGinX 默认按 key 升序返回，直接 SQL LIMIT/OFFSET 分页
            sql.append(" LIMIT ").append(pageSize)
                    .append(" OFFSET ").append((long) (pageNum - 1) * pageSize)
                    .append(";");

            SessionExecuteSqlResult res = iginxSession.executeSql(sql.toString());
            List<Map<String, Object>> records = ConvertUtil.getRecords(res);

            return records.stream()
                    .map(this::mapToEntity)
                    .collect(Collectors.toList());
        } catch (Exception e) {
            log.error("查询知识图谱列表失败", e);
            return new ArrayList<>();
        }
    }

    /**
     * 查询图谱总数（与分页查询相同的过滤条件）
     */
    public long countGraphs(String name) {
        try {
            StringBuilder sql = new StringBuilder("SELECT COUNT(1) FROM ")
                    .append(META_PREFIX)
                    .append(" WHERE deleted = false");

            if (!AuthUtil.isAdmin()) {
                String currentUser = AuthUtil.getCurrentUsername();
                if (!"unknown".equals(currentUser)) {
                    sql.append(" AND owner = '").append(currentUser).append("'");
                }
            }

            if (StringUtils.hasText(name)) {
                // IGinX的LIKE为正则语义（'%x%'会按字面量匹配），模糊查询须用'^.*x.*'形式
                sql.append(" AND name LIKE '^.*").append(escapeRegex(name.trim())).append(".*'");
            }

            sql.append(";");

            SessionExecuteSqlResult res = iginxSession.executeSql(sql.toString());
            List<List<Object>> values = res.getValues();
            if (!values.isEmpty() && !values.get(0).isEmpty() && values.get(0).get(0) != null) {
                return Long.parseLong(String.valueOf(values.get(0).get(0)));
            }
            return 0;
        } catch (Exception e) {
            log.error("统计知识图谱总数失败", e);
            return 0;
        }
    }

    /**
     * 图谱名称存在检测（同名且未删除视为已存在）
     */
    public boolean nameExists(String name) {
        return StringUtils.hasText(name) && queryByName(name) != null;
    }

    /**
     * 详情查询：增量分页返回G6可视化结构。
     * 节点按存储顺序分页返回（仅返回本次新增的增量）；
     * 关系返回两端点均已加载的边（保证G6可直接渲染，每条边只下发一次）。
     *
     * @param name       图谱名称
     * @param nodeOffset 已加载的节点数（含本次之前的所有页）
     * @param nodeLimit  本次加载的节点数
     */
    public Map<String, Object> getGraphData(String name, int nodeOffset, int nodeLimit) {
        KnowledgeGraphEntity graph = queryByName(name);
        if (graph == null) {
            throw new RuntimeException("知识图谱不存在或无权访问: " + name);
        }
        if (nodeLimit <= 0) {
            nodeLimit = 1000;
        }
        if (nodeLimit > 10000) {
            nodeLimit = 10000;
        }
        if (nodeOffset < 0) {
            nodeOffset = 0;
        }

        NodeTableMeta nodeMeta = NodeTableMeta.fromJson(graph.getNodeColumns());
        EdgeTableMeta edgeMeta = EdgeTableMeta.fromJson(graph.getEdgeColumns());

        // 一次性取回前 offset+limit 个节点（key升序），前 offset 个为已加载部分，尾部为本次增量
        int loadedTotal = Math.min(nodeOffset + nodeLimit, Integer.MAX_VALUE);
        List<Map<String, Object>> loadedRecords = queryRecords(graph.getNodePath(), loadedTotal);
        long totalNodes = graph.getNodeCount() != null ? graph.getNodeCount() : loadedRecords.size();

        // 按节点id去重（保持首次出现顺序），生成G6节点
        Set<String> seenIds = new LinkedHashSet<>();
        List<Map<String, Object>> loadedNodes = new ArrayList<>();
        for (Map<String, Object> record : loadedRecords) {
            String id = cellValue(record, graph.getNodePath(), nodeMeta.idColumn);
            if (id == null || seenIds.contains(id)) {
                continue;
            }
            seenIds.add(id);
            loadedNodes.add(toG6Node(record, graph.getNodePath(), nodeMeta));
        }

        // 本次增量 = 去重后位于 [nodeOffset, nodeOffset+limit) 区间的节点
        int from = Math.min(nodeOffset, loadedNodes.size());
        int to = Math.min(nodeOffset + nodeLimit, loadedNodes.size());
        List<Map<String, Object>> newNodes = new ArrayList<>(loadedNodes.subList(from, to));

        // 扫描关系表，筛选两端均已加载的边（每条边只在首次两端齐备时下发）
        List<Map<String, Object>> newEdges = new ArrayList<>();
        if (edgeMeta != null && !seenIds.isEmpty()) {
            List<Map<String, Object>> edgeRecords = queryRecords(graph.getEdgePath(), MAX_EDGE_SCAN);
            for (Map<String, Object> record : edgeRecords) {
                String source = cellValue(record, graph.getEdgePath(), edgeMeta.sourceColumn);
                String target = cellValue(record, graph.getEdgePath(), edgeMeta.targetColumn);
                if (source == null || target == null || !seenIds.contains(source) || !seenIds.contains(target)) {
                    continue;
                }
                newEdges.add(toG6Edge(record, graph.getEdgePath(), edgeMeta));
            }
        }

        Map<String, Object> data = new LinkedHashMap<>();
        data.put("graph", toGraphSummary(graph));
        data.put("totalNodes", totalNodes);
        data.put("totalEdges", graph.getEdgeCount() != null ? graph.getEdgeCount() : 0L);
        data.put("loadedNodeCount", loadedNodes.size());
        // 尚有未扫描的节点行（本次到达请求数上限），或去重后的节点尚未全部下发
        boolean hasMore = to < loadedNodes.size() || loadedRecords.size() >= loadedTotal;
        data.put("hasMore", hasMore);
        data.put("nodeColumns", nodeMeta.columns);
        data.put("edgeColumns", edgeMeta != null ? edgeMeta.columns : new ArrayList<>());
        data.put("nodes", newNodes);
        data.put("edges", newEdges);
        return data;
    }

    /**
     * 分层抽样视图（对齐Neo4j Browser等主流工具的"小子图+按需扩展"模式）：
     * 按节点标签分层轮转抽样，保证初始子图类别多样、存在跨类连线，避免万级节点一次性铺满画布。
     *
     * <p>取数用 LIMIT 扫描（节点/边各扫前若干行）而非全表：百万顶点/千万边图下全表查询约
     * 60s/百万行、内存数 GB，浏览器等不起。样本在扫描前缀内做分层+滚雪球，
     * 对按"族聚簇"生成的数据（标签交替出现）前缀内即覆盖全部标签。</p>
     */
    private static final int SAMPLE_SOURCE_NODE_ROWS = 40_000;
    private static final int SAMPLE_SOURCE_EDGE_ROWS = 100_000;

    public Map<String, Object> getGraphSample(String name, int sampleSize) {
        KnowledgeGraphEntity graph = queryByName(name);
        if (graph == null) {
            throw new RuntimeException("知识图谱不存在或无权访问: " + name);
        }
        if (sampleSize <= 0) {
            sampleSize = 150;
        }
        if (sampleSize > 20000) {
            sampleSize = 20000;
        }
        String cacheKey = name + "|" + graph.getId() + "|sample|" + sampleSize;
        Object cached = graphQueryCacheService.get(cacheKey);
        if (cached instanceof Map) {
            return (Map<String, Object>) cached;
        }
        return self.getGraphSampleCached(name, graph.getId(), sampleSize);
    }

    /** 抽样构建的声明式缓存入口（Spring Cache + Ehcache 落盘） */
    @Cacheable(cacheNames = GraphQueryCacheService.CACHE_NAME,
            key = "#name + '|' + #graphId + '|sample|' + #sampleSize")
    public Map<String, Object> getGraphSampleCached(String name, long graphId, int sampleSize) {
        KnowledgeGraphEntity graph = queryByName(name);
        if (graph == null) {
            throw new RuntimeException("知识图谱不存在或无权访问: " + name);
        }
        GraphSecondaryIndexService.GraphIndex idx = graphSecondaryIndexService.ensureReady(graph, false);
        if (idx != null) {
            return buildSampleFromIndex(graph, idx, sampleSize);
        }

        NodeTableMeta nodeMeta = NodeTableMeta.fromJson(graph.getNodeColumns());
        EdgeTableMeta edgeMeta = EdgeTableMeta.fromJson(graph.getEdgeColumns());

        // 前缀扫描节点并按标签分层：labelType -> 节点队列（保持key顺序）
        Map<String, List<Map<String, Object>>> byLabel = new LinkedHashMap<>();
        Map<String, Map<String, Object>> nodeById = new LinkedHashMap<>();
        long scannedNodes = 0;
        for (Map<String, Object> record : queryRecords(graph.getNodePath(), SAMPLE_SOURCE_NODE_ROWS)) {
            Map<String, Object> node = toG6Node(record, graph.getNodePath(), nodeMeta);
            scannedNodes++;
            String id = String.valueOf(node.get("id"));
            nodeById.put(id, node);
            String label = String.valueOf(node.getOrDefault("labelType", "未分类"));
            byLabel.computeIfAbsent(label, k -> new ArrayList<>()).add(node);
        }

        // 一次性构建邻接索引：id -> 相连边（含对端），用于沿边滚雪球采样。
        // 已扫描边的 G6 转换结果保留，供 edgesWithin 直接过滤，避免二次全表扫描。
        Map<String, List<Map<String, Object>>> adjacency = new HashMap<>();
        List<Map<String, Object>> scannedEdges = new ArrayList<>();
        if (edgeMeta != null) {
            for (Map<String, Object> record : queryRecords(graph.getEdgePath(), SAMPLE_SOURCE_EDGE_ROWS)) {
                Map<String, Object> edge = toG6Edge(record, graph.getEdgePath(), edgeMeta);
                scannedEdges.add(edge);
                String source = String.valueOf(edge.get("source"));
                String target = String.valueOf(edge.get("target"));
                adjacency.computeIfAbsent(source, k -> new ArrayList<>()).add(edge);
                adjacency.computeIfAbsent(target, k -> new ArrayList<>()).add(edge);
            }
        }

        // 第一步：分层选锚点（每类前几个），保证类别多样
        Set<String> sampledIds = new LinkedHashSet<>();
        List<Map<String, Object>> sampledNodes = new ArrayList<>();
        int anchorsPerLabel = Math.max(2, sampleSize / Math.max(1, byLabel.size()) / 5);
        for (List<Map<String, Object>> queue : byLabel.values()) {
            for (int i = 0; i < queue.size() && i < anchorsPerLabel; i++) {
                Map<String, Object> node = queue.get(i);
                if (sampledIds.add(String.valueOf(node.get("id")))) {
                    sampledNodes.add(node);
                }
            }
        }

        // 第二步：沿边滚雪球（BFS），从锚点出发把对端节点卷入样本，保证子图连通、有连线
        // 每个节点最多带入8个邻居，避免单锚点独占样本配额
        final int perNodeFanout = 8;
        java.util.ArrayDeque<String> queue = new java.util.ArrayDeque<>(sampledIds);
        while (sampledNodes.size() < sampleSize && !queue.isEmpty()) {
            String nodeId = queue.poll();
            List<Map<String, Object>> links = adjacency.getOrDefault(nodeId, java.util.Collections.emptyList());
            int brought = 0;
            for (Map<String, Object> edge : links) {
                if (sampledNodes.size() >= sampleSize || brought >= perNodeFanout) {
                    break;
                }
                String other = nodeId.equals(String.valueOf(edge.get("source")))
                        ? String.valueOf(edge.get("target"))
                        : String.valueOf(edge.get("source"));
                Map<String, Object> otherNode = nodeById.get(other);
                if (otherNode != null && sampledIds.add(other)) {
                    sampledNodes.add(otherNode);
                    queue.add(other);
                    brought++;
                }
            }
        }

        // 仅保留两端点都在样本内的边
        // 直接从已扫描的边中过滤两端都在样本内的（不二次查库，避免千万级全表扫描）
        List<Map<String, Object>> edges = new ArrayList<>();
        for (Map<String, Object> edge : scannedEdges) {
            String source = String.valueOf(edge.get("source"));
            String target = String.valueOf(edge.get("target"));
            if (sampledIds.contains(source) && sampledIds.contains(target)) {
                edges.add(edge);
            }
        }

        Map<String, Object> data = new LinkedHashMap<>();
        data.put("graph", toGraphSummary(graph));
        data.put("totalNodes", graph.getNodeCount() != null ? graph.getNodeCount() : scannedNodes);
        data.put("totalEdges", graph.getEdgeCount() != null ? graph.getEdgeCount() : 0L);
        data.put("loadedNodeCount", sampledNodes.size());
        data.put("hasMore", sampledNodes.size() < (graph.getNodeCount() != null ? graph.getNodeCount() : scannedNodes));
        data.put("mode", "sample");
        data.put("nodes", sampledNodes);
        data.put("edges", edges);
        return data;
    }

    /**
     * 基于二级索引的分层抽样 + 沿边滚雪球：全程进程内完成，免去 4 万节点 + 10 万边前缀全扫。
     */
    private Map<String, Object> buildSampleFromIndex(KnowledgeGraphEntity graph,
                                                     GraphSecondaryIndexService.GraphIndex idx,
                                                     int sampleSize) {
        Map<String, int[]> byLabel = idx.labelNodeRows();
        int anchorsPerLabel = Math.max(2, sampleSize / Math.max(1, byLabel.size()) / 5);
        BitSet sampledRows = new BitSet(idx.nodeKeys.length);
        Set<String> sampledIds = new LinkedHashSet<>();
        java.util.ArrayDeque<String> queue = new java.util.ArrayDeque<>();
        for (int[] rows : byLabel.values()) {
            for (int i = 0; i < rows.length && i < anchorsPerLabel; i++) {
                int row = rows[i];
                String id = idx.value(idx.nodeIdDict[row]);
                if (!sampledRows.get(row) && sampledIds.add(id)) {
                    sampledRows.set(row);
                    queue.add(id);
                }
            }
        }
        final int perNodeFanout = 8;
        while (sampledIds.size() < sampleSize && !queue.isEmpty()) {
            String nodeId = queue.poll();
            int brought = 0;
            for (boolean sourceSide : new boolean[]{true, false}) {
                for (int edgeRow : idx.edgeRowsByEndpoint(nodeId, sourceSide)) {
                    if (sampledIds.size() >= sampleSize || brought >= perNodeFanout) {
                        break;
                    }
                    String other = sourceSide ? idx.edgeTarget(edgeRow) : idx.edgeSource(edgeRow);
                    Integer otherRow = idx.nodeRow(other);
                    if (otherRow != null && !sampledRows.get(otherRow) && sampledIds.add(other)) {
                        sampledRows.set(otherRow);
                        queue.add(other);
                        brought++;
                    }
                }
                if (brought >= perNodeFanout) break;
            }
        }

        List<Map<String, Object>> sampledNodes = new ArrayList<>();
        for (int row = sampledRows.nextSetBit(0); row >= 0; row = sampledRows.nextSetBit(row + 1)) {
            sampledNodes.add(idx.g6Node(row));
        }
        BitSet hitEdges = new BitSet(idx.edgeKeys.length);
        for (String id : sampledIds) {
            for (int edgeRow : idx.edgeRowsByEndpoint(id, true)) hitEdges.set(edgeRow);
            for (int edgeRow : idx.edgeRowsByEndpoint(id, false)) hitEdges.set(edgeRow);
        }
        List<Map<String, Object>> edges = new ArrayList<>();
        for (int row = hitEdges.nextSetBit(0); row >= 0; row = hitEdges.nextSetBit(row + 1)) {
            if (sampledIds.contains(idx.edgeSource(row)) && sampledIds.contains(idx.edgeTarget(row))) {
                edges.add(idx.g6Edge(row));
            }
        }

        Map<String, Object> data = new LinkedHashMap<>();
        data.put("graph", toGraphSummary(graph));
        data.put("totalNodes", graph.getNodeCount() != null ? graph.getNodeCount() : idx.nodeKeys.length);
        data.put("totalEdges", graph.getEdgeCount() != null ? graph.getEdgeCount() : idx.edgeKeys.length);
        data.put("loadedNodeCount", sampledNodes.size());
        data.put("hasMore", sampledNodes.size() < (graph.getNodeCount() != null ? graph.getNodeCount() : idx.nodeKeys.length));
        data.put("mode", "sample");
        data.put("nodes", sampledNodes);
        data.put("edges", edges);
        return data;
    }

    /**
     * 全量视图（fetch-all）：一次查询返回全部节点与关系，避免前端循环分页多次查库
     */
    public Map<String, Object> getGraphDataFull(String name) {
        KnowledgeGraphEntity graph = queryByName(name);
        if (graph == null) {
            throw new RuntimeException("知识图谱不存在或无权访问: " + name);
        }
        NodeTableMeta nodeMeta = NodeTableMeta.fromJson(graph.getNodeColumns());
        EdgeTableMeta edgeMeta = EdgeTableMeta.fromJson(graph.getEdgeColumns());

        // 全表节点一次查回并按id去重（大图按 key 升序截断到上限）
        Map<String, Map<String, Object>> nodeById = new LinkedHashMap<>();
        for (Map<String, Object> record : queryRecords(graph.getNodePath(), MAX_FULL_NODE_SCAN)) {
            Map<String, Object> node = toG6Node(record, graph.getNodePath(), nodeMeta);
            nodeById.putIfAbsent(String.valueOf(node.get("id")), node);
        }

        // 全表关系一次查回，过滤端点存在
        List<Map<String, Object>> edges = new ArrayList<>();
        for (Map<String, Object> record : queryRecords(graph.getEdgePath(), MAX_FULL_EDGE_SCAN)) {
            Map<String, Object> edge = toG6Edge(record, graph.getEdgePath(), edgeMeta);
            String source = String.valueOf(edge.get("source"));
            String target = String.valueOf(edge.get("target"));
            if (nodeById.containsKey(source) && nodeById.containsKey(target)) {
                edges.add(edge);
            }
        }
        if (nodeById.size() >= MAX_FULL_NODE_SCAN || edges.size() >= MAX_FULL_EDGE_SCAN) {
            log.warn("大图全量视图已截断: name={}, nodes<= {}, edges<= {}, 完整规模 nodes={}, edges={}",
                    name, MAX_FULL_NODE_SCAN, MAX_FULL_EDGE_SCAN, graph.getNodeCount(), graph.getEdgeCount());
        }

        Map<String, Object> data = new LinkedHashMap<>();
        data.put("graph", toGraphSummary(graph));
        data.put("totalNodes", graph.getNodeCount() != null ? graph.getNodeCount() : nodeById.size());
        data.put("totalEdges", graph.getEdgeCount() != null ? graph.getEdgeCount() : edges.size());
        data.put("loadedNodeCount", nodeById.size());
        data.put("hasMore", nodeById.size() >= MAX_FULL_NODE_SCAN || edges.size() >= MAX_FULL_EDGE_SCAN);
        data.put("mode", "full");
        data.put("nodes", new ArrayList<>(nodeById.values()));
        data.put("edges", edges);
        return data;
    }

    /**
     * 邻接扩展（双击节点展开一跳邻居，对齐Neo4j Browser的expand交互）
     */
    public Map<String, Object> getNeighbors(String name, String nodeId, int limit) {
        KnowledgeGraphEntity graph = queryByName(name);
        if (graph == null) {
            throw new RuntimeException("知识图谱不存在或无权访问: " + name);
        }
        if (limit <= 0) {
            limit = 50;
        }
        if (limit > 500) {
            limit = 500;
        }
        GraphSecondaryIndexService.GraphIndex idx = graphSecondaryIndexService.ensureReady(graph, false);
        if (idx != null) {
            BitSet hit = new BitSet(idx.edgeKeys.length);
            for (int row : idx.edgeRowsByEndpoint(nodeId, true)) hit.set(row);
            for (int row : idx.edgeRowsByEndpoint(nodeId, false)) hit.set(row);
            Set<String> neighborIds = new LinkedHashSet<>();
            List<Map<String, Object>> edges = new ArrayList<>();
            for (int row = hit.nextSetBit(0); row >= 0; row = hit.nextSetBit(row + 1)) {
                String s = idx.edgeSource(row), t = idx.edgeTarget(row);
                if (nodeId.equals(s)) neighborIds.add(t);
                else if (nodeId.equals(t)) neighborIds.add(s);
                edges.add(idx.g6Edge(row));
            }
            List<String> limited = neighborIds.stream().limit(limit).collect(Collectors.toList());
            Set<String> keep = new HashSet<>(limited);
            keep.add(nodeId);
            edges.removeIf(e -> !keep.contains(String.valueOf(e.get("source")))
                    || !keep.contains(String.valueOf(e.get("target"))));
            List<Map<String, Object>> nodes = new ArrayList<>();
            for (String id : limited) {
                Integer row = idx.nodeRow(id);
                if (row != null) nodes.add(idx.g6Node(row));
            }
            Map<String, Object> data = new LinkedHashMap<>();
            data.put("nodeId", nodeId);
            data.put("totalNeighbors", neighborIds.size());
            data.put("nodes", nodes);
            data.put("edges", edges);
            return data;
        }
        NodeTableMeta nodeMeta = NodeTableMeta.fromJson(graph.getNodeColumns());
        EdgeTableMeta edgeMeta = EdgeTableMeta.fromJson(graph.getEdgeColumns());

        // 扫描关系表，取与nodeId直接相连的边及对端节点
        Set<String> neighborIds = new LinkedHashSet<>();
        List<Map<String, Object>> edges = new ArrayList<>();
        for (Map<String, Object> record : queryRecords(graph.getEdgePath(), MAX_EDGE_SCAN)) {
            String source = cellValue(record, graph.getEdgePath(), edgeMeta.sourceColumn);
            String target = cellValue(record, graph.getEdgePath(), edgeMeta.targetColumn);
            if (source == null || target == null) {
                continue;
            }
            boolean hitSource = nodeId.equals(source);
            boolean hitTarget = nodeId.equals(target);
            if (!hitSource && !hitTarget) {
                continue;
            }
            edges.add(toG6Edge(record, graph.getEdgePath(), edgeMeta));
            neighborIds.add(hitSource ? target : source);
        }

        // 邻居数量截断
        List<String> limited = neighborIds.stream().limit(limit).collect(Collectors.toList());
        Set<String> limitedSet = new HashSet<>(limited);
        limitedSet.add(nodeId);
        edges.removeIf(e -> !limitedSet.contains(String.valueOf(e.get("source")))
                || !limitedSet.contains(String.valueOf(e.get("target"))));

        // 邻居节点详情（全表过滤，G6节点已在抽样时按labelType着色）
        List<Map<String, Object>> nodes = new ArrayList<>();
        if (!limitedSet.isEmpty()) {
            for (Map<String, Object> record : queryRecords(graph.getNodePath(), MAX_EDGE_SCAN)) {
                String id = cellValue(record, graph.getNodePath(), nodeMeta.idColumn);
                if (id != null && limitedSet.contains(id)) {
                    nodes.add(toG6Node(record, graph.getNodePath(), nodeMeta));
                }
            }
        }

        Map<String, Object> data = new LinkedHashMap<>();
        data.put("nodeId", nodeId);
        data.put("totalNeighbors", neighborIds.size());
        data.put("nodes", nodes);
        data.put("edges", edges);
        return data;
    }

    /**
     * 两端点均在指定节点集合内的边
     */
    private List<Map<String, Object>> edgesWithin(KnowledgeGraphEntity graph, EdgeTableMeta edgeMeta,
                                                  Set<String> nodeIds) {
        List<Map<String, Object>> edges = new ArrayList<>();
        if (edgeMeta == null || nodeIds.isEmpty()) {
            return edges;
        }
        for (Map<String, Object> record : queryRecords(graph.getEdgePath(), MAX_EDGE_SCAN)) {
            String source = cellValue(record, graph.getEdgePath(), edgeMeta.sourceColumn);
            String target = cellValue(record, graph.getEdgePath(), edgeMeta.targetColumn);
            if (source == null || target == null || !nodeIds.contains(source) || !nodeIds.contains(target)) {
                continue;
            }
            edges.add(toG6Edge(record, graph.getEdgePath(), edgeMeta));
        }
        return edges;
    }

    /**
     * 供前端详情页展示的图谱概要
     */
    private Map<String, Object> toGraphSummary(KnowledgeGraphEntity graph) {
        Map<String, Object> summary = new LinkedHashMap<>();
        summary.put("id", graph.getId());
        summary.put("name", graph.getName());
        summary.put("description", graph.getDescription());
        summary.put("nodePath", graph.getNodePath());
        summary.put("edgePath", graph.getEdgePath());
        summary.put("nodeCount", graph.getNodeCount());
        summary.put("edgeCount", graph.getEdgeCount());
        summary.put("operator", graph.getOperator());
        summary.put("owner", graph.getOwner());
        summary.put("createTime", graph.getCreateTime());
        return summary;
    }

    private Map<String, Object> toG6Node(Map<String, Object> record, String tablePath, NodeTableMeta meta) {
        String id = cellValue(record, tablePath, meta.idColumn);
        Map<String, Object> node = new LinkedHashMap<>();
        node.put("id", id);
        String labelRaw = cellValue(record, tablePath, meta.labelColumn);
        String label = StringUtils.hasText(labelRaw)
                ? labelRaw
                : firstNonBlankProperty(record, tablePath, meta.columns, meta.idColumn,
                        "name", "title", "名称", "NAME", "TITLE", "节点名称");
        node.put("label", StringUtils.hasText(label) ? label : id);
        // 节点分类标签（仅取:LABEL/label列，避免退化到名称列导致每节点一类）
        node.put("labelType", StringUtils.hasText(labelRaw) ? labelRaw : "未分类");
        Map<String, Object> properties = new LinkedHashMap<>();
        for (String column : meta.columns) {
            if (column.equals(meta.idColumn) || column.equals(meta.labelColumn)) {
                continue;
            }
            String value = cellValue(record, tablePath, column);
            if (value != null && !value.isEmpty()) {
                properties.put(column, value);
            }
        }
        node.put("properties", properties);
        return node;
    }

    private Map<String, Object> toG6Edge(Map<String, Object> record, String tablePath, EdgeTableMeta meta) {
        Map<String, Object> edge = new LinkedHashMap<>();
        edge.put("source", cellValue(record, tablePath, meta.sourceColumn));
        edge.put("target", cellValue(record, tablePath, meta.targetColumn));
        String label = cellValue(record, tablePath, meta.typeColumn);
        edge.put("label", StringUtils.hasText(label) ? label : "");
        Map<String, Object> properties = new LinkedHashMap<>();
        for (String column : meta.columns) {
            if (column.equals(meta.sourceColumn) || column.equals(meta.targetColumn)
                    || column.equals(meta.typeColumn)) {
                continue;
            }
            String value = cellValue(record, tablePath, column);
            if (value != null && !value.isEmpty()) {
                properties.put(column, value);
            }
        }
        edge.put("properties", properties);
        return edge;
    }

    /**
     * mode=full 全量视图的流式版本：直接在 IGinX 原始结果行上用 JSONWriter 边遍历边写最终 JSON，
     * 消除「List&lt;Map&gt; 中间层 + toG6 二次遍历 + fastjson 再序列化」的三段开销
     * （应用层转换原为端到端 3~10s 的大头）。输出结构与 {@link #getGraphDataFull} 完全一致，
     * 含 Result 外壳（code/message/data），前端无需改动。
     */
    public byte[] getGraphDataFullStreaming(String name) {
        return getGraphDataFullStreaming(name, MAX_FULL_NODE_SCAN, MAX_FULL_EDGE_SCAN);
    }

    /**
     * 可指定点/边扫描量的流式全量视图，用于获取量-耗时基准测试。
     */
    /** 全量视图双表并行查询线程池（会话池已支持多连接并行，单独串行是浪费） */
    private static final ExecutorService FULL_VIEW_POOL = Executors.newFixedThreadPool(4, r -> {
        Thread t = new Thread(r, "kg-full-view-query");
        t.setDaemon(true);
        return t;
    });

    public byte[] getGraphDataFullStreaming(String name, int nodeLimit, int edgeLimit) {
        KnowledgeGraphEntity graph = queryByName(name);
        if (graph == null) {
            throw new RuntimeException("知识图谱不存在或无权访问: " + name);
        }
        NodeTableMeta nodeMeta = NodeTableMeta.fromJson(graph.getNodeColumns());
        EdgeTableMeta edgeMeta = EdgeTableMeta.fromJson(graph.getEdgeColumns());

        // 显式列裁剪 + 点/边双表并行：IGinX 会话池支持多连接并行查询，
        // 串行两次大表查询会把耗时简单相加；显式列名比 SELECT * 少读无效列。
        long tQueryStart = System.currentTimeMillis();
        java.util.concurrent.Future<cn.edu.tsinghua.iginx.session.SessionExecuteSqlResult> nodeFuture =
                FULL_VIEW_POOL.submit(() -> executeQueryColumns(graph.getNodePath(), nodeMeta.columns, nodeLimit));
        java.util.concurrent.Future<cn.edu.tsinghua.iginx.session.SessionExecuteSqlResult> edgeFuture =
                FULL_VIEW_POOL.submit(() -> edgeMeta == null ? null
                        : executeQueryColumns(graph.getEdgePath(), edgeMeta.columns, edgeLimit));
        cn.edu.tsinghua.iginx.session.SessionExecuteSqlResult nodesRes;
        cn.edu.tsinghua.iginx.session.SessionExecuteSqlResult edgesRes;
        try {
            nodesRes = nodeFuture.get();
            edgesRes = edgeFuture.get();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new RuntimeException("全量视图查询被中断", e);
        } catch (java.util.concurrent.ExecutionException e) {
            throw new RuntimeException("全量视图查询失败: " + e.getCause().getMessage(), e.getCause());
        }
        long tSqlDone = System.currentTimeMillis();
        log.info("流式全量视图 name={}, nodes={} 行, edges={} 行, sqlMs={}",
                name, nodesRes.getValues().size(), edgesRes.getValues() == null ? 0 : edgesRes.getValues().size(),
                tSqlDone - tQueryStart);

        // 列索引映射：IGinX 返回的列名可能是全路径形态，按「最后一段 + 规范化」匹配目标列
        Map<String, Integer> nodeIdx = buildColumnIndex(nodesRes.getPaths(), nodeMeta.columns, nodeMeta.idColumn, nodeMeta.labelColumn);
        Map<String, Integer> edgeIdx = buildColumnIndex(edgesRes.getPaths(), edgeMeta.columns, edgeMeta.sourceColumn, edgeMeta.targetColumn);
        Integer nId = nodeIdx.get(normCol(nodeMeta.idColumn));
        Integer nLabel = nodeMeta.labelColumn == null ? null : nodeIdx.get(normCol(nodeMeta.labelColumn));
        Integer eSrc = edgeIdx.get(normCol(edgeMeta.sourceColumn));
        Integer eDst = edgeIdx.get(normCol(edgeMeta.targetColumn));
        Integer eType = edgeMeta.typeColumn == null ? null : edgeIdx.get(normCol(edgeMeta.typeColumn));

        com.alibaba.fastjson2.JSONWriter w = com.alibaba.fastjson2.JSONWriter.of();
        w.startObject();
        w.writeName("code"); w.writeColon(); w.writeInt32(200);
        w.writeName("message"); w.writeColon(); w.writeString("操作成功");
        w.writeName("success"); w.writeColon(); w.writeBool(true);
        w.writeName("data"); w.writeColon();
        w.startObject();
        w.writeName("graph"); w.writeColon();
        w.writeAny(toGraphSummary(graph));
        w.writeName("totalNodes"); w.writeColon(); w.writeInt64(graph.getNodeCount() != null ? graph.getNodeCount() : 0L);
        w.writeName("totalEdges"); w.writeColon(); w.writeInt64(graph.getEdgeCount() != null ? graph.getEdgeCount() : 0L);
        w.writeName("loadedNodeCount"); w.writeColon(); w.writeInt64(nodesRes.getValues().size());
        w.writeName("hasMore"); w.writeColon(); w.writeBool(true);
        w.writeName("mode"); w.writeColon(); w.writeString("full");
        w.writeName("nodeColumns"); w.writeColon(); w.writeAny(nodeMeta.columns);
        w.writeName("edgeColumns"); w.writeColon(); w.writeAny(edgeMeta != null ? edgeMeta.columns : new ArrayList<>());

        w.writeName("nodes"); w.writeColon();
        w.startArray();
        Set<String> seenNodeIds = new HashSet<>();
        boolean firstNode = true;
        for (List<Object> row : nodesRes.getValues()) {
            String id = strAt(row, nId);
            if (id == null || !seenNodeIds.add(id)) {
                continue;
            }
            if (!firstNode) {
                w.writeComma();
            }
            firstNode = false;
            w.startObject();
            w.writeName("id"); w.writeColon(); w.writeString(id);
            String labelRaw = strAt(row, nLabel);
            w.writeName("labelType"); w.writeColon(); w.writeString(labelRaw != null && !labelRaw.isEmpty() ? labelRaw : "未分类");
            w.writeName("label"); w.writeColon(); w.writeString(labelRaw != null && !labelRaw.isEmpty() ? labelRaw : id);
            w.writeName("properties"); w.writeColon();
            w.startObject();
            for (Map.Entry<String, Integer> en : nodeIdx.entrySet()) {
                if (en.getValue() == null || en.getValue().equals(nId)) {
                    continue;
                }
                if (nLabel != null && en.getValue().equals(nLabel)) {
                    continue;
                }
                String v = strAt(row, en.getValue());
                if (v != null && !v.isEmpty()) {
                    w.writeName(en.getKey()); w.writeColon();
                    w.writeString(v);
                }
            }
            w.endObject();
            w.endObject();
        }
        w.endArray();

        w.writeName("edges"); w.writeColon();
        w.startArray();
        if (eSrc != null && eDst != null) {
            boolean firstEdge = true;
            for (List<Object> row : edgesRes.getValues()) {
                String source = strAt(row, eSrc);
                String target = strAt(row, eDst);
                if (source == null || target == null
                        || !seenNodeIds.contains(source) || !seenNodeIds.contains(target)) {
                    continue;
                }
                if (!firstEdge) {
                    w.writeComma();
                }
                firstEdge = false;
                w.startObject();
                w.writeName("source"); w.writeColon(); w.writeString(source);
                w.writeName("target"); w.writeColon(); w.writeString(target);
                String label = strAt(row, eType);
                w.writeName("label"); w.writeColon(); w.writeString(label != null ? label : "");
                w.writeName("properties"); w.writeColon();
                w.startObject();
                    for (Map.Entry<String, Integer> en : edgeIdx.entrySet()) {
                    if (en.getValue() == null || en.getValue().equals(eSrc) || en.getValue().equals(eDst)) {
                        continue;
                    }
                    if (eType != null && en.getValue().equals(eType)) {
                        continue;
                    }
                    String v = strAt(row, en.getValue());
                    if (v != null && !v.isEmpty()) {
                        w.writeName(en.getKey()); w.writeColon();
                        w.writeString(v);
                    }
                }
                w.endObject();
                w.endObject();
            }
        }
        w.endArray();
        w.endObject();
        w.endObject();
        byte[] body = w.toString().getBytes(StandardCharsets.UTF_8);
        log.info("流式全量视图完成 name={}, sqlMs={}, jsonMs={}, bytes={}",
                name, tSqlDone - tQueryStart, System.currentTimeMillis() - tSqlDone, body.length);
        return body;
    }

    /** 规范化列名用于匹配：小写 + ':' → '_' */
    private String normCol(String column) {
        return column == null ? "" : column.toLowerCase().replace(":", "_");
    }

    /**
     * 构建「规范列名 → 行下标」映射。IGinX 返回列名可能是全路径
     * （如 knowledge_graphs.x.nodes.id）或原名（id/_id），按最后一段匹配。
     */
    private Map<String, Integer> buildColumnIndex(List<String> paths, List<String> columns,
                                                  String keyCol, String labelCol) {
        Map<String, Integer> idx = new LinkedHashMap<>();
        if (columns != null) {
            for (String c : columns) {
                idx.put(normCol(c), null);
            }
        }
        if (keyCol != null) {
            idx.put(normCol(keyCol), null);
        }
        if (labelCol != null) {
            idx.put(normCol(labelCol), null);
        }
        if (paths == null) {
            return idx;
        }
        for (int i = 0; i < paths.size(); i++) {
            String p = paths.get(i);
            String last = p.contains(".") ? p.substring(p.lastIndexOf('.') + 1) : p;
            String norm = normCol(last);
            if (idx.containsKey(norm) && idx.get(norm) == null) {
                idx.put(norm, i);
            }
        }
        return idx;
    }

    /** 行内取值：byte[] 按 UTF-8 解码为字符串，其余转字符串；下标越界/缺失返回 null */
    private String strAt(List<Object> row, Integer idx) {
        if (idx == null || idx < 0 || idx >= row.size()) {
            return null;
        }
        Object v = row.get(idx);
        if (v == null) {
            return null;
        }
        if (v instanceof byte[]) {
            return new String((byte[]) v, StandardCharsets.UTF_8);
        }
        String s = String.valueOf(v);
        return s.isEmpty() ? null : s;
    }

    /** 执行 key 前缀范围查询，返回原始结果（供流式转换，避免中间 Map 层） */
    private cn.edu.tsinghua.iginx.session.SessionExecuteSqlResult executeQuery(String path, int limit) {
        String sql = "SELECT * FROM " + path + " WHERE key >= 0 AND key < " + limit + ";";
        try {
            return iginxSession.executeSql(sql);
        } catch (Exception e) {
            log.error("查询图数据失败: {}, SQL: {}", path, sql, e);
            throw new RuntimeException("查询图数据失败: " + path + ", " + e.getMessage(), e);
        }
    }

    /**
     * 显式列裁剪的前缀查询。IGinX filesystem 引擎对 SELECT * 需展开全部列元数据，
     * 显式列名在同样返回全部业务列的前提下明显更快；列名为空时回退 SELECT *。
     */
    private cn.edu.tsinghua.iginx.session.SessionExecuteSqlResult executeQueryColumns(
            String path, List<String> columns, int limit) {
        String sql;
        // 单侧 key < limit 即可命中 RangeSet 前缀索引，比 key>=0 AND key<limit 少一个范围条件
        if (columns == null || columns.isEmpty()) {
            sql = "SELECT * FROM " + path + " WHERE key < " + limit + ";";
        } else {
            StringBuilder sb = new StringBuilder("SELECT ");
            for (int i = 0; i < columns.size(); i++) {
                if (i > 0) {
                    sb.append(',');
                }
                sb.append(columns.get(i));
            }
            sb.append(" FROM ").append(path).append(" WHERE key < ").append(limit).append(';');
            sql = sb.toString();
        }
        try {
            return iginxSession.executeSql(sql);
        } catch (Exception e) {
            log.error("查询图数据失败: {}, SQL: {}", path, sql, e);
            throw new RuntimeException("查询图数据失败: " + path + ", " + e.getMessage(), e);
        }
    }

    /**
     * 从表中取前 limit 行记录（key升序）。
     * 注意用 key 范围而非 LIMIT：IGinX filesystem 引擎的 LIMIT 只在 memory executor
     * 结果层截断、不下推存储（全表扫描代价恒定，千万行恒为分钟级）；而 key 是导入
     * 自增整数，存储层按 key 建 RangeSet 索引（Table.scan(fields, range, filter)），
     * key 范围查询走索引，前缀读取秒级。图谱表数据均由本模块导入（key 从 0 连续自增），
     * WHERE key ∈ [0, limit) 与 LIMIT limit 语义等价。
     */
    private List<Map<String, Object>> queryRecords(String path, int limit) {
        String sql = "SELECT * FROM " + path + " WHERE key >= 0 AND key < " + limit + ";";
        try {
            SessionExecuteSqlResult res = iginxSession.executeSql(sql);
            List<Map<String, Object>> records = ConvertUtil.getRecords(res);
            log.info("查询 {} 返回 {} 条记录", path, records.size());
            if (!records.isEmpty()) {
                log.info("第一条记录的键: {}", records.get(0).keySet());
            }
            return records;
        } catch (Exception e) {
            log.error("查询图数据失败: {}, SQL: {}", path, sql, e);
            throw new RuntimeException("查询图数据失败: " + path + ", " + e.getMessage(), e);
        }
    }

    private Set<String> scanNodeIds(String nodePath, NodeTableMeta nodeMeta) {
        Set<String> ids = new HashSet<>();
        for (Map<String, Object> record : queryRecords(nodePath, MAX_EDGE_SCAN)) {
            String id = cellValue(record, nodePath, nodeMeta.idColumn);
            if (id != null) {
                ids.add(id);
            }
        }
        return ids;
    }

    private Set<String> scanEdgeEndpointIds(String edgePath, EdgeTableMeta edgeMeta) {
        Set<String> ids = new HashSet<>();
        for (Map<String, Object> record : queryRecords(edgePath, MAX_EDGE_SCAN)) {
            String source = cellValue(record, edgePath, edgeMeta.sourceColumn);
            String target = cellValue(record, edgePath, edgeMeta.targetColumn);
            if (source != null) {
                ids.add(source);
            }
            if (target != null) {
                ids.add(target);
            }
        }
        return ids;
    }

    /**
     * 删除knowledge_graphs.<名称>.nodes/.edges数据表内容；失败仅告警
     */
    private void cleanGraphData(String nodePath, String edgePath) {
        for (String path : Arrays.asList(nodePath, edgePath)) {
            if (!StringUtils.hasText(path)) {
                continue;
            }
            try {
                iginxSession.executeSql("DELETE FROM " + path+";");
            } catch (Exception e) {
                log.warn("清理知识图谱数据失败: {}", path, e);
            }
        }
    }

    /**
     * 按记录主键删除元数据行。IGinX 的 DELETE 只支持 key 范围条件（不支持列值 WHERE），
     * 用闭区间 [id, id] 精确删除一行；失败时抛出，避免留下旧记录导致重建后列表出现两条。
     */
    private void deleteMetaRecord(long id) {
        String sql = "DELETE FROM " + META_PREFIX + " WHERE key >= " + id + " AND key <= " + id + ";";
        try {
            iginxSession.executeSql(sql);
        } catch (Exception e) {
            throw new RuntimeException("清理历史无主记录失败（id=" + id + "）: " + e.getMessage(), e);
        }
    }

    // ==================== CSV文件处理（对齐创建数据集导入） ====================

    /**
     * 解码Base64为文本（BOM感知），并转GBK写入临时CSV文件后返回解码文本。
     * 转GBK原因：IGinX 0.8.0的CSV导入对UTF-8中文大文件存在编码误判（整文件解析成一行、导入0行），
     * GBK/ASCII实测稳定；详情读取侧（cellValue）按GBK解码，链路自洽。
     */
    private CsvTemp writeTempCsv(String fileName, String base64, String prefix) throws IOException {
        String content = decodeCsvString(fileName, base64);
        Path tempFile = Files.createTempFile(prefix, ".csv");
        Files.write(tempFile, content.getBytes(Charset.forName("GBK")));
        return new CsvTemp(tempFile, content);
    }

    /**
     * Base64解码为字符串：识别UTF-8/UTF-16 BOM，无BOM按UTF-8解码
     */
    private String decodeCsvString(String fileName, String base64) {
        byte[] fileBytes;
        try {
            fileBytes = Base64.getDecoder().decode(base64);
        } catch (IllegalArgumentException e) {
            throw new IllegalArgumentException("文件Base64解码失败: " + fileName);
        }
        if (fileBytes.length == 0) {
            throw new IllegalArgumentException("文件内容为空: " + fileName);
        }
        // UTF-8 BOM
        if (fileBytes.length >= 3 && (fileBytes[0] & 0xFF) == 0xEF
                && (fileBytes[1] & 0xFF) == 0xBB && (fileBytes[2] & 0xFF) == 0xBF) {
            return new String(fileBytes, 3, fileBytes.length - 3, StandardCharsets.UTF_8);
        }
        // UTF-16LE BOM
        if (fileBytes.length >= 2 && (fileBytes[0] & 0xFF) == 0xFF && (fileBytes[1] & 0xFF) == 0xFE) {
            return new String(fileBytes, 2, fileBytes.length - 2, StandardCharsets.UTF_16LE);
        }
        // UTF-16BE BOM
        if (fileBytes.length >= 2 && (fileBytes[0] & 0xFF) == 0xFE && (fileBytes[1] & 0xFF) == 0xFF) {
            return new String(fileBytes, 2, fileBytes.length - 2, StandardCharsets.UTF_16BE);
        }
        return new String(fileBytes, StandardCharsets.UTF_8);
    }

    /**
     * 读取CSV表头行（支持双引号包裹、引号转义、CRLF/LF、BOM）
     */
    private List<String> readCsvHeader(String content, String displayName) {
        if (content == null || content.isEmpty()) {
            throw new IllegalArgumentException(displayName + "文件内容为空");
        }
        // 去除BOM（decodeCsvString已剥，此处兜底）
        if (content.charAt(0) == '\uFEFF') {
            content = content.substring(1);
        }
        int lineEnd = content.indexOf('\n');
        String headerLine = lineEnd >= 0 ? content.substring(0, lineEnd) : content;
        if (headerLine.endsWith("\r")) {
            headerLine = headerLine.substring(0, headerLine.length() - 1);
        }
        List<String> header = new ArrayList<>();
        StringBuilder cell = new StringBuilder();
        boolean inQuotes = false;
        for (int i = 0; i < headerLine.length(); i++) {
            char ch = headerLine.charAt(i);
            if (inQuotes) {
                if (ch == '"') {
                    if (i + 1 < headerLine.length() && headerLine.charAt(i + 1) == '"') {
                        cell.append('"');
                        i++;
                    } else {
                        inQuotes = false;
                    }
                } else {
                    cell.append(ch);
                }
            } else if (ch == '"' && cell.length() == 0) {
                inQuotes = true;
            } else if (ch == ',') {
                header.add(cell.toString().trim());
                cell.setLength(0);
            } else {
                cell.append(ch);
            }
        }
        header.add(cell.toString().trim());
        if (header.isEmpty() || header.get(0).isEmpty()) {
            throw new IllegalArgumentException(displayName + "缺少有效的表头行");
        }
        return header;
    }

    private NodeTableMeta resolveNodeMeta(List<String> header) {
        NodeTableMeta meta = new NodeTableMeta();
        meta.columns = new ArrayList<>(header);
        int idIndex = findColumn(header, ID_COLUMN_NAMES, 0);
        int labelIndex = findColumn(header, LABEL_COLUMN_NAMES, -1);
        meta.idColumn = idIndex >= 0 ? header.get(idIndex) : null;
        meta.labelColumn = labelIndex >= 0 ? header.get(labelIndex) : null;
        return meta;
    }

    private EdgeTableMeta resolveEdgeMeta(List<String> header) {
        EdgeTableMeta meta = new EdgeTableMeta();
        meta.columns = new ArrayList<>(header);
        int sourceIndex = findColumn(header, SOURCE_COLUMN_NAMES, 0);
        int targetIndex = findColumn(header, TARGET_COLUMN_NAMES, 1);
        if (targetIndex == sourceIndex) {
            targetIndex = sourceIndex == 0 ? 1 : 0;
        }
        int typeIndex = findColumn(header, TYPE_COLUMN_NAMES, -1);
        meta.sourceColumn = sourceIndex >= 0 ? header.get(sourceIndex) : null;
        meta.targetColumn = targetIndex >= 0 ? header.get(targetIndex) : null;
        meta.typeColumn = typeIndex >= 0 ? header.get(typeIndex) : null;
        return meta;
    }

    /**
     * 按候选名（忽略大小写、忽略空格与冒号差异）查找列下标，找不到时返回fallback（<0表示无默认）
     */
    private int findColumn(List<String> columns, List<String> candidates, int fallback) {
        // 预处理候选列表：小写、去空格、去冒号
        List<String> normalizedCandidates = new ArrayList<>();
        for (String candidate : candidates) {
            normalizedCandidates.add(candidate.toLowerCase().replace(" ", "").replace(":", ""));
        }

        for (int i = 0; i < columns.size(); i++) {
            String normalized = columns.get(i).toLowerCase().replace(" ", "").replace(":", "");
            if (normalizedCandidates.contains(normalized)) {
                return i;
            }
        }
        return fallback >= 0 && fallback < columns.size() ? fallback : -1;
    }

    private String firstNonBlankProperty(Map<String, Object> record, String tablePath, List<String> columns,
                                         String excludeColumn, String... preferredNames) {
        for (String preferred : preferredNames) {
            for (String column : columns) {
                if (column.equalsIgnoreCase(preferred) && !column.equals(excludeColumn)) {
                    String value = cellValue(record, tablePath, column);
                    if (StringUtils.hasText(value)) {
                        return value;
                    }
                }
            }
        }
        return null;
    }

    /**
     * 读取记录中指定列的字符串值。
     * IGinX返回的列名为全路径（如 knowledge_graphs.x.nodes.:ID），优先按全路径匹配。
     */
    private String cellValue(Map<String, Object> record, String tablePath, String column) {
        if (column == null) {
            return null;
        }

        String[] candidates = {column, "_" + column, column.replace(":", "_")};
        Object value = null;
        for (String candidate : candidates) {
            value = record.get(candidate);
            if (value == null && StringUtils.hasText(tablePath)) {
                value = record.get(tablePath + "." + candidate);
            }
            if (value != null) {
                break;
            }
        }
        if (value == null && StringUtils.hasText(tablePath)) {
            // 尝试带 BOM 的列名（IGinX 可能在列名中保留 BOM）
            value = record.get(tablePath + ".\uFEFF" + column);
        }
        if (value == null) {
            // 兜底：任意前缀下以 .column 结尾的列（去除所有 BOM 后比较）
            String cleanColumn = removeAllBom(column);
            value = record.entrySet().stream()
                    .filter(e -> removeAllBom(e.getKey()).endsWith("." + cleanColumn)
                            || removeAllBom(e.getKey()).endsWith("_" + cleanColumn))
                    .map(Map.Entry::getValue)
                    .findFirst().orElse(null);
        }
        if (value == null) {
            log.warn("无法获取列值: column={}, tablePath={}, record keys={}",
                    column, tablePath, record.keySet());
            return null;
        }
        if (value instanceof byte[]) {
            // 服务端导入时内部已统一转UTF-8存储（GBK仅用于绕过导入阶段的编码误判，实测验证）
            return new String((byte[]) value, StandardCharsets.UTF_8);
        }
        return String.valueOf(value);
    }

    /**
     * 去除字符串中所有的 UTF-8 BOM 字符
     */
    private String removeAllBom(String str) {
        if (str == null) {
            return null;
        }
        return str.replace("\uFEFF", "");
    }

    private static String nodePathOf(String name) {
        return DATA_NAMESPACE + "." + name + ".nodes";
    }

    private static String edgePathOf(String name) {
        return DATA_NAMESPACE + "." + name + ".edges";
    }

    private static String escape(String value) {
        return value == null ? "" : value.replace("'", "''");
    }

    /**
     * 正则元字符转义，防止用户输入的 .*+?()[]{}| 等破坏LIKE正则语义
     */
    private static String escapeRegex(String value) {
        if (value == null) {
            return "";
        }
        return value.replaceAll("([\\\\\\.\\[\\]\\{\\}\\(\\)\\*\\+\\?\\^\\$\\|])", "\\\\$1");
    }

    private KnowledgeGraphEntity mapToEntity(Map<String, Object> record) {
        KnowledgeGraphEntity entity = new KnowledgeGraphEntity();
        record.forEach((k, v) -> {
            String fieldName = k.replace(META_PREFIX + ".", "");
            ConvertUtil.setEntityField(entity, META_PREFIX, fieldName, v);
        });
        // id 是 IGinX timestamp 列，SELECT * 不返回该列，用 createTime 补齐
        if (entity.getId() == null && entity.getCreateTime() != null) {
            entity.setId(entity.getCreateTime());
        }
        return entity;
    }

    /**
     * 临时CSV文件与其解码文本
     */
    private static class CsvTemp {
        final Path path;
        final String content;

        CsvTemp(Path path, String content) {
            this.path = path;
            this.content = content;
        }
    }

    /**
     * 节点表元信息（原始表头列与特殊列），随图谱元数据持久化
     */
    public static class NodeTableMeta {
        List<String> columns;
        String idColumn;
        String labelColumn;

        public static NodeTableMeta fromJson(String json) {
            NodeTableMeta meta = new NodeTableMeta();
            meta.columns = new ArrayList<>();
            if (StringUtils.hasText(json)) {
                try {
                    JSONObject obj = JSON.parseObject(json);
                    if (obj.getJSONArray("columns") != null) {
                        meta.columns = obj.getJSONArray("columns").toJavaList(String.class);
                    }
                    meta.idColumn = obj.getString("idColumn");
                    meta.labelColumn = obj.getString("labelColumn");
                } catch (Exception e) {
                    log.warn("解析节点列信息失败: {}", json, e);
                }
            }
            // 兼容旧数据：无记录时默认第一列为id
            if (meta.idColumn == null && !meta.columns.isEmpty()) {
                meta.idColumn = meta.columns.get(0);
            }
            return meta;
        }

        JSONObject toJsonObject() {
            JSONObject obj = new JSONObject();
            obj.put("columns", columns);
            obj.put("idColumn", idColumn);
            if (labelColumn != null) {
                obj.put("labelColumn", labelColumn);
            }
            return obj;
        }
    }

    /**
     * 关系表元信息（原始表头列与特殊列），随图谱元数据持久化
     */
    public static class EdgeTableMeta {
        List<String> columns;
        String sourceColumn;
        String targetColumn;
        String typeColumn;

        public static EdgeTableMeta fromJson(String json) {
            EdgeTableMeta meta = new EdgeTableMeta();
            meta.columns = new ArrayList<>();
            if (StringUtils.hasText(json)) {
                try {
                    JSONObject obj = JSON.parseObject(json);
                    if (obj.getJSONArray("columns") != null) {
                        meta.columns = obj.getJSONArray("columns").toJavaList(String.class);
                    }
                    meta.sourceColumn = obj.getString("sourceColumn");
                    meta.targetColumn = obj.getString("targetColumn");
                    meta.typeColumn = obj.getString("typeColumn");
                } catch (Exception e) {
                    log.warn("解析关系列信息失败: {}", json, e);
                }
            }
            if (meta.sourceColumn == null && meta.columns.size() > 0) {
                meta.sourceColumn = meta.columns.get(0);
            }
            if (meta.targetColumn == null && meta.columns.size() > 1) {
                meta.targetColumn = meta.columns.get(1);
            }
            return meta;
        }

        JSONObject toJsonObject() {
            JSONObject obj = new JSONObject();
            obj.put("columns", columns);
            obj.put("sourceColumn", sourceColumn);
            obj.put("targetColumn", targetColumn);
            if (typeColumn != null) {
                obj.put("typeColumn", typeColumn);
            }
            return obj;
        }
    }
}
