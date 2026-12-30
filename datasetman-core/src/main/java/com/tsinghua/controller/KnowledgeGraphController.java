package com.tsinghua.controller;

import com.tsinghua.auth.annotation.OperationLog;
import com.tsinghua.auth.annotation.RequirePermission;
import com.tsinghua.auth.enums.Permission;
import com.tsinghua.dto.GraphChunkImportRequest;
import com.tsinghua.dto.GraphImportPathRequest;
import com.tsinghua.dto.GraphImportTaskStatus;
import com.tsinghua.dto.GraphQueryRequest;
import com.tsinghua.dto.KnowledgeGraphQueryRequest;
import com.tsinghua.dto.KnowledgeGraphUploadRequest;
import com.tsinghua.entity.KnowledgeGraphEntity;
import com.tsinghua.model.Result;
import com.tsinghua.service.CypherQueryService;
import com.tsinghua.service.GraphQueryCacheService;
import com.tsinghua.service.GraphQueryService;
import com.tsinghua.service.GraphSecondaryIndexService;
import com.tsinghua.service.KnowledgeGraphService;
import io.swagger.annotations.Api;
import io.swagger.annotations.ApiOperation;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.validation.annotation.Validated;
import org.springframework.web.bind.annotation.*;
import org.springframework.http.ResponseEntity;
import org.springframework.web.multipart.MultipartFile;

import java.util.List;
import java.util.Map;

/**
 * 知识图谱管理
 * 管理neo4j知识图谱：节点/关系CSV上传入库、分页列表、名称存在检测、图数据查询解析（供G6可视化）。
 */
@Api(tags = "知识图谱管理")
@Slf4j
@RestController
@RequestMapping("/api/knowledge-graph")
public class KnowledgeGraphController {

    @Autowired
    private KnowledgeGraphService knowledgeGraphService;

    @Autowired
    private GraphQueryService graphQueryService;

    @Autowired
    private GraphSecondaryIndexService graphSecondaryIndexService;

    @Autowired
    private GraphQueryCacheService graphQueryCacheService;

    @Autowired
    private CypherQueryService cypherQueryService;

    @ApiOperation("上传知识图谱（节点/关系CSV经LOAD导入knowledge_graphs.<图谱名称>.nodes/.edges）")
    @PostMapping("/upload")
    @RequirePermission(Permission.CREATE)
    @OperationLog(value = "上传知识图谱", type = OperationLog.OperationType.CREATE)
    public Result<KnowledgeGraphEntity> uploadGraph(@Validated @RequestBody KnowledgeGraphUploadRequest request) {
        return Result.success(knowledgeGraphService.uploadGraph(request));
    }

    @ApiOperation("大图导入（服务端本地CSV路径流式导入，百万顶点/千万边量级）")
    @PostMapping("/import-path")
    @RequirePermission(Permission.CREATE)
    @OperationLog(value = "大图导入", type = OperationLog.OperationType.CREATE)
    public Result<KnowledgeGraphEntity> importGraphFromPath(@Validated @RequestBody GraphImportPathRequest request) {
        return Result.success(knowledgeGraphService.uploadGraphFromPath(request));
    }

    @ApiOperation("接收知识图谱CSV分片（前端按16MB切片流式上传，落盘到服务端临时目录，避免浏览器整文件读内存）")
    @PostMapping("/upload-chunk")
    @RequirePermission(Permission.CREATE)
    public Result<Map<String, Object>> uploadChunk(
            @RequestParam("uploadId") String uploadId,
            @RequestParam("fileType") String fileType,
            @RequestParam("chunkIndex") int chunkIndex,
            @RequestPart("chunk") MultipartFile chunk) {
        return Result.success(knowledgeGraphService.receiveChunk(uploadId, fileType, chunkIndex, chunk));
    }

    @ApiOperation("分片上传完成：异步合并节点/边CSV并导入，立即返回taskId供轮询进度")
    @PostMapping("/import-chunks")
    @RequirePermission(Permission.CREATE)
    @OperationLog(value = "分片导入知识图谱", type = OperationLog.OperationType.CREATE)
    public Result<GraphImportTaskStatus> importChunks(@Validated @RequestBody GraphChunkImportRequest request) {
        return Result.success(knowledgeGraphService.startImportChunks(request));
    }

    @ApiOperation("查询异步分片导入任务进度（阶段、百分比、结果或错误）")
    @GetMapping("/import-status")
    @RequirePermission(Permission.CREATE)
    public Result<GraphImportTaskStatus> importStatus(@RequestParam("taskId") String taskId) {
        GraphImportTaskStatus status = knowledgeGraphService.getImportTaskStatus(taskId);
        if (status == null) {
            return Result.error("导入任务不存在或已过期，请重新导入");
        }
        return Result.success(status);
    }

    @ApiOperation("分页查询知识图谱")
    @PostMapping("/query")
    @RequirePermission(Permission.READ)
    @OperationLog(value = "分页查询知识图谱", type = OperationLog.OperationType.QUERY, recordResult = false)
    public Result<List<KnowledgeGraphEntity>> queryGraphs(@RequestBody KnowledgeGraphQueryRequest request) {
        return Result.success(knowledgeGraphService.queryGraphs(request));
    }

    @ApiOperation("查询知识图谱总数")
    @PostMapping("/count")
    @RequirePermission(Permission.READ)
    @OperationLog(value = "查询知识图谱总数", type = OperationLog.OperationType.QUERY, recordResult = false)
    public Result<Long> countGraphs(@RequestBody KnowledgeGraphQueryRequest request) {
        return Result.success(knowledgeGraphService.countGraphs(request.getName()));
    }

    @ApiOperation("图谱名称存在检测（同名且未删除视为已存在）")
    @GetMapping("/validate-name")
    @RequirePermission(Permission.READ)
    @OperationLog(value = "检测知识图谱名称", type = OperationLog.OperationType.QUERY, recordResult = false)
    public Result<Boolean> validateName(@RequestParam("name") String name) {
        return Result.success(knowledgeGraphService.nameExists(name));
    }

    @ApiOperation("知识图谱抽样视图（按标签分层抽样，供G6初始渲染）")
    @GetMapping("/sample")
    @RequirePermission(Permission.READ)
    @OperationLog(value = "查询知识图谱抽样视图", type = OperationLog.OperationType.QUERY, recordResult = false)
    public Result<Map<String, Object>> graphSample(
            @RequestParam("name") String name,
            @RequestParam(value = "size", required = false, defaultValue = "150") Integer size) {
        return Result.success(knowledgeGraphService.getGraphSample(name, size));
    }

    @ApiOperation("节点邻接扩展（一跳邻居，供双击展开）")
    @GetMapping("/neighbors")
    @RequirePermission(Permission.READ)
    @OperationLog(value = "查询节点邻接", type = OperationLog.OperationType.QUERY, recordResult = false)
    public Result<Map<String, Object>> graphNeighbors(
            @RequestParam("name") String name,
            @RequestParam("nodeId") String nodeId,
            @RequestParam(value = "limit", required = false, defaultValue = "50") Integer limit) {
        return Result.success(knowledgeGraphService.getNeighbors(name, nodeId, limit));
    }

    @ApiOperation("知识图谱图数据（mode=page增量分页 / mode=full全量一次查询）")
    @GetMapping("/data")
    @RequirePermission(Permission.READ)
    @OperationLog(value = "查询知识图谱图数据", type = OperationLog.OperationType.QUERY, recordResult = false)
    public Object graphData(
            @RequestParam("name") String name,
            @RequestParam(value = "mode", required = false, defaultValue = "page") String mode,
            @RequestParam(value = "nodeOffset", required = false, defaultValue = "0") Integer nodeOffset,
            @RequestParam(value = "nodeLimit", required = false, defaultValue = "1000") Integer nodeLimit,
            @RequestParam(value = "size", required = false) Integer size) {
        if ("full".equalsIgnoreCase(mode)) {
            // 流式全量视图：消除中间 Map 层与二次序列化（端到端优化）
            // size 可选：指定点/边扫描行数，用于获取量-耗时基准（默认 2 万）
            byte[] body = (size != null && size > 0)
                    ? knowledgeGraphService.getGraphDataFullStreaming(name, size, size)
                    : knowledgeGraphService.getGraphDataFullStreaming(name);
            return ResponseEntity.ok()
                    .contentType(org.springframework.http.MediaType.APPLICATION_JSON)
                    .body(body);
        }
        return Result.success(knowledgeGraphService.getGraphData(name, nodeOffset, nodeLimit));
    }

    @ApiOperation("IGinX SQL 图查询（仿 Neo4j 写查询出图：单表 SELECT，自动补齐关联点边，结果供 Sigma 渲染）")
    @PostMapping("/query-graph")
    @RequirePermission(Permission.READ)
    @OperationLog(value = "IGinX SQL 图查询", type = OperationLog.OperationType.QUERY, recordResult = false)
    public Result<Map<String, Object>> queryGraph(@Validated @RequestBody GraphQueryRequest request) {
        return Result.success(graphQueryService.query(request.getName(), request.getSql()));
    }

    @ApiOperation("IGinX SQL 图查询-按结果规模自动分流（≤2 万非流式 JSON，>2 万 NDJSON 流式）")
    @PostMapping("/query-graph-auto")
    @RequirePermission(Permission.READ)
    @OperationLog(value = "IGinX SQL 图查询-自动分流", type = OperationLog.OperationType.QUERY, recordResult = false)
    public void queryGraphAuto(@Validated @RequestBody GraphQueryRequest request, javax.servlet.http.HttpServletResponse response) throws java.io.IOException {
        graphQueryService.queryAuto(request.getName(), request.getSql(), response);
    }

    @ApiOperation("IGinX SQL 图查询-流式（NDJSON 逐行推送，对齐 Neo4j Bolt 流式体验，结果规模只由 SQL 决定）")
    @PostMapping("/query-graph-stream")
    @RequirePermission(Permission.READ)
    @OperationLog(value = "IGinX SQL 图查询-流式", type = OperationLog.OperationType.QUERY, recordResult = false)
    public void queryGraphStream(@Validated @RequestBody GraphQueryRequest request, javax.servlet.http.HttpServletResponse response) throws java.io.IOException {
        response.setContentType("application/x-ndjson;charset=UTF-8");
        response.setHeader("Cache-Control", "no-cache");
        response.setHeader("X-Accel-Buffering", "no");
        javax.servlet.http.HttpServletResponse resp = response;
        // 立即提交响应头（SSE 式体验）：否则第一个字节要等 IGinX 扫描完成，DevTools 一直 pending
        resp.getWriter().write("\n");
        resp.getWriter().flush();
        resp.flushBuffer();
        graphQueryService.queryStream(request.getName(), request.getSql(), resp.getWriter());
    }

    @ApiOperation("全图加载-按规模自动分流（≤2 万节点非流式 JSON，>2 万 NDJSON 流式）")
    @PostMapping("/query-graph-full-auto")
    @RequirePermission(Permission.READ)
    @OperationLog(value = "全图加载-自动分流", type = OperationLog.OperationType.QUERY, recordResult = false)
    public void queryGraphFullAuto(@Validated @RequestBody GraphQueryRequest request, javax.servlet.http.HttpServletResponse response) throws java.io.IOException {
        graphQueryService.streamFullGraphAuto(request.getName(), response);
    }

    @ApiOperation("全图流式（NDJSON：节点表全量+边表全量，替代旧 /sample 分层抽样，无上限不抽样）")
    @PostMapping("/query-graph-full-stream")
    @RequirePermission(Permission.READ)
    @OperationLog(value = "全图流式查询", type = OperationLog.OperationType.QUERY, recordResult = false)
    public void queryGraphFullStream(@Validated @RequestBody GraphQueryRequest request, javax.servlet.http.HttpServletResponse response) throws java.io.IOException {
        response.setContentType("application/x-ndjson;charset=UTF-8");
        response.setHeader("Cache-Control", "no-cache");
        response.setHeader("X-Accel-Buffering", "no");
        javax.servlet.http.HttpServletResponse resp = response;
        // 立即提交响应头（SSE 式体验）：否则第一个字节要等 IGinX 扫描完成，DevTools 一直 pending
        resp.getWriter().write("\n");
        resp.getWriter().flush();
        resp.flushBuffer();
        graphQueryService.streamFullGraph(request.getName(), resp.getWriter());
    }

    @ApiOperation("IGinX 多表 SQL 查询（支持 JOIN/CTE/UNION，用于验证文档 Cypher 的等价 SQL）")
    @PostMapping("/query-multi")
    @RequirePermission(Permission.READ)
    @OperationLog(value = "IGinX 多表 SQL 查询", type = OperationLog.OperationType.QUERY, recordResult = false)
    public Result<Map<String, Object>> queryMulti(@Validated @RequestBody GraphQueryRequest request) {
        return Result.success(graphQueryService.queryMulti(request.getName(), request.getSql()));
    }

    @ApiOperation("Cypher 子集查询（定长 MATCH 链翻译为 IGinX SQL，变长路径走二级索引 BFS）")
    @PostMapping("/cypher")
    @RequirePermission(Permission.READ)
    @OperationLog(value = "Cypher 子集查询", type = OperationLog.OperationType.QUERY, recordResult = false)
    public Result<Map<String, Object>> cypherQuery(@Validated @RequestBody GraphQueryRequest request) {
        return Result.success(cypherQueryService.query(request.getName(), request.getSql()));
    }

    @ApiOperation("查询图谱二级索引与结果缓存状态")
    @GetMapping("/index-status")
    @RequirePermission(Permission.READ)
    @OperationLog(value = "查询图谱索引状态", type = OperationLog.OperationType.QUERY, recordResult = false)
    public Result<Map<String, Object>> indexStatus(@RequestParam("name") String name) {
        KnowledgeGraphEntity graph = knowledgeGraphService.queryByName(name);
        Map<String, Object> status = graphSecondaryIndexService.status(graph);
        status.put("cache", graphQueryCacheService.stats());
        return Result.success(status);
    }

    @ApiOperation("异步重建图谱二级索引（导入后自动失效，一般无需手动触发）")
    @PostMapping("/index-rebuild")
    @RequirePermission(Permission.CREATE)
    @OperationLog(value = "重建图谱二级索引", type = OperationLog.OperationType.CREATE, recordResult = false)
    public Result<Map<String, Object>> indexRebuild(@RequestParam("name") String name) {
        KnowledgeGraphEntity graph = knowledgeGraphService.queryByName(name);
        if (graph == null) {
            return Result.error("知识图谱不存在或无权访问: " + name);
        }
        graphSecondaryIndexService.ensureReady(graph, true);
        return Result.success(graphSecondaryIndexService.status(graph));
    }
}
